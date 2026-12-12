import type { BlobStorage, PortableStateWriteFence } from '@podium/blob-store'
import { createServerFileStorage } from './file-storage'
import { bindFileJobStorage } from './modules/files/job-storage'
import { PortableStateFence } from './modules/server-transfer/portable-fence'
/**
 * THE BACKGROUND WORKER PROCESS (POD-7291; POD-6954 design 4.7).
 *
 * A server process that runs background jobs and nothing else: the store, the ledger composition
 * of each workspace whose job it runs (`ledger-composition.ts`, POD-7755: records, visibility,
 * the Ledger and its write contexts, the store's write hooks and the command-ended settlers),
 * the job runner on lane `worker`, and the lifecycle line to the server that started it. No
 * listener, no socket to a client app or a daemon, no subscriber or feed state, no request
 * handling: everything a job changes reaches others through the database (the log tail, machine
 * commands, job wake-ups). So a job and every handler it runs write records here exactly as in a
 * serving process: a Stop whose command the sweep expires ends its record here, in the sweep's
 * transaction.
 *
 * ONE CALL OUT (POD-8030; design POD-8009 section 6): the worker never hands a job to another
 * process, but may reach a machine through the link holder. A job's `ctx.machineQueries` holds
 * no link, so every question goes over the pipe to the server process that holds the machine's
 * link (`modules/machine-queries/`); the job's reading, logic and writing stay here.
 *
 * HOW IT STARTS. A self-hosted server with no role list starts ONE of these as its child
 * ({@link backgroundWorkerCommand}, supervised by `ChildSupervisor`). The child is the same
 * program as its parent: the compiled `podium` binary in an installation and in the desktop
 * app (whose sidecar is that binary), or `bun` with the CLI's source entry in a checkout. Both
 * entries (`scripts/cli.ts`, `scripts/cli-compiled.ts`) answer {@link BACKGROUND_WORKER_ENV}
 * before the CLI runs, so the child claims no instance state and starts no daemon. On a SQLite
 * file it opens the store as a second writer (POD-7704).
 *
 * EVERY WORKSPACE. It runs the jobs of every workspace of the database, each on that workspace's
 * store, and opens the database as its parent does: on a SQLite file the self-hosted workspace
 * boots (one workspace per file), on Postgres none (POD-8092). Lane `identity` runs here too when
 * the root hands the identity seams: each run opens the seam of its job's workspace and keeps
 * nothing (`workspaces.identity`).
 *
 * HOW IT STOPS. `stop` on the lifecycle line: the runner stops taking jobs, gives a running job
 * its bound to finish, hands back what is still running, and the store closes. The line
 * closing (the parent died, or was killed) ends the process AT ONCE, with no further write: a
 * job it held is taken over by another worker when its hold runs out.
 */

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createLogger } from '@podium/logger'
import { asMachineId, type WorkspaceId } from '@podium/model'
import type { ChildCommand } from '@podium/runtime/child-supervisor'
import { connectLifecycleChannel, withoutLifecycleChannel } from '@podium/runtime/lifecycle-channel'
import { unsupervisedEnv } from '@podium/runtime/supervisor'
import { captureServerBuildVersion } from './build-version'
import type { HostMachine } from './host-machine'
import type { IdentityFollowing, IdentityLane } from './identity/identity-changes'
import type { IdentitySeam } from './identity/server-identity'
import { recordWritingStores } from './ledger-composition'
import { effectPublication } from './modules/effects/published-input'
import {
  heldJobStores,
  JobRunner,
  type JobRunnerOptions,
  type JobRunResult,
} from './modules/jobs/runner'
import { loadServerJobKinds } from './modules/jobs/server-kinds'
import { createJobMachineQueries } from './modules/machine-queries/job-queries'
import { linkHolderPipeFor } from './modules/machine-queries/pipe'
import { machineQueriesWithoutLinks } from './modules/machine-queries/without-links'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { type ServerMode, serverCapabilities } from './server-mode'
import {
  STORE_SECOND_WRITER_ENV,
  StoreDatabase,
  storeIsSecondWriter,
  storeWakeUpOptions,
} from './store'
import { storeEngineFor } from './store-database'

