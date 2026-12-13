// workspace-scoped (POD-6959)
/**
 * Which server process holds a machine's link (POD-8030): the `machine_links` table, one row per
 * machine with a live daemon link, naming the link holder (a random id it took at its start) and
 * the address of its pipe between server processes. Pure persistence; the writes on attach and
 * detach and the relay that reads it live in `modules/machine-queries/`. Outside the synced data:
 * no record kind reads this table, so no change-log row is written for it and no client app sees
 * it.
 */

import type { MachineId } from '@podium/model'
import { and, eq, ne, sql } from 'drizzle-orm'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** One machine's link holder. */
export interface MachineLinkRow {
  readonly machineId: MachineId
  /** The holder's random id, taken at its start. */
  readonly holder: string
  /** How another server process reaches the holder's pipe. */
  readonly address: string
  readonly attachedAt: number
}

const P = (name: string) => sql.placeholder(name)
const links = (t: StoreTables) => t.machineLinks
const machineIs = (t: StoreTables) => eq(links(t).machineId, param(links(t).machineId, 'machineId'))
const holderIs = (t: StoreTables) => eq(links(t).holder, param(links(t).holder, 'holder'))

const linkOf = prepared((db, t) =>
  db
    .select({
      machineId: links(t).machineId,
      holder: links(t).holder,
      address: links(t).address,
      attachedAt: links(t).attachedAt,
    })
    .from(links(t))
    .where(inWorkspace(links(t), machineIs(t)))
    .prepare(),
)

const otherHolders = prepared((db, t) =>
  db
    .select({ holder: links(t).holder, address: links(t).address })
    .from(links(t))
    .where(inWorkspace(links(t), ne(links(t).holder, param(links(t).holder, 'holder'))))
    .prepare(),
)

const linkedMachineIds = prepared((db, t) =>
  db
    .select({ machineId: links(t).machineId })
    .from(links(t))
    .where(inWorkspace(links(t)))
    .prepare(),
)

const hold = prepared((db, t) =>
  db
    .insert(links(t))
    .values({
      workspaceId: WORKSPACE,
      machineId: P('machineId'),
      holder: P('holder'),
      address: P('address'),
      attachedAt: P('now'),
    })
    .onConflictDoUpdate({
      target: [links(t).workspaceId, links(t).machineId],
      set: { holder: P('holder'), address: P('address'), attachedAt: P('now') },
    })
    .prepare(),
)

const release = prepared((db, t) =>
  db
    .delete(links(t))
    .where(inWorkspace(links(t), and(machineIs(t), holderIs(t))))
    .prepare(),
)

const releaseAll = prepared((db, t) =>
  db
    .delete(links(t))
    .where(inWorkspace(links(t), holderIs(t)))
    .returning({ machineId: links(t).machineId })
    .prepare(),
)

export class MachineLinksRepository {
  private readonly scope: WorkspaceDb

  private readonly transact: TransactionRunner

  constructor(
    queries: WorkspaceQueries,
    private readonly scheduleScan: (machineId: MachineId) => Promise<void>,
  ) {
    this.scope = queries.db
    this.transact = queries.createOrJoinTransaction
  }

  private get db(): WorkspaceDb {
    return this.scope
  }

  /** The machine's link holder, or `undefined`: one read by the primary key. */
  async of(machineId: MachineId): Promise<MachineLinkRow | undefined> {
    return (await linkOf(this.db).get({ machineId })) ?? undefined
  }

  /**
   * The processes other than `holder` that rows of this workspace name, once each with the
   * address of their pipe (POD-8180): one read on the primary key's workspace prefix.
   */
  async otherHolders(holder: string): Promise<{ holder: string; address: string }[]> {
    const found = new Map<string, string>()
    for (const row of await otherHolders(this.db).all({ holder })) {
      if (!found.has(row.holder)) found.set(row.holder, row.address)
    }
    return [...found].map(([other, address]) => ({ holder: other, address }))
  }

  /** The workspace's held links in one read, for row-based fleet selection. */
  async machineIds(): Promise<MachineId[]> {
    return (await linkedMachineIds(this.db).all()).map((row) => row.machineId)
  }

  /** `holder` holds the machine's link now: insert, or replace whoever held it. */
  async hold(machineId: MachineId, holder: string, address: string, now: number): Promise<void> {
    // The accepting process commits the job and its route together. A worker
    // can finish an offline scan immediately, even when a reconnect races it.
    await this.transact(async () => {
      await hold(this.db).run({ machineId, holder, address, now })
      await this.scheduleScan(machineId)
    })
  }

  /** Delete the machine's row only where `holder` still holds it. */
  async release(machineId: MachineId, holder: string): Promise<void> {
    await release(this.db).run({ machineId, holder })
  }

  /** Delete every row `holder` holds in this workspace: a clean stop. Answers their machines. */
  async releaseAll(holder: string): Promise<MachineId[]> {
    return (await releaseAll(this.db).all({ holder })).map((row) => row.machineId)
  }
}
