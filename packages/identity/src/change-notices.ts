/**
 * THE CHANGE NOTICES OF A SEPARATE IDENTITY DATABASE (POD-7947; people and sign-in, 11.3).
 *
 * When memberships live in a database of their own (the cloud's), a change committed there must
 * reach the workspace database that holds the member rows, and the deadline of a new invitation
 * or one-time code must reach a background job of a workspace. Each such write sends ONE notice
 * on {@link IDENTITY_CHANGE_CHANNEL} INSIDE its own transaction: Postgres delivers it when, and
 * only when, that transaction commits. No commit goes unannounced and no rollback is announced.
 *
 * WHY INSIDE THE TRANSACTION, when the server's wake-up never notifies there: a commit that
 * notifies takes Postgres's global notification lock. The server's log commits are frequent and
 * must not serialise on it. Identity changes are rare acts of people that already serialise on
 * their workspace's revision row, and a notice sent after the commit would be lost by a crash
 * between the two, which nothing would repair before the workspace's next start.
 *
 * WHAT IS DURABLE is not the notice but what it points at: the membership versions above a
 * workspace's applied cursor (section 11.2), and the invitations' and codes' expiry dates. A
 * notice sent while nobody listened is gone, so the listener says when it listens (again), and
 * its owner then catches up on everything from that durable state.
 *
 * The payload is compact JSON: `w` the workspace (absent for a code), `k` the kind, `at` the
 * expiry in epoch milliseconds.
 */
import { sql } from 'drizzle-orm'
import { prepared } from './statements'
import type { IdentityChange, IdentityChangeFollower, IdentityChangeNotices } from './types'

/** The one channel of identity changes. */
export const IDENTITY_CHANGE_CHANNEL = 'podium_identity_change'

/** A change as it is announced: the workspace it belongs to, or none for a code. */
export type AnnouncedChange =
  | { kind: 'membership'; workspaceId: string }
  | (Exclude<IdentityChange, { kind: 'membership' }> & { workspaceId?: string })

// The listen side is the edition's (`IdentityChangeNotices.listen`); this is the only statement.
const notice = prepared<{ payload: string }, { sent: unknown }>((db) =>
  db
    .select({ sent: sql`pg_notify(${IDENTITY_CHANGE_CHANNEL}, ${sql.placeholder('payload')})` })
    .from(sql`(values (1)) as notice(one)`),
)

/** Sends the notice of `change` on `db`, which must be the open transaction's handle. */
export async function announceChange(db: object, change: AnnouncedChange): Promise<void> {
  await notice(db).run({ payload: encodeChange(change) })
}

export function encodeChange(change: AnnouncedChange): string {
  return JSON.stringify({
    ...(change.workspaceId === undefined ? {} : { w: change.workspaceId }),
    k: change.kind,
    ...(change.kind === 'membership' ? {} : { at: change.expiresAt.getTime() }),
  })
}

/** The change a payload announces, or undefined for one this build cannot read. */
export function decodeChange(payload: string): AnnouncedChange | undefined {
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const { w, k, at } = value as { w?: unknown; k?: unknown; at?: unknown }
  if (w !== undefined && typeof w !== 'string') return undefined
  const workspace = w === undefined ? {} : { workspaceId: w }
  if (k === 'membership') return w === undefined ? undefined : { kind: k, workspaceId: w }
  if ((k !== 'invitation' && k !== 'code') || typeof at !== 'number' || !Number.isFinite(at)) {
    return undefined
  }
  if (k === 'invitation' && w === undefined) return undefined
  return { kind: k, expiresAt: new Date(at), ...workspace }
}

/**
 * Listens for the changes of one workspace and hands them to `follower`: its memberships and
 * invitations, and every code when this process sweeps codes. A notice it cannot read is
 * dropped; the next `listening` catches up on whatever it was.
 */
export async function followWorkspaceChanges(
  notices: IdentityChangeNotices,
  workspaceId: string,
  follower: IdentityChangeFollower,
): Promise<{ stop(): Promise<void> }> {
  const listened = await notices.listen(
    IDENTITY_CHANGE_CHANNEL,
    (payload) => {
      const change = decodeChange(payload)
      if (!change) return
      const ours =
        change.kind === 'code' ? notices.installScope === true : change.workspaceId === workspaceId
      if (!ours) return
      const { workspaceId: _workspace, ...handed } = change
      follower.changed(handed as IdentityChange)
    },
    () => follower.listening(),
  )
  return { stop: () => listened.unlisten() }
}