const log = createLogger('server:background-worker')

/** Set to `1` in the child's environment: the entry runs the background worker. */
export const BACKGROUND_WORKER_ENV = 'PODIUM_BACKGROUND_WORKER'
/** The parent's deployment mode, carried to its supervised worker. */
export const BACKGROUND_WORKER_MODE_ENV = 'PODIUM_BACKGROUND_WORKER_MODE'
/** The parent's host machine id, so the child never mints one. */
export const BACKGROUND_WORKER_HOST_MACHINE_ENV = 'PODIUM_BACKGROUND_WORKER_HOST_MACHINE'
/**
 * The effect kinds the server serves, as JSON: an effect record publishes its input by them
 * (`modules/effects/published-input.ts`), so the records the child writes are the server's.
 */
export const BACKGROUND_WORKER_EFFECT_KINDS_ENV = 'PODIUM_BACKGROUND_WORKER_EFFECT_KINDS'
/** The child's heartbeat, in ms (tests shorten it to make a stall quick to see). */
export const BACKGROUND_WORKER_HEARTBEAT_ENV = 'PODIUM_BACKGROUND_WORKER_HEARTBEAT_MS'

/** How long a stopping worker gives a running job before it hands the job back. */
export const BACKGROUND_WORKER_STOP_BOUND_MS = 5_000

export interface BackgroundWorkerOptions {
  /** Hosted workers require the deployment's shared vault key. Default: self-hosted. */
  readonly mode?: ServerMode
  /** The store's location: a SQLite file path or a Postgres URL. */
  readonly location: string
  readonly hostMachine: HostMachine
  /** SQLite: open as a second writer of the file the server serves. */
  readonly secondWriter: boolean
  /** The effect kinds the server serves (its executor registry's). */
  readonly effectKinds: readonly string[]
  readonly fileStorage?: {
    storage: BlobStorage
    fence: PortableStateWriteFence
    auditTranscripts?: boolean
  }
  readonly runner?: Omit<JobRunnerOptions, 'database' | 'lane' | 'workspaceStore'>
  /**
   * The identity seams of the database's workspaces (POD-8092): with it this worker runs lane
   * `identity` for every workspace, each run on the seam of its job's workspace, opened for that
   * run and not kept.
   */
  readonly workspaces?: BackgroundWorkerWorkspaces
  /**
   * A root's identity seam for the self-hosted workspace, the one it hands `startServer`
   * (POD-7947). With it this worker follows the separate identity database's changes of that
   * workspace, and runs lane `identity` unless {@link workspaces} is given; start the server with
   * `backgroundWorker: { command, identity: 'in-worker' }` so it runs neither.
   */
  readonly identity?: IdentitySeam
}

/** What a root hands its background worker of the database's workspaces (POD-8092). */
export interface BackgroundWorkerWorkspaces {
  /** The identity seam of workspace `workspaceId`, asked at each run of its lane `identity`. */
  identity(workspaceId: WorkspaceId): IdentitySeam
}

export interface BackgroundWorker {
  readonly database: StoreDatabase
  readonly runner: JobRunner
  /** Lane `identity` over every workspace, when the worker was given `workspaces` (POD-8092). */
  readonly identityRunner?: JobRunner
  /** The listen (and lane `identity`) of the one seam the worker was given (POD-7947). */
  readonly identity?: IdentityFollowing
  /** Stop taking jobs, let running ones settle within `boundMs`, close the store. */
  close(boundMs?: number): Promise<void>
}

