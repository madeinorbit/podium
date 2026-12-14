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
 *   job write `power_observed` and the failure fields.
 *
 * The decisions (which generation is current, whether a report is stale) are made by the caller
 * on a row it read in the same transaction, under the workspace write lock. The guarded updates
 * below repeat the generation check so that a caller that did not read first still cannot
 * overwrite a later command's state.
 */

import type {
  CloudMachinePowerDesired,
  CloudMachinePowerObserved,
  CloudMachineSize,
  CloudMachineWire,
  MachineId,
  UserId,
} from '@podium/model'
import { asc, eq, isNull, sql } from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { type ChangeLogCommit, throughChangeLog } from './change-log-commit'
import type { StoreTables, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  WORKSPACE,
} from './executor/sync-drizzle'

/** One stored cloud machine. */
export interface CloudMachineRow {
  readonly machineId: MachineId
  readonly runtimeRef: string | null
  readonly size: CloudMachineSize
  readonly powerDesired: CloudMachinePowerDesired
  readonly powerObserved: CloudMachinePowerObserved
  readonly generation: number
  readonly operationRef: string | null
  readonly operationKind: string | null
  readonly observedAt: string
  readonly failureCode: string | null
  readonly failureReason: string | null
  readonly sleepAfterMinutes: number
  readonly createdByUserId: UserId
  readonly createdAt: string
}

/** What a new cloud machine starts with (design 4.2). */
export interface NewCloudMachine {
  readonly machineId: MachineId
  readonly size: CloudMachineSize
  readonly createdByUserId: UserId
  readonly createdAt: string
}

/** A state the control plane reported, or the reconcile job read. */
export interface CloudMachineObservation {
  readonly powerObserved: CloudMachinePowerObserved
  readonly observedAt: string
  readonly failureCode: string | null
  readonly failureReason: string | null
}

/** The record's wire shape of a row. */
export function cloudMachineWireOf(row: CloudMachineRow): CloudMachineWire {
  return {
    machineId: row.machineId,
    size: row.size,
    powerDesired: row.powerDesired,
    powerObserved: row.powerObserved,
    observedAt: row.observedAt,
    failureCode: row.failureCode,
    failureReason: row.failureReason,
    sleepAfterMinutes: row.sleepAfterMinutes,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
  }
}

const COLUMNS = (t: StoreTables) => ({
  machineId: t.cloudMachines.machineId,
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
      runtimeRef: null,
      size: sql.placeholder('size'),
      powerDesired: 'awake',
      powerObserved: 'provisioning',
      generation: 1,
      operationRef: null,
      operationKind: null,
      observedAt: sql.placeholder('createdAt'),
      failureCode: null,
      failureReason: null,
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
        generation: sql`${t.cloudMachines.generation} + 1`,
        operationRef: null,
        operationKind: null,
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

/** The control plane's runtime id, stored once: a runtime never changes its id. */
const setRuntimeRef = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({ runtimeRef: sql.placeholder('runtimeRef') })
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

const setObserved = prepared((db, t) =>
  captureWrite(
    db
      .update(t.cloudMachines)
      .set({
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
    return (await byMachine(this.db).get({ machineId })) as CloudMachineRow | undefined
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

  async all(): Promise<CloudMachineRow[]> {
    return (await allRows(this.db).all()) as CloudMachineRow[]
  }

  /** A new cloud machine: awake wanted, provisioning, generation 1 (design 4.2). */
  async insert(row: NewCloudMachine): Promise<void> {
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
  ): Promise<number | undefined> {
    const rows = await this.write(
      async () => await setDesired(this.db).all({ machineId, powerDesired, generation }),
    )
    return rows[0]?.generation
  }

  /** Store the runtime id once; false when the row has one already. */
  async setRuntimeRef(machineId: MachineId, runtimeRef: string): Promise<boolean> {
    const rows = await this.write(
      async () => await setRuntimeRef(this.db).all({ machineId, runtimeRef }),
    )
    return rows.length === 1
  }

  /** Store the operation `generation` asked for; false when a later command moved it on. */
  async setOperation(
    machineId: MachineId,
    generation: number,
    operation: { readonly ref: string; readonly kind: string },
  ): Promise<boolean> {
    const rows = await this.write(
      async () =>
        await setOperation(this.db).all({
          machineId,
          generation,
          operationRef: operation.ref,
          operationKind: operation.kind,
        }),
    )
    return rows.length === 1
  }

  async observe(machineId: MachineId, observation: CloudMachineObservation): Promise<boolean> {
    const rows = await this.write(
      async () => await setObserved(this.db).all({ machineId, ...observation }),
    )
    return rows.length === 1
  }
}
