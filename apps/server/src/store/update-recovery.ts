// workspace-scoped (POD-6959)

/** A workspace's update checkpoint (POD-8192): what its machines did with the process's update
 * targets: their rows, grants and rollouts. One per workspace, in `workspace_meta`; the
 * targets themselves are the process's (`modules/updates/channel-targets.ts`). */
import { eq, sql } from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import { inWorkspace, prepared, WORKSPACE, type WorkspaceDb } from './executor/sync-drizzle'

const CHECKPOINT_KEY = 'updates.execution.v1'
const checkpoint = prepared((db, t) =>
  db
    .select({ value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, CHECKPOINT_KEY)))
    .prepare(),
)
const saveCheckpoint = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.workspaceMeta)
      .values({ workspaceId: WORKSPACE, key: CHECKPOINT_KEY, value: sql.placeholder('value') })
      .onConflictDoUpdate({
        target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key],
        set: { value: sql.placeholder('value') },
      }),
  ).prepare(),
)

export async function readUpdateRecoveryValue(db: WorkspaceDb): Promise<string | undefined> {
  return (await checkpoint(db).get())?.value
}

export async function writeUpdateRecoveryValue(db: WorkspaceDb, value: string): Promise<void> {
  await saveCheckpoint(db).run({ value })
}

// The workspace/key primary key is the cross-process authority for one hosted grant.
const insertHostedGrant = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.workspaceMeta)
      .values({
        workspaceId: WORKSPACE,
        key: sql.placeholder('key'),
        value: sql.placeholder('value'),
      })
      .onConflictDoNothing({ target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key] })
      .returning({ value: t.workspaceMeta.value }),
  ).prepare(),
)
const hostedGrant = prepared((db, t) =>
  db
    .select({ value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, sql.placeholder('key'))))
    .prepare(),
)

/** Called in the grant transaction; a competing writer joins the stored grant. */
export async function insertHostedGrantValue(
  db: WorkspaceDb,
  key: string,
  value: string,
): Promise<{ value: string; created: boolean }> {
  const inserted = await insertHostedGrant(db).get({ key, value })
  if (inserted) return { value: inserted.value, created: true }
  const existing = await hostedGrant(db).get({ key })
  if (!existing) throw new Error('hosted grant disappeared after its unique-key conflict')
  return { value: existing.value, created: false }
}
