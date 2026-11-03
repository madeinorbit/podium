/**
 * BOUNDED REQUEST BODIES FOR THE AUTHORIZATION SERVER (POD-6332, security review F6).
 *
 * Every OAuth request body is read here before anything else touches it: the
 * provider's POSTs (token, register, revoke) and the consent form. A declared
 * Content-Length over the bound is refused before reading; otherwise the body
 * is read chunk by chunk and cancelled the moment the bytes read cross the
 * bound, whatever length the request declared. The whole read also has a
 * deadline, so a caller that trickles bytes cannot hold a budget slot open.
 */

/** Why a body was refused. */
export class BodyRefused extends Error {
  constructor(readonly reason: 'too-large' | 'timeout') {
    super(reason === 'too-large' ? 'request body too large' : 'request body read timed out')
    this.name = 'BodyRefused'
  }
}

/** How long reading one OAuth request body may take, start to end. */
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000

/**
 * Read `request`'s body, at most `maxBytes` of it, within `timeoutMs`.
 * Throws {@link BodyRefused}; the stream is cancelled before it throws.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
  timeoutMs: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body?.cancel().catch(() => undefined)
    throw new BodyRefused('too-large')
  }
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new BodyRefused('timeout')), timeoutMs)
  })
  deadline.catch(() => undefined)
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline])
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new BodyRefused('too-large')
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    clearTimeout(timer)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
