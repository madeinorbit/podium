/**
 * THE WORKSPACE LIFECYCLE (POD-8490; POD-7368 decided the shape): whether a workspace may be
 * used, recorded in the database this server owns (the pools' database; the hosted platform's
 * own database is a separate one, so the authority is here).
 *
 * - `provision(id)` records the workspace: its `sync_feed` row (the row every write of it
 *   locks), its `workspace_state` row, its housekeeping jobs and a `provisioned` event, in one
 *   global transaction. Idempotent. `StoreDatabase.provisionWorkspace` delegates here, so every
 *   way a workspace is created records it.
 * - `suspend(id, …)` and `lift(id, kind, by)` set and clear one actor's kind of suspension
 *   (`billing`, `abuse`; `deletion` belongs to the deletion and purge tasks). The workspace's
 *   effective level is its strongest row's; while it is `suspended` (or `deleting`) the
 *   workspace's write lock refuses every write that is not a system write
 *   (`WorkspaceSuspendedError`). The change, the derived `sync_feed.suspended_level` and the
 *   event commit together, in the workspace's SYSTEM WRITE: it takes the workspace's lock
 *   without the suspension check, so it waits for a write in flight and runs on a suspended
 *   workspace. After the commit every process hears it (the `workspace-state` wake-up).
 * - `stateOf(id)` and `statesOf(ids)` read the state in one statement.
 *
 * No timer and no copy in memory: every reader reads the rows (docs/agents/server-data.md).
 * Refusing requests, sockets and jobs of a suspended workspace is POD-8491's; the read-only
 * level's behaviour POD-8493's; the purge and `deleting` POD-8495's.
 *
 * THE SYSTEM WRITE PASS (`systemWrite`, POD-7368 Q4) is minted here, once per process, and
 * goes only to this module's functions and to the files `workspace-lifecycle.test.ts` lists.
 */

import { randomUUID } from 'node:crypto'
import type { BlobKey } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { z } from 'zod'
import type { BlobDeletionTargets } from './modules/files/immediate-blob-deletions'
import { seedHousekeepingJobs } from './modules/housekeeping/schedule'
import type { JobKindRef } from './modules/jobs/kinds'
import { scheduleJob } from './modules/jobs/schedule'
import { USAGE_MEASURE_JOB } from './modules/usage/measure-ref'
import type { StoreDatabase } from './store'
import { provisionImportingFeed, provisionWorkspaceFeed } from './store/database'
import { afterCommit } from './store/executor/executor'
import {
  systemWriteQueries,
  type WorkspaceQueries,
  workspaceQueries,
} from './store/executor/sync-drizzle'
import { mintSystemWrite, type SystemWrite } from './store/executor/transaction-context'
import { UploadChargeStatements } from './store/upload-charges'
import {
  type LifecycleEvent,
  type StoredWorkspaceState,
  SUSPENSION_KINDS,
  type SuspensionKind,
  type SuspensionLevel,
  strongestLevel,
  WorkspaceLifecycleStatements,
  writeRefusingLevel,
} from './store/workspace-lifecycle'
import { storedBytesOf, WorkspaceUsageStatements } from './store/workspace-usage'
import type { SuspensionAnswer, WorkspaceAdmission } from './workspace-host'

export {
  SUSPENSION_KINDS,
  SUSPENSION_LEVELS,
  type SuspensionKind,
  type SuspensionLevel,
} from './store/workspace-lifecycle'

/**
 * THE SYSTEM WRITE PASS OF THIS PROCESS. A transaction that carries it takes a suspended
 * workspace's lock (`transaction-context.ts`). Import it only from a file the allowlist in
 * `workspace-lifecycle.test.ts` names; it is never part of a request's context.
 */
export const systemWrite: SystemWrite = mintSystemWrite()

/** A workspace's effective level: `none` while nothing suspends it. */
export type WorkspaceLevel = 'none' | SuspensionLevel

/** One suspension of a workspace, as {@link WorkspaceLifecycle.stateOf} reports it. */
export interface WorkspaceSuspension {
  readonly kind: SuspensionKind
  readonly level: SuspensionLevel
  readonly reason: string
  readonly setBy: string
  readonly setAt: number
}

/** What the service knows of one workspace. */
export interface WorkspaceState {
  /** Whether it was ever provisioned. */
  readonly exists: boolean
  /** When its purge finished (POD-8495); null while it has data. */
  readonly deletedAt: number | null
  readonly suspensions: readonly WorkspaceSuspension[]
  /** The strongest suspension's level, `none` without one. */
  readonly level: WorkspaceLevel
}

