// workspace-scoped (POD-6959)

/**
 * WHERE A CONNECTION'S ALERTS GO (POD-9406): `alerts_on` and `alerts_json` of
 * `assistant_connections`. The key is not here: it is a sealed row of `workspace_secrets`
 * (`ServerSecretsRepository.assistantAlertKey`), and this row says only that there is one.
 *
 * `alerts_on` is a column of its own because every end of a turn asks {@link wantedFor}.
 */
import {
  type AssistantConnectionId,
  asAssistantConnectionId,
  asIssueId,
  type IssueId,
  type SessionId,
} from '@podium/model'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, sameWorkspace } from './executor/sync-drizzle'

const P = (name: string) => sql.placeholder(name)

const AlertDelivery = z.object({
  at: z.string(),
  ok: z.boolean(),
  /** What came of it, in one sentence for the person. Never the key or the answer's body. */
  result: z.string(),
  /** The task it was about; absent for a test. */
  task: z.string().optional(),
})
export type AlertDelivery = z.infer<typeof AlertDelivery>

const AlertSettings = z.object({
  url: z.string(),
  /** A key is stored for it. */
  keyed: z.boolean(),
  /** Deliveries that failed in a row. */
  failures: z.number(),
  /** Why Podium switched it off by itself; `null`: it did not. */
  stopped: z.string().nullable(),
  last: AlertDelivery.nullable(),
})
export type AlertSettings = z.infer<typeof AlertSettings>

export interface StoredAlerts {
  readonly on: boolean
  readonly settings: AlertSettings | null
}

/** `connection:` of a task's creator, cut off by the join below. */
const ACTOR_PREFIX = 'connection:'

/** A task, its session and the live connection that started it and wants alerts; three rows by key. */
const alertsWantedFor = prepared((db, t) =>
  db
    .select({
      connection: sql<string>`${t.assistantConnections.id}`.as('alert_connection'),
      issue: sql<string>`${t.issues.id}`.as('alert_issue'),
    })
    .from(t.sessions)
    .innerJoin(
      t.issues,
      and(sameWorkspace(t.issues, t.sessions), eq(t.issues.id, t.sessions.issueId)),
    )
    .innerJoin(
      t.assistantConnections,
      and(
        sameWorkspace(t.assistantConnections, t.issues),
        sql`${t.assistantConnections.id} = substr(${t.issues.createdByActor}, ${sql.raw(String(ACTOR_PREFIX.length + 1))})`,
      ),
    )
    .where(
      inWorkspace(
        t.sessions,
        eq(t.sessions.id, param(t.sessions.id, 'sessionId')),
        isNull(t.issues.deletedAt),
        isNull(t.assistantConnections.revokedAt),
        eq(t.assistantConnections.alertsOn, true),
      ),
    )
    .prepare(),
)

const alertsOf = prepared((db, t) =>
  db
    .select({ on: t.assistantConnections.alertsOn, json: t.assistantConnections.alertsJson })
    .from(t.assistantConnections)
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.id, param(t.assistantConnections.id, 'id')),
      ),
    )
    .prepare(),
)

const setAlerts = prepared((db, t) =>
  db
    .update(t.assistantConnections)
    .set({ alertsOn: P('on'), alertsJson: P('json') })
    .where(
      inWorkspace(
        t.assistantConnections,
        eq(t.assistantConnections.id, param(t.assistantConnections.id, 'id')),
      ),
    )
    .prepare(),
)

export class AssistantAlertsRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** The live connection that started this session's task and has alerts on, and the task. */
  async wantedFor(
    sessionId: SessionId,
  ): Promise<{ connectionId: AssistantConnectionId; issueId: IssueId } | undefined> {
    const row = await alertsWantedFor(this.db).get({ sessionId })
    return row
      ? {
          connectionId: asAssistantConnectionId(row.connection),
          issueId: asIssueId(row.issue),
        }
      : undefined
  }

  /** Off, without an address, for a connection without alerts and for an unknown one. */
  async get(id: AssistantConnectionId): Promise<StoredAlerts> {
    const row = await alertsOf(this.db).get({ id })
    if (!row?.json) return { on: false, settings: null }
    const settings = AlertSettings.safeParse(JSON.parse(row.json))
    // Unreadable is off: nothing is sent to an address nobody can see.
    return settings.success
      ? { on: row.on, settings: settings.data }
      : { on: false, settings: null }
  }

  async save(id: AssistantConnectionId, { on, settings }: StoredAlerts): Promise<void> {
    await setAlerts(this.db).run({ id, on, json: settings && JSON.stringify(settings) })
  }
}