/** Open the store and start the runner on lane `worker`, writing through ledger compositions. */
export async function startBackgroundWorker(
  options: BackgroundWorkerOptions,
): Promise<BackgroundWorker> {
  await loadServerJobKinds()
  // AS ITS PARENT OPENS IT (POD-8092): a SQLite file holds the self-hosted workspace, whose
  // settings decide the search index; a Postgres database boots none.
  const bootWorkspace =
    storeEngineFor(options.location) === 'pg' ? undefined : SELF_HOSTED_WORKSPACE_ID
  const database = await StoreDatabase.open(options.location, options.hostMachine, {
    createVaultKey: options.mode !== 'hosted',
    ...(bootWorkspace === undefined ? {} : { bootWorkspace }),
    // Migrating is the serving process's boot (SQLite) or the deploy step (Postgres).
    migrateAtBoot: false,
    wakeUp: storeWakeUpOptions(),
    ...(options.secondWriter ? { secondWriter: true } : {}),
  })
  if (options.fileStorage) {
    bindFileJobStorage(
      database,
      options.fileStorage.storage,
      options.fileStorage.fence,
      options.fileStorage.auditTranscripts,
    )
  } else {
    // Same inherited configuration and state root as the serving process, for disk AND S3.
    const { loadConfig, resolveFileStorage, resolveTranscriptLake } = await import(
      '@podium/runtime/config'
    )
    const { stateDir } = await import('@podium/runtime/local-machine')
    const config = loadConfig()
    const fence = new PortableStateFence()
    const files = createServerFileStorage(resolveFileStorage(config, process.env), {
      stateDir: stateDir(),
      fence,
    })
    bindFileJobStorage(
      database,
      files.storage,
      fence,
      async (store) =>
        resolveTranscriptLake(
          (await store.settings.getSettings()).transcripts.mirror,
          config,
          process.env,
        ) === 'on',
    )
  }
  await database.localWakeUps?.start()
  // Each workspace's store is composed on its first job and released once its jobs are done
  // (POD-8296): the child writes records as the server does, and holds nothing for a workspace
  // it runs no job of now.
  const stores = recordWritingStores(database, {
    effectExecutors: effectPublication(options.effectKinds),
    now: Date.now,
  })
  const workspaceStore = heldJobStores(stores)
  // The pipe to the link holders, as a caller only: this process holds no daemon link. The
  // local adapter in the server's state folder, or the deployment's network one.
  const { stateDir } = await import('@podium/runtime/local-machine')
  const holder = randomUUID()
  const pipe = linkHolderPipeFor({ env: process.env, listens: false, stateDir: stateDir(), holder })
  // Kept per workspace by id (process-state.ts): the worker holds no daemon link, so every
  // service relays to the link holder.
  const machineQueries = createJobMachineQueries({
    withoutLinks: (store) => machineQueriesWithoutLinks(store, { holder, pipe }),
  })
  // Built on a workspace's store: it goes with that store.
  stores.onDropped((id) => machineQueries.forget(id))
  const runner = new JobRunner({
    ...options.runner,
    database,
    lane: 'worker',
    workspaceStore,
    machineQueries: (workspaceId, store) => machineQueries.of(workspaceId, store),
  })
  runner.start()
  let identity: IdentityFollowing | undefined
  let identityRunner: JobRunner | undefined
  let identityLane: IdentityLane | undefined
  let releaseIdentity: () => void = () => undefined
  try {
    if (options.workspaces) {
      // LANE `identity` OVER EVERY WORKSPACE (POD-8092): a run opens the seam of its job's
      // workspace on that workspace's store, and nothing keeps it.
      const { identityJobRunner } = await import('./identity/identity-changes')
      const { identitySeamDeps } = await import('./identity/server-identity')
      const seams = options.workspaces
      const ran = new Set<(result: JobRunResult) => void>()
      const scanned = new Set<() => void>()
      identityRunner = identityJobRunner({
        database,
        workspaceStore,
        identityOf: async (workspaceId, store) => {
          const identity = await seams.identity(workspaceId)(identitySeamDeps(store))
          return { identity, release: () => identity.release() }
        },
        onRun: (result) => {
          for (const listener of ran) listener(result)
        },
        afterScan: () => {
          for (const listener of scanned) listener()
        },
      })
      identityLane = {
        runner: identityRunner,
        onRun: (listener) => void ran.add(listener),
        afterScan: (listener) => void scanned.add(listener),
      }
      identityRunner.start()
    }
    // LEGACY(remove-after: 2027-03): the one-workspace worker root option of today's hosted root; POD-8095 removes it
    if (options.identity) {
      const { openServerIdentity } = await import('./identity/server-identity')
      const { startIdentityFollowing } = await import('./identity/identity-changes')
      // Held for as long as the following runs: until the worker closes.
      const store = (await stores.acquire(SELF_HOSTED_WORKSPACE_ID, 'permanent')).workspace.store
      // Opening catches the member rows up before the lane takes over (section 11). The seam
      // names its own workspace, as it does for the server it was handed to.
      const opened = await openServerIdentity(store, { seam: options.identity })
      releaseIdentity = () => opened.workspace.release()
      identity = await startIdentityFollowing({
        database,
        identity: opened.workspace,
        store,
        placement: 'worker',
        // With the seams of every workspace, their runner runs this workspace's jobs too.
        ...(identityLane ? { lane: identityLane } : {}),
      })
    }
  } catch (err) {
    await identityRunner?.close(0)
    await runner.close(0)
    releaseIdentity()
    await stores.close()
    await database.close()
    throw err
  }
  log.info('background worker running', {
    holder: runner.holder,
    ...(identityRunner ? { identityHolder: identityRunner.holder } : {}),
    ...(identity && !identityRunner ? { identityHolder: identity.diagnostics().holder } : {}),
  })
  let closing: Promise<void> | undefined
  return {
    database,
    runner,
    ...(identityRunner ? { identityRunner } : {}),
    ...(identity ? { identity } : {}),
    close: (boundMs = BACKGROUND_WORKER_STOP_BOUND_MS) => {
      closing ??= (async () => {
        await identity?.stop(boundMs)
        await identityRunner?.close(boundMs)
        await runner.close(boundMs)
        releaseIdentity()
        await stores.close()
        await database.close()
      })()
      return closing
    },
  }
}