/** Latest storage reading plus accepted bytes; measuredAt is null until a usage row exists. */
export interface WorkspaceUsage {
  readonly machines: number
  readonly storedBytes: number
  readonly measuredAt: string | null
}

export type UploadReservation =
  | { readonly ok: true }
  | { readonly ok: false; readonly current: number }

function byteCount(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError('upload bytes and limits must be non-negative safe integers')
}

// One row per scheduled workspace. The key is unique per request so even a worker
// already holding a cancelled job can never start or finish a replacement job.
// Claim and renewal move jobs.due_at, so preserve the original deadline in the payload.
export const WORKSPACE_PURGE = {
  kind: 'workspace.purge',
  lane: 'worker',
  payload: z.object({ dueAt: z.number().int() }),
} as const

export interface DeletionNotice {
  readonly workspaceId: WorkspaceId
  /** Null on cancellation. */
  readonly dueAt: number | null
}

/** The levels {@link WorkspaceLifecycle.suspend} sets: `deleting` is the purge's own. */
export type SettableLevel = Exclude<SuspensionLevel, 'deleting'>

export interface SuspendRequest {
  readonly kind: SuspensionKind
  readonly level: SettableLevel
  /** Why, in the actor's words: shown to the operator and on the account page. */
  readonly reason: string
  /** Who: `operator:<id>`, `platform`, … */
  readonly by: string
}

/** A committed lifecycle event, delivered by a durable hosted plugin job. */
export interface SuspensionChange {
  readonly id: string
  readonly workspaceId: WorkspaceId
  readonly event: 'suspended' | 'suspension lifted'
  readonly kind: SuspensionKind
  readonly reason: string
  readonly at: number
}

/** Why the lifecycle refused a change. Nothing was written. */
export type LifecycleRefusalCode =
  | 'workspace_not_provisioned'
  | 'suspension_invalid'
  | 'suspension_deleting'
  /** The id is a purged workspace's tombstone (POD-8495): it is never provisioned again. */
  | 'workspace_deleted'
  /** An import names a workspace this server already has (POD-9039). */
  | 'workspace_exists'
  /** An import step names a workspace that is not being imported (POD-9039). */
  | 'workspace_not_importing'

/** A change the lifecycle refuses, in words for the caller. Nothing was written. */
export class LifecycleRefusal extends Error {
  constructor(
    readonly code: LifecycleRefusalCode,
    message: string,
  ) {
    super(message)
    this.name = 'LifecycleRefusal'
  }
}

const SETTABLE_LEVELS: readonly SettableLevel[] = Object.freeze(['read_only', 'suspended'])

/** What a member of a workspace being imported is told (POD-9039). */
export const IMPORTING_REASON = 'This workspace is being moved to this server.'

/**
 * WHAT A STATE REFUSES (POD-8491): `deleted` for a workspace at level `deleting` or whose purge
 * finished, `suspended` with its strongest suspension at level `suspended`, else nothing. Level
 * `read_only` is not refused here (POD-8493).
 */
export function stateRefusal(
  state: WorkspaceState,
):
  | { readonly refused: 'workspace_deleted' }
  | { readonly refused: 'workspace_suspended'; readonly suspension: SuspensionAnswer }
  | undefined {
  if (!state.exists) return undefined
  if (state.deletedAt !== null || state.level === 'deleting')
    return { refused: 'workspace_deleted' }
  if (state.level !== 'suspended') return undefined
  // The strongest: the first suspension at the workspace's level, in the kinds' own order.
  const strongest = [...state.suspensions]
    .filter((row) => row.level === 'suspended')
    .sort((a, b) => SUSPENSION_KINDS.indexOf(a.kind) - SUSPENSION_KINDS.indexOf(b.kind))[0]
  return {
    refused: 'workspace_suspended',
    suspension: { kind: strongest?.kind ?? 'billing', message: strongest?.reason ?? '' },
  }
}

/** Whether `error` is, or wraps, the Postgres driver's refusal of a workspace with no feed row. */
function missingFeedRow(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 8; depth++) {
    if (at.name === 'WorkspaceFeedRowMissingError') return true
    at = at.cause
  }
  return false
}

const notProvisioned = (id: WorkspaceId) =>
  new LifecycleRefusal(
    'workspace_not_provisioned',
    `workspace ${id} is not provisioned: there is no such workspace to suspend.`,
  )

