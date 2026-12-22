import type { MachineUpdateExecutor } from '@podium/runtime/machine-update'
import type { ParentProcess } from '@podium/runtime/parent-process'

/** Between attempts to open the update control, which a stack that is up does not wait for. */
const CONTROL_RETRY_MS = 5_000

/** Keep initial startup and eventual recovery wired to the same exact-identity gate. */
export async function startParentWithUpdateConfirmation(
  parent: ParentProcess,
  updates: MachineUpdateExecutor,
  afterStart: () => Promise<void> = async () => {},
): Promise<void> {
  let started = false
  let confirmation: Promise<void> | undefined
  const confirmHealthy = (signal: AbortSignal): Promise<void> =>
    (confirmation ??= (async () => {
      if (signal.aborted) return
      // Publish only after the health gate, but before resuming native work.
      try {
        await afterStart()
      } catch (error) {
        // THE STACK IS UP AND STAYS UP (POD-9188). Ending this process would stop a server and
        // a daemon that work, over a socket that may open a moment later; giving up would leave
        // the update unconfirmed and refuse every later one. So the step is repeated, without
        // holding up the supervision loop that may be calling this.
        console.error('podium parent: the update control did not start; trying again:', error)
        retryLater(signal)
        return
      }
      if (!signal.aborted) await updates.confirmBoot(true, signal)
    })())
  const retryLater = (signal: AbortSignal): void => {
    const timer = setTimeout(() => {
      confirmation = undefined
      confirmHealthy(signal).catch((error) =>
        console.error('podium parent: could not confirm the update:', error),
      )
    }, CONTROL_RETRY_MS)
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  }
  await parent.start((signal) => {
    if (started) return confirmHealthy(signal)
  })
  if (parent.bootHealthSignal.aborted) return
  started = true
  if (parent.isBootHealthy()) await confirmHealthy(parent.bootHealthSignal)
  else await updates.confirmBoot(false, parent.bootHealthSignal)
  // A committed activation stays fenced until the later health callback proves it.
}
