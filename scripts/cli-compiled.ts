/** Compiled CLI entry. Native helpers ship beside podium-cli; legacy abduco
 * adoption uses the TypeScript unix-socket client and embeds no executable. */
import { runLiveFileChildIfRequested } from '../apps/server/src/migrations/live-file-child.js'
import { runSnapshotVerifierChildIfRequested } from '../apps/server/src/migrations/snapshot-verifier-child.js'
import { main } from './cli.js'

// The per-turn Claude SDK host child is gone (POD-4499): sessions run one
// long-lived `claude` stream-json engine per session under podium-host,
// spoken directly over the host attachment, and one-shot turns spawn the CLI
// directly. There is no sentinel child to dispatch to any more.
// The recovery-snapshot verifier runs as a child of this same binary (POD-3068).
// Answered before `main` so a verification never boots a server, and gated on an
// environment variable so the CLI grows no public subcommand for it.
// A server's background worker child (POD-7291), the same way: gated on its environment variable,
// and loaded only then, so no other command pays for the server's modules.
const backgroundWorkerChild = async (): Promise<boolean> => {
  if (process.env.PODIUM_BACKGROUND_WORKER !== '1') return false
  const { runBackgroundWorkerChildIfRequested } = await import(
    '../apps/server/src/background-worker.js'
  )
  return await runBackgroundWorkerChildIfRequested()
}
// A self-hosted server's Sync child (POD-7767), the same way.
const syncChild = async (): Promise<boolean> => {
  if (process.env.PODIUM_SYNC_CHILD !== '1') return false
  const { runSyncChildIfRequested } = await import('../apps/server/src/sync-child.js')
  return await runSyncChildIfRequested()
}
// A self-hosted server's machine child (POD-8168), the same way.
const machineChild = async (): Promise<boolean> => {
  if (process.env.PODIUM_MACHINE_CHILD !== '1') return false
  const { runMachineChildIfRequested } = await import('../apps/server/src/machine-child.js')
  return await runMachineChildIfRequested()
}
// The live database files are read by a child of this binary too (POD-7865): a
// descriptor the server itself closed would release SQLite's locks on them.
if (
  !(await runSnapshotVerifierChildIfRequested()) &&
  !(await runLiveFileChildIfRequested()) &&
  !(await backgroundWorkerChild()) &&
  !(await syncChild()) &&
  !(await machineChild())
) {
  try {
    await main()
  } catch (error) {
    // As in `scripts/cli.ts`: a start that rejected ends the process, or the crash net installed
    // by then keeps an empty server, daemon or supervisor alive that looks like it is running
    // (POD-9188). Whatever throws after a start does not come through here.
    console.error(error)
    process.exit(1)
  }
}
