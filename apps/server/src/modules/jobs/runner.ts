/**
 * THE JOB RUNNER (POD-7291; POD-6954 design 4.7): finds due jobs, takes them, runs them.
 *
 * TWO BOUNDED READS PER POLL. Every poll interval (with jitter, so runners spread out) and on
 * every job wake-up, the runner reads the next due rows of its lane in one bounded statement
 * (`JobsRepository.due`), plus one per-kind lag aggregate (including full pools). It shuffles
 * the due rows so two runners do not race for the same row first, and claims as many as it has
 * room for, each with one guarded update. A claim another runner won returns nothing; the
 * database lets exactly one win. With nothing due, only those two reads run: no statement
 * names an idle workspace.
 *
 * A RUN gets the job's workspace store, the parsed payload, an abort signal and `commit`: the
 * handler's last write transaction, which also finishes the row. A run that returns without
 * `commit` is finished after it returns. A failure backs off up to the kind's retry limit, then
 * parks or drops the row (a recurring kind goes on at its cadence instead).
 *
 * HOLDS. A claim holds the row for the kind's `holdMs`, by the database's clock. A held kind
 * renews the hold while it runs; when a renewal finds the row taken over, the run's signal fires.
 * Any other kind's signal fires when its hold has run out by this process's count. Either way
 * the run's late finish changes nothing: every finish is guarded by holder and attempt.
 *
 * TWO POOLS (POD-7905). A held kind (a long poll) waits on the network, not on this process, so
 * its runs do not take the `concurrency` slots of ordinary runs: they have their own cap,
 * `heldConcurrency` (default {@link DEFAULT_JOB_HELD_CONCURRENCY}). A scan stops only when both
 * pools are full, claims a row only when its pool has room, and skips the kinds of a full pool
 * in the statement itself, so many due rows it cannot take do not fill its bound. ONE renewal
 * statement per tick renews every held run of this runner (`jobs.renewMany`); a run the
 * statement leaves out lost its hold, and its signal fires. Each run keeps its own deadline.
 *
 * LANES. A background worker process runs lane `worker`, over every workspace of the database: a
 * run opens the job's workspace store, and a kind that asks gets the workspace's api services
 * (`ctx.services`: database writes, machine commands and machine queries; POD-8471), never a
 * live composition. A process with the `machine`
 * role runs ONE runner on lane `machine-link` on its main loop, the kinds flagged
 * `needsMachineLink`, one at a time per workspace (a few workspaces at once, so one workspace's
 * slow run holds up no other workspace's), and
 * the runner measures how long each run blocks the loop against `loopBudgetMs`. Lane `identity`, the kinds flagged `needsIdentity`, runs where the
 * identity seams are (the background worker): a run gets the seam of its job's workspace,
 * opened for that run (`identityOf`), as `ctx.identity` (POD-7947, POD-8092).
 *
 * A SET OF WORKSPACES (POD-8092). A runner given `workspaces` serves exactly the workspaces that
 * function names at each scan: its due scan reads only their rows (one statement for the whole
 * set; none for an empty set), it ignores a job wake-up of any other workspace, and a row whose
 * workspace left the set before its turn (or an install-level row) is handed back, never run.
 * The machine-link runner's set is the workspaces live in its process with a daemon link (or
 * held permanently); a run holds its workspace's live composition (`machineOf`) for as long as
 * it runs and gets that composition's services as `ctx.machine`. A due row of a workspace no
 * machine of which is connected waits: nothing here loads a workspace.
 *
 * DIAGNOSTICS. Per kind: runs, outcomes, failures, lost holds, the longest loop block, and for a
 * reaction the rows its writes saved past the depth limit (`loopBraked`); the kinds
 * this runner does not take; and, on demand, the parked rows. A summary is logged once a minute
 * while anything ran.
 */

import { randomUUID } from 'node:crypto'
import type { WorkspaceIdentity } from '@podium/identity'
import { createLogger, describeError } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import { countLiveConstruction } from '../../live/live-census'
import type { JobLagFigures } from '../../runtime-health'
import type { ReportServerError } from '../../server-errors'
import type { SessionStore, StoreDatabase } from '../../store'
import { workspaceSuspendedIn } from '../../store/executor/errors'
import { runWithQueryRoute } from '../../store/executor/query-tags'
import { GLOBAL_CONTEXT, workspaceContext } from '../../store/executor/transaction-context'
import {
  type ClaimedJob,
  type DueJob,
  holdId,
  INSTALL_JOB_SCOPE,
  type JobFinish,
  type JobHold,
  JobHoldLostError,
  type JobLane,
  type ParkedJobs,
} from '../../store/jobs'
import { recordWorkspaceEntry } from '../../workspace-activity'
import {
  runInWorkspaceLog,
  runOutsideLogContext,
  runWithWorkLog,
} from '../../workspace-log-context'
import type { MachineQueryService } from '../machine-queries/service'
import type { WorkerMail } from '../notify/mail'
import {
  isReactionKind,
  type ReactionScope,
  runInsideReaction,
  runOutsideReaction,
} from '../reactions/depth'
import {
  backoffMs,
  type JobKind,
  type JobKinds,
  type JobMachineParts,
  type JobOutcome,
  jobKinds,
} from './kinds'

const log = createLogger('server:jobs')

/**
 * How long a stopping runner waits for the runs it aborted to unwind before it lets their stores
 * go (POD-8483). A run that heeds its signal ends within a statement.
 */
export const ABORTED_RUN_SETTLE_MS = 250

/** The default poll: as the wake-up hub's, so a lost wake-up costs at most this. */
export const DEFAULT_JOB_POLL_MS = 3_000
/** The environment variable that sets a process's job poll, in ms (tests and operators). */
export const JOB_POLL_MS_ENV = 'PODIUM_JOB_POLL_MS'

/** {@link JOB_POLL_MS_ENV} as a number; `undefined` when unset. Refuses a value that is not one. */
export function jobPollMsFromEnvironment(
  env: Record<string, string | undefined>,
): number | undefined {
  const raw = env[JOB_POLL_MS_ENV]?.trim()
  if (!raw) return undefined
  const ms = Number(raw)
  if (!Number.isSafeInteger(ms) || ms < 50) {
    throw new Error(`${JOB_POLL_MS_ENV} must be a whole number of milliseconds, at least 50`)
  }
  return ms
}
/** Rows one scan reads. */
export const DEFAULT_JOB_SCAN_LIMIT = 32
/** Runs at once. Lane `machine-link` runs at most one of them per workspace. */
export const DEFAULT_JOB_CONCURRENCY = 4
/**
 * Runs of held kinds at once, beside the ordinary ones (POD-7905). A held run is a long poll:
 * a socket and a few objects, and one row of the one renewal statement per tick.
 */