/** See the module comment. One per database ({@link StoreDatabase.workspaceLifecycle}). */
export class WorkspaceLifecycle {
  private readonly statements: WorkspaceLifecycleStatements
  private readonly suspensionJobs = new Map<SuspensionKind, JobKindRef<SuspensionChange>>()
  private deletionNotice?: (notice: DeletionNotice) => Promise<void>
  private readonly usage: WorkspaceUsageStatements
  private readonly uploadCharges: UploadChargeStatements

  constructor(
    private readonly database: StoreDatabase,
    private readonly clock: () => number = Date.now,
  ) {
    this.statements = new WorkspaceLifecycleStatements(database.queries.db)
    this.usage = new WorkspaceUsageStatements(database.queries.db)
    this.uploadCharges = new UploadChargeStatements(database.queries.db)
  }

  /**
   * Register a hosted plugin's worker job at boot. Its row is written in the SAME pools
   * transaction as the lifecycle event. Install-level work can run while the workspace is
   * suspended; the payload names its event, and the plugin deduplicates delivery by that id.
   * No platform database call or mail effect is made in this transaction.
   */
  queueSuspensionChanges(kind: SuspensionKind, job: JobKindRef<SuspensionChange>): void {
    if (job.lane !== 'worker') throw new Error('suspension notices require a worker job')
    if (this.suspensionJobs.has(kind))
      throw new Error(`suspension job for ${kind} registered twice`)
    this.suspensionJobs.set(kind, job)
  }

  hasSuspensionJob(kind: SuspensionKind): boolean {
    return this.suspensionJobs.has(kind)
  }

  /** Persist the attributed request before the process drops its workspace. */
  async recordDrain(id: WorkspaceId, by: string, holderId: string): Promise<void> {
    await this.database.queries.createOrJoinTransaction(async () => {
      const state = await this.stateOf(id)
      if (!state.exists) throw notProvisioned(id)
      await this.event(id, { event: 'drain requested', at: this.clock(), by, detail: holderId })
    })
  }

  /**
   * Record `id` as a workspace: its feed row, its state row, its housekeeping jobs and, the
   * first time only, a `provisioned` event. One global transaction (joined when one is open).
   * Idempotent: a provisioned workspace keeps its feed identity, its state row and its jobs'
   * due dates.
   */
  async provision(id: WorkspaceId, by = 'service'): Promise<void> {
    const queries = this.database.queries
    await queries.createOrJoinTransaction(async () => {
      // A purged workspace's id is its tombstone (POD-8495): provisioning it again would mint a
      // new feed row for an id whose history says it was deleted.
      const [known] = (await this.statements.states([id])).values()
      if (known !== undefined && known.deletedAt !== null) {
        throw new LifecycleRefusal(
          'workspace_deleted',
          `workspace ${id} was deleted; its id is never provisioned again.`,
        )
      }
      const at = this.clock()
      await provisionWorkspaceFeed(queries.db).run({
        workspaceId: id,
        feedId: randomUUID(),
        epoch: randomUUID(),
        mintedAt: at,
      })
      if (await this.statements.insertState(id, at)) {
        await this.event(id, { event: 'provisioned', at, by })
      }
      await seedHousekeepingJobs(this.database, id)
    })
  }

  /**
   * Set `id`'s suspension of `request.kind` to `request.level`, replacing that kind's earlier
   * one; the other kinds' rows are untouched. Idempotent: the same level and reason again
   * changes nothing. Returns whether anything changed. A write in flight finishes first; one
   * that waits for the workspace's lock behind this is refused once it commits.
   */
  async suspend(id: WorkspaceId, request: SuspendRequest): Promise<boolean> {
    if (
      request.kind === 'deletion' ||
      request.kind === 'importing' ||
      !SUSPENSION_KINDS.includes(request.kind)
    ) {
      throw new LifecycleRefusal(
        'suspension_invalid',
        `cannot set suspension kind '${request.kind}' here`,
      )
    }
    if (!SETTABLE_LEVELS.includes(request.level)) {
      throw new LifecycleRefusal(
        'suspension_invalid',
        `a suspension is set at level read_only or suspended, not '${request.level}'`,
      )
    }
    return await this.inSystemWrite(id, async (queries) => {
      const existing = await this.statements.suspension(id, request.kind)
      if (existing?.level === 'deleting') {
        throw new LifecycleRefusal(
          'suspension_deleting',
          `workspace ${id} is being deleted; its ${request.kind} suspension cannot change.`,
        )
      }
      if (existing?.level === request.level && existing.reason === request.reason) return false
      const at = this.clock()
      await this.statements.upsertSuspension(id, { ...request, at })
      await this.writeDerivedLevel(id, queries)
      await this.event(id, {
        event: 'suspended',
        at,
        by: request.by,
        kind: request.kind,
        level: request.level,
        detail: request.reason,
      })
      return true
    })
  }

