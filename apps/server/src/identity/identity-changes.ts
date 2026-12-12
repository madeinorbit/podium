/**
 * A SEPARATE IDENTITY DATABASE'S CHANGES, FOLLOWED BY JOBS (POD-7947; people and sign-in, 11.3).
 *
 * When a hosted workspace's memberships live in an identity database of their own, a change
 * committed there by another process (the control plane, another workspace's server changing an
 * account's profile) must reach this workspace's member rows, and a new invitation's or one-time
 * code's deadline must reach a cleanup. Nothing polls for either:
 *
 * - THE NOTICE. Every such write sends one Postgres notice inside its own transaction
 *   (`@podium/identity`, `change-notices.ts`), so it is delivered when, and only when, the change
 *   commits. The process that holds the workspace's identity seam listens
 *   (`WorkspaceIdentity.followChanges`) and turns each notice of its workspace into a job row in
 *   the workspace database: `identity.membership-catch-up` due now (one row per workspace, so a
 *   burst coalesces), an expiry sweep due at the deadline (the earlier due time wins).
 * - THE JOB does the work, durably, with the runner's retries, backoff and diagnostics: catch-up
 *   applies the versions above the workspace's applied cursor, each with its cursor step in one
 *   transaction, so a replay changes nothing; a sweep deletes what has expired and comes due
 *   again at the next deadline it finds in the data.
 * - RECOVERY. A notice sent while nobody listened is gone, so every time the listen (re)succeeds,
 *   and when a schedule failed, every job is scheduled due now: each finds its work in the
 *   durable state (the versions above the cursor, the stored deadlines). The boot also catches
 *   up before the server serves (`openServerIdentity`).
 *
 * Lane `identity`: the jobs reach the identity database through the seam, so they run where the
 * seams are, on a runner that sleeps until its next due row ({@link identityJobRunner}). Each
 * run gets the seam of its job's workspace (`identityOf`): the background worker given the seams
 * of every workspace opens one per run and keeps none (POD-8092); a following of one seam runs
 * that seam's workspace only. Idle, it reads neither database; the listen is one idle connection
 * to the identity database.
 *
 * WHERE. The listen and the lane are two halves (POD-8406). Hosted, the `machine` process that
 * holds a workspace live listens for it ({@link listenForIdentityChanges}): one process per
 * workspace, so a notice becomes one schedule; the jobs run on the background worker given the
 * seams of every workspace. Self-hosted, both halves run in the background worker
 * (`startBackgroundWorker({ identity })`, {@link startIdentityFollowing}), never in a serving
 * process: a root that hands a seam announcing changes to its server only, without
 * `backgroundWorker: { command, identity: 'in-worker' }`, fails the server's boot. The inline lane
 * allowlist (`modules/jobs/inline-lane-allowlist.ts`) held that as a temporary exception until
 * POD-7954.
 */
import type { IdentityChange, WorkspaceIdentity } from '@podium/identity'
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import { INLINE_LANE_ALLOWLIST } from '../modules/jobs/inline-lane-allowlist'
import { type JobKinds, jobKinds } from '../modules/jobs/kinds'
import {
  JobRunner,
  type JobRunnerDiagnostics,
  type JobRunnerOptions,
  type JobRunResult,
  keptJobStore,
} from '../modules/jobs/runner'
import { type JobDue, scheduleJob } from '../modules/jobs/schedule'
import type { SessionStore, StoreDatabase } from '../store'
import {
  IDENTITY_MEMBERSHIP_CATCH_UP,
  IDENTITY_SEPARATE_CODE_EXPIRY,
  IDENTITY_SEPARATE_INVITATION_EXPIRY,
} from './change-notice-refs'

const log = createLogger('server:identity-changes')

/**
 * Specification section 11.3: a membership change reaches the member rows within this, its
 * notice and one job run; a failed run is retried from one second on, doubling.
 */
export const MEMBERSHIP_CATCH_UP_MAX_DELAY_MS = 15_000
/**
 * The longest the identity runner sleeps: a backstop for a lost wake-up, and the bound a timer
 * needs. While the workspace database is away it looks again after 30 seconds instead.
 */