/**
 * The command that starts the child: this program again, with {@link BACKGROUND_WORKER_ENV}.
 * `process.execPath` is the compiled `podium` binary in an installation (and in the desktop
 * app) and `bun` in a source checkout, where the CLI's source entry follows.
 */
export function backgroundWorkerCommand(input: {
  readonly mode?: ServerMode
  readonly location: string
  readonly hostMachine: HostMachine
  readonly env?: NodeJS.ProcessEnv
  readonly execPath?: string
  readonly compiled?: boolean
}): ChildCommand {
  const compiled = input.compiled ?? import.meta.url.includes('/$bunfs/')
  const args = compiled
    ? ['background-worker']
    : [
        '--conditions=@podium/source',
        fileURLToPath(new URL('../../../scripts/cli.ts', import.meta.url)),
        'background-worker',
      ]
  const env: NodeJS.ProcessEnv = {
    // Not the parent's own lifecycle line or supervisor: the child's line is its own.
    ...withoutLifecycleChannel(unsupervisedEnv({ ...(input.env ?? process.env) })),
    [BACKGROUND_WORKER_ENV]: '1',
    [BACKGROUND_WORKER_MODE_ENV]: input.mode ?? 'self-hosted',
    ...(input.hostMachine ? { [BACKGROUND_WORKER_HOST_MACHINE_ENV]: input.hostMachine.id } : {}),
    ...(storeEngineFor(input.location) === 'pg' ? {} : { [STORE_SECOND_WRITER_ENV]: '1' }),
  }
  return { file: input.execPath ?? process.execPath, args, env }
}

/**
 * `command` with the effect kinds the server serves, read when the child starts: the server's
 * executor registry is complete by then, and a restart carries what it holds then.
 */
export function withServedEffectKinds(
  command: ChildCommand,
  effectKinds: readonly string[],
): ChildCommand {
  return {
    ...command,
    env: { ...command.env, [BACKGROUND_WORKER_EFFECT_KINDS_ENV]: JSON.stringify(effectKinds) },
  }
}

