// workspace-scoped (POD-6959)
/**
 * THE HOSTED IMPORT'S READS (POD-9040; modules/workspace-import): the imported workspace's member
 * rows, which the platform maps to an owner and invitations once the rows are in. A workspace's
 * members are bounded by its plan, so the list is read whole, ordered by id.
 */
import { asc, count, isNull } from 'drizzle-orm'
import { inWorkspace, prepared, type WorkspaceDb } from './executor/sync-drizzle'

/** Every member row of the workspace, removed and disabled ones included. */
const memberRows = prepared((db, t) =>
  db
    .select({
      id: t.users.id,
      displayName: t.users.displayName,
      email: t.users.email,
      role: t.users.role,
      disabledAt: t.users.disabledAt,
      removedAt: t.users.removedAt,
    })
    .from(t.users)
    .where(inWorkspace(t.users))
    .orderBy(asc(t.users.id))
    .prepare(),
)

/** The machines that may still connect: not revoked, not superseded. */
const liveMachineCount = prepared((db, t) =>
  db
    .select({ n: count() })
    .from(t.machines)
    .where(inWorkspace(t.machines, isNull(t.machines.revokedAt), isNull(t.machines.supersededBy)))
    .prepare(),
)

export interface ImportedMemberRow {
  readonly id: string
  readonly displayName: string
  readonly email: string | null
  readonly role: string
  readonly disabledAt: string | null
  readonly removedAt: string | null
}

export class WorkspaceImportStatements {
  constructor(private readonly db: WorkspaceDb) {}

  async members(): Promise<ImportedMemberRow[]> {
    return (await memberRows(this.db).all()) as ImportedMemberRow[]
  }

  async liveMachines(): Promise<number> {
    return Number((await liveMachineCount(this.db).get())?.n ?? 0)
  }
}