export const IDENTITY_JOB_SLEEP_CAP_MS = 60 * 60_000

/** `/readiness`'s `membershipCatchUp` (section 11.3). */
export interface MembershipCatchUpStatus {
  state: 'current' | 'retrying' | 'degraded'
  consecutiveFailures: number
  maximumDelayMs: number
}

function statusOf(failures: number, owed = false): MembershipCatchUpStatus {
  return {
    state: failures >= 3 ? 'degraded' : failures > 0 || owed ? 'retrying' : 'current',
    consecutiveFailures: failures,
    maximumDelayMs: MEMBERSHIP_CATCH_UP_MAX_DELAY_MS,
  }
}

/**
 * The status as the workspace's catch-up job row tells it, for a process whose lane `identity`
 * runs elsewhere (a background worker): one read by primary key. No row: nothing owed.
 */
export async function membershipCatchUpOfJob(
  database: StoreDatabase,
  workspaceId: string,
): Promise<MembershipCatchUpStatus> {
  const row = await database.jobs.get(workspaceId, IDENTITY_MEMBERSHIP_CATCH_UP.kind, '')
  return statusOf(row && row.lastError !== null ? row.attempt : 0)
}

function seamOf(ctx: { kind: string; identity: WorkspaceIdentity | undefined }) {
  if (!ctx.identity) throw new Error(`job ${ctx.kind} ran without the identity seam`)
  return ctx.identity
}

/** The three kinds of lane `identity`. */
export function defineIdentityChangeJobs(registry: JobKinds, now = Date.now) {
  const sweep = (what: 'invitations' | 'codes') =>
    registry.define({
      ...(what === 'invitations'
        ? IDENTITY_SEPARATE_INVITATION_EXPIRY
        : IDENTITY_SEPARATE_CODE_EXPIRY),
      needsIdentity: true,
      maxItems: 100,
      run: async (ctx) => {
        const identity = seamOf(ctx)
        // The row of a process that no longer sweeps codes (the designation moved) just ends.
        if (what === 'codes' && identity.sweepsCodes !== true) return 'done'
        const { next } = await identity.sweepExpired(what, {
          now: new Date(now()),
          limit: ctx.maxItems,
        })
        return next === undefined ? 'done' : { again: { at: next } }
      },
    })
  return [
    registry.define({
      ...IDENTITY_MEMBERSHIP_CATCH_UP,
      needsIdentity: true,
      // One run applies every version above the cursor, each in its own transaction.
      maxItems: 1,
      // Never longer than a minute between tries while the identity database is away.
      retry: { limit: 30, baseMs: 1_000, maxMs: 60_000 },
      run: async (ctx) => {
        await seamOf(ctx).catchUp()
        return 'done'
      },
    }),
    sweep('invitations'),
    sweep('codes'),
  ]
}
export const IDENTITY_CHANGE_JOBS = defineIdentityChangeJobs(jobKinds)

export interface IdentityFollowing {
  status(): MembershipCatchUpStatus
  diagnostics(): JobRunnerDiagnostics
  /** Schedule every job due now, as a (re)listen does. */
  recover(): Promise<void>
  stop(boundMs?: number): Promise<void>
}

export interface IdentityFollowingOptions {
  readonly database: StoreDatabase
  /** This workspace's identity, from the seam. */
  readonly identity: WorkspaceIdentity
  /** The store the seam's member rows were bound on: its workspace's job rows are the lane's. */
  readonly store: SessionStore
  /**
   * `worker`: a background worker process. `inline`: the serving process that holds the seam,
   * refused unless the inline lane allowlist names lane `identity` (it does not, since POD-7954).
   */
  readonly placement: 'worker' | 'inline'
  readonly kinds?: JobKinds
  readonly sleepCapMs?: number
  /** Called after every run (tests). */
  readonly onRun?: (result: JobRunResult) => void
  /**
   * The lane `identity` runner that runs this workspace's jobs among every workspace's (the
   * background worker given every workspace's seams, POD-8092), and how to hear its runs and
   * scans. Absent: a runner of its own, for this workspace only, on this seam.
   */
  readonly lane?: IdentityLane
}

