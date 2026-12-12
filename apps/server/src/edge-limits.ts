import type { MiddlewareHandler } from 'hono'

const MIB = 1024 * 1024
// sessions.uploadImage and draft artifacts carry 10 MiB of base64. files.write
// stages up to 10 MiB of UTF-8. Leave one ordinary request for JSON and metadata.
// Artifact and server-transfer packets already fit in 1 MiB (512 KiB chunks).
export const MAX_REQUEST_BODY_BYTES = 10 * MIB + MIB

export function bodyLimit(path: string): number {
  if (path.startsWith('/sync/') || path === '/bootstrap') return 8 * MIB
  // Only a dedicated upload may use the higher limit. A mixed tRPC batch
  // must not turn every other procedure into an upload route.
  if (path === '/trpc/sessions.uploadImage' || path === '/trpc/files.write' ||
    path === '/trpc/sessions.create') return MAX_REQUEST_BODY_BYTES
  return MIB
}

// A workspace and its principal are bound to the exact Request object. Count a
// clone for unframed bodies so raw Request readers and Hono both see the original.
async function fits(request: Request, limit: number): Promise<boolean> {
  const length = request.headers.get('content-length')
  if (length !== null && !request.headers.has('transfer-encoding')) {
    return /^\d+$/.test(length) && Number(length) <= limit
  }
  if (!request.body) return true
  const reader = request.clone().body!.getReader()
  let bytes = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return true
      bytes += part.value.byteLength
      if (bytes > limit) {
        void reader.cancel()
        void request.body.cancel()
        return false
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export const limitRequestBody: MiddlewareHandler = async (c, next) => {
  const limit = bodyLimit(c.req.path)
  if (!(await fits(c.req.raw, limit))) {
    return c.json({ error: 'request_too_large', maxBytes: limit }, 413)
  }
  await next()
}