  /**
   * Clear `id`'s suspension of `kind`; the other kinds' rows keep the workspace at their level.
   * Idempotent: lifting a kind it does not have changes nothing. A `deleting` suspension is
   * never lifted. Returns whether anything changed.
   */
  async lift(id: WorkspaceId, kind: SuspensionKind, by: string): Promise<boolean> {
    if (!SUSPENSION_KINDS.includes(kind)) {
      throw new LifecycleRefusal('suspension_invalid', `unknown suspension kind '${kind}'`)
    }
    return await this.inSystemWrite(id, async (queries) => {
      const existing = await this.statements.suspension(id, kind)
      if (existing === undefined) return false
      if (existing.level === 'deleting') {
        throw new LifecycleRefusal(
          'suspension_deleting',
          `workspace ${id} is being deleted; that cannot be lifted.`,
        )
      }
      if (kind === 'deletion') {
        throw new LifecycleRefusal(
          'suspension_invalid',
          'Use cancelDeletion to lift a scheduled deletion.',
        )
      }
      if (kind === 'importing') {
        throw new LifecycleRefusal(
          'suspension_invalid',
          'An import is lifted by its own finish (the workspace package importer), never by hand.',
        )
      }
      await this.statements.deleteSuspension(id, kind)
      await this.writeDerivedLevel(id, queries)
      // THE ROWS THE DUE SCAN PASSED OVER run now (POD-8491): every runner hears the
      // workspace's job wake-up after the commit, a sleeping one included.
      afterCommit(() => this.database.wakeUps.publishJob(id), 'job wake-up after a lift')
      await this.event(id, {
        event: 'suspension lifted',
        at: this.clock(),
        by,
        kind,
        level: existing.level,
        detail: existing.reason,
      })
      return true
    })
  }

  /**
   * THE START OF AN IMPORT (POD-9039, `modules/workspace-package/importer.ts`): `id` is
   * provisioned with a NEW feed identity and an empty change log, born suspended `importing` at
   * level `suspended`, with its state row, its housekeeping jobs (passed over while it is
   * suspended), `provisioned` and `import started` (detail: the package), all in ONE global
   * transaction. Answers `importing` without writing when `id` is already being imported (the
   * importer then checks it is the same package); refuses any other existing workspace, a
   * deleted one included.
   */
  async beginImport(id: WorkspaceId, by: string, detail: string): Promise<'begun' | 'importing'> {
    const queries = this.database.queries
    return await queries.createOrJoinTransaction(async () => {
      const [known] = (await this.statements.states([id])).values()
      if (known !== undefined) {
        if (known.deletedAt === null && known.suspensions.some((s) => s.kind === 'importing')) {
          if (known.suspensions.some((s) => s.kind === 'deletion' && s.level === 'deleting')) {
            throw new LifecycleRefusal(
              'workspace_exists',
              `workspace ${id} is an aborted import still being removed; finish its abort first.`,
            )
          }
          return 'importing'
        }
        throw new LifecycleRefusal(
          known.deletedAt === null ? 'workspace_exists' : 'workspace_deleted',
          known.deletedAt === null
            ? `workspace ${id} already exists on this server and is not being imported.`
            : `workspace ${id} was deleted on this server; its id is never provisioned again.`,
        )
      }
      if ((await this.database.readWorkspaceFeedIdentity(id)) !== null) {
        throw new LifecycleRefusal(
          'workspace_exists',
          `workspace ${id} already exists on this server and is not being imported.`,
        )
      }
      const at = this.clock()
      await provisionImportingFeed(queries.db).run({
        workspaceId: id,
        feedId: randomUUID(),
        epoch: randomUUID(),
        mintedAt: at,
      })
      await this.statements.insertState(id, at)
      const row = {
        kind: 'importing',
        level: 'suspended',
        reason: IMPORTING_REASON,
        by,
        at,
      } as const
      await this.statements.upsertSuspension(id, row)
      await this.event(id, { event: 'provisioned', at, by })
      await this.event(id, { ...row, event: 'import started', detail })
      await seedHousekeepingJobs(this.database, id)
      afterCommit(() => this.database.wakeUps.publishWorkspaceState(id), 'workspace state wake-up')
      return 'begun'
    })
  }

