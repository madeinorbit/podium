// workspace-scoped (POD-6959)
/**
 * THE CLOUD MACHINES OF A WORKSPACE (POD-8516; design record docs/design/cloud-machines.md 4.3):
 * the `cloud_machines` table, one row per cloud machine, keyed by its machine id. The synced
 * `cloudMachine` record is the row, less the control plane's references and the generation.
 *
 * Who writes what:
 * - a cloud command (`modules/cloud/service.ts`) inserts the row, or sets `power_desired`,
 *   bumps `generation` and clears the operation, in the command's transaction;
 * - a lifecycle job (`modules/cloud/jobs.ts`) stores `runtime_ref` and the operation it asked
 *   for, each only while its generation is current;
 * - the control plane's end report (`modules/cloud/operation-ended-route.ts`) and the reconcile
 *   job write `power_observed` and the failure fields. Reconcile also corrects the provider
 *   once the control plane has placed the sandbox.
 *
 * The decisions (which generation is current, whether a report is stale) are made by the caller
 * on a row it read in the same transaction, under the workspace write lock. The guarded updates
 * below repeat the generation check so that a caller that did not read first still cannot
 * overwrite a later command's state.
 */

import type {
  CloudCapacityWait,
  CloudMachinePowerDesired,
  CloudMachinePowerObserved,
  CloudMachinePurpose,
  CloudMachineSize,
  IssueId,
  MachineId,
  UserId,
} from '@podium/model'
import { DEFAULT_CLOUD_SLEEP_AFTER_MINUTES } from '@podium/model'
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { type ChangeLogCommit, throughChangeLog } from './change-log-commit'
import type { CloudMachineRow } from './cloud-machine-row'
import { currentOperation, operationSlot } from './executor/operation-scope'
import type { StoreTables, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  sameWorkspace,
  WORKSPACE,
} from './executor/sync-drizzle'

export type { CloudMachineRow } from './cloud-machine-row'

/** What a new cloud machine starts with (design 4.2). */
export interface NewCloudMachine {
  readonly machineId: MachineId
  /** The task whose start made it; null for a member's own cloud machine. */
  readonly madeForIssueId: IssueId | null
  readonly purpose: CloudMachinePurpose
  /** The provider asked for; null: the control plane places it. */
  readonly provider: string | null
  readonly size: CloudMachineSize
  readonly createdByUserId: UserId
  readonly createdAt: string
}

/** A state the control plane reported, or the reconcile job read. */
export interface CloudMachineObservation {
  /** The placement may differ from the first provider offered at create time. */
  readonly provider?: string | null
  readonly powerObserved: CloudMachinePowerObserved
  readonly observedAt: string
  readonly failureCode: string | null
  readonly failureReason: string | null
}

const endOf = (row: CloudMachineRow) => ({
  workSaved: row.workSaved,
  savedAt: row.savedAt,
  saveProblem: row.saveProblem,
  unusedSince: row.unusedSince,
  deleteAt: row.deleteAt,
  deleteUnsaved: row.deleteUnsaved,
  returnJson: row.returnJson,
})
export type CloudMachineEndChange = Partial<ReturnType<typeof endOf>>

const COLUMNS = (t: StoreTables) => ({
  machineId: t.cloudMachines.machineId,
  madeForIssueId: t.cloudMachines.madeForIssueId,
  purpose: t.cloudMachines.purpose,
  provider: t.cloudMachines.provider,
  requestedProvider: t.cloudMachines.requestedProvider,
  startOrder: t.cloudMachines.startOrder,
  capacityWait: t.cloudMachines.capacityWait,
  runtimeRef: t.cloudMachines.runtimeRef,
  size: t.cloudMachines.size,
  powerDesired: t.cloudMachines.powerDesired,
  powerObserved: t.cloudMachines.powerObserved,
  generation: t.cloudMachines.generation,
  operationRef: t.cloudMachines.operationRef,
  operationKind: t.cloudMachines.operationKind,
  observedAt: t.cloudMachines.observedAt,
  failureCode: t.cloudMachines.failureCode,
  failureReason: t.cloudMachines.failureReason,
  sleepAfterMinutes: t.cloudMachines.sleepAfterMinutes,
  workSaved: t.cloudMachines.workSaved,
  savedAt: t.cloudMachines.savedAt,
  saveProblem: t.cloudMachines.saveProblem,
  unusedSince: t.cloudMachines.unusedSince,
  deleteAt: t.cloudMachines.deleteAt,
  deleteUnsaved: t.cloudMachines.deleteUnsaved,
  returnJson: t.cloudMachines.returnJson,
  createdByUserId: t.cloudMachines.createdByUserId,
  createdAt: t.cloudMachines.createdAt,
})

