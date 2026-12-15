// apps/server/src/file-asset-route.ts

import {
  asMachineId,
  asSessionId,
  isAbsoluteMachinePath,
  isValidMachinePath,
  type MachineId,
  normalizeMachinePath,
  type SessionId,
} from '@podium/model'
import { ASSET_SLICE_BYTES, canonicalAssetType } from '@podium/protocol'
import type { Hono } from 'hono'
import { parseByteRange, type ResolvedByteRange, resolveByteRange } from './http-byte-range'
import type { AssetSlice, AssetTarget } from './modules/files/asset-query'
import { downloadName, rawFileHeaders } from './raw-file-headers'

export interface AssetReader {
  /**
   * THE PRIVATE CLASS (POD-6284, design gap 4): may THIS request's caller read
   * the addressed bytes? A session's files are its owner's alone; a checkout's
   * are readable by whoever holds `use` on its machine. Admins and task readers
   * get nothing. Asked before anything reaches the machine.
   */
  mayRead(
    request: Request,
    target: { sessionId: SessionId } | { machineId: MachineId },
  ): Promise<boolean>
  /** Worktree asset URLs carry their root over HTTP, so the route must verify
   *  that the root belongs to the addressed machine before forwarding it. */
  allowsRoot(root: string, machineId: MachineId): Promise<boolean> | boolean
  /**
   * The machine of a root URL that names none: the one machine whose registered
   * repositories hold the root, read from rows. Undefined when none or several do.
   */
  rootMachine(root: string): Promise<MachineId | undefined>
  /** One `file.asset` query (POD-8194): at most {@link ASSET_SLICE_BYTES} at `offset`. */
  readSlice(
    target: AssetTarget,
    offset: number,
    length: number,
    signal: AbortSignal,
  ): Promise<AssetSlice>
}

/** The largest range one answer serves. */
const MAX_RANGE_BYTES = 10 * 1024 * 1024
/** The largest whole file served without a range: the daemon's one-read limit of the old request. */
const MAX_WHOLE_BYTES = 10 * 1024 * 1024

/** Serve a checkout file as raw bytes: the markdown preview's images, and the file
 *  viewer's Open in browser, which points a real browser tab here. The session must
 *  be the caller's own, and a refusal answers exactly like a missing session (404
 *  `no session`); the daemon enforces the path sandbox.
 *  Worktree variant (`root` [+ `machineId`] instead of `sessionId`) serves
 *  issue-panel artifacts from a worktree checkout, to people who may run on that
 *  machine.
 *
 *  THE BYTES ARRIVE AS MACHINE QUERIES (POD-8194): consecutive `file.asset` slices of
 *  at most {@link ASSET_SLICE_BYTES}, streamed to the response as they arrive. The
 *  first answer gives the size and the content type, so the status and the headers are
 *  decided before a byte is sent; a slice that fails after that ends the response (the
 *  browser sees a cut download, as on a dropped link). Nothing is saved or retried. */