  /**
   * An import step's system write (POD-9039): `change` runs in `id`'s system write, which passes
   * its `importing` suspension, and is refused unless `id` is being imported and not aborted.
   */
  async inImport<T>(
    id: WorkspaceId,
    change: (queries: WorkspaceQueries) => Promise<T>,
    purpose?: 'import-part',
  ): Promise<T> {
    let result: T | undefined
    await this.inSystemWrite(
      id,
      async (queries, state) => {
        this.importingRow(id, state)
        result = await change(queries)
        return false
      },
      purpose,
    )
    return result as T
  }

  /**
   * THE END OF AN IMPORT (POD-9039): in `id`'s system write, `write` (the importer's last writes),
   * then the `importing` suspension is lifted, the derived level written and `import finished`
   * recorded. After the commit every runner hears the workspace's job wake-up, so the jobs the
   * import scheduled and the housekeeping seeded run. A storage count is due at once: the one
   * seeded when the import began saw few of its files (POD-9213). False when `id` is no longer importing (a
   * repeated finish), and nothing is written.
   */
  async finishImport(
    id: WorkspaceId,
    by: string,
    detail: string,
    write: (queries: WorkspaceQueries) => Promise<void>,
  ): Promise<boolean> {
    return await this.inSystemWrite(id, async (queries, state) => {
      const row = state.suspensions.find((s) => s.kind === 'importing')
      if (row === undefined) return false
      this.importingRow(id, state)
      await write(queries)
      await this.statements.deleteSuspension(id, 'importing')
      await this.writeDerivedLevel(id, queries)
      await this.usage.owe(id)
      await scheduleJob(this.database, USAGE_MEASURE_JOB, {
        workspaceId: id,
        key: id,
        payload: undefined,
      })
      afterCommit(() => this.database.wakeUps.publishJob(id), 'job wake-up after an import')
      await this.event(id, {
        event: 'import finished',
        at: this.clock(),
        by,
        kind: 'importing',
        level: row.level,
        detail,
      })
      return true
    })
  }

  /**
   * THE FIRST STEP OF AN IMPORT'S ABORT (POD-9039): in `id`'s system write a `deletion`
   * suspension at level `deleting` and `purge_started_at`, which every process drains and the
   * engines' audit guards admit a purge by, and `import aborted`. From here the import cannot
   * finish. `resuming` when an earlier abort got this far.
   */
  async startImportAbort(id: WorkspaceId, by: string): Promise<'started' | 'resuming'> {
    let result: 'started' | 'resuming' = 'resuming'
    await this.inSystemWrite(id, async (queries, state) => {
      if (!state.suspensions.some((s) => s.kind === 'importing')) {
        throw new LifecycleRefusal(
          'workspace_not_importing',
          `workspace ${id} is not being imported; an import abort removes only an import.`,
        )
      }
      if (state.suspensions.some((s) => s.kind === 'deletion' && s.level === 'deleting')) {
        return false
      }
      const at = this.clock()
      const row = { kind: 'deletion', level: 'deleting', reason: 'import aborted', by, at } as const
      await this.statements.upsertSuspension(id, row)
      await this.statements.markPurgeStarted(id, at)
      await this.writeDerivedLevel(id, queries)
      await this.event(id, { ...row, event: 'import aborted' })
      result = 'started'
      return true
    })
    return result
  }

  /**
   * THE LAST STEP OF AN IMPORT'S ABORT (POD-9039): in `id`'s system write, `deleteFeed` (the
   * purge's last delete), then its suspension and state rows. The id is free for another import;
   * its history stays. False when nothing is left (a repeat).
   */
  async forgetAbortedImport(
    id: WorkspaceId,
    deleteFeed: (queries: WorkspaceQueries) => Promise<void>,
  ): Promise<boolean> {
    const [known] = (await this.statements.states([id])).values()
    if (known === undefined) return false
    return await this.inSystemWrite(id, async (queries, state) => {
      const deleting = state.suspensions.some(
        (s) => s.kind === 'deletion' && s.level === 'deleting',
      )
      if (!deleting || !state.suspensions.some((s) => s.kind === 'importing')) {
        throw new LifecycleRefusal(
          'workspace_not_importing',
          `workspace ${id} is not an aborted import.`,
        )
      }
      await deleteFeed(queries)
      await this.statements.forgetAbortedImport(id)
      return true
    })
  }

  private importingRow(id: WorkspaceId, state: StoredWorkspaceState) {
    const row = state.suspensions.find((s) => s.kind === 'importing')
    const aborted = state.suspensions.some((s) => s.kind === 'deletion' && s.level === 'deleting')
    if (row === undefined || aborted || state.deletedAt !== null) {
      throw new LifecycleRefusal(
        'workspace_not_importing',
        aborted
          ? `the import of workspace ${id} was aborted.`
          : `workspace ${id} is not being imported.`,
      )
    }
    return row
  }

