/**
 * THE KINDS OF BACKGROUND JOB (POD-7291; POD-6954 design 4.7).
 *
 * A feature declares its kind once, at module load, with `defineJobKind`: its payload's shape,
 * its handler, how much one run may do (`maxItems`), how long a hold lasts, its retry limit and
 * backoff, and what happens at the limit (`park`: the row stays, marked, in the diagnostics;
 * `drop`: the row leaves). A recurring kind never drops or parks: at its limit it logs and goes
 * on at its cadence.
 *
 * A HANDLER is one function, safe to run twice. It keeps its write transactions short: slow work
 * outside a transaction, at most `maxItems` per run, and its LAST transaction finishes the row
 * too (`ctx.commit`), so the finish commits or rolls back with the work. When work is left it
 * returns `more` and runs again at once.
 *
 * WHAT A JOB CHANGES reaches others through the database only: devices by the log tail, machines
 * by a machine command, other server logic by a job scheduled in the same transaction. A kind
 * whose work or follow-up still needs an in-memory request to a daemon is flagged
 * `needsMachineLink` (temporary): it runs only on the main loop of a process with daemon links,
 * and its line in `machine-link-allowlist.ts` names the task that removes the flag.
 */

import type { WorkspaceIdentity } from '@podium/identity'
import type { WorkspaceId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import type { LivePartServices } from '../../live-part'
import type { SessionStore, StoreDatabase } from '../../store'
import type { JobLane } from '../../store/jobs'
import type { MachineQueryService } from '../machine-queries/service'
import type { WorkerMail } from '../notify/mail'
import { MACHINE_LINK_ALLOWLIST } from './machine-link-allowlist'

/** A payload's shape: a zod schema fits. */
export interface JobPayloadSchema<Payload> {
  safeParse(value: unknown): { success: true; data: Payload } | { success: false }
}

/** The payload of a kind that takes none: the row's `payload_json` is NULL. */
export const NO_PAYLOAD: JobPayloadSchema<undefined> = {
  safeParse: (value) =>
    value === undefined ? { success: true, data: undefined } : { success: false },
}

/** What scheduling needs of a kind: its name, its lane and its payload's shape. */
export interface JobKindRef<Payload = unknown> {
  readonly kind: string
  readonly lane: JobLane
  readonly payload: JobPayloadSchema<Payload>
  /** Installation work which a hosted deployment must never schedule. */
  readonly selfHostedOnly?: true
}

/** How a run ends when it did not finish through `ctx.commit`. */
export type JobOutcome =
  /** Nothing left (a recurring kind: run again at its cadence). */
  | 'done'
  /** Work is left: run again at once. */
  | 'more'
  /** Run again at `at` (epoch milliseconds) or after `delayMs`. */
  | { readonly again: { readonly at?: number; readonly delayMs?: number } }

/**
 * What a machine-link run holds of its workspace (POD-8092, POD-8167): its api services and the
 * live services the machine-link kinds still read, until the last task named in
 * `MACHINE_LINK_ALLOWLIST` removes the lane. Named from `live-part.ts`: the machine process's
 * live services (`live/live-services.ts`) are one.
 */
export interface JobMachineParts {
  readonly workspaceId: WorkspaceId
  readonly services: ApiServices
  readonly live: LivePartServices
}

/** What a handler is given. */
export interface JobRunContext<Payload> {
  readonly kind: string
  readonly key: string
  /** The workspace the job is for; `undefined` for an install-level job. */
  readonly workspaceId: WorkspaceId | undefined
  /** That workspace's store, built as a request builds it; `undefined` for an install job. */
  readonly store: SessionStore | undefined
  readonly database: StoreDatabase
  /**
   * On lane `machine-link` (a kind flagged `needsMachineLink`), the job's workspace's api and live
   * services, held for the run in the machine process that holds the workspace with a daemon
   * link (POD-8092); `undefined` on every other lane (POD-7842, design D8).
   */
  readonly machine: JobMachineParts | undefined
  /**
   * THE JOB'S WORKSPACE'S API SERVICES (POD-8471): what a request of the workspace may reach,
   * database writes, machine commands and machine queries only, never a session object or a
   * daemon link. Composed on the first ask and kept with the workspace's store for as long as
   * the process holds it: the data composition's in a server process, the background worker's
   * own otherwise. `undefined` for an install job, and where the runner offers none.
   */
  readonly services: (() => Promise<ApiServices>) | undefined
  /**
   * The workspace's machine queries (POD-8030), on every lane; `undefined` for an install job. A
   * process without the machine's link passes the query to the link holder: the job never moves,
   * only its question to the machine does.
   */
  readonly machineQueries: Pick<MachineQueryService, 'ask'> | undefined
  /**
   * The workspace's identity on lane `identity` (a kind flagged `needsIdentity`, which runs in
   * the process that holds the identity seam, POD-7947); `undefined` on every other lane.
   */
  readonly identity: WorkspaceIdentity | undefined
  readonly mail?: WorkerMail
  readonly payload: Payload
  /** 1 on the first run; raised by every claim, crashes included. */
  readonly attempt: number
  /** How much one run may do. */
  readonly maxItems: number
  /**
   * Fires when the run must stop: its hold was lost (another process took the row over) or this
   * process is stopping. A late finish changes nothing either way.
   */
  readonly signal: AbortSignal
  /** A held loop's bounded write: commit it only while this run still owns the live hold. */
  checkpoint<T>(write: () => Promise<T>): Promise<T>
  /**
   * Run `write` in ONE transaction with this run's finish, so both commit or neither does: the
   * handler's last write transaction. `outcome` may depend on what `write` returned. When the
   * row is no longer this run's (another process took it over), the finish throws and the
   * transaction rolls back, `write`'s changes included.
   */
  commit<T>(
    write: () => Promise<T>,
    outcome: JobOutcome | ((value: T) => JobOutcome),
  ): Promise<undefined>
}

export interface JobKindDefinition<Payload = unknown> {
  /** `<feature>.<what>`, unique. */
  readonly kind: string
  readonly payload: JobPayloadSchema<Payload>
  /** Checked when given (a {@link JobKindRef} spread in): follows the two flags below. */
  readonly lane?: JobLane
  /** The bound on one run's work, which keeps its transactions short. */
  readonly maxItems: number
  /** How long a claim holds the row. A held kind renews it; any other finishes within it. */
  readonly holdMs?: number
  /** Failures before the limit, and the backoff between them. */
  readonly retry?: {
    readonly limit: number
    readonly baseMs?: number
    readonly maxMs?: number
  }
  /** At the retry limit: `park` (kept, marked, in the diagnostics) or `drop`. Default `park`. */
  readonly atLimit?: 'park' | 'drop'
  /** A recurring kind: `done` means "again after `everyMs`", and it never parks or drops. */
  readonly recurring?: { readonly everyMs: number }
  /**
   * A held kind keeps its row while it runs (a long poll): the runner renews the hold and fires
   * `ctx.signal` when a renewal fails.
   */
  readonly held?: boolean
  /**
   * At a stop, a run still going after the stop bound keeps its hold instead of being handed
   * back due now. For a kind whose run sends an effect outside the database that cannot be
   * called back (a token renewal): the row then waits out its hold like a crash, so no other
   * process repeats the effect while the first may still land (POD-8106).
   */
  readonly keepHoldAtStop?: true
  /**
   * TEMPORARY: the kind's work or its follow-up still needs a request to a daemon over this
   * process's link. It runs only on the main loop of a process with daemon links, measured
   * against the loop budget. `removedBy` names the task that removes the flag; the kind needs a
   * line in `machine-link-allowlist.ts`.
   */
  readonly needsMachineLink?: { readonly removedBy: string }
  /**
   * The kind's work reads or writes a SEPARATE identity database through the workspace's
   * identity seam (`ctx.identity`, POD-7947): it runs only in the process that holds the seam.
   * Not temporary: with identity in a database of its own, only that process can reach it.
   */
  readonly needsIdentity?: true
  /**
   * THE KIND RUNS WHILE ITS WORKSPACE IS SUSPENDED (POD-8491): the due scan passes over every
   * other kind's rows of a workspace suspended at level `suspended` or `deleting` until the
   * suspension is lifted. Such a kind's writes must pass the suspension: it opens them as system
   * writes (`systemWriteQueries` with the pass of `workspace-lifecycle.ts`, as `usage.measure`
   * does), its file listed in `workspace-lifecycle-system-write.test.ts`. Except for the identity
   * seam, which needs a store to apply membership events, it holds no store:
   * `ctx.store` is undefined, since no host loads a suspended workspace; it works through
   * `ctx.database` by the workspace's id, and `ctx.commit` runs in that workspace's context.
   */
  readonly runsWhileSuspended?: true
  /** Run once. Return the outcome, unless `ctx.commit` already finished the row. */
  run(ctx: JobRunContext<Payload>): Promise<JobOutcome | undefined>
}

/** A kind with every default filled in. */
export interface JobKind<Payload = unknown>
  extends JobKindDefinition<Payload>,
    JobKindRef<Payload> {
  readonly holdMs: number
  readonly retry: { readonly limit: number; readonly baseMs: number; readonly maxMs: number }
  readonly atLimit: 'park' | 'drop'
  readonly lane: JobLane
}

/** A hold's default length: long enough for one bounded run, short enough to recover. */
export const DEFAULT_JOB_HOLD_MS = 60_000
export const DEFAULT_JOB_RETRY = { limit: 8, baseMs: 1_000, maxMs: 10 * 60_000 } as const

export interface JobKinds {
  define<Payload>(definition: JobKindDefinition<Payload>): JobKind<Payload>
  get(kind: string): JobKind | undefined
  all(): readonly JobKind[]
}

/**
 * A registry. `allowlist` is the flag allowlist a flagged kind must be on; tests pass their own.
 */
export function createJobKinds(
  allowlist: ReadonlyMap<string, string> = MACHINE_LINK_ALLOWLIST,
): JobKinds {
  const kinds = new Map<string, JobKind>()
  return {
    define<Payload>(definition: JobKindDefinition<Payload>): JobKind<Payload> {
      if (kinds.has(definition.kind)) {
        throw new Error(`job kind '${definition.kind}' is defined twice`)
      }
      if (!(definition.maxItems >= 1)) {
        throw new Error(`job kind '${definition.kind}' needs a maxItems of at least 1`)
      }
      if (definition.recurring && definition.atLimit === 'drop') {
        throw new Error(`job kind '${definition.kind}' is recurring and so never drops`)
      }
      if (definition.needsMachineLink && definition.needsIdentity) {
        throw new Error(
          `job kind '${definition.kind}' cannot need both a machine link and identity`,
        )
      }
      const lane: JobLane = definition.needsMachineLink
        ? 'machine-link'
        : definition.needsIdentity
          ? 'identity'
          : 'worker'
      if (definition.lane !== undefined) {
        if (definition.lane !== lane) {
          throw new Error(`job kind '${definition.kind}' declares lane ${definition.lane}`)
        }
      }
      if (definition.needsMachineLink) {
        const removedBy = allowlist.get(definition.kind)
        if (removedBy === undefined) {
          throw new Error(
            `job kind '${definition.kind}' is flagged needsMachineLink but has no line in ` +
              'modules/jobs/machine-link-allowlist.ts',
          )
        }
        if (removedBy !== definition.needsMachineLink.removedBy) {
          throw new Error(
            `job kind '${definition.kind}' names ${definition.needsMachineLink.removedBy} as the ` +
              `task that removes its flag; the allowlist names ${removedBy}`,
          )
        }
      }
      const kind: JobKind<Payload> = {
        ...definition,
        holdMs: definition.holdMs ?? DEFAULT_JOB_HOLD_MS,
        retry: {
          limit: definition.retry?.limit ?? DEFAULT_JOB_RETRY.limit,
          baseMs: definition.retry?.baseMs ?? DEFAULT_JOB_RETRY.baseMs,
          maxMs: definition.retry?.maxMs ?? DEFAULT_JOB_RETRY.maxMs,
        },
        atLimit: definition.atLimit ?? 'park',
        lane,
      }
      kinds.set(kind.kind, kind as JobKind)
      return kind
    },
    get: (kind) => kinds.get(kind),
    all: () => [...kinds.values()],
  }
}

/** The server's own kinds. */
export const jobKinds: JobKinds = createJobKinds()

/** Declare a kind with the server. One call per kind, at module load. */
export function defineJobKind<Payload>(definition: JobKindDefinition<Payload>): JobKind<Payload> {
  return jobKinds.define(definition)
}

/** The delay before the next try after `attempt` failed: doubling, capped, with jitter. */
export function backoffMs(kind: Pick<JobKind, 'retry'>, attempt: number, random = Math.random) {
  const exponent = Math.max(0, Math.min(30, attempt - 1))
  const raw = Math.min(kind.retry.maxMs, kind.retry.baseMs * 2 ** exponent)
  // Up to a fifth less, so retries of many rows spread out.
  return Math.max(0, Math.round(raw * (1 - random() * 0.2)))
}
