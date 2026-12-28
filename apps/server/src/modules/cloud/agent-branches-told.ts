/**
 * TELLING ABOUT AN AGENT'S OWN BRANCH (POD-9345; docs/design/cloud-sandboxes.md 3.1): the branch,
 * how many commits it has and how to take them. Podium never merges them, so somebody has to know.
 *
 * - THE PERSON reads one comment on the task per agent, kept up to date: a second round of commits
 *   changes its number, not the length of the task's page.
 * - THE AGENT THAT ASKED FOR IT, else the last one that works in the task's worktree, gets a message
 *   at its next turn. It wakes nobody: the ordinary notice that a child settled does that.
 *
 * A job of the background worker, because an end handler may not send messages. It says each thing
 * once (`told_key`), and what is true when it runs.
 */
import { type SessionId, spawnedByParentSessionId } from '@podium/model'
import { systemPrincipal } from '../../command-principal'
import type { SessionStore } from '../../store'
import type { AgentBranchRow } from '../../store/agent-branches'
import type { SessionRow } from '../../store/types'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { commandEndedContext } from '../machine-commands'
import { bringAgain } from './agent-branches'
import { AGENT_BRANCH_TOLD } from './agent-branches-refs'

/** The author of the comment and the name on the message. */
export const AGENT_BRANCH_JOB = 'agent-branch'

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** What is to be told about a branch now; `undefined`: nothing (yet). */
export function agentBranchNews(
  row: AgentBranchRow,
  agent: string,
): { readonly key: string; readonly text: string } | undefined {
  const { savedTip, uncommitted } = row
  const left =
    uncommitted === null || uncommitted === 0
      ? ''
      : ` ${plural(uncommitted, 'file is', 'files are')} not committed and ${uncommitted === 1 ? 'stays' : 'stay'} in its sandbox.`
  if (savedTip === null) {
    return row.problem === null
      ? undefined
      : {
          key: `problem:${row.problem}`,
          text: `The work of ${agent} on \`${row.branch}\` could not be saved in Podium: ${row.problem}. It is still in its sandbox.`,
        }
  }
  const commits =
    row.savedCommits === null ? 'its commits' : plural(row.savedCommits, 'commit', 'commits')
  if (row.broughtTip === savedTip && row.broughtBranch !== null) {
    return {
      key: `task:${savedTip}:${row.broughtMachineId}`,
      text:
        `${agent} worked in its own sandbox and has ${commits} for this task, on the branch \`${row.broughtBranch}\` in the task's repository. ` +
        `Nothing is merged. To take them, run in the task's worktree: \`git merge ${row.broughtBranch}\`.${left}`,
    }
  }
  const why =
    row.problem !== null
      ? ` They could not be put into the task's repository: ${row.problem}.`
      : row.importCommand !== null
        ? " They arrive in the task's repository when its machine takes them."
        : " They arrive in the task's repository once the task has a worktree."
  return {
    key: `saved:${savedTip}:${row.problem ?? ''}`,
    text: `${agent} worked in its own sandbox and has ${commits} for this task, on the branch \`${row.branch}\`. They are saved in Podium.${why}${left}`,
  }
}

const agentName = (session: SessionRow | undefined): string =>
  session?.name || (session ? `The ${session.agentKind} agent` : 'An agent')

const takesMail = (session: SessionRow | undefined): session is SessionRow =>
  session !== undefined &&
  !session.deletedAt &&
  !session.archived &&
  session.agentKind !== 'shell' &&
  session.status !== 'exited'

/** Who takes the branch: the agent that spawned this one, else the last one in the task's worktree. */
async function takerOf(
  store: SessionStore,
  row: AgentBranchRow,
  session: SessionRow | undefined,
): Promise<SessionId | undefined> {
  const parent = spawnedByParentSessionId(session?.spawnedBy)
  if (parent && takesMail(await store.sessions.getSession(parent))) return parent
  const own = new Set((await store.agentBranches.ofIssue(row.issueId)).map((r) => r.sessionId))
  const others = (await store.sessions.findSessionsByIssueIds([row.issueId]))
    .filter((other) => !own.has(other.id) && takesMail(other))
    // One member's sandbox work is told to that member's agents, never typed into another's.
    .filter((other) => other.ownerUserId === session?.ownerUserId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return others[0]?.id
}

/** Declare the kind with `registry`; tests pass their own. */
export function defineAgentBranchToldJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...AGENT_BRANCH_TOLD,
    maxItems: 1,
    retry: { limit: 10, baseMs: 5_000, maxMs: 10 * 60_000 },
    run: async (ctx) => {
      const store = ctx.store
      const services = await ctx.services?.()
      if (!store || !services) throw new Error(`${ctx.kind} requires the workspace's api services`)
      const again = ctx.key.endsWith(':again')
      const sessionId = (again ? ctx.key.slice(0, -':again'.length) : ctx.key) as SessionId
      return await ctx.commit(async () => {
        if (again) return await bringAgain(store, sessionId)
        const row = await store.agentBranches.get(sessionId)
        const issue = row ? await store.issues.getIssueLive(row.issueId) : undefined
        if (!row || !issue || issue.deletedAt) return
        const session = await store.sessions.getSession(sessionId)
        const news = agentBranchNews(row, agentName(session))
        if (news === undefined || news.key === row.toldKey) return
        const { writes } = commandEndedContext(store).ledger
        await services.issues.commentsMail.keepComment(
          writes.system('issues.server'),
          row.issueId,
          `cmt_agent-branch-${sessionId}`,
          `system:${AGENT_BRANCH_JOB}`,
          news.text,
          systemPrincipal(store.workspaceId, AGENT_BRANCH_JOB),
        )
        const taker = await takerOf(store, row, session)
        if (taker !== undefined) {
          await services.messages.sendInTransaction(
            writes.system('messages.server'),
            { kind: 'system', name: AGENT_BRANCH_JOB },
            {
              messageId: `msg_agent-branch-${sessionId}-${row.asks}`,
              to: { kind: 'session', id: taker },
              kind: 'notification',
              urgency: 'next-turn',
              lifecycle: 'wait',
              body: news.text,
            },
          )
        }
        await store.agentBranches.write(row, { toldKey: news.key }, Date.now())
      }, 'done')
    },
  })
}

export const AGENT_BRANCH_TOLD_JOB = defineAgentBranchToldJob()