/**
 * The child's entry. Returns false when {@link BACKGROUND_WORKER_ENV} is not set, so the CLI
 * goes on; otherwise runs the worker until its parent stops it or goes away.
 *
 * A root's entry passes the identity seams of the database's workspaces (`workspaces`), so this
 * worker runs lane `identity` for each (POD-8092); a hosted root of today passes the one seam it
 * hands its server (`identity`, with `startServer({ identity, backgroundWorker: { identity:
 * 'in-worker' } })`), so this worker follows the separate identity database (POD-7954).
 */
export async function runBackgroundWorkerChildIfRequested(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly mode?: ServerMode
    readonly workspaces?: BackgroundWorkerWorkspaces
    readonly identity?: IdentitySeam
  } = {},
): Promise<boolean> {
  if (env[BACKGROUND_WORKER_ENV] !== '1') return false
  const mode = serverCapabilities({
    mode: options.mode ?? (env[BACKGROUND_WORKER_MODE_ENV] as ServerMode | undefined),
  }).mode
  const { loadConfig } = await import('@podium/runtime/config')
  const { storeLocation } = await import('./store')
  const location = storeLocation(env, loadConfig())
  const machine = env[BACKGROUND_WORKER_HOST_MACHINE_ENV]
  const heartbeat = Number(env[BACKGROUND_WORKER_HEARTBEAT_ENV])
  const lifecycle = connectLifecycleChannel({
    role: 'server',
    version: captureServerBuildVersion(),
    ...(Number.isFinite(heartbeat) && heartbeat > 0 ? { heartbeatMs: heartbeat } : {}),
  })
  // Without a line (started by hand, or by a process manager) it runs until SIGTERM.
  // Ending AT ONCE on a lost parent: no job is handed back and nothing else is written.
  lifecycle?.onSupervisorGone(() => {
    log.warn('the server that started this background worker is gone; exiting')
    process.exit(0)
  })
  // A stop may come while the worker is still starting (the server stops early): it holds no
  // job yet, so it ends at once. Afterwards a stop hands the running jobs back first.
  let worker: BackgroundWorker | undefined
  let stopping = false
  const stop = (reason: string) => {
    if (stopping) return
    stopping = true
    log.info('background worker stopping', { reason })
    if (!worker) process.exit(0)
    void worker.close().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error('background worker did not close cleanly', { err: error })
        process.exit(1)
      },
    )
  }
  lifecycle?.onStop(stop)
  process.once('SIGTERM', () => stop('SIGTERM'))
  process.once('SIGINT', () => stop('SIGINT'))
  worker = await startBackgroundWorker({
    mode,
    location,
    hostMachine: machine ? { id: asMachineId(machine) } : null,
    secondWriter: storeIsSecondWriter(location, env),
    effectKinds: effectKindsOf(env),
    ...(options.workspaces ? { workspaces: options.workspaces } : {}),
    // LEGACY(remove-after: 2027-03): the one-workspace worker root option of today's hosted root; POD-8095 removes it
    ...(options.identity ? { identity: options.identity } : {}),
  })
  if (stopping) {
    await worker.close()
    process.exit(0)
  }
  lifecycle?.ready()
  return true
}

/** The served effect kinds the parent named; none when it named none. */
function effectKindsOf(env: NodeJS.ProcessEnv): readonly string[] {
  const named = env[BACKGROUND_WORKER_EFFECT_KINDS_ENV]
  if (named === undefined || named === '') {
    log.warn('the server named no effect kinds: effect records written here publish no input')
    return []
  }
  const kinds: unknown = JSON.parse(named)
  if (!Array.isArray(kinds) || !kinds.every((kind) => typeof kind === 'string')) {
    throw new Error(`${BACKGROUND_WORKER_EFFECT_KINDS_ENV} is not a list of kinds`)
  }
  return kinds
}
