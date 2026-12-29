/**
 * A CONVERSATION THAT DID NOT COME BACK WITH ITS SANDBOX (POD-9333): the harness keeps none in a
 * file Podium could save, or it was too large. The session goes on in a new conversation of the
 * harness, and is told of the old one: Podium has every message of it, and an agent can read them
 * with `podium session read`. Its save row says `lost`, with the conversation's own id; once the
 * harness named the new one, a later start resumes that one like any other.
 */
import type { SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import { factsOf } from './saves'

/** Whether the conversation the session names went with its sandbox. */
export async function chatIsLost(
  store: Pick<SessionStore, 'sandboxSaves'>,
  session: Pick<SessionRow, 'id' | 'resumeValue'>,
): Promise<boolean> {
  if (!session.resumeValue) return false
  const save = await store.sandboxSaves.conversationOf(session.id)
  return save?.problem === 'lost' && factsOf(save).resumeValue === session.resumeValue
}

const ITEMS = 60
const TEXT_MAX = 16_000

/** What a session whose conversation was lost is told at each start; null for any other. */
export async function continuedChat(
  store: Pick<SessionStore, 'sandboxSaves' | 'chatItems'>,
  sessionId: SessionId,
): Promise<string | null> {
  const save = await store.sandboxSaves.conversationOf(sessionId)
  if (save?.problem !== 'lost') return null
  const { items } = await store.chatItems.newest(sessionId, ITEMS)
  let text = ''
  for (const { item } of [...items].reverse()) {
    if ((item.role !== 'user' && item.role !== 'assistant') || !item.text?.trim()) continue
    const said = `${item.role === 'user' ? 'Person' : 'You'}: ${item.text.trim()}\n\n`
    if (text.length + said.length > TEXT_MAX) break
    text = said + text
  }
  return [
    'This session began in a sandbox that no longer exists, and its first conversation went with it. You are the same agent on the same work: the branches and files are back as they were. Do not start over.',
    `Podium has the whole earlier conversation. Read it when you need it: podium session read ${sessionId}`,
    ...(text ? [`The end of it:\n\n${text.trimEnd()}`] : []),
  ].join('\n\n')
}