// Every query this repository runs, prepared once per store [POD-6147].

const byMachine = prepared((db, t) =>
  db
    .select(COLUMNS(t))
    .from(t.cloudMachines)
    .where(
      inWorkspace(
        t.cloudMachines,
        eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
      ),
    )
    .prepare(),
)

// A failed start rolls back the task's machine, but the sandbox it made may
// still be there. An agent's separate checkout is never the task's sandbox.
const previousStart = prepared((db, t) => {
  const c = t.cloudMachines
  const a = t.agentBranches
  return db
    .select({ machineId: c.machineId })
    .from(c)
    .where(
      inWorkspace(
        c,
        eq(c.purpose, 'sandbox'),
        eq(c.madeForIssueId, param(c.madeForIssueId, 'issueId')),
        eq(c.createdByUserId, param(c.createdByUserId, 'owner')),
        eq(c.size, param(c.size, 'size')),
        sql`coalesce(${c.requestedProvider}, '') = ${sql.placeholder('provider')}`,
        ne(c.powerDesired, 'deleted'),
        ne(c.powerObserved, 'failed'),
        ne(c.powerObserved, 'deleted'),
        notExists(
          db
            .select({ one: sql`1` })
            .from(a)
            .where(and(sameWorkspace(a, c), eq(a.machineId, c.machineId))),
        ),
      ),
    )
    .orderBy(desc(c.createdAt), asc(c.machineId))
    .limit(1)
    .prepare()
})