  /** The hosted API sends owner mail after commit, for operator and account requests alike. */
  onDeletionChange(notify: (notice: DeletionNotice) => Promise<void>): void {
    this.deletionNotice = notify
  }

  async scheduleDeletion(
    id: WorkspaceId,
    request: { by: string; graceMs: number },
  ): Promise<boolean> {
    const { by, graceMs } = request
    return this.inSystemWrite(id, async (queries, state) => {
      if (this.cancellableDeletion(id, state)) return false
      const at = this.clock()
      const dueAt = at + graceMs
      if (
        !Number.isSafeInteger(graceMs) ||
        graceMs < 0 ||
        !Number.isFinite(new Date(dueAt).getTime())
      ) {
        throw new LifecycleRefusal(
          'suspension_invalid',
          'Provide a non-negative graceMs within the date range.',
        )
      }
      const reason = `Scheduled for deletion on ${new Date(dueAt).toISOString()}`
      const row = { kind: 'deletion', level: 'suspended', reason, by, at } as const
      await this.statements.upsertSuspension(id, row)
      await this.writeDerivedLevel(id, queries)
      await scheduleJob(this.database, WORKSPACE_PURGE, {
        workspaceId: id,
        key: randomUUID(),
        payload: { dueAt },
        due: { at: dueAt },
      })
      await this.event(id, { ...row, event: 'deletion scheduled', detail: reason })
      this.notifyDeletion({ workspaceId: id, dueAt })
      return true
    })
  }

  async cancelDeletion(id: WorkspaceId, by: string): Promise<boolean> {
    return this.inSystemWrite(id, async (queries, state) => {
      const row = this.cancellableDeletion(id, state)
      if (!row) return false
      const [job] = await this.database.jobs.ofKind(id, WORKSPACE_PURGE.kind, 1)
      if (job) await this.database.jobs.cancel(id, WORKSPACE_PURGE.kind, job.key)
      await this.statements.deleteSuspension(id, 'deletion')
      await this.writeDerivedLevel(id, queries)
      afterCommit(
        () => this.database.wakeUps.publishJob(id),
        'job wake-up after deletion cancellation',
      )
      await this.event(id, {
        event: 'deletion cancelled',
        at: this.clock(),
        by,
        kind: 'deletion',
        level: row.level,
        detail: row.reason,
      })
      this.notifyDeletion({ workspaceId: id, dueAt: null })
      return true
    })
  }

  /** First step of workspace.purge. Call with the claimed key before any destructive work.
   * The same workspace lock serializes this decision with cancel and reschedule. */
  async startPurge(id: WorkspaceId, key: string): Promise<'started' | 'resuming' | 'cancelled'> {
    let result: 'started' | 'resuming' | 'cancelled' = 'cancelled'
    await this.inSystemWrite(id, async (queries, state) => {
      const row = state.suspensions.find((s) => s.kind === 'deletion')
      if (!row || state.deletedAt !== null) return false
      const job = await this.database.jobs.get(id, WORKSPACE_PURGE.kind, key)
      if (!job) return false
      if (row.level === 'deleting') {
        result = 'resuming'
        return false
      }
      const { dueAt } = WORKSPACE_PURGE.payload.parse(JSON.parse(job.payloadJson ?? 'null'))
      const at = this.clock()
      if (at < dueAt) throw new Error('The workspace deletion grace period has not ended.')
      const change = { kind: 'deletion', level: 'deleting', by: 'purge', at } as const
      await this.statements.upsertSuspension(id, { ...change, reason: row.reason })
      await this.statements.markPurgeStarted(id, at)
      await this.writeDerivedLevel(id, queries)
      await this.event(id, { ...change, event: 'purge started' })
      result = 'started'
      return true
    })
    return result
  }

  /**
   * THE PURGE'S LAST WRITE (POD-8495 step 6): `deleted_at` and the `purge finished` event with its
   * detail. Called inside the purge's own system write, in the transaction that deletes the
   * workspace's feed row, so the tombstone and the end of its data commit together. False when
   * `deleted_at` was already set (a repeat), and then nothing is written.
   */
  async markPurged(id: WorkspaceId, detail: string): Promise<boolean> {
    return await this.inSystemWrite(id, async () => {
      const at = this.clock()
      if (!(await this.statements.markDeleted(id, at))) return false
      await this.event(id, {
        event: 'purge finished',
        at,
        by: 'purge',
        kind: 'deletion',
        level: 'deleting',
        detail,
      })
      return true
    })
  }

