/**
 * ONE SERVER PROCESS OF THE MANY-WORKSPACE HARNESS (POD-8183; design POD-8084, task 8a).
 *
 * The composition root a hosted deployment has, and nothing more: `startServerProcess` with
 * `mode: 'hosted'`, the roles from `PODIUM_SERVER_ROLES`, every other setting from the
 * environment the harness gives it (the database, the operator token, the private path of
 * POD-8030, the router's address). One test-only option and no test seam:
 * `identityWithoutSeamForTests` (POD-8454), since OSS has no hosted identity core to hand each
 * workspace, so its processes run under `NODE_ENV=test`. The harness controls the process only
 * through its operator route and `/version`, and reads its log (NDJSON on stdout). With `MANY_WORKSPACES_SELF_HOSTED=1` it is an ordinary self-hosted server instead
 * (SQLite, no role named), as `podium server` starts one.
 *
 * It tells its parent its port over IPC once it serves, and stops on SIGTERM.
 *
 * ONE FAULT, AND ONLY WHERE A SCENARIO ASKS FOR IT (POD-8096, scenario k). With
 * `MANY_WORKSPACES_FAULTS=1` the process accepts one IPC message from the harness,
 * `{ type: 'fault-commit', workspaceId }`: the next committed transaction of that workspace in
 * this process gets a first commit application that throws, as a broken one would. The rest is
 * the server's own path: the workspace is marked unhealthy and drained (`StoreUnhealthyError`,
 * `onWorkspaceUnhealthy`). Without the setting nothing is wrapped. The same setting lets the
 * harness drop the wake-up signals the process receives (POD-8487) or send none at all (POD-8488),
 * both in process-hooks.ts.
 *
 * THE POOLS SCENARIOS (POD-8487) add three settings, each off unless named: the harness's job
 * kinds (`MANY_WORKSPACES_LEDGER_JOBS=1`, ledger-jobs.ts), the identity seams of a hosted root
 * (`MANY_WORKSPACES_IDENTITY_SEAMS=1`) and the counts of access work
 * (`MANY_WORKSPACES_ACCESS_FIGURES=1`), all in process-hooks.ts.
 */
import { addSink } from '@podium/logger'
import { createStdoutSink } from '@podium/logger/node'
import { type LiveCensus, liveCensus } from '../../live/live-census'
import { startServerProcess } from '../../server-process'
import {
  collectPgStatementFigures,
  type PgStatementFigures,
  pgStatementFigures,
} from '../../store/executor/pg-statement-figures'
import { type PostCommitRegistry, PostCommitRunner } from '../../store/executor/post-commit'
import { type HeapClasses, heapClasses } from '../heap-classes'
import { defineLedgerJobKinds, LEDGER_JOBS_ENV } from './ledger-jobs'
import {
  ACCESS_FIGURES_ENV,
  acceptWakeUpDrops,
  acceptWakeUpSendDrops,
  countAccessWork,
  IDENTITY_SEAMS_ENV,
  identitySeams,
} from './process-hooks'

/** Set to `1`: an ordinary self-hosted server, not a hosted process. */
export const SELF_HOSTED_ENV = 'MANY_WORKSPACES_SELF_HOSTED'
/** How long a workspace with no hold stays loaded, in ms; unset: the server's default. */
export const IDLE_DROP_MS_ENV = 'MANY_WORKSPACES_IDLE_DROP_MS'
/**
 * Set to `1` with {@link SELF_HOSTED_ENV}: the start-time probe of POD-8101's report (its
 * acceptance 7), `startServer({ port: 0, backgroundWorker: 'off', syncChild: 'off' })` to its
 * answer on a migrated SQLite state folder. The harness stops it once it has reported.
 */
export const START_PROBE_ENV = 'MANY_WORKSPACES_START_PROBE'

/** Set to `1`: the process accepts the harness's fault messages (see the file comment). */
export const FAULTS_ENV = 'MANY_WORKSPACES_FAULTS'

/** The harness's fault message: the next commit applications of `workspaceId` throw. */
export interface FaultCommitMessage {
  readonly type: 'fault-commit'
  readonly workspaceId: string
}

/**
 * Wrap the post-commit drain once, so a `fault-commit` message can make one commit application
 * throw: the next committed transaction of that workspace in this process gets a first commit
 * application that throws (every committed write passes the drain, also one with no step of its
 * own).
 */
function acceptFaults(): void {
  const runner = PostCommitRunner.prototype as unknown as {
    drain(this: unknown, registry: PostCommitRegistry): Promise<void>
  }
  const original = runner.drain
  let armed: string | undefined
  runner.drain = function (this: unknown, registry: PostCommitRegistry) {
    const context = registry.context as { kind?: string; workspaceId?: string } | undefined
    if (armed !== undefined && context?.kind === 'workspace' && context.workspaceId === armed) {
      armed = undefined
      registry.applyCommit(() => {
        throw new Error('harness fault: a commit application made to throw (POD-8096 scenario k)')
      }, 'harness fault')
      // Ahead of the transaction's own applications, as the first one failing would be.
      registry.commitApplications.unshift(registry.commitApplications.pop() as never)
    }
    return original.call(this, registry)
  }
  process.on('message', (message: FaultCommitMessage) => {
    if (message?.type !== 'fault-commit') return
    armed = message.workspaceId
    process.send?.({ type: 'fault-armed', workspaceId: armed })
  })
}