export function registerAssetRoute(
  app: Hono,
  readerOf: (request: Request) => AssetReader,
  allowedOrigins?: ReadonlySet<string>,
): void {
  app.get('/files/asset', async (c) => {
    // The request's own workspace (design POD-8084 section 1, point 1): never kept past it.
    const registry = readerOf(c.req.raw)
    const sessionId = c.req.query('sessionId')
    const root = c.req.query('root')
    const machineId = c.req.query('machineId')
    const path = c.req.query('path')
    if ((!sessionId && !root) || !path) return c.text('bad request', 400)
    let target: AssetTarget
    if (sessionId) {
      if (!(await registry.mayRead(c.req.raw, { sessionId: asSessionId(sessionId) }))) {
        return c.text('no session', 404)
      }
      target = { sessionId: asSessionId(sessionId), path }
    } else {
      // `allowsRoot` prefix-matches against the registered repo roots, and that
      // comparison is lexical: `/repo/../../etc` starts with `/repo/` and would pass
      // while the daemon resolves it to `/etc`. Collapse `..` FIRST and forward the
      // collapsed root, so the root that is authorized is the root that is read.
      const rawRoot = root as string
      if (!isAbsoluteMachinePath(rawRoot) || !isValidMachinePath(rawRoot)) {
        return c.text('forbidden', 403)
      }
      const scopedRoot = normalizeMachinePath(rawRoot)
      // A URL without a machine reads the root's machine from rows; none, or several,
      // answers like a machine the caller may not read: nothing about other checkouts.
      const targetMachine = machineId
        ? asMachineId(machineId)
        : await registry.rootMachine(scopedRoot)
      if (
        targetMachine === undefined ||
        !(await registry.mayRead(c.req.raw, { machineId: targetMachine }))
      ) {
        return c.text('not found', 404)
      }
      if (!(await registry.allowsRoot(scopedRoot, targetMachine))) {
        return c.text('forbidden', 403)
      }
      target = { machineId: targetMachine, root: scopedRoot, path }
    }
    const requestedRange = parseByteRange(c.req.header('range'))
    if (requestedRange === 'invalid') return c.body(null, 416)
    // The person went away: stop asking. A stream cancel ends the same way.
    const stop = new AbortController()
    const onGone = () => stop.abort()
    c.req.raw.signal.addEventListener('abort', onGone, { once: true })
    const read = async (offset: number, length: number) =>
      await registry.readSlice(target, offset, length, stop.signal)
    const refused = (slice: Extract<AssetSlice, { ok: false }>) =>
      c.text(slice.error, slice.tooLarge ? 413 : 404)

    let range: ResolvedByteRange | null = null
    let first: AssetSlice
    if (requestedRange?.kind === 'suffix') {
      // The size first, with a one-byte ask; then the range's first slice.
      const probe = await read(0, 1)
      if (!probe.ok) return refused(probe)
      const resolved = resolveByteRange(requestedRange, probe.size, MAX_RANGE_BYTES)
      if (resolved === 'unsatisfiable') {
        return c.body(null, 416, { 'content-range': `bytes */${probe.size}` })
      }
      range = resolved
      first = await read(range.offset, Math.min(range.length, ASSET_SLICE_BYTES))
      if (!first.ok) return refused(first)
    } else if (requestedRange) {
      const tentative =
        requestedRange.end === undefined
          ? MAX_RANGE_BYTES
          : Math.min(requestedRange.end - requestedRange.start, MAX_RANGE_BYTES - 1) + 1
      first = await read(requestedRange.start, Math.min(tentative, ASSET_SLICE_BYTES))
      if (!first.ok) return refused(first)
      const resolved = resolveByteRange(requestedRange, first.size, MAX_RANGE_BYTES)
      if (resolved === 'unsatisfiable') {
        return c.body(null, 416, { 'content-range': `bytes */${first.size}` })
      }
      range = resolved
    } else {
      first = await read(0, ASSET_SLICE_BYTES)
      if (!first.ok) return refused(first)
      // As the old request answered a file over its one-read limit: 413, with its
      // fallback text (it carried no error of its own).
      if (first.size > MAX_WHOLE_BYTES) return c.text('not found', 413)
    }
    if (range && first.bytes.length === 0) {
      return c.body(null, 416, { 'content-range': `bytes */${first.size}` })
    }

    // Check the actual GET (including each range), not a separate probe whose
    // answer could differ from the bytes that reach the frame.
    if (
      c.req.query('preview') === 'pdf' &&
      canonicalAssetType(first.contentType) !== 'application/pdf'
    ) {
      return c.text('This file cannot be previewed as a PDF.', 415)
    }

    const size = first.size
    const start = range ? range.offset : 0
    const total = range ? range.length : size
    const head = first.bytes.subarray(0, total)
    let sent = head.length
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (head.length > 0) controller.enqueue(new Uint8Array(head))
        if (sent >= total) controller.close()
      },
      async pull(controller) {
        const next = await read(start + sent, Math.min(ASSET_SLICE_BYTES, total - sent))
        if (!next.ok || next.bytes.length === 0) {
          // Headers are gone: the only way left to say it failed is to cut the body.
          stop.abort()
          controller.error(new Error(next.ok ? 'the file got shorter' : next.error))
          return
        }
        const piece = next.bytes.subarray(0, total - sent)
        sent += piece.length
        controller.enqueue(new Uint8Array(piece))
        if (sent >= total) controller.close()
      },
      cancel() {
        stop.abort()
      },
    })
    const responseHeaders: Record<string, string> = {
      ...rawFileHeaders({
        contentType: first.contentType,
        cacheControl: 'no-cache',
        download: downloadName(c.req.query('download'), path),
        allowedOrigins,
      }),
      'accept-ranges': 'bytes',
      'content-length': String(total),
      ...(range ? { 'content-range': `bytes ${start}-${start + total - 1}/${size}` } : {}),
    }
    return range ? c.body(body, 206, responseHeaders) : c.body(body, 200, responseHeaders)
  })
}