/** A lane `identity` runner shared by several workspaces, as a following hears it (POD-8092). */
export interface IdentityLane {
  readonly runner: JobRunner
  onRun(listener: (result: JobRunResult) => void): void
  afterScan(listener: () => void): void
}

/**
 * A runner on lane `identity` (POD-7947, POD-8092): a run gets the seam of its job's workspace
 * from `identityOf`, and the runner sleeps until its next due row among the workspaces it serves
 * (every workspace without `workspaces`), capped at {@link IDENTITY_JOB_SLEEP_CAP_MS}.
 */
export function identityJobRunner(
  options: Omit<JobRunnerOptions, 'lane' | 'sleepUntilDue' | 'identityOf'> & {
    readonly identityOf: NonNullable<JobRunnerOptions['identityOf']>
    readonly sleepCapMs?: number
  },
): JobRunner {
  const { sleepCapMs, ...runner } = options
  return new JobRunner({
    ...runner,
    lane: 'identity',
    sleepUntilDue: true,
    pollMs: sleepCapMs ?? options.pollMs ?? IDENTITY_JOB_SLEEP_CAP_MS,
  })
}

/**
 * A workspace's identity notices, turned into its job rows: the listen without a runner. The
 * jobs run wherever lane `identity` runs (the background worker given the seams of every
 * workspace, POD-8092).
 */
export interface IdentityListening {
  /** A schedule failed and no recovery has succeeded since: a notice may have been lost. */
  readonly owed: boolean
  /** Schedule every job due now, as a (re)listen does. */
  recover(): Promise<void>
  stop(): Promise<void>
}

export interface IdentityListeningOptions {
  readonly database: StoreDatabase
  /** This workspace's identity, from the seam. */
  readonly identity: WorkspaceIdentity
  /**
   * The workspace whose job rows the notices become. The seam's own id is the one its notices
   * name, which may differ: a per-tenant machine serves `local` with the cloud's workspace id.
   */
  readonly workspaceId: WorkspaceId
}

/**
 * Listen for this workspace's identity changes and schedule each as its job (section 11.3).
 * Undefined when the identity announces none (`followChanges` absent: a shared database, or a
 * core without `changeNotices`).
 *
 * WHERE, HOSTED (POD-8406): the `machine` process that holds the workspace live, one process per
 * workspace (sticky routing and the holder check), so no notice is scheduled twice; an `api`
 * process holds no such object. A workspace live nowhere is not followed: its member rows catch
 * up at each data load (`openServerIdentity`), and its next live load schedules every job due
 * now. Self-hosted: {@link startIdentityFollowing}, in the process that runs the lane.
 */
export async function listenForIdentityChanges(
  options: IdentityListeningOptions,
): Promise<IdentityListening | undefined> {
  const { database, identity, workspaceId } = options
  const followChanges = identity.followChanges?.bind(identity)
  if (!followChanges) return undefined
  // A schedule failed: until a recovery succeeds, a notice may have been lost.
  let owed = false
  const schedule = async (
    ref:
      | typeof IDENTITY_MEMBERSHIP_CATCH_UP
      | typeof IDENTITY_SEPARATE_INVITATION_EXPIRY
      | typeof IDENTITY_SEPARATE_CODE_EXPIRY,
    due?: JobDue,
  ) => {
    await scheduleJob(database, ref, {
      workspaceId,
      payload: undefined,
      ...(due ? { due } : {}),
    })
  }
  let recovering: Promise<void> | undefined
  function recover(): Promise<void> {
    recovering ??= (async () => {
      try {
        owed = false
        await schedule(IDENTITY_MEMBERSHIP_CATCH_UP)
        await schedule(IDENTITY_SEPARATE_INVITATION_EXPIRY)
        if (identity.sweepsCodes) await schedule(IDENTITY_SEPARATE_CODE_EXPIRY)
      } catch (err) {
        owed = true
        log.error('identity recovery could not schedule its jobs; retried at the next chance', {
          err,
        })
      } finally {
        recovering = undefined
      }
    })()
    return recovering
  }
  const changed = (change: IdentityChange) => {
    // What a failed schedule owes comes due with the next notice that reaches the database.
    if (owed) {
      void recover()
      return
    }
    const scheduled =
      change.kind === 'membership'
        ? schedule(IDENTITY_MEMBERSHIP_CATCH_UP)
        : change.kind === 'invitation'
          ? schedule(IDENTITY_SEPARATE_INVITATION_EXPIRY, { at: change.expiresAt.getTime() })
          : schedule(IDENTITY_SEPARATE_CODE_EXPIRY, { at: change.expiresAt.getTime() })
    scheduled.catch((err) => {
      owed = true
      log.error('an identity change could not be scheduled; recovered at the next chance', {
        kind: change.kind,
        err,
      })
    })
  }
  const following = await followChanges({ changed, listening: () => void recover() })
  let stopping: Promise<void> | undefined
  return {
    get owed() {
      return owed
    },
    recover,
    stop: () => {
      stopping ??= (async () => {
        await following.stop().catch((err) => log.warn('identity unlisten failed', { err }))
        await recovering
      })()
      return stopping
    },
  }
}

