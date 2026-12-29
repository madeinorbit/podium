import type { AgentState, SessionId, SessionStatus, UserId } from '@podium/model'
import type { SessionStore } from '../../store'
import { scheduleAssistantAlert } from '../assistant-connections/notify-refs'
import { type AgentNews, agentNews } from './agent-news'
import { scheduleAttentionPush } from './attention-push'

/**
 * A live report saved a session's agent state: decide what is news about it, and save the jobs that
 * tell its person and the bot that started its task. In the report's transaction, so a report that
 * rolls back tells nobody. Never called for a replayed report.
 */
export async function tellAgentState(
  store: SessionStore,
  session: {
    readonly sessionId: SessionId
    readonly ownerUserId?: UserId | undefined
    readonly status: SessionStatus
  },
  prev: AgentState | undefined,
  next: AgentState,
): Promise<AgentNews | undefined> {
  const { sessionId, ownerUserId, status } = session
  const news = await agentNews(store.events, sessionId, prev, next)
  if (ownerUserId && (news?.fact === 'blocked' || news?.fact === 'error'))
    await scheduleAttentionPush(store, sessionId, ownerUserId)
  await scheduleAssistantAlert(
    store,
    sessionId,
    { status, agentState: prev },
    { status, agentState: next },
  )
  return news
}
