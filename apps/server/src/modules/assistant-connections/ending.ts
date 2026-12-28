/**
 * THE END OF AN ASSISTANT CONNECTION, on rows (POD-9275): a revoke (`service.ts`) and a member's
 * removal (`members/access-follow-up-job.ts`) end a connection the same way.
 */
import type { UserId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { AssistantConnectionRecord } from '../../store/assistant-connections'
import { scheduleHousekeeping } from '../housekeeping/schedule'
import { scheduleConnectionEnded } from './ended-refs'
import { scheduleReplyRecheck } from './recheck-refs'

/** In the caller's transaction: end the row, and schedule what its end owes. */
export async function endConnection(
  store: SessionStore,
  connection: Pick<AssistantConnectionRecord, 'id' | 'homeIssueId'>,
  at: string,
): Promise<void> {
  if (!(await store.assistantConnections.end(connection.id, at))) return
  await scheduleConnectionEnded(store, connection.id)
  // What it sent that a machine still holds is taken back (POD-9278).
  await scheduleReplyRecheck(store, connection.id)
  // A closed home issue was kept out of the auto-archive while the connection lived.
  await scheduleHousekeeping(
    store.database,
    store.workspaceId,
    'issue-auto-archive',
    connection.homeIssueId,
  )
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