// The same users as end.useOf and judgeSandbox. unusedSince alone can be
// stale until the next sweep, for example when somebody reopens a task.
const oldestUnused = prepared((db, t) => {
  const c = t.cloudMachines
  const i = t.issues
  const s = t.sessions
  const m = t.machineMoves
  const open = and(
    isNull(i.deletedAt),
    eq(i.archived, false),
    ne(i.stage, 'done'),
    isNull(i.closedReason),
  )
  const one = { one: sql`1` }
  return db
    .select({ machineId: c.machineId, generation: c.generation })
    .from(c)
    .where(
      inWorkspace(
        c,
        eq(c.provider, param(c.provider, 'provider')),
        eq(c.purpose, 'sandbox'),
        isNotNull(c.runtimeRef),
        eq(c.powerDesired, 'asleep'),
        eq(c.powerObserved, 'asleep'),
        isNull(c.capacityWait),
        // A finished sleep retains its operation reference. workSaved
        // is invalidated on every wake request and observed resumption.
        or(and(isNull(c.operationKind), isNull(c.operationRef)), eq(c.operationKind, 'sleep')),
        isNotNull(c.unusedSince),
        isNotNull(c.deleteAt),
        eq(c.workSaved, true),
        isNotNull(c.savedAt),
        isNull(c.saveProblem),
        eq(c.deleteUnsaved, false),
        isNull(c.failureCode),
        isNull(c.returnJson),
        notExists(
          db
            .select(one)
            .from(t.sandboxSaves)
            .where(
              and(
                sameWorkspace(t.sandboxSaves, c),
                eq(t.sandboxSaves.machineId, c.machineId),
                isNotNull(t.sandboxSaves.problem),
              ),
            ),
        ),
        notExists(
          db
            .select(one)
            .from(i)
            .where(and(sameWorkspace(i, c), eq(i.machineId, c.machineId), open)),
        ),
        notExists(
          db
            .select(one)
            .from(m)
            .where(and(sameWorkspace(m, c), eq(m.targetMachineId, c.machineId), isNull(m.outcome))),
        ),
        notExists(
          db
            .select(one)
            .from(s)
            .where(
              and(
                sameWorkspace(s, c),
                eq(s.machineId, c.machineId),
                isNull(s.deletedAt),
                eq(s.archived, false),
                ne(s.status, 'exited'),
                or(
                  eq(s.status, 'live'),
                  eq(s.status, 'starting'),
                  isNotNull(s.startWaitsOn),
                  and(
                    eq(s.status, 'hibernated'),
                    or(
                      isNull(s.issueId),
                      exists(
                        db
                          .select(one)
                          .from(i)
                          .where(and(sameWorkspace(i, s), eq(i.id, s.issueId), open)),
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ),
      ),
    )
    .orderBy(sql`${c.unusedSince} ASC NULLS LAST`, asc(c.machineId))
    .limit(1)
    .prepare()
})

// Two concurrent refusals can arrive either side of the same delete's
// completion. Neither is evidence that the disk it frees was insufficient.
const releaseSince = prepared((db, t) => {
  const c = t.cloudMachines
  return db
    .select({ state: c.powerObserved })
    .from(c)
    .where(
      inWorkspace(
        c,
        eq(c.provider, param(c.provider, 'provider')),
        eq(c.powerDesired, 'deleted'),
        isNotNull(c.runtimeRef),
        isNull(c.capacityWait),
        or(
          eq(c.powerObserved, 'deleting'),
          and(eq(c.powerObserved, 'asleep'), eq(c.workSaved, true)),
          and(eq(c.powerObserved, 'deleted'), gte(c.observedAt, param(c.observedAt, 'since'))),
        ),
      ),
    )
    .orderBy(sql`case when ${c.powerObserved} = 'deleted' then 1 else 0 end`)
    .limit(1)
    .prepare()
})

// The workspace writer assigns a total order even when starts share a clock tick.
const lastStart = prepared((db, t) =>
  db
    .select({ last: sql<number>`coalesce(max(${t.cloudMachines.startOrder}), 0)`.mapWith(Number) })
    .from(t.cloudMachines)
    .where(inWorkspace(t.cloudMachines))
    .prepare(),
)

// Only current machines participate, with the columns needed to choose the next member.
const places = prepared((db, t) =>
  db
    .select({
      machineId: t.cloudMachines.machineId,
      createdByUserId: t.cloudMachines.createdByUserId,
      generation: t.cloudMachines.generation,
      powerDesired: t.cloudMachines.powerDesired,
      powerObserved: t.cloudMachines.powerObserved,
      provider: t.cloudMachines.provider,
      requestedProvider: t.cloudMachines.requestedProvider,
      startOrder: t.cloudMachines.startOrder,
      capacityWait: t.cloudMachines.capacityWait,
    })
    .from(t.cloudMachines)
    .where(inWorkspace(t.cloudMachines, ne(t.cloudMachines.powerObserved, 'deleted')))
    .prepare(),
)

const setCapacity = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({
        startOrder: sql.placeholder('startOrder'),
        capacityWait: sql.placeholder('capacityWait'),
      })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
          eq(t.cloudMachines.generation, param(t.cloudMachines.generation, 'generation')),
        ),
      ),
  ).prepare(),
)

const byRuntimeRef = prepared((db, t) =>
  db
    .select(COLUMNS(t))
    .from(t.cloudMachines)
    .where(
      inWorkspace(
        t.cloudMachines,
        eq(t.cloudMachines.runtimeRef, param(t.cloudMachines.runtimeRef, 'runtimeRef')),
      ),
    )
    .prepare(),
)

const byMachines = preparedFamily((db, t, size: number) =>
  db
    .select(COLUMNS(t))
    .from(t.cloudMachines)
    .where(inWorkspace(t.cloudMachines, inListOf(t.cloudMachines.machineId, size)))
    .prepare(),
)

// Deleted cloud rows remain after custody is revoked. The last observation
// marks when the sandbox went away, including one created long before then.
const recentSandbox = prepared((db, t) =>
  db
    .select({ machineId: t.cloudMachines.machineId })
    .from(t.cloudMachines)
    .where(
      inWorkspace(
        t.cloudMachines,
        eq(t.cloudMachines.createdByUserId, param(t.cloudMachines.createdByUserId, 'userId')),
        eq(t.cloudMachines.purpose, 'sandbox'),
        or(
          ne(t.cloudMachines.powerObserved, 'deleted'),
          gt(t.cloudMachines.observedAt, param(t.cloudMachines.observedAt, 'since')),
        ),
      ),
    )
    .limit(1)
    .prepare(),
)

/** Every row of the workspace: the record kind's full truth, and the reconcile job's list. */
const allRows = prepared((db, t) =>
  db
    .select(COLUMNS(t))
    .from(t.cloudMachines)
    .where(inWorkspace(t.cloudMachines))
    .orderBy(asc(t.cloudMachines.machineId))
    .prepare(),
)

const insertRow = prepared((db, t) =>
  captureWrite(
    db.insert(t.cloudMachines).values({
      workspaceId: WORKSPACE,
      machineId: sql.placeholder('machineId'),
      madeForIssueId: sql.placeholder('madeForIssueId'),
      purpose: sql.placeholder('purpose'),
      provider: sql.placeholder('provider'),
      requestedProvider: sql.placeholder('provider'),
      runtimeRef: null,
      size: sql.placeholder('size'),
      powerDesired: 'awake',
      powerObserved: 'provisioning',
      generation: 1,
      sleepAfterMinutes: DEFAULT_CLOUD_SLEEP_AFTER_MINUTES,
      operationRef: null,
      operationKind: null,
      observedAt: sql.placeholder('createdAt'),
      failureCode: null,
      failureReason: null,
      workSaved: false,
      savedAt: null,
      saveProblem: null,
      unusedSince: null,
      deleteAt: null,
      deleteUnsaved: false,
      returnJson: null,
      createdByUserId: sql.placeholder('createdByUserId'),
      createdAt: sql.placeholder('createdAt'),
    }),
  ).prepare(),
)

/** A power command: the wish, a new generation, no operation yet. Guarded by the generation read. */
const setDesired = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({
        powerDesired: sql.placeholder('powerDesired'),
        capacityWait: null,
        generation: sql`${t.cloudMachines.generation} + 1`,
        operationRef: sql.placeholder('operationRef'),
        operationKind: sql.placeholder('operationKind'),
      })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
          eq(t.cloudMachines.generation, param(t.cloudMachines.generation, 'generation')),
        ),
      )
      .returning({ generation: t.cloudMachines.generation }),
  ).prepare(),
)