/**
 * Set to `1`: the process counts the statements its Postgres connections prepared and times
 * their pipelines (POD-8545, pg-statement-figures.ts), and answers the harness's
 * `{ type: 'statement-figures' }` with them and its resident memory.
 */
export const STATEMENT_FIGURES_ENV = 'MANY_WORKSPACES_STATEMENT_FIGURES'

/** The answer to `{ type: 'statement-figures' }`. */
export interface StatementFiguresAnswer {
  readonly type: 'statement-figures'
  readonly figures: PgStatementFigures
  readonly rssBytes: number
}

function answerStatementFigures(): void {
  collectPgStatementFigures()
  process.on('message', (message: { type?: string }) => {
    if (message?.type !== 'statement-figures') return
    process.send?.({
      type: 'statement-figures',
      figures: pgStatementFigures(),
      rssBytes: process.memoryUsage().rss,
    } satisfies StatementFiguresAnswer)
  })
}

/**
 * Set to `1`: the process answers the harness's `{ type: 'heap-classes', names }` with the
 * instances of those constructor names in its heap after a full collection (POD-8169, design B:
 * an api process holds no `Session`, `SessionRegistry`, `DaemonMux` or `ClientMux`). Names and
 * counts only: no memory figure.
 */
export const HEAP_CLASSES_ENV = 'MANY_WORKSPACES_HEAP_CLASSES'

/** The answer to `{ type: 'heap-classes' }`. */
export interface HeapClassesAnswer extends HeapClasses {
  readonly type: 'heap-classes'
  readonly liveCensus: LiveCensus
  readonly loadedLiveCompositions: number
}

function answerHeapClasses(countLiveCompositions: () => number): void {
  process.on('message', (message: { type?: string; names?: readonly string[] }) => {
    if (message?.type !== 'heap-classes') return
    process.send?.({
      type: 'heap-classes',
      ...heapClasses(message.names ?? []),
      liveCensus: liveCensus(),
      loadedLiveCompositions: countLiveCompositions(),
    } satisfies HeapClassesAnswer)
  })
}

/**
 * Set to `1` (POD-8501): the process runs with one harness plugin whose `onWorkspacePurged`
 * tells the parent each call (`{ type: 'workspace-purged', workspaceId, at }`), as the
 * platform's purge hook would be called (POD-8495). It does nothing else.
 */
export const PURGE_HOOK_ENV = 'MANY_WORKSPACES_PURGE_HOOK'

/** The message the harness plugin sends for each `onWorkspacePurged` call. */
export interface WorkspacePurgedMessage {
  readonly type: 'workspace-purged'
  readonly workspaceId: string
  readonly at: number
}

const purgeHookPlugin = {
  name: 'harness',
  register: () => undefined,
  onWorkspacePurged: async (workspaceId: string) => {
    process.send?.({
      type: 'workspace-purged',
      workspaceId,
      at: Date.now(),
    } satisfies WorkspacePurgedMessage)
  },
}

/** What the process tells its parent once it serves. */
export interface ServerRootReady {
  readonly type: 'ready'
  readonly port: number
  /** From the call of `startServerProcess` to its answer, in ms (the module load excluded). */
  readonly startMs: number
}

if (import.meta.main) {
  addSink(createStdoutSink({ minLevel: 'info' }))
  if (process.env[FAULTS_ENV] === '1') acceptFaults()
  if (process.env[STATEMENT_FIGURES_ENV] === '1') answerStatementFigures()
  if (process.env[LEDGER_JOBS_ENV] === '1') defineLedgerJobKinds()
  if (process.env[ACCESS_FIGURES_ENV] === '1') countAccessWork()
  const seams =
    process.env[IDENTITY_SEAMS_ENV] === '1' && process.env.PODIUM_DATABASE_URL
      ? identitySeams(process.env.PODIUM_DATABASE_URL)
      : undefined
  const selfHosted = process.env[SELF_HOSTED_ENV] === '1'
  const probe = selfHosted && process.env[START_PROBE_ENV] === '1'
  const idleDropMs = Number(process.env[IDLE_DROP_MS_ENV])
  const before = performance.now()
  const handle = await startServerProcess({
    port: 0,
    ...(selfHosted
      ? {}
      : {
          mode: 'hosted' as const,
          identityWithoutSeamForTests: true as const,
          trustedProxyHops: 1,
        }),
    ...(probe ? { backgroundWorker: 'off' as const, syncChild: 'off' as const } : {}),
    ...(Number.isFinite(idleDropMs) && idleDropMs >= 0 ? { idleDropMs } : {}),
    ...(seams ? { workspaces: seams } : {}),
    ...(process.env[PURGE_HOOK_ENV] === '1' ? { plugins: [purgeHookPlugin] } : {}),
  })
  if (process.env[HEAP_CLASSES_ENV] === '1')
    answerHeapClasses(() => ('hosts' in handle ? (handle.hosts.live?.counts().loaded ?? 0) : 0))
  if (process.env[FAULTS_ENV] === '1') {
    acceptWakeUpDrops(handle.database.wakeUps)
    acceptWakeUpSendDrops(handle.database.wakeUps)
  }
  const startMs = performance.now() - before
  const stop = () => {
    void handle.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error)
        process.exit(1)
      },
    )
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  process.send?.({ type: 'ready', port: handle.port, startMs } satisfies ServerRootReady)
}
