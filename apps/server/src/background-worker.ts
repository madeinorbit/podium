import type { BlobStorage, PortableStateWriteFence } from '@podium/blob-store'
import { createServerFileStorage } from './file-storage'
import { bindFileJobStorage } from './modules/files/job-storage'
import { assertFileDelayCoversSignedUrls } from './modules/files/signed-url-lifetime'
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
 * its grace to finish (`PODIUM_WORKER_STOP_GRACE_MS`, 0 here by default), hands back what is still
 * running in one statement, and the store closes. The line
 * closing (the parent died, or was killed) ends the process AT ONCE, with no further write: a
 * job it held is taken over by another worker when its hold runs out.
 */

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createLogger } from '@podium/logger'
import { asMachineId, type WorkspaceId } from '@podium/model'
import type { ChildCommand } from '@podium/runtime/child-supervisor'
import { connectLifecycleChannel, withoutLifecycleChannel } from '@podium/runtime/lifecycle-channel'
import { configureProcessLogging } from '@podium/runtime/logging'
import { unsupervisedEnv } from '@podium/runtime/supervisor'
import { captureServerBuildVersion } from './build-version'
import type { HostMachine } from './host-machine'
import type { IdentitySeam } from './identity/server-identity'
import { recordWritingStores } from './ledger-composition'
import { bindAssistantConnectionEnded } from './modules/assistant-connections/ended-job'
import { bindAssistantAlerts } from './modules/assistant-connections/notify-parts'
import { effectPublication } from './modules/effects/published-input'
import {
  ABORTED_RUN_SETTLE_MS,
  heldJobStores,
  JobRunner,
  type JobRunnerOptions,
} from './modules/jobs/runner'
import { loadServerJobKinds } from './modules/jobs/server-kinds'
import { LogIngestService } from './modules/logs/service'
import { createJobMachineQueries } from './modules/machine-queries/job-queries'
import { linkHolderPipeFor } from './modules/machine-queries/pipe'
import { machineQueriesWithoutLinks } from './modules/machine-queries/without-links'
import { bindWorkspaceImportOf } from './modules/workspace-import/job'
import { bindWorkspacePurge } from './modules/workspace-purge/purge-job'
import { loadPluginJobKinds } from './plugin-job-kinds'
import type { PodiumPlugin } from './plugins'
import { ProcessRuntimeHealth } from './runtime-health'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { pluginServerErrorHook, type ReportServerError, serverErrors } from './server-errors'
import { type ServerMode, serverCapabilities } from './server-mode'
import { workerStopGraceMs } from './stop-grace'
import {
  STORE_SECOND_WRITER_ENV,
  StoreDatabase,
  storeIsSecondWriter,
  storeWakeUpOptions,
} from './store'
import { setProcessQueryRole } from './store/executor/query-tags'
import { storeEngineFor } from './store-database'
import { composeWorkerServices, createWorkerServices } from './worker-services'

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

/**
 * How long a stopping background worker child gives its running jobs before it hands them back
 * (POD-8483): `PODIUM_WORKER_STOP_GRACE_MS`, 0 by default. The child belongs to a self-hosted
 * server, whose update kills the old server three seconds after its SIGTERM.
 */
export function backgroundWorkerStopGraceMs(env: Record<string, string | undefined> = process.env) {
  return workerStopGraceMs(false, env)
}

/**
 * How long the server waits for its stopping child before it kills it: the grace, the aborted
 * runs' unwinding before and after their hand-back, and three seconds to close the store.
 */
export function backgroundWorkerStopBoundMs(env: Record<string, string | undefined> = process.env) {
  return backgroundWorkerStopGraceMs(env) + 2 * ABORTED_RUN_SETTLE_MS + 3_000
}

export interface BackgroundWorkerOptions {
  /** The hosted root's plugins: declare their kinds before this worker can claim a job. */
  readonly plugins?: readonly PodiumPlugin[]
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
  /** Stop taking jobs, give running ones `graceMs` to finish, hand back the rest, close the store. */
  close(graceMs?: number): Promise<void>
}