/**
 * The control plane's runtime and the provider that runs it. Stored once for the runtime a create
 * made; a retry of a create that failed forgets the failed runtime first ({@link clearRuntime}).
 */
const setRuntimeRef = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({
        runtimeRef: sql.placeholder('runtimeRef'),
        provider: sql`coalesce(${sql.placeholder('provider')}, ${t.cloudMachines.provider})`,
      })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
          isNull(t.cloudMachines.runtimeRef),
        ),
      )
      .returning({ machineId: t.cloudMachines.machineId }),
  ).prepare(),
)

/** Forget a runtime that is gone, so that a create makes a new one. */
const clearRuntime = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      // A fallback chosen for this disk is not a request to use it for the next one.
      .set({ runtimeRef: null, provider: sql`${t.cloudMachines.requestedProvider}` })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
          eq(t.cloudMachines.runtimeRef, param(t.cloudMachines.runtimeRef, 'runtimeRef')),
        ),
      )
      .returning({ machineId: t.cloudMachines.machineId }),
  ).prepare(),
)

/** The operation this generation asked for. Guarded by the generation. */
const setOperation = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({
        operationRef: sql.placeholder('operationRef'),
        operationKind: sql.placeholder('operationKind'),
      })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
          eq(t.cloudMachines.generation, param(t.cloudMachines.generation, 'generation')),
        ),
      )
      .returning({ machineId: t.cloudMachines.machineId }),
  ).prepare(),
)

const setSleepAfter = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({ sleepAfterMinutes: sql.placeholder('sleepAfterMinutes') })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
        ),
      ),
  ).prepare(),
)

/** The save, the end and the return of a sandbox (POD-9333): written whole, over the row as read. */
const setEnd = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({
        workSaved: sql.placeholder('workSaved'),
        savedAt: sql.placeholder('savedAt'),
        saveProblem: sql.placeholder('saveProblem'),
        unusedSince: sql.placeholder('unusedSince'),
        deleteAt: sql.placeholder('deleteAt'),
        deleteUnsaved: sql.placeholder('deleteUnsaved'),
        returnJson: sql.placeholder('returnJson'),
      })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
        ),
      ),
  ).prepare(),
)

