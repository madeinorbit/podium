/**
 * THE CROSS-WORKSPACE ALLOWLIST [POD-6959 design 2.4 and 2.5].
 *
 * Every statement that may touch more than one workspace, or a workspace's rows from outside
 * the workspace, with where it is, why it must, the index that serves it and the issue that
 * owns it. Nothing else may:
 *
 *   - a `preparedAcross` definition is made with one of these entries (`preparedAcross(ENTRY,
 *     build)`), must be a SELECT, and runs on the fleet handle only. Fleet jobs use it to find
 *     the workspaces with due work (POD-6962), then do the work through each workspace's own
 *     repositories. Nothing writes across workspaces;
 *   - the one global write to a workspace table, the provisioning insert of a workspace's
 *     `sync_feed` row (contract C3, C4). It runs in the global context because the row it
 *     inserts is the row a workspace's write transaction locks, so no workspace lock can cover
 *     it yet;
 *   - a raw SELECT of a process that reads the database without the store, listed
 *     with its SQL text: the audit finds the text in the file and holds it to the cross-workspace
 *     rule (a read). Such a read only lists the workspaces with work; the work then reads each
 *     workspace's own rows.
 *
 * The workspace-scope audit (`workspace-scope-audit.test.ts`) holds every cross-workspace and
 * global definition to this list, and the source guard (`workspace-scope-guard.test.ts`) refuses
 * a `preparedAcross` call whose entry does not come from this file. Migrations are raw SQL
 * outside the registry and stay off it.
 */

import type { CrossWorkspaceEntry } from '@podium/sync/adapters/sqlite/prepared'

export interface CrossWorkspaceAllowlistEntry extends CrossWorkspaceEntry {
  /**
   * `read`: a `preparedAcross` fleet read (a SELECT). `provisioning`: the global write that
   * creates a workspace's `sync_feed` row. `raw-read`: a raw SELECT outside the definition
   * registry, named by its {@link sql}. `job-queue`: a global read of the install table `jobs`,
   * whose rows name many workspaces (POD-7291). `workspace-usage`: install-owned upload
   * reservations and releases, each binding the named workspace's primary key (POD-8505).
   */
  readonly use: 'read' | 'provisioning' | 'raw-read' | 'job-queue' | 'workspace-usage'
  /** A `raw-read`'s statement, exactly as its file spells it. */
  readonly sql?: string
  /**
   * The task that adds the definition, while it does not exist yet. The audit fails once the
   * definition exists and this is still set, so the task that lands it removes the field.
   */
  readonly plannedBy?: string
}

/**
 * The provisioning insert: `INSERT INTO sync_feed … ON CONFLICT (workspace_id) DO NOTHING`, made
 * once per workspace by `StoreDatabase.provisionWorkspace(id)` in the global context.
 */
export const PROVISION_WORKSPACE_FEED: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'provisioning',
  file: 'apps/server/src/store/database.ts',
  name: 'provisionWorkspaceFeed',
  reason:
    "Creates a workspace's sync_feed row, the row its write transactions lock (contract C4). " +
    'It runs in the global context because the row it inserts does not exist yet, so no ' +
    'workspace lock can cover it; ON CONFLICT DO NOTHING makes a repeat harmless.',
  index: 'sync_feed primary key (workspace_id)',
  issue: 'POD-7010',
})

/**
 * The importing feed of a workspace an import begins (POD-9039): the same provisioning write,
 * born suspended so no workspace write can run on it until the importer lifts the suspension.
 */
export const PROVISION_IMPORTING_FEED: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'provisioning',
  file: 'apps/server/src/store/database.ts',
  name: 'provisionImportingFeed',
  reason:
    'Creates the sync_feed row of a workspace being imported, born suspended importing so no ' +
    'workspace write transaction can lock or write it until the importer lifts the suspension. ' +
    'It runs in the global context because the row does not exist yet, and ON CONFLICT DO NOTHING ' +
    'makes a repeat harmless.',
  index: 'sync_feed primary key (workspace_id)',
  issue: 'POD-9039',
})

/**
 * The wake-up poll (POD-7292, POD-6954 design 4.2): the feed heads of the workspaces this
 * process has subscribers for, and the nudge counters of the machines it holds the socket of
 * (POD-8303), in one statement per poll tick. A process serves many workspaces; one read per
 * workspace per tick would make the safety net's cost grow with them. It reads ids, heads and
 * counters only, and whatever a woken subscriber or a nudge handler then reads, it reads from
 * its own workspace.
 */
export const WAKE_UP_POLL: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/wake-up-reads.ts',
  name: 'readWakeUpPoll',
  reason:
    'The workspace wake-up poll reads the feed heads of the workspaces a process has ' +
    'subscribers for, and the nudge counters of the machines whose daemon socket it holds ' +
    '(POD-8303), in ONE batched statement per tick instead of one per workspace, so a lost ' +
    'wake-up or nudge signal is healed without the poll growing with the workspaces served. ' +
    'Ids, heads and counters only; nothing is written through this read.',
  index:
    'sync_feed primary key (workspace_id); machine_nudges primary key (workspace_id, machine_id, topic)',
  issue: 'POD-7292',
})