  /**
   * The deleted workspace's files are gone too (POD-8495, `workspace.purge-blobs`):
   * `blobs_removed_at` and the `blobs removed` event, in a GLOBAL transaction (the workspace has
   * no feed row to lock any more). False when it was already set, and nothing is written.
   */
  async markBlobsRemoved(id: WorkspaceId, detail: string): Promise<boolean> {
    let changed = false
    await this.database.queries.createOrJoinTransaction(async () => {
      const at = this.clock()
      if (!(await this.statements.markBlobsRemoved(id, at))) return
      await this.event(id, { event: 'blobs removed', at, by: 'purge', detail })
      changed = true
    })
    return changed
  }

  private cancellableDeletion(id: WorkspaceId, state: StoredWorkspaceState) {
    const row = state.suspensions.find((s) => s.kind === 'deletion')
    if (row?.level === 'deleting' || state.deletedAt !== null)
      throw new LifecycleRefusal(
        'suspension_deleting',
        `Deletion of workspace ${id} has already started.`,
      )
    return row
  }

  private notifyDeletion(notice: DeletionNotice): void {
    const notify = this.deletionNotice
    if (notify) afterCommit(() => notify(notice), 'workspace deletion owner mail')
  }

  /** What the service knows of `id`, in one read. */
  async stateOf(id: WorkspaceId): Promise<WorkspaceState> {
    return (await this.statesOf([id])).get(id) as WorkspaceState
  }

  /**
   * WHETHER A HOST MAY LOAD `id` (POD-8491, `WorkspaceHost`'s `exists`): one read of its state;
   * a suspended or deleted workspace is refused. A workspace with no state row (a feed made
   * before POD-8490 on an install that has not migrated it, or by a test) is served when its
   * feed identity exists, as before: one more read, never on a provisioned workspace.
   */
  async admission(id: WorkspaceId): Promise<WorkspaceAdmission> {
    const state = await this.stateOf(id)
    if (!state.exists) return (await this.database.readWorkspaceFeedIdentity(id)) !== null
    return stateRefusal(state) ?? true
  }

  /** Cheap reads only: machine count (POD-8439) and the latest saved usage row. */
  async usageOf(id: WorkspaceId): Promise<WorkspaceUsage> {
    return await this.usage.current(workspaceQueries(this.database.queries, id).db)
  }

  /** Reserve after blob storage succeeds, before publishing a ref. Check and increment share the row lock. */
  async reserveUploadBytes(
    id: WorkspaceId,
    bytes: number,
    limit: number | null,
    key: BlobKey,
  ): Promise<UploadReservation> {
    byteCount(bytes)
    if (limit !== null) byteCount(limit)
    return await this.database.queries.createOrJoinTransaction(async () => {
      await this.usage.ensure(id, new Date(this.clock()).toISOString())
      const row = await this.usage.lock(id)
      const current = storedBytesOf(row)
      // Storage can expose the blob before put returns. Only its charge in the
      // published generation is already in `current`; a row of another generation
      // must not grant admission credit.
      const { measured } = await this.uploadCharges.credits(id, row.measuredUploadGeneration, [key])
      const additional = Math.max(0, bytes - measured)
      if (limit !== null && additional > limit - current) return { ok: false, current }
      await this.usage.reserve(id, additional)
      await this.uploadCharges.reserve(id, key, row.uploadGeneration, additional)
      return { ok: true }
    })
  }

  /**
   * Free only charges owned by these objects: measured bytes come off the baseline,
   * and outstanding reservations come off accepted bytes. Removal of the ownership
   * rows makes a repeated deletion harmless. The sums are exact afterwards, so nothing is
   * measured again; a release that is lost with its process leaves its objects charged until
   * the next pass (POD-9213).
   *
   * `before` ({@link uploadGenerationOf}, read before the files were deleted) spares an object
   * written again under the same key since.
   */
  async releaseUploadBytes(
    id: WorkspaceId,
    bytes: number,
    targets: BlobDeletionTargets,
    before?: number,
  ): Promise<void> {
    byteCount(bytes)
    if (!('prefix' in targets) && targets.length === 0) return
    await this.database.queries.createOrJoinTransaction(async () => {
      const usage = await this.usage.lockIfPresent(id)
      if (!usage) return
      const measured = usage.measuredUploadGeneration
      const credit = await this.uploadCharges.credits(id, measured, targets, before)
      await this.uploadCharges.drop(id, targets, before)
      await this.usage.release(id, credit)
    })
  }