const setObserved = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({
        provider: sql.placeholder('provider'),
        powerObserved: sql.placeholder('powerObserved'),
        observedAt: sql.placeholder('observedAt'),
        failureCode: sql.placeholder('failureCode'),
        failureReason: sql.placeholder('failureReason'),
      })
      .where(
        inWorkspace(
          t.cloudMachines,
          eq(t.cloudMachines.machineId, param(t.cloudMachines.machineId, 'machineId')),
        ),
      )
      .returning({ machineId: t.cloudMachines.machineId }),
  ).prepare(),
)

export class CloudMachinesRepository {
  private readonly db: WorkspaceDb
  /**
   * The change-log commit every write runs through (`ledger-composition.ts`, origin
   * `feed.cloudMachines`): inside a command's commit the write joins it, elsewhere (a job, the
   * end report) it is its own system write, so the `cloudMachine` record reaches the feed from
   * the write path whichever process writes it.
   */
  private logCommit: ChangeLogCommit | undefined
  /**
   * The machines one operation found to be no cloud machines (POD-9527): a session start asks
   * that of its machine at each step, and on an ordinary machine the answer is always this one.
   * Only the ABSENCE is kept, and it cannot go stale: a cloud row is inserted in the transaction
   * that enrolls its machine under a new id, so a machine without one never gets one. An id this
   * operation makes a cloud machine of is read live from then on. A row that exists is never
   * kept: its power, generation and operation are decided on as they are now.
   */
  private readonly plainMachines = operationSlot(() => ({
    absent: new Set<MachineId>(),
    made: new Set<MachineId>(),
  }))

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  setLogCommit(commit: ChangeLogCommit): void {
    this.logCommit = commit
  }

  private async write<T>(write: () => Promise<T>): Promise<T> {
    return await throughChangeLog(this.logCommit, write)
  }

  async get(machineId: MachineId): Promise<CloudMachineRow | undefined> {
    const known = currentOperation()?.slot(this.plainMachines)
    if (known?.absent.has(machineId)) return undefined
    const row = (await byMachine(this.db).get({ machineId })) as CloudMachineRow | undefined
    if (row === undefined && known && !known.made.has(machineId)) known.absent.add(machineId)
    return row
  }

  async places() {
    return await places(this.db).all()
  }

  async oldestUnused(provider: string) {
    return await oldestUnused(this.db).get({ provider })
  }

  async releaseSince(provider: string, since: string) {
    const release = await releaseSince(this.db).get({ provider, since })
    return release && (release.state === 'deleted' ? 'released' : 'releasing')
  }

  async previousStart(issueId: IssueId, owner: UserId, size: CloudMachineSize, provider?: string) {
    return (await previousStart(this.db).get({ issueId, owner, size, provider: provider ?? '' }))
      ?.machineId
  }

  /** Under the workspace lock. A retry for capacity keeps its original place. */
  async setCapacity(
    machineId: MachineId,
    generation: number,
    capacityWait: CloudCapacityWait | null,
    order?: number | null,
  ): Promise<void> {
    const startOrder = order ?? ((await lastStart(this.db).get())?.last ?? 0) + 1
    await this.write(
      async () =>
        await setCapacity(this.db).run({ machineId, generation, capacityWait, startOrder }),
    )
  }

  /** The row whose runtime the control plane names. */
  async byRuntimeRef(runtimeRef: string): Promise<CloudMachineRow | undefined> {
    return (await byRuntimeRef(this.db).get({ runtimeRef })) as CloudMachineRow | undefined
  }

