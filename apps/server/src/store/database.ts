/**
 * THE STORE DATABASE'S OWN STATEMENTS [POD-6959 design 2.4, task POD-7010].
 *
 * `StoreDatabase` (in `../store.ts`, beside `SessionStore`: each needs the other
 * at run time, and two modules would be a runtime import cycle) runs these
 * itself: the global provisioning insert and the allowlisted feed-identity and member
 * existence reads that open no workspace store (POD-7766, POD-8418).
 */

import { and, eq, isNull, sql } from 'drizzle-orm'
import {
  WORKSPACE_ACTIVE_MEMBER_OF_ACCOUNT,
  WORKSPACE_FEED_IDENTITY,
  WORKSPACE_MEMBER_EXISTS,
} from './cross-workspace-allowlist'
import { preparedAcross, preparedGlobal, type StoreTables } from './executor/sync-drizzle'

/**
 * THE PROVISIONING INSERT [contracts C3 and C4; `PROVISION_WORKSPACE_FEED` in
 * `./cross-workspace-allowlist.ts`].
 *
 * A workspace's `sync_feed` row is its provisioning row: on Postgres every write
 * transaction of the workspace begins by locking it (C4), so it must exist
 * before the workspace's first write. It is inserted in the GLOBAL context,
 * because the row the workspace's own transaction would lock does not exist
 * yet, and with `ON CONFLICT DO NOTHING`, so provisioning twice keeps the first
 * row's identity and counters.
 *
 * It is the one global definition that names a workspace table, which is why
 * its `t` is widened from the install tables a global definition is given; the
 * workspace-scope audit admits it by its allowlist entry. The workspace comes
 * from the caller, since a global handle carries none.
 *
 * The values are a fresh feed's, the same the migration gives a fresh install's
 * row (`20261111141656_tenant-sync-feed`): head 0, floor 1 (head + 1, empty).
 */
export const provisionWorkspaceFeed = preparedGlobal((db, t) =>
  db
    .insert((t as unknown as StoreTables).syncFeed)
    .values({
      workspaceId: sql.placeholder('workspaceId'),
      feedId: sql.placeholder('feedId'),
      epoch: sql.placeholder('epoch'),
      mintedAt: sql.placeholder('mintedAt'),
      headSeq: 0,
      floorSeq: 1,
    })
    .onConflictDoNothing()
    .prepare(),
)

/**
 * The feed row of a workspace an import begins (POD-9039): as {@link provisionWorkspaceFeed}, born
 * suspended (its `importing` suspension is written in the same transaction), so not one write but
 * the importer's system writes ever runs on it.
 */
export const provisionImportingFeed = preparedGlobal((db, t) =>
  db
    .insert((t as unknown as StoreTables).syncFeed)
    .values({
      workspaceId: sql.placeholder('workspaceId'),
      feedId: sql.placeholder('feedId'),
      epoch: sql.placeholder('epoch'),
      mintedAt: sql.placeholder('mintedAt'),
      headSeq: 0,
      floorSeq: 1,
      suspendedLevel: 'suspended',
    })
    .prepare(),
)

/**
 * A workspace's feed identity, read by id on the fleet handle (POD-7766): a workspace exists
 * when it has this row, which provisioning writes with the identity. The Sync process asks it
 * before it composes anything for a workspace a socket names.
 */
export const workspaceFeedIdentity = preparedAcross(WORKSPACE_FEED_IDENTITY, (db, t) =>
  db
    .select({
      feedId: t.syncFeed.feedId,
      epoch: t.syncFeed.epoch,
    })
    .from(t.syncFeed)
    .where(eq(t.syncFeed.workspaceId, sql.placeholder('workspaceId')))
    .prepare(),
)

/** A detached identity handle checks only the member row of its named workspace. */
export const workspaceMemberExists = preparedAcross(WORKSPACE_MEMBER_EXISTS, (db, t) =>
  db
    .select({ id: t.users.id })
    .from(t.users)
    .where(
      and(
        eq(t.users.workspaceId, sql.placeholder('workspaceId')),
        eq(t.users.id, sql.placeholder('memberId')),
      ),
    )
    .prepare(),
)

/**
 * THE MEMBERSHIP TEST OF A SUSPENDED WORKSPACE (POD-8491): whether an account has an active
 * member row (not disabled, not removed) in the named workspace. One seek on
 * `users_account_id_unique (workspace_id, account_id)`; opens no store and loads nothing.
 */
export const workspaceActiveMemberOfAccount = preparedAcross(
  WORKSPACE_ACTIVE_MEMBER_OF_ACCOUNT,
  (db, t) =>
    db
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        and(
          eq(t.users.workspaceId, sql.placeholder('workspaceId')),
          eq(t.users.cloudAccountId, sql.placeholder('accountId')),
          isNull(t.users.disabledAt),
          isNull(t.users.removedAt),
        ),
      )
      .prepare(),
)
