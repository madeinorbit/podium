import { applyJoin, fetchTargetAppUrl, fetchTargetServerIdentity } from '@podium/runtime/setup'

/**
 * Decode a join token and persist a daemon config. Returns the resolved machine name.
 * Thin alias over the shared core `applyJoin` so `podium join-config` and the web setup
 * (`setup.join` tRPC) apply the exact same logic.
 *
 * ASYNC since PDM-34: it first asks the server being joined where its UI lives, so a
 * machine joined from a terminal ends up with the same config as one joined from the
 * setup screen — which is the entire point of this being one shared path. The lookup
 * never fails a join; an unreachable server simply means "the UI is the server".
 */
export async function applyJoinToken(token: string): Promise<{ name: string; warning?: string }> {
  const [uiUrl, identity] = await Promise.all([
    fetchTargetAppUrl(token),
    fetchTargetServerIdentity(token),
  ])
  return applyJoin(token, uiUrl, identity)
}

/** The largest token read from stdin: a join payload is a few hundred characters. */
const MAX_STDIN_TOKEN_BYTES = 64 * 1024

/** The token as given, or from stdin for `-`, which keeps it out of the process list. */
export async function readJoinToken(
  token: string,
  input: AsyncIterable<Uint8Array | string> = process.stdin,
): Promise<string> {
  if (token !== '-') return token
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > MAX_STDIN_TOKEN_BYTES) throw new Error('the token on stdin is too long')
    chunks.push(bytes)
  }
  const read = Buffer.concat(chunks).toString('utf8').trim()
  if (read === '') throw new Error('no token on stdin')
  return read
}
