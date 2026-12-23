/**
 * `podium` CLI — runnable entry + composition root. The launcher logic moved to
 * apps/cli (Phase 3 step 4); this shim stays at the historical path so
 * `bun scripts/cli.ts`, the bun-compile entry (scripts/cli-compiled.ts) and
 * docs keep working. It is the ONE place that injects the in-process host
 * modules (apps/server + apps/daemon) into the CLI — apps/cli itself never
 * imports app code (boundary rule: the CLI depends only on @podium/protocol,
 * @podium/model, @podium/runtime and @podium/issue-client). The server starts
 * its background worker as a separate process of the same program.
 */

import type { CliRuntimeOptions, HostModules } from '../apps/cli/src/cli'
import { main as cliMain } from '../apps/cli/src/cli'

// This literal env read is replaced by build-bun in the packaged binary. It is therefore the
// composition root's proof that this process is executing directly from a source checkout.
const SOURCE_CHECKOUT = process.env.PODIUM_APP_VERSION === undefined

export {
  alreadyRunningMessage,
  type CliRuntimeOptions,
  type DaemonStartOptions,
  daemonOptionsForPlan,
  type HostModules,
  type LaunchPlan,
  type ModePlan,
  main as cliMain,
  portInUseMessage,
  resolveModePlan,
  resolvePlan,
  unknownLaunchToken,
} from '../apps/cli/src/cli'

async function loadHost(): Promise<HostModules> {
  const [serverProcess, daemon] = await Promise.all([
    import('../apps/server/src/server-process'),
    import('../apps/daemon/src/daemon'),
  ])
  return {
    // The role list picks the program (POD-7766): `sync` alone is the Sync process. A server
    // started here is a real one: it starts its machine child whatever a test runner it was
    // spawned by left in its environment, since without it nothing serves the machine role
    // (POD-8168). A process that names its roles starts none.
    startServer: async (opts) =>
      await serverProcess.startServerProcess({ ...opts, machineChild: 'child' }),
    isAddressInUseError: serverProcess.isAddressInUseError,
    isNewerDaemonDatabase: daemon.isNewerDaemonDatabase,
    startDaemon: async (opts) => {
      const { importServerMove } = await import(
        '../apps/server/src/modules/server-transfer/target-import'
      )
      return daemon.startDaemon({ ...opts, importServerMove })
    },
  }
}

/** `podium uninstall`'s undo: the daemon's guarded undo of every recorded home edit. */
async function undoHomeEdits() {
  const { undoAllHomeEditRecords } = await import('../apps/daemon/src/home-edit-service')
  return (await undoAllHomeEditRecords()).map((outcome) => ({
    harness: outcome.record.harness,
    file: outcome.record.file,
    status: outcome.status,
    ...(outcome.status === 'restored' ? {} : { reason: outcome.reason }),
  }))
}

export async function main(runtime: CliRuntimeOptions = {}): Promise<void> {
  return cliMain(loadHost, { localSetupDefault: SOURCE_CHECKOUT, undoHomeEdits, ...runtime })
}

/**
 * The recovery-snapshot verifier re-invokes this entry with
 * `PODIUM_VERIFY_SNAPSHOT` set (POD-3068). It is answered BEFORE the CLI so a
 * verification never boots a server, and it adds no public subcommand: the
 * request arrives in the environment and the verdict leaves on stdout.
 */
async function runEntry(): Promise<void> {
  const { runSnapshotVerifierChildIfRequested } = await import(
    '../apps/server/src/migrations/snapshot-verifier-child'
  )
  if (await runSnapshotVerifierChildIfRequested()) return
  // A server's background worker child (POD-7291): this same entry with PODIUM_BACKGROUND_WORKER
  // set, answered before the CLI so the child claims no instance state and starts no daemon.
  if (process.env.PODIUM_BACKGROUND_WORKER === '1') {
    const { runBackgroundWorkerChildIfRequested } = await import(
      '../apps/server/src/background-worker'
    )
    if (await runBackgroundWorkerChildIfRequested()) return
  }
  // A self-hosted server's Sync child (POD-7767), the same way: PODIUM_SYNC_CHILD set, answered
  // before the CLI so the child claims no instance state and starts no daemon.
  if (process.env.PODIUM_SYNC_CHILD === '1') {
    const { runSyncChildIfRequested } = await import('../apps/server/src/sync-child')
    if (await runSyncChildIfRequested()) return
  }
  // A self-hosted server's machine child (POD-8168), the same way: PODIUM_MACHINE_CHILD set.
  if (process.env.PODIUM_MACHINE_CHILD === '1') {
    const { runMachineChildIfRequested } = await import('../apps/server/src/machine-child')
    if (await runMachineChildIfRequested()) return
  }
  // `podium server migrate --database <url>`: the Postgres deploy step [POD-6981]. It is
  // answered here, before the launcher, because it boots nothing, claims no instance
  // state and needs no running server: it migrates the named database and exits.
  const argv = process.argv.slice(2)
  if (argv[0] === 'server' && argv[1] === 'migrate') {
    const { pgMigrateCommand } = await import('../apps/server/src/migrations/pg/index')
    process.exitCode = await pgMigrateCommand(argv.slice(2))
    return
  }
  await main()
}

if (import.meta.main) {
  try {
    await runEntry()
  } catch (error) {
    // Boot rejection is fatal even after the runtime installs its surviving
    // unhandled-rejection handler. Supervisors must see a failed launch.
    console.error(error)
    process.exit(1)
  }
}
