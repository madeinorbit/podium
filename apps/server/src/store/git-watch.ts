// workspace-scoped (POD-6959)
/**
 * Git watching on the daemon (POD-7677; ADR 15 D2, D6): the refs each machine watches
 * (`git_watch_lists`, the value and revision of its `git-watched-refs` setting) and the last tip
 * each machine reported for a watched ref (`git_ref_tips`). Pure persistence; what a machine
 * watches is worked out, and a moved tip acted on, in `modules/issues/git-ref-watch.ts`.
 */

import type { MachineId } from '@podium/model'
import { and, asc, eq, sql } from 'drizzle-orm'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** One machine's watched refs as the setting carries them. */
export interface GitWatchList {
  readonly machineId: MachineId
  readonly revision: number
  /** The refs as JSON text: `[{ repoPath, ref }]`, sorted. */
  readonly refs: string
}

/** One stored tip. */
export interface GitRefTipRow {
  readonly repoPath: string
  readonly ref: string
  readonly tip: string
}

const P = (name: string) => sql.placeholder(name)
const lists = (t: StoreTables) => t.gitWatchLists
const tips = (t: StoreTables) => t.gitRefTips

const listOf = prepared((db, t) =>
  db
    .select({
      machineId: lists(t).machineId,
      revision: lists(t).revision,
      refs: lists(t).refs,
    })
    .from(lists(t))
    .where(inWorkspace(lists(t), eq(lists(t).machineId, param(lists(t).machineId, 'machineId'))))
    .prepare(),
)

const listedMachines = prepared((db, t) =>
  db
    .select({ machineId: lists(t).machineId })
    .from(lists(t))
    .where(inWorkspace(lists(t)))
    .orderBy(asc(lists(t).machineId))
    .prepare(),
)

const upsertList = prepared((db, t) =>
  db
    .insert(lists(t))
    .values({
      workspaceId: WORKSPACE,
      machineId: P('machineId'),
      revision: P('revision'),
      refs: P('refs'),
      updatedAt: P('now'),
    })
    .onConflictDoUpdate({
      target: [lists(t).workspaceId, lists(t).machineId],
      set: { revision: P('revision'), refs: P('refs'), updatedAt: P('now') },
    })
    .prepare(),
)

const tipIs = (t: StoreTables) =>
  and(
    eq(tips(t).machineId, param(tips(t).machineId, 'machineId')),
    eq(tips(t).repoPath, param(tips(t).repoPath, 'repoPath')),
    eq(tips(t).ref, param(tips(t).ref, 'ref')),
  )

const tipOf = prepared((db, t) =>
  db
    .select({ tip: tips(t).tip })
    .from(tips(t))
    .where(inWorkspace(tips(t), tipIs(t)))
    .prepare(),
)

const tipsOfMachine = prepared((db, t) =>
  db
    .select({ repoPath: tips(t).repoPath, ref: tips(t).ref, tip: tips(t).tip })
    .from(tips(t))
    .where(inWorkspace(tips(t), eq(tips(t).machineId, param(tips(t).machineId, 'machineId'))))
    .orderBy(asc(tips(t).repoPath), asc(tips(t).ref))
    .prepare(),
)

const upsertTip = prepared((db, t) =>
  db
    .insert(tips(t))
    .values({
      workspaceId: WORKSPACE,
      machineId: P('machineId'),
      repoPath: P('repoPath'),
      ref: P('ref'),
      tip: P('tip'),
      updatedAt: P('now'),
    })
    .onConflictDoUpdate({
      target: [tips(t).workspaceId, tips(t).machineId, tips(t).repoPath, tips(t).ref],
      set: { tip: P('tip'), updatedAt: P('now') },
    })
    .prepare(),
)

const deleteTip = prepared((db, t) =>
  db
    .delete(tips(t))
    .where(inWorkspace(tips(t), tipIs(t)))
    .prepare(),
)

export class GitWatchRepository {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /** One workspace's queries (POD-6959 design 2.4): every statement binds its workspace. */
  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  protected get db(): WorkspaceDb {
    return this.scope
  }

  /** The stored list of one machine, or `undefined` when it never watched a ref. */
  async list(machineId: MachineId): Promise<GitWatchList | undefined> {
    return (await listOf(this.db).get({ machineId })) ?? undefined
  }

  /** Every machine with a stored list. */
  async listedMachines(): Promise<MachineId[]> {
    return (await listedMachines(this.db).all({})).map((row) => row.machineId)
  }

  /** Store one machine's list at `revision`. */
  async writeList(
    machineId: MachineId,
    revision: number,
    refs: string,
    now: number,
  ): Promise<void> {
    await upsertList(this.db).run({ machineId, revision, refs, now })
  }

  /** The stored tip of one ref, or `undefined`. */
  async tip(machineId: MachineId, repoPath: string, ref: string): Promise<string | undefined> {
    return (await tipOf(this.db).get({ machineId, repoPath, ref }))?.tip ?? undefined
  }

  /** Every stored tip of one machine. */
  async tips(machineId: MachineId): Promise<GitRefTipRow[]> {
    return await tipsOfMachine(this.db).all({ machineId })
  }

  async writeTip(
    machineId: MachineId,
    repoPath: string,
    ref: string,
    tip: string,
    now: number,
  ): Promise<void> {
    await upsertTip(this.db).run({ machineId, repoPath, ref, tip, now })
  }

  async deleteTip(machineId: MachineId, repoPath: string, ref: string): Promise<void> {
    await deleteTip(this.db).run({ machineId, repoPath, ref })
  }
}
