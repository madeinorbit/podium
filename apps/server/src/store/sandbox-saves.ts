// workspace-scoped (POD-6959)
/**
 * WHAT IS SAVED OF THE SANDBOXES, AS ROWS (POD-9333): the `sandbox_saves` table, one row per
 * branch, worktree, stash or conversation (docs/design/cloud-sandboxes.md 3.10).
 *
 * Pure persistence; what the rows mean is `modules/cloud/saves.ts`, which also holds their files.
 * Every write runs in its caller's transaction, under the workspace's write lock. Server-only: not
 * a record source, never synced, no change-log row.
 */
import type { MachineId, SessionId } from '@podium/model'
import { and, asc, eq, sql } from 'drizzle-orm'
import {
  inWorkspace,
  param,
  prepared,
  type StoreTables,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

export interface SandboxSaveRow {
  readonly id: string
  readonly machineId: MachineId
  readonly kind: 'work' | 'conversation'
  readonly sessionId: SessionId | null
  readonly repoPath: string | null
  readonly worktreePath: string | null
  readonly branch: string | null
  readonly mark: string
  readonly factsJson: string
  readonly sizeBytes: number | null
  readonly savedAt: number
  readonly present: boolean
  readonly problem: string | null
}

const s = (t: StoreTables) => t.sandboxSaves
const P = (name: string) => sql.placeholder(name)

const columns = (t: StoreTables) => ({
  id: s(t).id,
  machineId: s(t).machineId,
  kind: s(t).kind,
  sessionId: s(t).sessionId,
  repoPath: s(t).repoPath,
  worktreePath: s(t).worktreePath,
  branch: s(t).branch,
  mark: s(t).mark,
  factsJson: s(t).factsJson,
  sizeBytes: s(t).sizeBytes,
  savedAt: s(t).savedAt,
  present: s(t).present,
  problem: s(t).problem,
})

const rowsOfMachine = prepared((db, t) =>
  db
    .select(columns(t))
    .from(s(t))
    .where(inWorkspace(s(t), eq(s(t).machineId, param(s(t).machineId, 'machineId'))))
    .orderBy(asc(s(t).id))
    .prepare(),
)

const conversationOf = prepared((db, t) =>
  db
    .select(columns(t))
    .from(s(t))
    .where(
      inWorkspace(
        s(t),
        and(eq(s(t).sessionId, param(s(t).sessionId, 'sessionId')), eq(s(t).kind, 'conversation')),
      ),
    )
    .limit(1)
    .prepare(),
)

const values = {
  machineId: P('machineId'),
  kind: P('kind'),
  sessionId: P('sessionId'),
  repoPath: P('repoPath'),
  worktreePath: P('worktreePath'),
  branch: P('branch'),
  mark: P('mark'),
  factsJson: P('factsJson'),
  sizeBytes: P('sizeBytes'),
  savedAt: P('savedAt'),
  present: P('present'),
  problem: P('problem'),
}

const putRow = prepared((db, t) =>
  db
    .insert(s(t))
    .values({ workspaceId: WORKSPACE, id: P('id'), ...values })
    .onConflictDoUpdate({ target: [s(t).workspaceId, s(t).id], set: values })
    .prepare(),
)

const deleteRow = prepared((db, t) =>
  db
    .delete(s(t))
    .where(inWorkspace(s(t), eq(s(t).id, param(s(t).id, 'id'))))
    .prepare(),
)

type Selected = { [K in keyof SandboxSaveRow]: unknown }
const toRow = (r: Selected): SandboxSaveRow =>
  ({
    ...r,
    sizeBytes: r.sizeBytes === null ? null : Number(r.sizeBytes),
    savedAt: Number(r.savedAt),
    present: Boolean(r.present),
    factsJson: typeof r.factsJson === 'string' ? r.factsJson : JSON.stringify(r.factsJson),
  }) as SandboxSaveRow

export class SandboxSavesRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  async ofMachine(machineId: MachineId): Promise<SandboxSaveRow[]> {
    return (await rowsOfMachine(this.db).all({ machineId })).map(toRow)
  }

  async conversationOf(sessionId: SessionId): Promise<SandboxSaveRow | undefined> {
    const row = await conversationOf(this.db).get({ sessionId })
    return row ? toRow(row) : undefined
  }

  async put(row: SandboxSaveRow): Promise<void> {
    await putRow(this.db).run({ ...row })
  }

  async delete(id: string): Promise<void> {
    await deleteRow(this.db).run({ id })
  }
}