/**
 * Listen for this workspace's identity changes and run lane `identity`. Undefined when the
 * identity announces none (`followChanges` absent: a shared database, or a core without
 * `changeNotices`).
 */
export async function startIdentityFollowing(
  options: IdentityFollowingOptions,
): Promise<IdentityFollowing | undefined> {
  const { database, identity, store } = options
  if (!identity.followChanges) return undefined
  if (options.placement === 'inline') {
    const exception = INLINE_LANE_ALLOWLIST.get('identity')
    if (!exception) {
      throw new Error(
        'lane identity runs in a background worker, not in a serving process: start the server ' +
          "with backgroundWorker: { command, identity: 'in-worker' } and hand the same identity " +
          "seam to the command's worker (startBackgroundWorker({ identity }))",
      )
    }
    log.info('lane identity runs in this serving process (temporary)', {
      removedBy: exception.removedBy,
    })
  }
  // The jobs are the store's workspace's (see `IdentityListeningOptions.workspaceId`).
  const workspaceId = store.workspaceId
  let failures = 0
  let listening: IdentityListening | undefined
  // A scan means the workspace database answers again: what a failed schedule owes is due.
  const scanned = () => {
    if (listening?.owed) void listening.recover()
  }
  const ran = (result: JobRunResult) => {
    if (result.workspaceId !== workspaceId) return
    if (result.kind === IDENTITY_MEMBERSHIP_CATCH_UP.kind) {
      if (result.outcome === 'done') failures = 0
      else if (result.outcome === 'failed' || result.outcome === 'parked') {
        failures = result.attempt
      }
    }
    options.onRun?.(result)
  }
  // This seam's workspace only, on this seam; or the runner of every workspace it is given.
  const ownRunner = options.lane
    ? undefined
    : identityJobRunner({
        database,
        workspaces: () => [workspaceId],
        // The following's caller owns this binding until the following stops.
        identityOf: async () => ({ identity, release: () => undefined }),
        workspaceStore: keptJobStore(store),
        ...(options.sleepCapMs === undefined ? {} : { sleepCapMs: options.sleepCapMs }),
        ...(options.kinds ? { kinds: options.kinds } : {}),
        onRun: ran,
        afterScan: scanned,
      })
  options.lane?.onRun(ran)
  options.lane?.afterScan(scanned)
  const runner = ownRunner ?? (options.lane as NonNullable<typeof options.lane>).runner

  ownRunner?.start()
  let started: IdentityListening | undefined
  try {
    started = await listenForIdentityChanges({ database, identity, workspaceId })
  } catch (err) {
    await ownRunner?.close(0)
    throw err
  }
  if (!started) {
    await ownRunner?.close(0)
    return undefined
  }
  listening = started
  let stopping: Promise<void> | undefined
  return {
    status: () => statusOf(failures, started.owed),
    diagnostics: () => runner.diagnostics(),
    recover: () => started.recover(),
    stop: (boundMs = 5_000) => {
      stopping ??= (async () => {
        await started.stop()
        await ownRunner?.close(boundMs)
      })()
      return stopping
    },
  }
}
