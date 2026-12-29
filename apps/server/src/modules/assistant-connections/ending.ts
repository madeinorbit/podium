/**
 * THE END OF AN ASSISTANT CONNECTION, on rows (POD-9275): a revoke (`service.ts`) and a member's
 * removal (`members/access-follow-up-job.ts`) end a connection the same way.
 */
import type { AssistantConnectionId, UserId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { AssistantConnectionRecord } from '../../store/assistant-connections'
import { scheduleConnectionEnded } from './ended-refs'
import { scheduleReplyRecheck } from './recheck-refs'

/** The address and the key of its alerts go (POD-9406), in the caller's transaction. */
export async function forgetAlerts(store: SessionStore, id: AssistantConnectionId): Promise<void> {
  await store.assistantAlerts.set(id, { on: false, settings: null })
  await store.secrets.setAssistantAlertKey(id, null)
}

/** In the caller's transaction: end the row, and schedule what its end owes. */
export async function endConnection(
  store: SessionStore,
  connection: Pick<AssistantConnectionRecord, 'id'>,
  at: string,
): Promise<void> {
  if (!(await store.assistantConnections.end(connection.id, at))) return
  await forgetAlerts(store, connection.id)
  await scheduleConnectionEnded(store, connection.id)
  // What it sent that a machine still holds is taken back (POD-9278).
  await scheduleReplyRecheck(store, connection.id)
}

/**
 * A member was disabled (POD-9295): their connections stay, for when they are enabled again, and
 * what a machine still holds from them is taken back. Safe to repeat.
 */
export async function recheckRepliesOf(store: SessionStore, member: UserId): Promise<void> {
  for (const connection of await store.assistantConnections.liveOfMember(member)) {
    await scheduleReplyRecheck(store, connection.id)
  }
}

/** End every live connection of a member who left the workspace. Safe to repeat. */
export async function endConnectionsOf(
  store: SessionStore,
  member: UserId,
  now: Date,
): Promise<void> {
  if ((await store.assistantConnections.liveOfMember(member)).length === 0) return
  await store.transact(async () => {
    // One member's assistants: a handful of rows, each with its own job.
    for (const connection of await store.assistantConnections.liveOfMember(member)) {
      await endConnection(store, connection, now.toISOString())
    }
  })
}
