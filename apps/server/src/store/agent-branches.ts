// workspace-scoped (POD-6959)
/**
 * AGENTS WITH A BRANCH OF THEIR OWN, AS ROWS (POD-9345): the `agent_branches` table, one row per
 * session that works in its own checkout beside its task's worktree
 * (docs/design/cloud-sandboxes.md 3.1).
 *
 * Pure persistence; what the rows mean is `modules/cloud/agent-branches.ts`. Every write runs in
 * its caller's transaction, under the workspace's write lock, so a read and the write after it see
 * one row. Server-only: not a record source, never synced, no change-log row.
 */
import type { IssueId, MachineId, SessionId } from '@podium/model'
import { asc, eq, sql } from 'drizzle-orm'
import {
  inWorkspace,
  param,
  prepared,
  type StoreTables,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

export interface AgentBranchRow {
  readonly sessionId: SessionId
  readonly issueId: IssueId
  /** The machine the checkout is on; the session's. */
  readonly machineId: MachineId
  readonly branch: string
  /** The repository and the checkout there; null until the run made it. */
  readonly repoPath: string | null
  readonly worktreePath: string | null
  /** The commit the branch was cut from. */
  readonly baseCommit: string | null
  /** How often the branch was asked for. */
  readonly asks: number
  readonly exportCommand: string | null
  readonly askAgain: boolean
  readonly savedTip: string | null
  readonly savedCommits: number | null
  /** The commit the save's pack leans on; null: it holds the whole history. */
  readonly savedBasis: string | null
  readonly uncommitted: number | null
  readonly importCommand: string | null
  readonly broughtTip: string | null
  readonly broughtBranch: string | null
  readonly broughtMachineId: MachineId | null
  readonly problem: string | null
  readonly toldKey: string | null
}

/** The columns that change after the row was made. */
export type AgentBranchChange = Partial<Omit<AgentBranchRow, 'sessionId' | 'issueId'>>

const a = (t: StoreTables) => t.agentBranches
const P = (name: string) => sql.placeholder(name)
const bySession = (t: StoreTables) => eq(a(t).sessionId, param(a(t).sessionId, 'sessionId'))

const columns = (t: StoreTables) => ({
  sessionId: a(t).sessionId,
  issueId: a(t).issueId,
  machineId: a(t).machineId,
  branch: a(t).branch,
  repoPath: a(t).repoPath,
  worktreePath: a(t).worktreePath,
  baseCommit: a(t).baseCommit,
  asks: a(t).asks,
  exportCommand: a(t).exportCommand,
  askAgain: a(t).askAgain,
  savedTip: a(t).savedTip,
  savedCommits: a(t).savedCommits,
  savedBasis: a(t).savedBasis,
  uncommitted: a(t).uncommitted,
  importCommand: a(t).importCommand,
  broughtTip: a(t).broughtTip,
  broughtBranch: a(t).broughtBranch,
  broughtMachineId: a(t).broughtMachineId,
  problem: a(t).problem,
  toldKey: a(t).toldKey,
})

const insertRow = prepared((db, t) =>
  db
    .insert(a(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      issueId: P('issueId'),
      machineId: P('machineId'),
      branch: P('branch'),
      createdAt: P('now'),
      updatedAt: P('now'),
    })
    .prepare(),
)

const rowOf = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(inWorkspace(a(t), bySession(t)))
    .prepare(),
)

const rowsOfIssue = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(inWorkspace(a(t), eq(a(t).issueId, param(a(t).issueId, 'issueId'))))
    .orderBy(asc(a(t).sessionId))
    .prepare(),
)

const rowsOnMachine = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(inWorkspace(a(t), eq(a(t).machineId, param(a(t).machineId, 'machineId'))))
    .orderBy(asc(a(t).sessionId))
    .prepare(),
)

const writeRow = prepared((db, t) =>
  db
    .update(a(t))
    .set({
      machineId: P('machineId'),
      branch: P('branch'),
      repoPath: P('repoPath'),
      worktreePath: P('worktreePath'),
      baseCommit: P('baseCommit'),
      asks: P('asks'),
      exportCommand: P('exportCommand'),
      askAgain: P('askAgain'),
      savedTip: P('savedTip'),
      savedCommits: P('savedCommits'),
      savedBasis: P('savedBasis'),
      uncommitted: P('uncommitted'),
      importCommand: P('importCommand'),
      broughtTip: P('broughtTip'),
      broughtBranch: P('broughtBranch'),
      broughtMachineId: P('broughtMachineId'),
      problem: P('problem'),
      toldKey: P('toldKey'),
      updatedAt: P('now'),
    })
    .where(inWorkspace(a(t), bySession(t)))
    .prepare(),
)

const deleteRow = prepared((db, t) =>
  db
    .delete(a(t))
    .where(inWorkspace(a(t), bySession(t)))
    .prepare(),
)

type Selected = { [K in keyof AgentBranchRow]: unknown }

const toRow = (r: Selected): AgentBranchRow =>
  ({
    ...r,
    asks: Number(r.asks),
    askAgain: Boolean(r.askAgain),
    savedCommits: r.savedCommits === null ? null : Number(r.savedCommits),
    uncommitted: r.uncommitted === null ? null : Number(r.uncommitted),
  }) as AgentBranchRow

export class AgentBranchesRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** A session starts with a branch of its own; its checkout is not made yet. */
  async insert(
    row: Pick<AgentBranchRow, 'sessionId' | 'issueId' | 'machineId' | 'branch'>,
    now: number,
  ): Promise<void> {
    await insertRow(this.db).run({ ...row, now })
  }

  async get(sessionId: SessionId): Promise<AgentBranchRow | undefined> {
    const row = await rowOf(this.db).get({ sessionId })
    return row ? toRow(row) : undefined
  }

  async ofIssue(issueId: IssueId): Promise<AgentBranchRow[]> {
    return (await rowsOfIssue(this.db).all({ issueId })).map(toRow)
  }

  async onMachine(machineId: MachineId): Promise<AgentBranchRow[]> {
    return (await rowsOnMachine(this.db).all({ machineId })).map(toRow)
  }

  /** Write `change` on the row as `row` was read in this transaction; the row as it is now. */
  async write(
    row: AgentBranchRow,
    change: AgentBranchChange,
    now: number,
  ): Promise<AgentBranchRow> {
    const { issueId: _issue, ...next } = { ...row, ...change }
    await writeRow(this.db).run({ ...next, now })
    return { ...row, ...change }
  }

  async delete(sessionId: SessionId): Promise<void> {
    await deleteRow(this.db).run({ sessionId })
  }
}
