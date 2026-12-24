/**
 * THE OLD ADDRESS OF A SERVER THAT RAN NO AGENTS (POD-9207). The daemon of a computer whose
 * server moved away answers its old address with where the server went, and a machine that was
 * offline during the move finds it there. A server that ran no agents leaves no daemon behind:
 * from its next start on, the parent is the only process of this computer, so it answers.
 */
import { loadConfig, type PodiumConfig } from '@podium/runtime/config'
import { resumeMovedNotice, startMovedNotice } from '@podium/runtime/moved-notice'

/** After an update the address is free only once the outgoing parent has gone. */
const RETRY_MS = 5_000

export async function serveOldAddressWithoutDaemon(
  children: readonly string[],
  deps: {
    config?(): PodiumConfig
    start?: typeof startMovedNotice
    resume?: typeof resumeMovedNotice
  } = {},
): Promise<void> {
  if (children.length > 0) return
  const listening = await (deps.start ?? startMovedNotice)((deps.config ?? loadConfig)())
  if (listening !== false) return
  const retry = setInterval(async () => {
    if ((await (deps.resume ?? resumeMovedNotice)()) !== false) clearInterval(retry)
  }, RETRY_MS)
  retry.unref()
}