export const DEFAULT_JOB_HELD_CONCURRENCY = 256
/** The environment variable that sets a process's held-run cap (operators and tests). */
export const JOB_HELD_CONCURRENCY_ENV = 'PODIUM_JOB_HELD_CONCURRENCY'

/** {@link JOB_HELD_CONCURRENCY_ENV} as a number; `undefined` when unset. Refuses a bad value. */
export function jobHeldConcurrencyFromEnvironment(
  env: Record<string, string | undefined>,
): number | undefined {
  const raw = env[JOB_HELD_CONCURRENCY_ENV]?.trim()
  if (!raw) return undefined
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${JOB_HELD_CONCURRENCY_ENV} must be a whole number, at least 1`)
  }
  return n
}
/** How long a run on a serving loop may block it (POD-6954 design 4.7). */
export const DEFAULT_LOOP_BUDGET_MS = 50
/** The summary log's period. */
const SUMMARY_MS = 60_000
/** The loop-block probe's period while a run is active. */
const LOOP_PROBE_MS = 10

export interface JobRunnerOptions {
  readonly database: StoreDatabase
  readonly lane: JobLane
  readonly kinds?: JobKinds
  /** This runner's name in the `holder` column. Default: lane, pid and a random suffix. */
  readonly holder?: string
  /**
   * A hold on a workspace's store, as a request builds it: taken when a run of the workspace
   * starts, released when it ends (POD-8296), so the process keeps no store for a workspace
   * whose jobs are done. Default: `database.workspace(id)`, kept, with nothing to release.
   */
  readonly mail?: (workspaceId: WorkspaceId) => WorkerMail
  readonly workspaceStore?: (workspaceId: WorkspaceId) => Promise<JobStoreHold>
  /**
   * A workspace's machine queries, handed to a run as `ctx.machineQueries` (POD-8030). Absent:
   * a run gets none.
   */
  readonly machineQueries?: (
    workspaceId: WorkspaceId,
    store: SessionStore,
  ) => Pick<MachineQueryService, 'ask'>
  /**
   * The workspaces this runner serves, asked at each scan, wake-up and run (POD-8092): it scans,
   * claims and runs only their rows. Absent: every workspace, install-level rows included.
   * Required on lane `machine-link`.
   */
  readonly workspaces?: () => readonly WorkspaceId[]
  /**
   * Lane `machine-link` (required there, refused elsewhere): a hold on the live composition of
   * the job's workspace, taken only if it is live in this process, never loading it; `undefined`
   * when it is not. A run holds it while it runs and gets its services as `ctx.machine`.
   */
  readonly machineOf?: (workspaceId: WorkspaceId) => JobMachineHold | undefined
  /**
   * Lane `identity` (required there, refused elsewhere): the identity seam of the job's
   * workspace, held for one run and handed to it as `ctx.identity` (POD-7947, POD-8092).
   * Its hold ends before the store's, on success, failure and abort.
   */
  readonly identityOf?: (workspaceId: WorkspaceId, store: SessionStore) => Promise<JobIdentityHold>
  readonly pollMs?: number
  /**
   * Instead of polling every `pollMs`, sleep until the next due row of this lane among the
   * workspaces it serves (one read after a scan that left the runner idle) or a job wake-up of
   * one of them; `pollMs` only caps the sleep. With no row at all, an idle runner issues no
   * statement until a wake-up or the cap (POD-7947).
   */
  readonly sleepUntilDue?: boolean
  readonly scanLimit?: number
  readonly concurrency?: number
  /** Runs of held kinds at once, beside `concurrency` (POD-7905). */
  readonly heldConcurrency?: number
  readonly loopBudgetMs?: number
  /** Called after every run (tests and the supervisor's heartbeat). */
  readonly onRun?: (result: JobRunResult) => void
  /** Called after every scan that read the database (POD-7947: it answers again). */
  readonly afterScan?: () => void
  /** Process totals, on the runner's existing minute summary cadence. */
  readonly onSummary?: () => void
  /** Sanitized diagnostics supplied by this process's composition root. */
  readonly reportError?: ReportServerError
  readonly random?: () => number
}

/** A run's hold on its workspace's store (POD-8296). */
export interface JobStoreHold {
  readonly store: SessionStore
  /**
   * The workspace's api services, kept with the store (POD-8471): the run's `ctx.services`.
   * Absent: the run gets none.
   */
  readonly services?: () => Promise<ApiServices>
  /**
   * End the hold: when the run ends (also on a throw and on an abort), or when the runner's
   * close gives up waiting for it. Idempotent.
   */
  release(): void
}

/** What holds a workspace's store: the data host, or the background worker's own host. */
export interface JobStoreHost<Workspace extends { readonly store: SessionStore }> {
  acquire(
    workspaceId: WorkspaceId,
    why: 'job' | 'permanent',
  ): Promise<{
    readonly workspace: Workspace
    release(): void
  }>
}

/**
 * {@link JobRunnerOptions.workspaceStore} over `host`: each run holds its workspace for its time.
 * `servicesOf`: the held workspace's api services, the run's `ctx.services` (POD-8471).
 */
export function heldJobStores<Workspace extends { readonly store: SessionStore }>(
  host: JobStoreHost<Workspace>,
  servicesOf?: (workspace: Workspace) => Promise<ApiServices>,
): (workspaceId: WorkspaceId) => Promise<JobStoreHold> {
  return async (workspaceId) => {
    const hold = await host.acquire(workspaceId, 'job')
    const { workspace } = hold
    return {
      store: workspace.store,
      ...(servicesOf ? { services: async () => await servicesOf(workspace) } : {}),
      release: () => hold.release(),
    }
  }
}

/** {@link JobRunnerOptions.workspaceStore} for a runner of one store its caller keeps open. */
export function keptJobStore(store: SessionStore): () => Promise<JobStoreHold> {
  return async () => ({ store, release: () => undefined })
}

/** A machine-link run's hold on its workspace's live composition (POD-8092). */
export interface JobMachineHold {
  /** The live composition's services: the run's `ctx.machine`. */
  readonly machine: JobMachineParts
  /** End the hold: called once, when the run ends (also on a throw and on an abort). */
  release(): void
}

/** An identity run's hold on the member-row binding of its workspace's current load. */
export interface JobIdentityHold {
  readonly identity: WorkspaceIdentity
  release(): void
}

/** What one run came to. */
export interface JobRunResult {
  readonly kind: string
  readonly workspaceId: string
  readonly key: string
  readonly attempt: number
  readonly outcome:
    | 'done'
    | 'again'
    | 'failed'
    | 'parked'
    | 'dropped'
    | 'lost'
    | 'released'
    | 'refused'
  readonly error?: string
  readonly elapsedMs: number
  /** The longest the run kept the event loop from turning. */
  readonly maxLoopBlockMs: number
  /** A reaction's run: the job rows its writes saved past the depth limit (POD-7842). */
  readonly loopBraked?: number
}

/** Per kind, since this runner started. */
export interface JobKindStats {
  runs: number
  done: number
  again: number
  failed: number
  parked: number
  dropped: number
  lost: number
  released: number
  totalMs: number
  maxLoopBlockMs: number
  /** Runs that blocked the loop longer than the budget (lane `machine-link`). */
  overBudget: number
  /** A reaction's job rows its runs' writes saved past the depth limit (POD-7842). */
  loopBraked: number
  lastError?: string
}

export interface JobRunnerDiagnostics {
  readonly holder: string
  readonly lane: JobLane
  /** How many workspaces it serves now, for a runner that serves a set (lane `machine-link`). */
  readonly workspaces?: number
  readonly running: number
  /** Of `running`, the runs of held kinds (their own pool, POD-7905). */
  readonly runningHeld: number
  readonly scans: number
  /** Renewal statements of the held runs, one per tick (POD-7905). */
  readonly renewals: number
  /** Per kind on this lane, at the most recent scan; no workspace ids. */
  readonly lag: readonly JobLagFigures[]
  readonly kinds: Readonly<Record<string, JobKindStats>>
  /** Due rows of kinds this process does not know (an older binary). */
  readonly unknownKinds: readonly string[]
  /** Kinds this runner never takes, and why (a flagged kind in a background worker). */
  readonly notTakenHere: readonly { readonly kind: string; readonly reason: string }[]
}

interface ActiveRun {
  readonly hold: JobHold
  readonly held: boolean
  /** The kind's {@link JobKindDefinition.keepHoldAtStop}. */
  readonly keepHoldAtStop: boolean
  readonly abort: AbortController
  readonly settled: Promise<void>
}

/** A held run as the renewal tick sees it (POD-7905). */
interface HeldWatch {
  readonly kind: JobKind
  readonly hold: JobHold
  /** Its renewal interval: a third of its hold. */
  readonly every: number
  /** A renewal requested at `requestedAt` covered it. */
  renewed(requestedAt: number): void
  /** A renewal found its row taken over. */
  lost(): void
  /** Still running and not aborted: a renewal is wanted. */
  wanted(): boolean
}

export class JobRunner {
  readonly holder: string
  readonly lane: JobLane
  private readonly database: StoreDatabase
  private readonly kinds: JobKinds
  private readonly pollMs: number
  private readonly scanLimit: number
  private readonly concurrency: number
  private readonly heldConcurrency: number
  private readonly loopBudgetMs: number
  private readonly random: () => number
  private readonly active = new Set<ActiveRun>()
  /** Each run's hold on its workspace's store, by its job hold, while the run has it (POD-8296). */
  private readonly storeHolds = new Map<JobHold, JobStoreHold>()
  private readonly identityHolds = new Map<JobHold, JobIdentityHold>()
  /** Runs of held kinds among `active`. */
  private activeHeld = 0
  /** Lane `machine-link`: the workspaces with a run now, which run nothing else meanwhile. */
  private readonly busy = new Map<string, number>()
  /** The held runs the renewal tick renews, by hold id. */
  private readonly heldWatches = new Map<string, HeldWatch>()
  private renewTimer: ReturnType<typeof setInterval> | undefined
  private renewEvery = 0
  private renewing = false
  private renewals = 0
  private readonly stats = new Map<string, JobKindStats>()
  private readonly unknownKinds = new Set<string>()
  private scans = 0
  private scanning: Promise<void> | undefined
  private rescan = false
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  /** Raised by every look-ahead, so an older one's answer arms nothing. */
  private sleeps = 0
  private summaryTimer: ReturnType<typeof setInterval> | undefined
  private unsubscribe: (() => void) | undefined
  private started = false
  private closing: Promise<void> | undefined
  /** The runs a stopping runner hands back in one statement, and that statement (POD-8483). */
  private readonly handedBack = new Set<JobHold>()
  private stopRelease: Promise<Set<string>> | undefined
  /** Called by a handed-back run that has stopped and waits for the stop's statement. */
  private readonly atRelease = new Map<JobHold, () => void>()
  private ranSinceSummary = false
  private lastLag: readonly JobLagFigures[] = []

  constructor(private readonly options: JobRunnerOptions) {
    this.database = options.database
    this.lane = options.lane
    if (options.lane === 'machine-link') {
      // Its runs reach the live composition of their workspace: only where it is live (POD-8092).
      if (!options.workspaces || !options.machineOf) {
        throw new Error('a machine-link job runner needs `workspaces` and `machineOf`')
      }
    } else if (options.machineOf) {
      throw new Error(`a job runner on lane ${options.lane} is handed no modules`)
    }
    if (options.lane === 'machine-link') countLiveConstruction('machineLinkJobLane')
    if (options.lane === 'identity') {
      if (!options.identityOf) throw new Error('an identity job runner needs `identityOf`')
    } else if (options.identityOf) {
      throw new Error(`a job runner on lane ${options.lane} is handed no identity`)
    }
    this.kinds = options.kinds ?? jobKinds
    this.holder = options.holder ?? `${options.lane}:${process.pid}:${randomUUID().slice(0, 8)}`
    this.pollMs = options.pollMs ?? DEFAULT_JOB_POLL_MS
    this.scanLimit = options.scanLimit ?? DEFAULT_JOB_SCAN_LIMIT
    this.concurrency = options.concurrency ?? DEFAULT_JOB_CONCURRENCY
    this.heldConcurrency = options.heldConcurrency ?? DEFAULT_JOB_HELD_CONCURRENCY
    if (!(this.concurrency >= 1) || !(this.heldConcurrency >= 1)) {
      throw new Error('a job runner needs room for at least one run in each pool')
    }
    this.loopBudgetMs = options.loopBudgetMs ?? DEFAULT_LOOP_BUDGET_MS
    this.random = options.random ?? Math.random
  }

  /**
   * Start polling and listening for job wake-ups. The scan loop is the process's, not any
   * workspace's (POD-8104): its subscription, timers and scans run outside every log context,
   * whoever started the runner; each run enters its job's workspace.
   */
  start(): void {
    runOutsideLogContext(() => this.startOutside())
  }

  private startOutside(): void {
    if (this.started || this.closing) return
    this.started = true
    this.unsubscribe = this.database.wakeUps.subscribeJobs((workspace) => {
      // A wake-up of a workspace this runner does not serve costs nothing (`undefined`: the
      // transport came back, and anything may be due).
      if (workspace === undefined || this.serves(workspace)) this.kick()
    })
    this.summaryTimer = setInterval(() => this.logSummary(), SUMMARY_MS)
    this.summaryTimer.unref?.()
    this.kick()
  }

  /** Scan now (a wake-up, a finished run). Coalesces with a scan in progress. */
  kick(): void {
    if (this.closing) return
    if (this.scanning) {
      this.rescan = true
      return
    }
    this.scanning = runOutsideLogContext(() =>
      this.scanAndRun()
        .catch((error) => log.warn('job scan failed', { holder: this.holder, err: error }))
        .finally(() => {
          this.scanning = undefined
          if (this.rescan && !this.closing) {
            this.rescan = false
            this.kick()
          } else {
            this.schedulePoll()
          }
        }),
    )
  }

  /** One scan now, awaited: what every poll does (tests count its statements). */
  async pollOnce(): Promise<void> {
    await this.scanAndRun()
  }

  /** One renewal tick now, awaited: what the tick does (tests count its statements). */
  async renewOnce(): Promise<void> {
    await this.renewHeld()
  }

  /** Resolves once every run started so far has settled. */
  async settled(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active].map((run) => run.settled))
  }

  private schedulePoll(): void {
    if (!this.started || this.closing) return
    if (this.pollTimer) clearTimeout(this.pollTimer)
    // A fifth either way, so many runners do not poll in step.
    const delay = Math.round(this.pollMs * (0.8 + this.random() * 0.4))
    if (this.options.sleepUntilDue) {
      // A run in progress kicks a scan when it ends; only an idle runner looks ahead.
      if (this.active.size > 0) return
      const set = this.options.workspaces?.()
      // Serving nothing now: nothing to look ahead to before a wake-up or the cap.
      if (set?.length === 0) {
        this.armPoll(delay)
        return
      }
      const sleeping = ++this.sleeps
      void this.database.jobs.nextDue(this.lane, set, this.kindsWhileSuspended()).then(
        ({ dueAt, now }) => {
          if (sleeping !== this.sleeps || this.closing || this.scanning) return
          // A row already due that the scan left (a kind this build does not know, a hold of
          // another runner) is looked at again after an ordinary poll, never in a tight loop.
          const wait = dueAt === null ? delay : dueAt > now ? dueAt - now : DEFAULT_JOB_POLL_MS
          this.armPoll(Math.min(delay, wait))
        },
        (error) => {
          log.warn('job next-due read failed', { holder: this.holder, err: error })
          // The database is away: look again soon rather than at the cap.
          const soon = Math.min(delay, DEFAULT_JOB_POLL_MS * 10)
          if (sleeping === this.sleeps && !this.closing && !this.scanning) this.armPoll(soon)
        },
      )
      return
    }
    this.armPoll(delay)
  }

  private armPoll(delay: number): void {
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimer = runOutsideLogContext(() =>
      setTimeout(() => {
        this.pollTimer = undefined
        this.kick()
      }, delay),
    )
    this.pollTimer.unref?.()
  }

  /** Whether the pool of held (or ordinary) runs has room for one more. */
  private hasRoom(held: boolean): boolean {
    return held
      ? this.activeHeld < this.heldConcurrency
      : this.active.size - this.activeHeld < this.concurrency
  }

  /**
   * The kinds of this lane flagged `runsWhileSuspended` (POD-8491): the only rows of a suspended
   * workspace its scan and its look-ahead see.
   */
  private kindsWhileSuspended(): string[] {
    return this.kinds
      .all()
      .filter((kind) => kind.lane === this.lane && kind.runsWhileSuspended === true)
      .map((kind) => kind.kind)
      .sort()
  }

  /** The kinds of this lane whose pool is full: the scan skips them (POD-7905). */
  private kindsWithoutRoom(): string[] {
    const heldFull = !this.hasRoom(true)
    const ordinaryFull = !this.hasRoom(false)
    if (!heldFull && !ordinaryFull) return []
    return this.kinds
      .all()
      .filter((kind) => kind.lane === this.lane && (kind.held === true ? heldFull : ordinaryFull))
      .map((kind) => kind.kind)
      .sort()
  }

  private async scanAndRun(): Promise<void> {
    this.lastLag = await this.lag()
    if (!this.hasRoom(true) && !this.hasRoom(false)) return
    // Lane `machine-link` runs one job of a workspace at a time: a workspace with a run is left
    // out of the scan, so its due rows neither run beside it nor fill the bound.
    const set =
      this.lane === 'machine-link'
        ? this.options.workspaces?.().filter((id) => !this.busy.has(id))
        : this.options.workspaces?.()
    // Serving no workspace now: no statement names one.
    if (set?.length === 0) return
    this.scans += 1
    // Rows of the kinds it has no room for, and of the kinds it met and does not know (the next
    // build's, in a rolling deploy or after a rollback, POD-8484), are passed over in the
    // statement: they would otherwise fill the scan's limit and keep this runner's own due rows
    // out of every scan.
    const due = shuffle(
      await this.database.jobs.due(
        this.lane,
        this.scanLimit,
        set,
        [...this.kindsWithoutRoom(), ...this.unknownKinds],
        this.kindsWhileSuspended(),
      ),
      this.random,
    )
    this.options.afterScan?.()
    for (const row of due) {
      if (this.closing || (!this.hasRoom(true) && !this.hasRoom(false))) return
      const kind = this.kinds.get(row.kind)
      if (kind === undefined) {
        if (!this.unknownKinds.has(row.kind)) {
          this.unknownKinds.add(row.kind)
          log.warn('a due job of a kind this process does not know', {
            kind: row.kind,
            holder: this.holder,
          })
        }
        continue
      }
      if (kind.lane !== this.lane) continue
      // A second row of a workspace this scan already started a run of: a later scan.
      if (this.lane === 'machine-link' && this.busy.has(row.workspaceId)) continue
      // Its pool filled during this scan: leave it for a later one.
      if (!this.hasRoom(kind.held === true)) continue
      await this.claimAndStart(kind, row)
    }
  }

  /** Fresh oldest-due figures, including kinds and workspaces at capacity. */
  async lag(): Promise<JobLagFigures[]> {
    return await this.database.jobs.lag(
      this.lane,
      this.options.workspaces?.(),
      this.kindsWhileSuspended(),
    )
  }

  private async claimAndStart(kind: JobKind, row: DueJob): Promise<void> {
    const requestedAt = performance.now()
    const claimed = await this.database.jobs.claim({
      workspace: row.workspaceId,
      kind: row.kind,
      key: row.key,
      lane: this.lane,
      holder: this.holder,
      holdMs: kind.holdMs,
    })
    if (!claimed) return
    this.start1(kind, claimed, requestedAt)
  }

  /**
   * Claim one row and run it now, outside the poll: the test helpers' entry. Returns
   * `undefined` when the row was not due or another runner holds it.
   */
  async runNow(
    kindName: string,
    workspace: string = INSTALL_JOB_SCOPE,
    key = '',
  ): Promise<JobRunResult | undefined> {
    const kind = this.kinds.get(kindName)
    if (!kind) throw new Error(`unknown job kind '${kindName}'`)
    if (!this.serves(workspace)) {
      throw new Error(`this job runner does not serve workspace '${workspace || 'install'}'`)
    }
    const requestedAt = performance.now()
    const claimed = await this.database.jobs.claim({
      workspace,
      kind: kindName,
      key,
      lane: kind.lane,
      holder: this.holder,
      holdMs: kind.holdMs,
    })
    if (!claimed) return undefined
    return await this.start1(kind, claimed, requestedAt)
  }

  private start1(
    kind: JobKind,
    claimed: ClaimedJob,
    claimRequestedAt: number,
  ): Promise<JobRunResult> {
    const hold: JobHold = {
      workspaceId: claimed.workspaceId,
      kind: claimed.kind,
      key: claimed.key,
      holder: this.holder,
      attempt: claimed.attempt,
    }
    const abort = new AbortController()
    let resolveResult!: (result: JobRunResult) => void
    const result = new Promise<JobRunResult>((resolve) => {
      resolveResult = resolve
    })
    const held = kind.held === true
    const run: ActiveRun = {
      hold,
      held,
      keepHoldAtStop: kind.keepHoldAtStop === true,
      abort,
      // An in-process wake-up can arrive inside a reaction. Neither this run nor its
      // settlement belongs to it; a reaction job opens its own handler scope in run().
      settled: runOutsideReaction(() =>
        this.runLogged(kind, claimed, hold, abort, claimRequestedAt).then((r) => {
          this.active.delete(run)
          if (held) this.activeHeld -= 1
          if (this.lane === 'machine-link') {
            const left = (this.busy.get(hold.workspaceId) ?? 1) - 1
            if (left > 0) this.busy.set(hold.workspaceId, left)
            else this.busy.delete(hold.workspaceId)
          }
          this.record(r)
          resolveResult(r)
          // There may be more due, or this run left work for itself.
          if (this.started) this.kick()
        }),
      ),
    }
    this.active.add(run)
    if (held) this.activeHeld += 1
    if (this.lane === 'machine-link') {
      this.busy.set(hold.workspaceId, (this.busy.get(hold.workspaceId) ?? 0) + 1)
    }
    return result
  }

  /**
   * THE RUN IS ITS WORKSPACE'S WORK (POD-8104): its records name the job's workspace, in every
   * lane and in the background worker, and its wall time counts toward the workspace's job
   * runs. An install-level job (no workspace) runs outside any workspace's context. The
   * continuation that settles it is attached outside, so the scan it kicks names none.
   */
  private runLogged(
    kind: JobKind,
    claimed: ClaimedJob,
    hold: JobHold,
    abort: AbortController,
    claimRequestedAt: number,
  ): Promise<JobRunResult> {
    const workspace = hold.workspaceId
    // A JOB RUN IS THE SYSTEM'S WORK (POD-8545): its records name the `system` principal, and its
    // statements the `worker` role and the job's kind (store/executor/query-tags.ts).
    const run = () =>
      runWithQueryRoute('worker', `job.${kind.kind}`, () =>
        this.run(kind, claimed, hold, abort, claimRequestedAt),
      )
    if (workspace === INSTALL_JOB_SCOPE)
      return runOutsideLogContext(() => runWithWorkLog({ principal: 'system' }, run))
    return runInWorkspaceLog(workspace, run, { principal: 'system' }).then((result) => {
      recordWorkspaceEntry(workspace, 'job', result.elapsedMs)
      return result
    })
  }

  private async run(
    kind: JobKind,
    claimed: ClaimedJob,
    hold: JobHold,
    abort: AbortController,
    claimRequestedAt: number,
  ): Promise<JobRunResult> {
    const startedAt = performance.now()
    const probe = startLoopProbe()
    const stopHoldWatch = this.watchHold(kind, hold, abort, claimRequestedAt)
    let committed = false
    let finished: JobRunResult['outcome'] | undefined
    /** Lane `machine-link`: the run's hold on its workspace's live composition. */
    let live: JobMachineHold | undefined
    /** The run's hold on its workspace's store, ended with the run (POD-8296). */
    let storeHold: JobStoreHold | undefined
    let identity: JobIdentityHold | undefined
    // A reaction's handler runs inside its depth scope (POD-7842, design D11).
    let reaction: ReactionScope | undefined
    const result = (outcome: JobRunResult['outcome'], error?: string): JobRunResult => ({
      kind: kind.kind,
      workspaceId: hold.workspaceId,
      key: hold.key,
      attempt: hold.attempt,
      outcome,
      ...(error === undefined ? {} : { error }),
      elapsedMs: performance.now() - startedAt,
      maxLoopBlockMs: probe.max(),
      ...(reaction === undefined || reaction.braked === 0 ? {} : { loopBraked: reaction.braked }),
    })
    try {
      // The response can arrive after the conservative deadline: never start held HTTP then.
      if (abort.signal.aborted) return result(await this.releaseAfterAbort(hold))
      if (this.lane === 'machine-link' && this.serves(hold.workspaceId)) {
        // Held for the whole run, and only if it is live here: this never loads it (POD-8092).
        live = this.options.machineOf?.(hold.workspaceId as WorkspaceId)
      }
      if (!this.serves(hold.workspaceId) || (this.lane === 'machine-link' && !live)) {
        // Its workspace left the set before the row's turn: hand the row back for a process
        // that serves it (POD-8092).
        log.info('a job runner handed back a job of a workspace it does not serve now', {
          kind: kind.kind,
          workspace: hold.workspaceId,
        })
        await this.database.jobs.release(hold)
        return result('refused', `this runner does not serve workspace '${hold.workspaceId}'`)
      }
      if (live && live.machine.workspaceId !== hold.workspaceId) {
        // Never run with another workspace's services and links.
        throw new Error(
          `the live composition handed for workspace '${hold.workspaceId}' is ` +
            `'${live.machine.workspaceId}'`,
        )
      }
      const payload = kind.payload.safeParse(parsePayload(claimed.payloadJson))
      if (!payload.success) {
        this.options.reportError?.('job-failed', new Error('job payload schema mismatch'), {
          jobKind: kind.kind,
        })
        return result(await this.failAtLimit(kind, hold, 'the payload does not match its schema'))
      }
      const workspaceId =
        hold.workspaceId === INSTALL_JOB_SCOPE
          ? undefined
          : // A stored workspace id: the row was scheduled by that workspace's own store.
            (hold.workspaceId as WorkspaceId)
      // Identity catch-up needs a store to bind the member rows. Other system jobs
      // use the database directly and never ask a host to serve a suspended workspace.
      storeHold =
        workspaceId === undefined || (kind.runsWhileSuspended && !kind.needsIdentity)
          ? undefined
          : this.options.workspaceStore
            ? await this.options.workspaceStore(workspaceId)
            : { store: await this.database.workspace(workspaceId), release: () => undefined }
      if (storeHold) this.storeHolds.set(hold, storeHold)
      const store = storeHold?.store
      if (this.lane === 'identity' && workspaceId !== undefined && store !== undefined) {
        const opened = await this.options.identityOf?.(workspaceId, store)
        if (opened) {
          let released = false
          identity = {
            identity: opened.identity,
            release: () => {
              if (released) return
              released = true
              opened.release()
            },
          }
          this.identityHolds.set(hold, identity)
        }
        if (abort.signal.aborted) return result(await this.releaseAfterAbort(hold))
      }
      if (isReactionKind(kind.kind)) {
        const depth = (payload.data as { depth?: unknown } | undefined)?.depth
        reaction = { reaction: kind.kind, depth: typeof depth === 'number' ? depth : 0, braked: 0 }
      }
      const scope = reaction
      const handler = (ctx: Parameters<JobKind['run']>[0]) =>
        scope === undefined ? kind.run(ctx) : runInsideReaction(scope, () => kind.run(ctx))
      const outcome = await handler({
        kind: kind.kind,
        key: hold.key,
        workspaceId,
        store,
        database: this.database,
        machine: live?.machine,
        services: storeHold?.services,
        ...(workspaceId && store && this.options.mail
          ? { mail: this.options.mail(workspaceId) }
          : {}),
        machineQueries:
          workspaceId === undefined || store === undefined
            ? undefined
            : this.options.machineQueries?.(workspaceId, store),
        identity: identity?.identity,
        payload: payload.data,
        attempt: hold.attempt,
        maxItems: kind.maxItems,
        signal: abort.signal,
        checkpoint: async <T>(write: () => Promise<T>): Promise<T> => {
          const transact = (fn: () => Promise<T>) =>
            store ? store.transact(fn) : this.database.transactFor(GLOBAL_CONTEXT, fn)
          return await transact(async () => {
            if (abort.signal.aborted) throw new JobHoldLostError(hold)
            // Fences every intermediate batch, including a removed/replaced poll row.
            if ((await this.database.jobs.renew(hold, kind.holdMs)) === undefined)
              throw new JobHoldLostError(hold)
            const value = await write()
            if (abort.signal.aborted) throw new JobHoldLostError(hold)
            return value
          })
        },
        commit: async <T>(
          write: () => Promise<T>,
          how: JobOutcome | ((value: T) => JobOutcome),
        ): Promise<undefined> => {
          if (committed) throw new Error(`job ${kind.kind}: ctx.commit runs once per run`)
          committed = true
          const transact = <R>(fn: () => Promise<R>) =>
            store
              ? store.transact(fn)
              : this.database.transactFor(
                  workspaceId === undefined ? GLOBAL_CONTEXT : workspaceContext(workspaceId),
                  fn,
                )
          await transact(async () => {
            const value = await write()
            const outcome = typeof how === 'function' ? how(value) : how
            await this.database.jobs.finish(hold, this.finishOf(kind, outcome))
            finished = outcomeName(this.finishOf(kind, outcome))
          })
          return undefined
        },
      })
      if (committed) return result(finished ?? 'done')
      if (abort.signal.aborted) {
        // Stopped by the hold watch or a shutdown: the row is not this run's to finish.
        return result(await this.releaseAfterAbort(hold))
      }
      const how = this.finishOf(kind, outcome ?? 'done')
      await this.database.jobs.finish(hold, how)
      return result(outcomeName(how))
    } catch (error) {
      if (error instanceof JobHoldLostError) return result('lost', error.message)
      if (abort.signal.aborted && !committed) {
        return result(await this.releaseAfterAbort(hold), describeError(error))
      }
      const message = describeError(error)
      // ITS WORKSPACE WAS SUSPENDED DURING THE RUN (POD-8491): the lock refused its write. Not a
      // fault: the row backs off with its attempts kept whole, never parks, and the scan passes
      // it over until the lift.
      if (workspaceSuspendedIn(error) !== undefined) {
        try {
          await this.database.jobs.finish(hold, {
            kind: 'again',
            delayMs: backoffMs(kind, hold.attempt, this.random),
            lastError: message,
          })
          return result('failed', message)
        } catch (finishError) {
          if (finishError instanceof JobHoldLostError) return result('lost', message)
          log.warn('a job refused by its suspended workspace could not be backed off', {
            kind: kind.kind,
            err: finishError,
          })
          return result('failed', message)
        }
      }
      this.options.reportError?.('job-failed', error, { jobKind: kind.kind })
      try {
        return result(await this.failed(kind, hold, message), message)
      } catch (finishError) {
        if (finishError instanceof JobHoldLostError) return result('lost', message)
        log.warn('a job failure could not be recorded', {
          kind: kind.kind,
          err: finishError,
        })
        return result('failed', message)
      }
    } finally {
      this.identityHolds.delete(hold)
      identity?.release()
      live?.release()
      this.storeHolds.delete(hold)
      storeHold?.release()
      stopHoldWatch()
      probe.stop()
    }
  }

  /** Whether this runner takes rows of `workspace` now (a stored id; '' for install-level). */
  private serves(workspace: string): boolean {
    const set = this.options.workspaces?.()
    return set === undefined || set.includes(workspace as WorkspaceId)
  }

  /** A run's outcome as the row's finish. */
  private finishOf(kind: JobKind, outcome: JobOutcome): JobFinish {
    if (outcome === 'more') return { kind: 'again', delayMs: 0 }
    if (outcome === 'done') {
      return kind.recurring ? { kind: 'again', delayMs: kind.recurring.everyMs } : { kind: 'done' }
    }
    return {
      kind: 'again',
      ...(outcome.again.at === undefined ? {} : { dueAt: outcome.again.at }),
      ...(outcome.again.delayMs === undefined ? {} : { delayMs: outcome.again.delayMs }),
    }
  }

  /** A failed run: back off, or end at the limit. */
  private async failed(
    kind: JobKind,
    hold: JobHold,
    message: string,
  ): Promise<JobRunResult['outcome']> {
    if (hold.attempt >= kind.retry.limit) return await this.failAtLimit(kind, hold, message)
    await this.database.jobs.finish(hold, {
      kind: 'again',
      delayMs: backoffMs(kind, hold.attempt, this.random),
      failed: true,
      lastError: message,
    })
    return 'failed'
  }

  private async failAtLimit(
    kind: JobKind,
    hold: JobHold,
    message: string,
  ): Promise<JobRunResult['outcome']> {
    if (kind.recurring) {
      log.warn('a recurring job failed at its retry limit; it goes on at its cadence', {
        kind: kind.kind,
        workspace: hold.workspaceId,
        attempt: hold.attempt,
        error: message,
      })
      await this.database.jobs.finish(hold, {
        kind: 'again',
        delayMs: kind.recurring.everyMs,
        lastError: message,
      })
      return 'failed'
    }
    log.warn(`a job stopped at its retry limit (${kind.atLimit})`, {
      kind: kind.kind,
      workspace: hold.workspaceId,
      key: hold.key,
      attempt: hold.attempt,
      error: message,
    })
    if (kind.atLimit === 'drop') {
      await this.database.jobs.finish(hold, { kind: 'drop' })
      return 'dropped'
    }
    await this.database.jobs.finish(hold, { kind: 'park', lastError: message })
    return 'parked'
  }

  private async releaseAfterAbort(hold: JobHold): Promise<JobRunResult['outcome']> {
    // Handed back by the stop's one statement: its answer is this run's.
    if (this.handedBack.has(hold) && this.stopRelease) {
      this.atRelease.get(hold)?.()
      const released = await this.stopRelease
      return released.has(holdId(hold.workspaceId, hold.kind, hold.key)) ? 'released' : 'lost'
    }
    try {
      return (await this.database.jobs.release(hold)) ? 'released' : 'lost'
    } catch (error) {
      log.warn('an interrupted job could not be handed back', { kind: hold.kind, err: error })
      return 'lost'
    }
  }

  /**
   * A held kind's hold is renewed by the runner's renewal tick, at least every third of its
   * length, and the run aborts when a renewal finds the row taken over or none lands in time.
   * Any other kind aborts when its hold has run out by this process's count.
   */
  private watchHold(
    kind: JobKind,
    hold: JobHold,
    abort: AbortController,
    claimRequestedAt: number,
  ): () => void {
    if (!kind.held) {
      const timer = setTimeout(() => abort.abort(new Error('the hold ran out')), kind.holdMs)
      timer.unref?.()
      return () => clearTimeout(timer)
    }
    let stopped = false
    const every = Math.max(10, Math.floor(kind.holdMs / 3))
    let deadline: ReturnType<typeof setTimeout> | undefined
    const armDeadline = (requestedAt: number) => {
      clearTimeout(deadline)
      // Request time is earlier than the database statement's clock. Leave one renewal
      // interval to cancel outbound work before another process may take the expired hold.
      const remaining = kind.holdMs - every - (performance.now() - requestedAt)
      if (remaining <= 0) {
        abort.abort(new Error('the hold renewal timed out'))
        return
      }
      deadline = setTimeout(() => abort.abort(new Error('the hold renewal timed out')), remaining)
      deadline.unref?.()
    }
    armDeadline(claimRequestedAt)
    const id = holdId(hold.workspaceId, hold.kind, hold.key)
    this.heldWatches.set(id, {
      kind,
      hold,
      every,
      renewed: (requestedAt) => {
        if (!stopped && !abort.signal.aborted) armDeadline(requestedAt)
      },
      lost: () => {
        if (!stopped) abort.abort(new Error('the hold was taken over'))
      },
      wanted: () => !stopped && !abort.signal.aborted,
    })
    this.armRenewals()
    return () => {
      stopped = true
      clearTimeout(deadline)
      if (this.heldWatches.get(id)?.hold === hold) this.heldWatches.delete(id)
      this.armRenewals()
    }
  }

  /**
   * Keep the renewal tick at the shortest interval of the held runs, and stopped while none
   * runs (POD-7905).
   */
  private armRenewals(): void {
    let every = Number.POSITIVE_INFINITY
    for (const watch of this.heldWatches.values()) every = Math.min(every, watch.every)
    if (!Number.isFinite(every)) {
      if (this.renewTimer) clearInterval(this.renewTimer)
      this.renewTimer = undefined
      this.renewEvery = 0
      return
    }
    if (this.renewTimer && this.renewEvery === every) return
    if (this.renewTimer) clearInterval(this.renewTimer)
    this.renewEvery = every
    // One tick renews every held run of this runner: outside the run that armed it (POD-8104).
    this.renewTimer = runOutsideLogContext(() => setInterval(() => void this.renewHeld(), every))
    this.renewTimer.unref?.()
  }

  /**
   * ONE renewal statement for every held run of this runner (POD-7905). A run the statement
   * did not renew lost its hold; a failed statement leaves each run to its own deadline.
   */
  private async renewHeld(): Promise<void> {
    if (this.renewing) return
    const watches = [...this.heldWatches.values()].filter((w) => w.wanted())
    if (watches.length === 0) return
    this.renewing = true
    const holdMs = new Map(watches.map((w) => [w.kind.kind, w.kind.holdMs]))
    const requestedAt = performance.now()
    try {
      this.renewals += 1
      const renewed = await this.database.jobs.renewMany(
        this.holder,
        watches.map((w) => w.hold),
        holdMs,
      )
      for (const watch of watches) {
        const { workspaceId, kind, key } = watch.hold
        if (renewed.has(holdId(workspaceId, kind, key))) watch.renewed(requestedAt)
        else watch.lost()
      }
    } catch (error) {
      log.warn('the job hold renewal failed', {
        holder: this.holder,
        runs: watches.length,
        err: error,
      })
    } finally {
      this.renewing = false
    }
  }

  private record(r: JobRunResult): void {
    this.ranSinceSummary = true
    let s = this.stats.get(r.kind)
    if (!s) {
      s = {
        runs: 0,
        done: 0,
        again: 0,
        failed: 0,
        parked: 0,
        dropped: 0,
        lost: 0,
        released: 0,
        totalMs: 0,
        maxLoopBlockMs: 0,
        overBudget: 0,
        loopBraked: 0,
      }
      this.stats.set(r.kind, s)
    }
    s.loopBraked += r.loopBraked ?? 0
    s.runs += 1
    s.totalMs += r.elapsedMs
    s.maxLoopBlockMs = Math.max(s.maxLoopBlockMs, r.maxLoopBlockMs)
    switch (r.outcome) {
      case 'done':
      case 'again':
      case 'failed':
      case 'parked':
      case 'dropped':
      case 'lost':
      case 'released':
        s[r.outcome] += 1
        break
      case 'refused':
        break
    }
    if (r.error !== undefined) s.lastError = r.error
    if (this.lane === 'machine-link' && r.maxLoopBlockMs > this.loopBudgetMs) {
      s.overBudget += 1
      log.warn('a job blocked the serving loop past its budget', {
        kind: r.kind,
        blockedMs: Math.round(r.maxLoopBlockMs),
        budgetMs: this.loopBudgetMs,
      })
    }
    this.options.onRun?.(r)
  }

  /** This runner's counters. */
  diagnostics(): JobRunnerDiagnostics {
    const notTakenHere = this.kinds
      .all()
      .filter((kind) => kind.lane !== this.lane)
      .map((kind) => ({
        kind: kind.kind,
        reason:
          kind.lane === 'machine-link'
            ? `needsMachineLink (removed by ${kind.needsMachineLink?.removedBy}): runs only on ` +
              'the main loop of a process with daemon links'
            : kind.lane === 'identity'
              ? 'needsIdentity: runs only in the process that holds the identity seam'
              : 'runs in a background worker',
      }))
    return {
      holder: this.holder,
      lane: this.lane,
      ...(this.options.workspaces ? { workspaces: this.options.workspaces().length } : {}),
      running: this.active.size,
      runningHeld: this.activeHeld,
      scans: this.scans,
      renewals: this.renewals,
      lag: this.lastLag.map((row) => ({ ...row })),
      kinds: Object.fromEntries([...this.stats].map(([kind, s]) => [kind, { ...s }])),
      unknownKinds: [...this.unknownKinds],
      notTakenHere,
    }
  }

  /** The parked rows per kind: one read, on demand. */
  async parked(): Promise<ParkedJobs[]> {
    return await this.database.jobs.parked()
  }

  private logSummary(): void {
    this.options.onSummary?.()
    if (!this.ranSinceSummary) return
    this.ranSinceSummary = false
    const kinds = [...this.stats]
      .map(
        ([kind, s]) =>
          `${kind} runs=${s.runs} done=${s.done} again=${s.again} failed=${s.failed} ` +
          `parked=${s.parked} lost=${s.lost} maxBlockMs=${Math.round(s.maxLoopBlockMs)}` +
          (s.loopBraked > 0 ? ` loopBraked=${s.loopBraked}` : ''),
      )
      .join('; ')
    log.info('job runner', { holder: this.holder, lane: this.lane, kinds })
  }

  /**
   * Stop (POD-8483): no new claims, and the runs in flight get `graceMs` to finish. The runs still
   * going then are aborted and get `settleMs` to reach their stopping point (a held kind's page
   * in progress commits), so the row stays theirs while they still write. Then their rows are
   * handed back in ONE statement, each due at once for another runner; a run still going by then
   * is handed back all the same, and its late finish changes nothing, since every finish is
   * guarded by holder and attempt. A kind with `keepHoldAtStop` is aborted but not handed back:
   * its row stays held until the hold lapses, as after a crash, because an effect it already sent
   * may still land (POD-8106). A run still going after the stop keeps no store (POD-8296).
   */
  close(graceMs = 0, settleMs = ABORTED_RUN_SETTLE_MS): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      this.unsubscribe?.()
      if (this.pollTimer) clearTimeout(this.pollTimer)
      if (this.summaryTimer) clearInterval(this.summaryTimer)
      this.logSummary()
      // A scan in progress may still claim a row it had read: that run joins the wait. Even
      // with no grace the claim in flight lands first, so its run is handed back below.
      const deadline = performance.now() + graceMs
      await within(this.scanning ?? Promise.resolve(), Math.max(graceMs, settleMs))
      await within(this.settled(), deadline - performance.now())
      const rest = [...this.active]
      if (rest.length === 0) return
      const handBack = rest.filter((run) => !run.keepHoldAtStop)
      let answer: (released: Set<string>) => void = () => undefined
      this.stopRelease = new Promise<Set<string>>((resolve) => {
        answer = resolve
      })
      const stopped = rest.map((run) => {
        if (run.keepHoldAtStop) return run.settled
        this.handedBack.add(run.hold)
        return new Promise<void>((resolve) => {
          this.atRelease.set(run.hold, resolve)
          void run.settled.then(resolve, resolve)
        })
      })
      for (const run of rest) run.abort.abort(new Error('the process is stopping'))
      await within(Promise.all(stopped), settleMs)
      const released = await this.database.jobs
        .releaseMany(
          this.holder,
          handBack.map((run) => run.hold),
        )
        .catch((error: unknown) => {
          log.warn('the running jobs could not be handed back at shutdown', {
            holder: this.holder,
            runs: handBack.length,
            err: error,
          })
          return new Set<string>()
        })
      answer(released)
      log.info('a stopping job runner handed back its running jobs', {
        holder: this.holder,
        running: rest.length,
        handedBack: released.size,
        graceMs,
      })
      // The handed-back runs answer from the statement now; give them a moment to record it.
      await within(Promise.all(rest.map((run) => run.settled)), settleMs)
      for (const run of this.active) {
        this.identityHolds.get(run.hold)?.release()
        this.storeHolds.get(run.hold)?.release()
      }
    })()
    return this.closing
  }
}

/** `work`, or nothing once `ms` has passed: a bounded wait of the stop. */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  if (ms <= 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function outcomeName(how: JobFinish): JobRunResult['outcome'] {
  switch (how.kind) {
    case 'done':
      return 'done'
    case 'again':
      return how.failed ? 'failed' : 'again'
    case 'park':
      return 'parked'
    case 'drop':
      return 'dropped'
  }
}

function parsePayload(json: string | null): unknown {
  if (json === null) return undefined
  try {
    return JSON.parse(json)
  } catch {
    return Symbol('unparseable')
  }
}

function shuffle<T>(items: T[], random: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const swap = items[i] as T
    items[i] = items[j] as T
    items[j] = swap
  }
  return items
}

/**
 * How long the event loop could not turn while a run was active: a short timer that measures
 * its own lateness. A run that blocks synchronously makes the timer late by that long.
 */
function startLoopProbe(): { max(): number; stop(): void } {
  let max = 0
  let expected = performance.now() + LOOP_PROBE_MS
  const timer = setInterval(() => {
    const now = performance.now()
    max = Math.max(max, now - expected)
    expected = now + LOOP_PROBE_MS
  }, LOOP_PROBE_MS)
  timer.unref?.()
  return {
    max: () => {
      // A block still in progress when the run ends counts too.
      return Math.max(max, performance.now() - expected)
    },
    stop: () => clearInterval(timer),
  }
}
