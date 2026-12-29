/**
 * AN AGENT'S TURN ENDED, IT ASKED OR FAILED: THE SCHEDULING HALF OF A BOT'S ALERTS (POD-9406).
 *
 * The transaction that saves the change schedules the job, so no request and no session waits for
 * a stranger's server, and nothing is lost between the two. It asks one question by key, and only
 * when the state became another alert: did a connection with alerts on start this task? The job
 * reads everything again before it sends (`notify-job.ts`). This module imports no handler.
 */
import type { AssistantConnectionId, SessionId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { JobKindRef } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { type AlertFacts, alertOf, sameAlert } from './notify-event'

export const AssistantAlertPayload = z.union([
  /** Tries that surely did not arrive so far. */
  z.object({ tries: z.number().int().nonnegative() }).strict(),
  /** "Send a test": the connection, and the event's id. */
  z.object({ test: z.string().min(1).max(64), id: z.string().min(1).max(64) }).strict(),
])
export type AssistantAlertPayload = z.infer<typeof AssistantAlertPayload>

/**
 * One row per agent (key: its session), so changes within {@link SETTLE_MS} are one alert about
 * the last of them; and one per connection for its test.
 */
export const ASSISTANT_ALERT: JobKindRef<AssistantAlertPayload> = Object.freeze({
  kind: 'assistant-connections.alert',
  lane: 'worker',
  payload: AssistantAlertPayload,
})

const SETTLE_MS = 4_000

/** Called in the transaction that saves the session's state. */
export async function scheduleAssistantAlert(
  store: SessionStore,
  sessionId: SessionId,
  before: AlertFacts | undefined,
  after: AlertFacts,
): Promise<void> {
  const alert = alertOf(after)
  if (alert === undefined || (before && sameAlert(alertOf(before), alert))) return
  if (!(await store.assistantAlerts.wantedFor(sessionId))) return
  await scheduleJob(store.database, ASSISTANT_ALERT, {
    workspaceId: store.workspaceId,
    key: sessionId,
    payload: { tries: 0 },
    due: { delayMs: SETTLE_MS },
  })
}

/** Try the same alert again later; in the run that failed to deliver it. */
export async function scheduleAlertRetry(
  store: SessionStore,
  sessionId: SessionId,
  tries: number,
  delayMs: number,
): Promise<void> {
  await scheduleJob(store.database, ASSISTANT_ALERT, {
    workspaceId: store.workspaceId,
    key: sessionId,
    payload: { tries },
    due: { delayMs },
  })
}

export async function scheduleAlertTest(
  store: SessionStore,
  connection: AssistantConnectionId,
  id: string,
): Promise<void> {
  await scheduleJob(store.database, ASSISTANT_ALERT, {
    workspaceId: store.workspaceId,
    key: `test:${connection}`,
    payload: { test: connection, id },
  })
}
