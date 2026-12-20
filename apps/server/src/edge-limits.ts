import { MACHINE_UPLOAD_MAX_BYTES } from '@podium/protocol/daemon'
import type { MiddlewareHandler } from 'hono'

const MIB = 1024 * 1024
// sessions.uploadImage and draft artifacts carry 10 MiB of base64. files.write
// stages up to 10 MiB of UTF-8. Leave one ordinary request for JSON and metadata.
// Artifact and server-transfer packets already fit in 1 MiB (512 KiB chunks).
export const MAX_REQUEST_BODY_BYTES = 10 * MIB + MIB

export function bodyLimit(path: string): number {
  if (path.startsWith('/sync/') || path === '/bootstrap') return 8 * MIB
  // A hosted import's part (at most 16 MiB) and its manifest (POD-9040, workspace-import/routes.ts).
  if (path.startsWith('/import/v1/parts/') || path.startsWith('/import/v1/transcripts/'))
    return 16 * MIB
  if (path === '/import/v1/transcript-inventory') return 128 * MIB
  // Begin carries the whole manifest: MAX_BEGIN_BYTES (128 MiB) and its JSON envelope.
  if (path === '/import/v1/begin') return 129 * MIB
  // A daemon's upload: one file of at most 4 MiB (POD-9060, modules/chat-history/upload-route.ts).
  if (path.startsWith('/machine-upload/')) return MACHINE_UPLOAD_MAX_BYTES + 64 * 1024
  // Only a dedicated upload may use the higher limit. A mixed tRPC batch
  // must not turn every other procedure into an upload route.
  if (
    path === '/trpc/sessions.uploadImage' ||
    path === '/trpc/files.write' ||
    path === '/trpc/sessions.create'
  )
    return MAX_REQUEST_BODY_BYTES
  return MIB
}

// A workspace and its principal are bound to the exact Request object. Count a
// clone for unframed bodies so raw Request readers and Hono both see the original.
async function bodyBytes(request: Request, limit: number): Promise<number> {
  const length = request.headers.get('content-length')
  if (length !== null && !request.headers.has('transfer-encoding')) {
    return /^\d+$/.test(length) ? Number(length) : Infinity
  }
  if (!request.body) return 0
  const reader = request.clone().body!.getReader()
  let bytes = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return bytes
      bytes += part.value.byteLength
      if (bytes > limit) {
        void reader.cancel()
        void request.body.cancel()
        return bytes
      }
    }
  } finally {
    reader.releaseLock()
  }
}

// A create can also carry browser uploads. Count only those fields against
// the upload allowance so a create without attachments is ordinary JSON.
async function draftBytes(request: Request): Promise<number> {
  const json = await request
    .clone()
    .json()
    .catch(() => undefined)
  const input = new URL(request.url).searchParams.get('batch') === '1' ? json?.[0] : json
  if (!Array.isArray(input?.draftArtifacts)) return 0
  let bytes = 0
  for (const draft of input.draftArtifacts) {
    if (typeof draft?.dataBase64 === 'string') bytes += draft.dataBase64.length
  }
  return Math.min(bytes, MAX_REQUEST_BODY_BYTES - MIB)
}

export const limitRequestBody: MiddlewareHandler = async (c, next) => {
  const limit = bodyLimit(c.req.path)
  const bytes = await bodyBytes(c.req.raw, limit)
  if (bytes > limit) {
    return c.json({ error: 'request_too_large', maxBytes: limit }, 413)
  }
  if (
    c.req.path === '/trpc/sessions.create' &&
    bytes > MIB &&
    bytes - (await draftBytes(c.req.raw)) > MIB
  ) {
    return c.json({ error: 'request_too_large', maxBytes: MIB }, 413)
  }
  await next()
}