  /** The generation new reservations of `id` carry now. */
  async uploadGenerationOf(id: WorkspaceId): Promise<number> {
    return (await this.usage.read(id))?.uploadGeneration ?? 0
  }

  /**
   * Copies which replace their source transfer its charges, without new admission. The
   * destination holds them as a new reservation: a listing in progress leaves it alone, and so
   * does the release of an older object of that key. A destination a listing already charged is
   * not charged twice.
   */
  async moveUploadBytes(
    id: WorkspaceId,
    bytes: number,
    targets: BlobDeletionTargets,
    destination: BlobKey,
  ): Promise<void> {
    byteCount(bytes)
    if (!('prefix' in targets) && targets.length === 0) return
    if (
      'prefix' in targets
        ? destination.startsWith(`${targets.prefix}/`)
        : targets.includes(destination)
    )
      throw new RangeError('upload charge transfer requires disjoint source and destination')
    await this.database.queries.createOrJoinTransaction(async () => {
      const usage = await this.usage.lockIfPresent(id)
      if (!usage) return
      const measured = usage.measuredUploadGeneration
      const from = await this.uploadCharges.credits(id, measured, targets)
      const to = await this.uploadCharges.credits(id, measured, [destination])
      const held = Math.max(from.accepted + from.measured, to.accepted + to.measured)
      await this.uploadCharges.drop(id, targets)
      await this.uploadCharges.drop(id, [destination])
      if (held > 0) await this.uploadCharges.reserve(id, destination, usage.uploadGeneration, held)
      await this.usage.release(id, {
        accepted: from.accepted + to.accepted - held,
        measured: from.measured + to.measured,
      })
    })
  }

  /** {@link stateOf} for each of `ids`, in one statement; every id has an entry. */
  async statesOf(ids: readonly WorkspaceId[]): Promise<Map<WorkspaceId, WorkspaceState>> {
    const stored = await this.statements.states(ids)
    const states = new Map<WorkspaceId, WorkspaceState>()
    for (const id of ids) {
      const found = stored.get(id)
      if (found === undefined) {
        states.set(id, { exists: false, deletedAt: null, suspensions: [], level: 'none' })
        continue
      }
      const level = strongestLevel(found.suspensions.map((row) => row.level)) ?? 'none'
      states.set(id, {
        exists: true,
        deletedAt: found.deletedAt,
        suspensions: found.suspensions,
        level,
      })
    }
    return states
  }

  /**
   * Run `change` in `id`'s system write (see the module comment), and after its commit tell
   * every process that `id`'s state changed, when `change` says it did.
   */
  private async inSystemWrite(
    id: WorkspaceId,
    change: (queries: WorkspaceQueries, state: StoredWorkspaceState) => Promise<boolean>,
    purpose?: 'import-part',
  ): Promise<boolean> {
    const queries = systemWriteQueries(this.database.queries, id, systemWrite, purpose)
    try {
      return await queries.createOrJoinTransaction(async () => {
        const [state] = (await this.statements.states([id])).values()
        if (state === undefined) throw notProvisioned(id)
        const changed = await change(queries, state)
        if (changed) {
          afterCommit(
            () => this.database.wakeUps.publishWorkspaceState(id),
            'workspace state wake-up',
          )
        }
        return changed
      })
    } catch (error) {
      if (missingFeedRow(error)) throw notProvisioned(id)
      throw error
    }
  }

  /** Recompute the level that refuses writes and write it on the workspace's feed row. */
  private async writeDerivedLevel(id: WorkspaceId, queries: WorkspaceQueries): Promise<void> {
    const level = writeRefusingLevel(await this.statements.levels(id))
    const changed = await this.statements.writeSuspendedLevel(queries.db, level)
    // The state row exists but the feed row does not: never provisioned through `provision`.
    if (changed === 0) throw notProvisioned(id)
  }

  private async event(
    id: WorkspaceId,
    event: {
      readonly event: LifecycleEvent
      readonly at: number
      readonly by: string
      readonly kind?: SuspensionKind
      readonly level?: SuspensionLevel
      readonly detail?: string
    },
  ): Promise<void> {
    const eventId = randomUUID()
    await this.statements.insertEvent(id, { id: eventId, ...event })
    const job = event.kind === undefined ? undefined : this.suspensionJobs.get(event.kind)
    if (job && event.kind && (event.event === 'suspended' || event.event === 'suspension lifted')) {
      await scheduleJob(this.database, job, {
        key: eventId,
        payload: {
          id: eventId,
          workspaceId: id,
          event: event.event,
          kind: event.kind,
          reason: event.detail ?? '',
          at: event.at,
        },
      })
    }
  }
}