  /** The rows of these machines, one statement per 500; a machine with none is absent. */
  async ofMachines(machineIds: readonly MachineId[]): Promise<CloudMachineRow[]> {
    const unique = [...new Set(machineIds)]
    const out: CloudMachineRow[] = []
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      out.push(
        ...((await byMachines(this.db, size).all(inListValues(chunk, size))) as CloudMachineRow[]),
      )
    }
    return out
  }

  /** Write `change` over the row as it is now, in the caller's transaction; the row after it. */
  async setEnd(machineId: MachineId, change: CloudMachineEndChange): Promise<void> {
    const row = await this.get(machineId)
    if (row === undefined) return
    const next = { ...endOf(row), ...change }
    if (JSON.stringify(next) === JSON.stringify(endOf(row))) return
    await this.write(async () => await setEnd(this.db).run({ machineId, ...next }))
  }

  async hasRecentSandbox(userId: UserId, since: string): Promise<boolean> {
    return !!(await recentSandbox(this.db).get({ userId, since }))
  }

  async all(): Promise<CloudMachineRow[]> {
    return (await allRows(this.db).all()) as CloudMachineRow[]
  }

  /** A new cloud machine: awake wanted, provisioning, generation 1 (design 4.2). */
  async insert(row: NewCloudMachine): Promise<void> {
    const known = currentOperation()?.slot(this.plainMachines)
    known?.made.add(row.machineId)
    known?.absent.delete(row.machineId)
    await this.write(async () => await insertRow(this.db).run({ ...row }))
  }

  /**
   * Set the wish and start a new generation, clearing the previous operation. Answers the new
   * generation, or undefined when `generation` is no longer the row's (another command won).
   */
  async setDesired(
    machineId: MachineId,
    powerDesired: CloudMachinePowerDesired,
    generation: number,
    preserve?: Pick<CloudMachineRow, 'operationRef' | 'operationKind'>,
  ): Promise<number | undefined> {
    const rows = await this.write(
      async () =>
        await setDesired(this.db).all({
          machineId,
          powerDesired,
          generation,
          operationRef: preserve?.operationRef ?? null,
          operationKind: preserve?.operationKind ?? null,
        }),
    )
    // It may run again from here on: what it writes then is in no save (POD-9333).
    // Its use also withdraws any automatic deletion date, even while queued.
    if (rows[0] && powerDesired === 'awake')
      await this.setEnd(machineId, { workSaved: false, unusedSince: null, deleteAt: null })
    return rows[0]?.generation
  }

  /**
   * Store the runtime id once, with the provider that runs it (null: not said, the asked one
   * stays); false when the row has a runtime already.
   */
  async setRuntimeRef(
    machineId: MachineId,
    runtimeRef: string,
    provider: string | null = null,
  ): Promise<boolean> {
    const rows = await this.write(
      async () => await setRuntimeRef(this.db).all({ machineId, runtimeRef, provider }),
    )
    return rows.length === 1
  }

  /** Forget `runtimeRef`, which the control plane no longer has; false when it is not the row's. */
  async clearRuntimeRef(machineId: MachineId, runtimeRef: string): Promise<boolean> {
    const rows = await this.write(
      async () => await clearRuntime(this.db).all({ machineId, runtimeRef }),
    )
    return rows.length === 1
  }

  /** Store the operation `generation` asked for; false when a later command moved it on. */
  async setOperation(
    machineId: MachineId,
    generation: number,
    operation: { readonly ref: string; readonly kind: string } | null,
  ): Promise<boolean> {
    const rows = await this.write(
      async () =>
        await setOperation(this.db).all({
          machineId,
          generation,
          operationRef: operation?.ref ?? null,
          operationKind: operation?.kind ?? null,
        }),
    )
    return rows.length === 1
  }

  async setSleepAfter(machineId: MachineId, sleepAfterMinutes: number): Promise<void> {
    await this.write(async () => await setSleepAfter(this.db).run({ machineId, sleepAfterMinutes }))
  }

  async observe(machineId: MachineId, observation: CloudMachineObservation): Promise<boolean> {
    const before = await this.get(machineId)
    const { powerObserved } = observation
    // Running again, whoever started it: the save is older than what it does now (POD-9333).
    if (
      before?.workSaved &&
      before.powerObserved !== powerObserved &&
      (powerObserved === 'awake' || powerObserved === 'waking' || powerObserved === 'restoring')
    )
      await this.setEnd(machineId, { workSaved: false })
    const rows = await this.write(
      async () =>
        await setObserved(this.db).all({
          machineId,
          ...observation,
          provider:
            observation.provider === undefined ? (before?.provider ?? null) : observation.provider,
        }),
    )
    return rows.length === 1
  }
}
