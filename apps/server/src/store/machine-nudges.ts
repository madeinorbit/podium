// workspace-scoped (POD-6959)
/**
 * Nudges for the process holding a machine's socket (POD-7688): the `machine_nudges` table, one
 * counter per machine and topic. Pure persistence; the hub that reads it lives in
 * `modules/machine-nudges/`.
 */

import type { MachineId } from '@podium/model'
import { sql } from 'drizzle-orm'
import type { WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  prepared,
  preparedFamily,
  WORKSPACE,
} from './executor/sync-drizzle'

/** One machine's counter of one topic. */
export interface MachineNudgeRow {
  readonly machineId: MachineId
  readonly topic: string
  readonly version: number
}

const P = (name: string) => sql.placeholder(name)

const raise = prepared((db, t) =>
  db
    .insert(t.machineNudges)
    .values({
      workspaceId: WORKSPACE,
      machineId: P('machineId'),
      topic: P('topic'),
      version: 1,
      updatedAt: P('now'),
    })
    .onConflictDoUpdate({
      target: [t.machineNudges.workspaceId, t.machineNudges.machineId, t.machineNudges.topic],
      set: { version: sql`${t.machineNudges.version} + 1`, updatedAt: P('now') },
    })
    .prepare(),
)

const ofMachines = preparedFamily((db, t, size: number) =>
  db
    .select({
      machineId: t.machineNudges.machineId,
      topic: t.machineNudges.topic,
      version: t.machineNudges.version,
    })
    .from(t.machineNudges)
    .where(inWorkspace(t.machineNudges, inListOf(t.machineNudges.machineId, size, 'machine')))
    .prepare(),
)

export class MachineNudgesRepository {
  private readonly scope: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
  }

  private get db(): WorkspaceDb {
    return this.scope
  }

  /** Raise the machine's counter of `topic`, in the caller's transaction. */
  async raise(machineId: MachineId, topic: string, now: number): Promise<void> {
    await raise(this.db).run({ machineId, topic, now })
  }

  /** Every counter of the listed machines, in one read. */
  async ofMachines(machineIds: readonly MachineId[]): Promise<MachineNudgeRow[]> {
    if (machineIds.length === 0) return []
    const size = inListSize(machineIds.length)
    return await ofMachines(this.db, size).all(inListValues(machineIds, size, 'machine'))
  }
}
