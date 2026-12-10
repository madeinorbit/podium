// workspace-scoped (POD-6959)
import { type RootIntegrationReceipt as Receipt, RootIntegrationReceipt } from '@podium/model'
import { eq, sql } from 'drizzle-orm'
import type { WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

const integrationReceiptByRootHead = prepared((db, t) =>
  db
    .select()
    .from(t.rootIntegrationReceipts)
    .where(
      inWorkspace(
        t.rootIntegrationReceipts,
        eq(
          t.rootIntegrationReceipts.rootIssueId,
          param(t.rootIntegrationReceipts.rootIssueId, 'rootIssueId'),
        ),
        eq(
          t.rootIntegrationReceipts.approvedHeadSha,
          param(t.rootIntegrationReceipts.approvedHeadSha, 'approvedHeadSha'),
        ),
      ),
    )
    .prepare(),
)

const insertIntegrationReceipt = prepared((db, t) =>
  db
    .insert(t.rootIntegrationReceipts)
    .values({
      workspaceId: WORKSPACE,
      rootIssueId: sql.placeholder('rootIssueId'),
      approvedHeadSha: sql.placeholder('approvedHeadSha'),
      descendants: sql.placeholder('descendants'),
    })
    .prepare(),
)

const canonicalIntegrationReceipt = (input: Receipt): Receipt => {
  const receipt = RootIntegrationReceipt.parse(input)
  return {
    ...receipt,
    descendants: [...receipt.descendants].sort(
      (left, right) =>
        left.issueId.localeCompare(right.issueId) ||
        left.approvedHeadSha.localeCompare(right.approvedHeadSha),
    ),
  }
}

const jsonArray = (value: unknown): unknown[] => {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** Exact root/head receipts produced and consumed by epic integration. */
export interface RootIntegrationReceiptStore {
  rootIntegrationReceipt(
    rootIssueId: Receipt['rootIssueId'],
    approvedHeadSha: string,
  ): Promise<Receipt | null>
  recordRootIntegrationReceipt(input: Receipt): Promise<Receipt>
}

/** Immutable epic integration receipts, scoped to one workspace. */
export class IssueIntegrationRepository implements RootIntegrationReceiptStore {
  private readonly scope: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
  }

  protected get db(): WorkspaceDb {
    return this.scope
  }

  async rootIntegrationReceipt(
    rootIssueId: Receipt['rootIssueId'],
    approvedHeadSha: string,
  ): Promise<Receipt | null> {
    const row = await integrationReceiptByRootHead(this.db).get({ rootIssueId, approvedHeadSha })
    return row
      ? canonicalIntegrationReceipt(
          RootIntegrationReceipt.parse({
            rootIssueId: row.rootIssueId,
            approvedHeadSha: row.approvedHeadSha,
            descendants: jsonArray(row.descendants),
          }),
        )
      : null
  }

  /** Exact replays are idempotent; different facts for the same head are refused. */
  async recordRootIntegrationReceipt(input: Receipt): Promise<Receipt> {
    const receipt = canonicalIntegrationReceipt(input)
    const existing = await this.rootIntegrationReceipt(receipt.rootIssueId, receipt.approvedHeadSha)
    if (existing) {
      if (JSON.stringify(existing) === JSON.stringify(receipt)) return existing
      throw new Error(
        `root integration receipt ${receipt.rootIssueId}@${receipt.approvedHeadSha} already exists with different descendants`,
      )
    }
    await insertIntegrationReceipt(this.db).run({
      rootIssueId: receipt.rootIssueId,
      approvedHeadSha: receipt.approvedHeadSha,
      descendants: JSON.stringify(receipt.descendants),
    })
    const stored = await this.rootIntegrationReceipt(receipt.rootIssueId, receipt.approvedHeadSha)
    if (!stored) throw new Error('root integration receipt insert did not persist')
    return stored
  }
}