/**
 * The background worker's due scan (POD-7291, POD-6954 design 4.7). `jobs` is an install table
 * written in the global context, so its statements are global definitions; this one is listed
 * because the rows it reads name many workspaces.
 */
export const JOB_DUE_SCAN: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'job-queue',
  file: 'apps/server/src/store/jobs.ts',
  name: 'dueScan',
  reason:
    'The background worker finds the next due jobs of every workspace in ONE bounded read per ' +
    'poll, in due order, so an idle workspace costs no statement that names it and a process ' +
    'with nothing due issues this read and nothing else. It returns keys and due times only; ' +
    "each job then reads and writes only its own workspace's rows through that workspace's store.",
  index: 'idx_jobs_due (lane, due_at)',
  issue: 'POD-7291',
})

/**
 * A worker restricted to a set of workspaces reads only their due rows (POD-8092).
 */
export const JOB_DUE_SCAN_OF_SET: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'job-queue',
  file: 'apps/server/src/store/jobs.ts',
  name: 'dueScanOfSet',
  reason:
    'One bounded read over the workspaces served by this runner, with the ids bound as a ' +
    'single JSON array. An empty set issues no statement. Keys and due times only.',
  index: 'idx_jobs_due_workspace (lane, workspace_id, due_at)',
  issue: 'POD-8092',
})

/**
 * A sleeping runner's look-ahead (POD-7947, POD-8092): when the next row of its lane is due, of
 * every workspace (the background worker's lane `identity`) or of the set it serves.
 */
export const JOB_NEXT_DUE: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'job-queue',
  file: 'apps/server/src/store/jobs.ts',
  name: 'nextDueOfLane',
  reason:
    'A runner that sleeps until its next due row reads, once after a scan that left it idle, ' +
    "the earliest due time of its lane over every workspace: one MIN over the index's range, " +
    'a number and the database clock only.',
  index: 'idx_jobs_due (lane, due_at)',
  issue: 'POD-8092',
})

export const JOB_NEXT_DUE_OF_SET: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'job-queue',
  file: 'apps/server/src/store/jobs.ts',
  name: 'nextDueOfSet',
  reason:
    'As JOB_NEXT_DUE, for a runner that serves a named set of workspaces: the earliest due ' +
    'time of its lane over those workspaces only, the ids bound as one JSON array.',
  index: 'idx_jobs_due_workspace (lane, workspace_id, due_at)',
  issue: 'POD-8092',
})

/**
 * A machine process re-reads who holds its live workspaces after its event loop stalled
 * (POD-8469, `live/ownership-recheck.ts`).
 */
export const LIVE_HOLDERS_RECHECK: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/live-holder.ts',
  name: 'readLiveHolders',
  reason:
    'After a frame that took longer than the holds call time limit, a machine process reads the ' +
    'live holder and owner number of every workspace it holds live, in ONE statement however ' +
    'many it holds, before it handles the next frame, and drains each one another process took ' +
    'over. Ids, holder ids and owner numbers only; nothing is written through this read.',
  index: 'sync_feed primary key (workspace_id)',
  issue: 'POD-8469',
})

/**
 * THE LIVE DIRECTORY'S PLACEMENT COUNT (POD-9106, `live-directory/directory.ts`): how many
 * workspaces each machine process holds live, by its `live_address`, in ONE statement. Read
 * only when a workspace that no process holds is placed. Addresses and counts only.
 */
export const LIVE_HOLDS_PER_ADDRESS: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/live-holder.ts',
  name: 'countLiveHolds',
  reason:
    'The live directory places a workspace no process holds on the machine process holding the ' +
    'fewest, and skips those at their live limit: one count per live address over the lease ' +
    'rows. Addresses and counts only; nothing is written through this read.',
  index: 'none: sync_feed has one row per workspace; read only when a cold workspace is placed',
  issue: 'POD-9106',
})

/** The Sync process checks a named workspace before opening its read-only store (POD-7766). */
export const WORKSPACE_FEED_IDENTITY: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/database.ts',
  name: 'workspaceFeedIdentity',
  reason:
    'The Sync process reads the feed identity of the workspace named by a socket before it ' +
    'opens a workspace store. This primary-key lookup returns only the feed id and epoch; ' +
    'an unknown workspace returns no row and creates or provisions nothing.',
  index: 'sync_feed primary key (workspace_id)',
  issue: 'POD-7766',
})

/** Detached identity operations check a member without loading its workspace (POD-8418). */
export const WORKSPACE_MEMBER_EXISTS: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/database.ts',
  name: 'workspaceMemberExists',
  reason:
    'An invitation naming an existing member must check the application member row even ' +
    'when this process holds no workspace binding. This primary-key lookup reads only the ' +
    'member id in the named workspace and opens or retains no workspace store.',
  index: 'users primary key (workspace_id, id)',
  issue: 'POD-8418',
})

