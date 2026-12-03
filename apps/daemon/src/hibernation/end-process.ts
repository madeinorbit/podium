/**
 * END A SESSION'S PROCESS FOR A PARK OR A RETIRE (POD-7681; design 9b): the way a
 * `runtimeLifecycleRequest` with the verb `stop` ends it, which is what the server's park sent.
 * A terminal-family session goes through its handle's `stop()`; every other family through
 * `stopSessionProcess`. True once the end is confirmed.
 */
import type { SessionId } from '@podium/model'
import type { DaemonContext } from '../control/context'
import { stopSessionProcess } from '../control/session'
import { handleFor } from '../runtime/handlers'

export async function endSessionProcess(
  ctx: DaemonContext,
  sessionId: SessionId,
): Promise<boolean> {
  const handle = handleFor(ctx, sessionId)
  if (handle?.binding.family === 'terminal') {
    // `stop()` resolves once the terminal driver has ended the process (it throws otherwise).
    await handle.stop()
    return true
  }
  return await stopSessionProcess(ctx, { sessionId })
}
