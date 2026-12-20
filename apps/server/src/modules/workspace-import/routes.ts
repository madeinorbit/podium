/**
 * THE IMPORT ROUTES (POD-9040; docs/design/hosted-workspace-import.md, "Routes"): what a
 * self-hosted server moving its workspace here calls, with the one-time import grant as its
 * bearer token. A browser never calls them.
 *
 *   POST /import/v1/transcript-inventory    a lake inventory, before begin
 *   GET/PUT /import/v1/transcripts/:offset  check or copy one file (or one range with
 *                                           x-transcript-range-start; POD-9179)
 *   POST /import/v1/transcripts/verify   confirm the lake inventory
 *   POST /import/v1/begin           { manifest, figures }        → the parts held, the handover key
 *   PUT  /import/v1/parts/:index    the part's bytes              → { index, held }
 *   GET  /import/v1/status                                        → where the import stands
 *   POST /import/v1/vault-key       { ephemeralPublicKey, nonce, ciphertext }
 *   POST /import/v1/finish          { moverMemberId }             → 202 { state: 'importing' }
 *   POST /import/v1/abort                                         → 202 { state: 'aborting' }
 *
 * UNBOUND at the edge (the `/import/` row of `workspace-edge.ts`): the grant names its workspace,
 * and the front (Caddy) sends the path to an api process (round robin). Hosted only, and only
 * where a plugin answers for grants. A refusal is `{ error, message }` with the step's status;
 * the grant and the vault key never appear in an answer, a log line or an error.
 */

import { createLogger } from '@podium/logger'
import type { Hono } from 'hono'
import { MAX_PART_BYTES } from '../workspace-package/format'
import { bearerOf, ImportRefusal, MAX_BEGIN_BYTES, type WorkspaceImportService } from './service'

const log = createLogger('server:workspace-import')

export const IMPORT_ROUTE_PREFIX = '/import/v1'

type Answer = Response

function refusalAnswer(error: unknown, step: string): Answer {
  if (error instanceof ImportRefusal) {
    const headers: Record<string, string> = { 'cache-control': 'no-store' }
    if (typeof error.extra.retryAfterSeconds === 'number') {
      headers['retry-after'] = String(error.extra.retryAfterSeconds)
    }
    return Response.json(
      { error: error.code, message: error.message, ...error.extra },
      { status: error.status, headers },
    )
  }
  // Never the error's text: it could name a value. The log keeps the error object.
  log.error('workspace import step failed', { step, err: error })
  return Response.json(
    { error: 'internal', message: 'The import step failed here. Try it again.' },
    { status: 500, headers: { 'cache-control': 'no-store' } },
  )
}

/** A body of at most `limit` bytes, or a refusal; streamed so a large body is cut off early. */
async function boundedBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limit) {
    throw new ImportRefusal(413, 'too-large', `The body is larger than ${limit} bytes.`)
  }
  if (request.body === null) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => undefined)
      throw new ImportRefusal(413, 'too-large', `The body is larger than ${limit} bytes.`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

async function jsonBody(request: Request, limit: number): Promise<unknown> {
  const bytes = await boundedBody(request, limit)
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new ImportRefusal(400, 'invalid-request', 'The body is not JSON.')
  }
}

const noStore = { 'cache-control': 'no-store' }

export function registerWorkspaceImportRoutes(app: Hono, service: WorkspaceImportService): void {
  const token = (request: Request) => bearerOf(request.headers.get('authorization'))

  app.post(`${IMPORT_ROUTE_PREFIX}/transcript-inventory`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      const body = await jsonBody(c.req.raw, MAX_BEGIN_BYTES)
      return Response.json(await service.prepareTranscripts(grant, body), { headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'transcripts')
    }
  })

  app.on(['GET', 'PUT'], `${IMPORT_ROUTE_PREFIX}/transcripts/:offset`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      const raw = c.req.param('offset')
      const version = c.req.header('x-transcript-version')
      if (!/^\d{1,9}$/.test(raw) || !version) {
        throw new ImportRefusal(
          400,
          'invalid-request',
          'Send the transcript version and file offset.',
        )
      }
      const rawStart = c.req.header('x-transcript-range-start')
      if (rawStart !== undefined && !/^\d{1,15}$/.test(rawStart)) {
        throw new ImportRefusal(
          400,
          'invalid-request',
          'Send the transcript range as a non-negative byte offset.',
        )
      }
      const bytes =
        c.req.method === 'PUT' ? await boundedBody(c.req.raw, MAX_PART_BYTES) : undefined
      const result = await service.transcriptFile(
        grant,
        Number(raw),
        version,
        bytes,
        rawStart === undefined ? undefined : Number(rawStart),
      )
      return Response.json(result, { headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'transcript')
    }
  })

  app.post(`${IMPORT_ROUTE_PREFIX}/transcripts/verify`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      return Response.json(
        await service.verifyTranscripts(grant, await jsonBody(c.req.raw, 1024)),
        { headers: noStore },
      )
    } catch (error) {
      return refusalAnswer(error, 'transcripts')
    }
  })

  app.post(`${IMPORT_ROUTE_PREFIX}/begin`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      const body = await jsonBody(c.req.raw, MAX_BEGIN_BYTES + 64 * 1024)
      return Response.json(await service.begin(grant, body), { headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'begin')
    }
  })

  app.put(`${IMPORT_ROUTE_PREFIX}/parts/:index`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      const raw = c.req.param('index')
      if (!/^\d{1,9}$/.test(raw)) {
        throw new ImportRefusal(400, 'invalid-request', 'A part index is a whole number.')
      }
      const index = Number(raw)
      const bytes = await boundedBody(c.req.raw, MAX_PART_BYTES)
      await service.putPart(grant, index, bytes)
      return Response.json({ index, held: true }, { headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'part')
    }
  })

  app.get(`${IMPORT_ROUTE_PREFIX}/status`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'status')
      return Response.json(await service.status(grant), { headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'status')
    }
  })

  app.post(`${IMPORT_ROUTE_PREFIX}/vault-key`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      await service.vaultKey(grant, await jsonBody(c.req.raw, 8 * 1024))
      return Response.json({ held: true }, { headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'vault-key')
    }
  })

  app.post(`${IMPORT_ROUTE_PREFIX}/finish`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      const state = await service.finish(grant, await jsonBody(c.req.raw, 8 * 1024))
      return Response.json({ state }, { status: 202, headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'finish')
    }
  })

  app.post(`${IMPORT_ROUTE_PREFIX}/abort`, async (c) => {
    try {
      const grant = await service.authorize(token(c.req.raw), 'change')
      const state = await service.abort(grant)
      return Response.json({ state }, { status: 202, headers: noStore })
    } catch (error) {
      return refusalAnswer(error, 'abort')
    }
  })
}
