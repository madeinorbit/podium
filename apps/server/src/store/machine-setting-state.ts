// workspace-scoped (POD-6959)
/**
 * `machine_setting_state` (POD-7689; POD-7667 design §3): the delivery state of one setting on
 * one machine, for a feature that keeps no acted-on revision on its own record. The value and its
 * revision live on the feature's record; a row here says which revision was last sent and which
 * one the daemon reported acting on. Read and written only by `modules/machine-settings/`.
 */

import type { MachineId } from '@podium/model'
import { and, eq, sql } from 'drizzle-orm'
import type { TransactionRunner, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** One setting's identity on one machine. */
export interface MachineSettingStateKey {
  readonly machineId: MachineId
  readonly scope: string
  readonly scopeId: string
  readonly key: string
}

/** One stored row. */
export interface MachineSettingStateRow extends MachineSettingStateKey {
  readonly sentRevision: number
  readonly observedRevision: number
  readonly outcome: string | null
  readonly reason: string | null
  readonly observedAt: string | null
}

// Every query prepared once [POD-6147], each held to the repository's workspace (POD-6959).

const stateOf = prepared((db, t) =>
  db
    .select({
      machineId: t.machineSettingState.machineId,
      scope: t.machineSettingState.scope,
      scopeId: t.machineSettingState.scopeId,
      key: t.machineSettingState.key,
      sentRevision: t.machineSettingState.sentRevision,
      observedRevision: t.machineSettingState.observedRevision,
      outcome: t.machineSettingState.outcome,
      reason: t.machineSettingState.reason,
      observedAt: t.machineSettingState.observedAt,
    })
    .from(t.machineSettingState)
    .where(
      inWorkspace(
        t.machineSettingState,
        and(
          eq(t.machineSettingState.machineId, param(t.machineSettingState.machineId, 'machineId')),
          eq(t.machineSettingState.scope, param(t.machineSettingState.scope, 'scope')),
          eq(t.machineSettingState.scopeId, param(t.machineSettingState.scopeId, 'scopeId')),
          eq(t.machineSettingState.key, param(t.machineSettingState.key, 'key')),
        ),
      ),
    )
    .prepare(),
)

/** The sent revision only ever grows: a late send of an older revision leaves it. */
const upsertSent = prepared((db, t) =>
  db
    .insert(t.machineSettingState)
    .values({
      workspaceId: WORKSPACE,
      machineId: sql.placeholder('machineId'),
      scope: sql.placeholder('scope'),
      scopeId: sql.placeholder('scopeId'),
      key: sql.placeholder('key'),
      sentRevision: sql.placeholder('revision'),
    })
    .onConflictDoUpdate({
      target: [
        t.machineSettingState.workspaceId,
        t.machineSettingState.machineId,
        t.machineSettingState.scope,
        t.machineSettingState.scopeId,
        t.machineSettingState.key,
      ],
      set: { sentRevision: sql.placeholder('revision') },
      setWhere: sql`${t.machineSettingState.sentRevision} < excluded.sent_revision`,
    })
    .prepare(),
)

/** The observed revision only ever grows; the same revision may be reported again. */
const upsertObserved = prepared((db, t) =>
  db
    .insert(t.machineSettingState)
    .values({
      workspaceId: WORKSPACE,
      machineId: sql.placeholder('machineId'),
      scope: sql.placeholder('scope'),
      scopeId: sql.placeholder('scopeId'),
      key: sql.placeholder('key'),
      observedRevision: sql.placeholder('revision'),
      outcome: sql.placeholder('outcome'),
      reason: sql.placeholder('reason'),
      observedAt: sql.placeholder('at'),
    })
    .onConflictDoUpdate({
      target: [
        t.machineSettingState.workspaceId,
        t.machineSettingState.machineId,
        t.machineSettingState.scope,
        t.machineSettingState.scopeId,
        t.machineSettingState.key,
      ],
      set: {
        observedRevision: sql.placeholder('revision'),
        outcome: sql.placeholder('outcome'),
        reason: sql.placeholder('reason'),
        observedAt: sql.placeholder('at'),
      },
      setWhere: sql`${t.machineSettingState.observedRevision} <= excluded.observed_revision`,
    })
    .prepare(),
)

const deleteState = prepared((db, t) =>
  db
    .delete(t.machineSettingState)
    .where(
      inWorkspace(
        t.machineSettingState,
        and(
          eq(t.machineSettingState.machineId, param(t.machineSettingState.machineId, 'machineId')),
          eq(t.machineSettingState.scope, param(t.machineSettingState.scope, 'scope')),
          eq(t.machineSettingState.scopeId, param(t.machineSettingState.scopeId, 'scopeId')),
          eq(t.machineSettingState.key, param(t.machineSettingState.key, 'key')),
        ),
      ),
    )
    .prepare(),
)

export class MachineSettingStateRepository {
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

  /** One setting's row on one machine, or `undefined`. */
  async get(id: MachineSettingStateKey): Promise<MachineSettingStateRow | undefined> {
    const row = await stateOf(this.db).get({ ...id })
    return row ?? undefined
  }

  /** `revision` was sent to the machine. */
  async recordSent(id: MachineSettingStateKey, revision: number): Promise<void> {
    await upsertSent(this.db).run({ ...id, revision })
  }

  /** The daemon reported acting on `revision`. */
  async recordObserved(
    id: MachineSettingStateKey,
    observed: {
      readonly revision: number
      readonly outcome: 'done' | 'refused'
      readonly reason?: string | undefined
    },
    at: string,
  ): Promise<void> {
    await upsertObserved(this.db).run({
      ...id,
      revision: observed.revision,
      outcome: observed.outcome,
      reason: observed.reason ?? null,
      at,
    })
  }

  /** The setting is gone. */
  async drop(id: MachineSettingStateKey): Promise<void> {
    await deleteState(this.db).run({ ...id })
  }
}
