// workspace-scoped (POD-6959)
/**
 * The parking facts of each running session (POD-7681; ADR 15 D1): the value and revision of its
 * `hibernation-session` setting, the slow facts only the server knows that the daemon's
 * hibernation decider reads. One row per starting or running session, written only when the value
 * changed; the row goes when the session is parked, ends or is deleted. Pure persistence; the
 * facts are worked out in `modules/hibernation/parking-facts.ts`.
 */

import type { MachineId, SessionId } from '@podium/model'
import { asc, eq, sql } from 'drizzle-orm'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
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

/** One session's stored facts. */
export interface ParkingFactsRow {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  readonly revision: number
  /** The setting's value as JSON text. */
  readonly value: string
}

const P = (name: string) => sql.placeholder(name)
const facts = (t: StoreTables) => t.sessionParkingFacts

const columns = (t: StoreTables) => ({
  sessionId: facts(t).sessionId,
  machineId: facts(t).machineId,
  revision: facts(t).revision,
  value: facts(t).value,
})

const factsOfOne = prepared((db, t) =>
  db
    .select(columns(t))
    .from(facts(t))
    .where(inWorkspace(facts(t), eq(facts(t).sessionId, param(facts(t).sessionId, 'sessionId'))))
    .prepare(),
)

/** One shape per IN-list size bucket; {@link ParkingFactsRepository.factsOf} chunks at 500. */
const factsOfMany = preparedFamily((db, t, size: number) =>
  db
    .select(columns(t))
    .from(facts(t))
    .where(inWorkspace(facts(t), inListOf(facts(t).sessionId, size, 'ids')))
    .prepare(),
)

const sessionsOnMachine = prepared((db, t) =>
  db
    .select({ sessionId: facts(t).sessionId })
    .from(facts(t))
    .where(inWorkspace(facts(t), eq(facts(t).machineId, param(facts(t).machineId, 'machineId'))))
    .orderBy(asc(facts(t).sessionId))
    .prepare(),
)

const upsertFacts = prepared((db, t) =>
  db
    .insert(facts(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      machineId: P('machineId'),
      revision: P('revision'),
      value: P('value'),
      updatedAt: P('now'),
    })
    .onConflictDoUpdate({
      target: [facts(t).workspaceId, facts(t).sessionId],
      set: {
        machineId: P('machineId'),
        revision: P('revision'),
        value: P('value'),
        updatedAt: P('now'),
      },
    })
    .prepare(),
)

const deleteFacts = prepared((db, t) =>
  db
    .delete(facts(t))
    .where(inWorkspace(facts(t), eq(facts(t).sessionId, param(facts(t).sessionId, 'sessionId'))))
    .returning({ sessionId: facts(t).sessionId })
    .prepare(),
)

export class ParkingFactsRepository {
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

  /** The stored facts of one session, or `undefined`. */
  async get(sessionId: SessionId): Promise<ParkingFactsRow | undefined> {
    return (await factsOfOne(this.db).get({ sessionId })) ?? undefined
  }

  /** The stored facts of these sessions, by id; a session without a row is absent. */
  async factsOf(sessionIds: Iterable<SessionId>): Promise<Map<SessionId, ParkingFactsRow>> {
    const unique = [...new Set(sessionIds)]
    const out = new Map<SessionId, ParkingFactsRow>()
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await factsOfMany(this.db, size).all(inListValues(chunk, size, 'ids'))) {
        out.set(row.sessionId, row)
      }
    }
    return out
  }

  /** The sessions on one machine that have stored facts. */
  async sessionsOn(machineId: MachineId): Promise<SessionId[]> {
    return (await sessionsOnMachine(this.db).all({ machineId })).map((row) => row.sessionId)
  }

  async write(row: ParkingFactsRow, now: number): Promise<void> {
    await upsertFacts(this.db).run({ ...row, now })
  }

  /** Drop one session's row; true when there was one. One statement, no read first. */
  async delete(sessionId: SessionId): Promise<boolean> {
    return (await deleteFacts(this.db).all({ sessionId })).length > 0
  }
}