/** Open the store and start the runner on lane `worker`, writing through ledger compositions. */
export async function startBackgroundWorker(
  options: BackgroundWorkerOptions,
): Promise<BackgroundWorker> {
  const errors = serverErrors(pluginServerErrorHook(options.plugins), 'worker', options.mode)
  const detach = errors.installProcessHandlers()
  try {
    const handle = await bootBackgroundWorker(options, errors.report)
    const close = handle.close.bind(handle)
    handle.close = async (graceMs) => {
      try {
        await close(graceMs)
      } finally {
        detach()
      }
    }
    return handle
  } catch (error) {
    errors.report('boot-failed', error)
    detach()
    throw error
  }
}

async function bootBackgroundWorker(
  options: BackgroundWorkerOptions,
  reportError: ReportServerError,
): Promise<BackgroundWorker> {
  const { loadConfig } = await import('@podium/runtime/config')
  const config = loadConfig()
  // A deleted workspace's files must outlive every signed URL issued for them (POD-8495).
  assertFileDelayCoversSignedUrls(process.env)
  await loadServerJobKinds(config)
  const kinds = loadPluginJobKinds(options.plugins, options.runner?.kinds)
  // AS ITS PARENT OPENS IT (POD-8092): a SQLite file holds the self-hosted workspace, whose
  // settings decide the search index; a Postgres database boots none.
  const bootWorkspace =
    storeEngineFor(options.location) === 'pg' ? undefined : SELF_HOSTED_WORKSPACE_ID
  const database = await StoreDatabase.open(options.location, options.hostMachine, {
    capabilities: serverCapabilities({ mode: options.mode }),
    createVaultKey: options.mode !== 'hosted',
    ...(bootWorkspace === undefined ? {} : { bootWorkspace }),
    // Migrating is the serving process's boot (SQLite) or the deploy step (Postgres).
    migrateAtBoot: false,
    wakeUp: storeWakeUpOptions(),
    ...(options.secondWriter ? { secondWriter: true } : {}),
  })
  // The workspaces' files, for the file jobs and for a job's api services (POD-8471).
  let blobStorage: BlobStorage
  if (options.fileStorage) {
    blobStorage = options.fileStorage.storage
    bindFileJobStorage(
      database,
      options.fileStorage.storage,
      options.fileStorage.fence,
      options.fileStorage.auditTranscripts,
    )
  } else {
    // Same inherited configuration and state root as the serving process, for disk AND S3.
    const { resolveFileStorage, resolveTranscriptLake } = await import('@podium/runtime/config')
    const { stateDir } = await import('@podium/runtime/local-machine')
    const fence = new PortableStateFence()
    const files = createServerFileStorage(resolveFileStorage(config, process.env), {
      stateDir: stateDir(),
      fence,
    })
    blobStorage = files.storage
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
  // The purge's platform hook (POD-8495): the hosted root's plugins, none when self-hosted.
  bindWorkspacePurge(database, { plugins: options.plugins ?? [] })
  // An ended assistant connection's platform hook (POD-9275): none when self-hosted.
  bindAssistantConnectionEnded(database, { plugins: options.plugins ?? [] })
  bindAssistantAlerts(database, options.plugins)
  // A hosted import's job (POD-9040): only when a plugin answers for import grants.
  bindWorkspaceImportOf(database, options.plugins, blobStorage)
  await database.localWakeUps?.start()
  // Each workspace's store is composed on its first job and released once its jobs are done
  // (POD-8296): the child writes records as the server does, and holds nothing for a workspace
  // it runs no job of now.
  const stores = recordWritingStores(database, {
    effectExecutors: effectPublication(options.effectKinds),
    now: Date.now,
  })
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
  // A job's api services (POD-8471): built on the workspace's job store at the first ask, as a
  // data composition builds them, and kept by workspace id (process-state.ts). Its machine
  // queries relay through the same pipe.
  let logIngest: LogIngestService | undefined
  const services = createWorkerServices(
    composeWorkerServices({
      files: blobStorage,
      ...(options.workspaces ? { workspaces: options.workspaces } : {}),
      capabilities: serverCapabilities({ mode: options.mode }),
      machineQueryPipe: { holder, pipe },
      logIngest: () => {
        logIngest ??= new LogIngestService()
        return logIngest
      },
      ...(options.plugins ? { plugins: options.plugins } : {}),
    }),
  )
  const workspaceStore = heldJobStores(
    stores,
    async (workspace) => await services.of(workspace.id, workspace.store),
  )
  // Built on a workspace's store: they go with that store.
  stores.onDropped((id) => {
    machineQueries.forget(id)
    services.forget(id)
  })
  const runtimeHealth = new ProcessRuntimeHealth({
    jobLag: async () =>
      (await Promise.all([runner.lag(), ...(identityRunner ? [identityRunner.lag()] : [])])).flat(),
    commandAge: async () => await database.runtimeCommandAge(stores.loadedIds()),
    live: () => ({ liveWorkspaces: 0, sessionsInMemory: 0 }),
  })
  let identityRunner: JobRunner | undefined
  const runner = new JobRunner({
    ...options.runner,
    afterScan: async () => {
      await options.runner?.afterScan?.()
      // Reuse the ordinary worker's cadence to heal a lost identity job hint (POD-8628).
      await identityRunner?.wakeIfDue()
    },
    onSummary: () => {
      options.runner?.onSummary?.()
      void runtimeHealth.summary()
    },
    kinds,
    database,
    lane: 'worker',
    reportError,
    workspaceStore,
    machineQueries: (workspaceId, store) => machineQueries.of(workspaceId, store),
  })
  runner.start()
  try {
    if (options.workspaces) {
      // LANE `identity` OVER EVERY WORKSPACE (POD-8092): a run opens the seam of its job's
      // workspace on that workspace's store, and nothing keeps it.
      const { identityJobRunner } = await import('./identity/identity-changes')
      const { identitySeamDeps } = await import('./identity/server-identity')
      const seams = options.workspaces
      identityRunner = identityJobRunner({
        reportError,
        onSummary: () => {
          void runtimeHealth.summary()
        },
        database,
        workspaceStore,
        identityOf: async (workspaceId, store) => {
          const identity = await seams.identity(workspaceId)(identitySeamDeps(store))
          return { identity, release: () => identity.release() }
        },
      })
      identityRunner.start()
    }
  } catch (err) {
    runtimeHealth.close()
    await identityRunner?.close(0)
    await runner.close(0)
    await services.close()
    await logIngest?.close()
    await stores.close()
    await database.close()
    throw err
  }
  log.info('background worker running', {
    holder: runner.holder,
    ...(identityRunner ? { identityHolder: identityRunner.holder } : {}),
  })
  let closing: Promise<void> | undefined
  return {
    database,
    runner,
    ...(identityRunner ? { identityRunner } : {}),
    close: (graceMs = backgroundWorkerStopGraceMs()) => {
      closing ??= (async () => {
        // Both lanes stop together: each run of either gets the same grace.
        await Promise.all([identityRunner?.close(graceMs), runner.close(graceMs)])
        runtimeHealth.close()
        await services.close()
        await logIngest?.close()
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
 * A hosted root's entry passes the identity seams of the database's workspaces (`workspaces`),
 * so this worker runs lane `identity` for each (POD-8092).
 */
export async function runBackgroundWorkerChildIfRequested(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly mode?: ServerMode
    readonly workspaces?: BackgroundWorkerWorkspaces
  } = {},
): Promise<boolean> {
  if (env[BACKGROUND_WORKER_ENV] !== '1') return false
  // This entry bypasses the CLI: install the child's own sink before boot can log.
  configureProcessLogging({ role: 'worker', env })
  // Its statements name the worker role (POD-8545, store/executor/query-tags.ts).
  setProcessQueryRole(['worker'])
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