/**
 * The membership test of a suspended or deleting workspace (POD-8491): the edge answers a
 * member why the workspace is refused, and everybody else as for an unknown workspace, without
 * loading it.
 */
export const WORKSPACE_ACTIVE_MEMBER_OF_ACCOUNT: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/database.ts',
  name: 'workspaceActiveMemberOfAccount',
  reason:
    'A suspended workspace is never loaded, yet its members must be told why it is refused. ' +
    'This unique-index lookup reads only whether the signed-in account has an active member row ' +
    'in the named workspace, and opens or retains no workspace store.',
  index: 'users_account_id_unique (workspace_id, account_id)',
  issue: 'POD-8491',
})

/** Global upload accounting binds the workspace_usage primary key. */
export const RESERVE_UPLOAD_BYTES: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'workspace-usage',
  file: 'apps/server/src/store/workspace-usage.ts',
  name: 'reserveUploadBytes',
  reason:
    'Adds an accepted upload reservation under the usage row lock in one short global transaction; no workspace write lock or file storage is needed.',
  index: 'workspace_usage primary key (workspace_id)',
  issue: 'POD-8505',
})

export const RELEASE_UPLOAD_BYTES: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'workspace-usage',
  file: 'apps/server/src/store/workspace-usage.ts',
  name: 'releaseUploadBytes',
  reason:
    'Credits only measured bytes and outstanding reservations owned by deleted or moved object keys, and counts the release so that a listing in progress repeats its page, under the explicitly bound workspace usage row lock.',
  index: 'workspace_usage primary key (workspace_id)',
  issue: 'POD-8979',
})

/** Every entry, in the order they were added. */
export const JOB_LAG_OF_LANE: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'job-queue',
  file: 'apps/server/src/store/jobs.ts',
  name: 'lagOfLane',
  reason:
    'One aggregate of oldest due time per kind and lane; no row values or workspace ids leave queue diagnostics.',
  index: 'idx_jobs_due (lane, due_at)',
  issue: 'POD-8485',
})

export const JOB_LAG_OF_SET: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'job-queue',
  file: 'apps/server/src/store/jobs.ts',
  name: 'lagOfSet',
  reason:
    'One aggregate over due rows of the served workspace set, including busy workspaces and kinds at capacity; no ids in diagnostics.',
  index: 'idx_jobs_due_workspace (lane, workspace_id, due_at)',
  issue: 'POD-8485',
})

export const RUNTIME_COMMAND_AGE: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/runtime-health-reads.ts',
  name: 'commandAge',
  reason:
    "One aggregate of waiting command age, count and missing machine link count across this process's held workspaces; returns kind totals only.",
  index:
    '(workspace_id, state) range of idx_machine_commands_state_start_by or idx_machine_commands_state_ended; machine_links primary key (workspace_id, machine_id)',
  issue: 'POD-8485',
})

export const VAULT_ROTATION_PAGE: CrossWorkspaceAllowlistEntry = Object.freeze({
  use: 'read',
  file: 'apps/server/src/store/credentials.ts',
  name: 'vaultRotationPage',
  reason:
    'The install rewrap job visits a bounded page of vault workspace ids and outside key ids, including idle and suspended workspaces. Wrapped keys are read and replaced only through each workspace handle.',
  index: 'vault_key primary key (workspace_id, id)',
  issue: 'POD-8743',
})

export const CROSS_WORKSPACE_ALLOWLIST: readonly CrossWorkspaceAllowlistEntry[] = Object.freeze([
  VAULT_ROTATION_PAGE,
  PROVISION_WORKSPACE_FEED,
  PROVISION_IMPORTING_FEED,
  WAKE_UP_POLL,
  JOB_DUE_SCAN,
  WORKSPACE_FEED_IDENTITY,
  JOB_DUE_SCAN_OF_SET,
  JOB_NEXT_DUE,
  JOB_NEXT_DUE_OF_SET,
  WORKSPACE_MEMBER_EXISTS,
  WORKSPACE_ACTIVE_MEMBER_OF_ACCOUNT,
  RESERVE_UPLOAD_BYTES,
  RELEASE_UPLOAD_BYTES,
  LIVE_HOLDERS_RECHECK,
  LIVE_HOLDS_PER_ADDRESS,
  JOB_LAG_OF_LANE,
  JOB_LAG_OF_SET,
  RUNTIME_COMMAND_AGE,
])

/** The entry for a definition keyed `file:name`, if it has one. */
export function allowlistEntryFor(key: string): CrossWorkspaceAllowlistEntry | undefined {
  return CROSS_WORKSPACE_ALLOWLIST.find((entry) => `${entry.file}:${entry.name}` === key)
}
