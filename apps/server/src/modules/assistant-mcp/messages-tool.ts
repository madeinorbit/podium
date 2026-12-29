/**
 * `read_messages` (POD-9318): what was said on a task. Pages of the conversation item store, by
 * the read the chat uses (`services.transcripts`), as the connection's member: it answers with
 * the machine off, and a session that is not the member's own is empty there and not listed here.
 *
 * WHAT IS LEFT OUT. The agent's recorded thinking, and what its tools were given and answered:
 * between two messages stands one line with how many tool calls there were and of which tools.
 */

import type { AgentKind, SessionId, TranscriptItem } from '@podium/model'
import { formatPodiumLink } from '@podium/protocol'
import { TURN_CLOSE_RULE } from '../messages/render'
import { anchorSeq, transcriptAnchor } from '../sessions/transcript-read'
import {
  agentTextSchema,
  NULLABLE_COUNT,
  NULLABLE_TEXT,
  OFFSET_ARGUMENT,
  pageOf,
  READ_ONLY,
  RESULT_TEXT_MAX,
  resultWithAgentText,
  type ShownText,
  shownText,
  TASK_ARGUMENT,
} from './results'
import { issueUrl, literal, readTask, type TaskReport, ToolRefusal, textResult } from './task-tools'
import type { AssistantTool, AssistantToolContext } from './tools'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 50
/** One message shows at most this much in a page; `message` reads all of it. */
export const MESSAGE_TEXT_MAX = 8_000
/** Items one store read takes, and reads one call takes: a page may lie behind many tool calls. */
const ITEMS_PER_READ = 200
const READS_MAX = 5
const CONVERSATIONS_MAX = 20

/** `issues.get`'s sessions, as far as this tool reads them: the reader's own. */
interface TaskSession {
  readonly sessionId: SessionId
  readonly agentKind?: AgentKind
  readonly title?: string
  readonly name?: string
  readonly createdAt?: string
  readonly lastActiveAt?: string
}

type Said =
  | {
      readonly from: 'person' | 'agent' | 'other'
      /** The item's place in the conversation, for `message`. */
      readonly id: string
      readonly at: string | null
      readonly cut: boolean
      readonly agentText: { readonly text: string; readonly sender?: string }
    }
  | {
      readonly from: 'tools'
      readonly calls: number
      readonly agentText: { readonly tools: Record<string, number> }
    }

/** Mail Podium typed to the agent, for another agent or itself: `renderEnvelope`'s frame. */
const FRAME =
  /^\[podium message (\S+) · from (.+?) · to .+?\]\n([\s\S]*?)(?:\n?\[end podium message \1\])?\s*$/

type Message = Exclude<Said, { from: 'tools' }>

/** The item as a message with all of its text; undefined when nobody said it. */
function messageOf(item: TranscriptItem, shown: ShownText): Message | undefined {
  if (item.role !== 'user' && item.role !== 'assistant') return undefined
  if (item.queued || item.dropped) return undefined
  const words = item.event === 'interrupt' ? '(stopped the agent)' : item.text.trim()
  if (words === '') return undefined
  const frame = item.role === 'user' ? FRAME.exec(words) : null
  return {
    // A generated entry (a command's output, a notice) is no person's.
    from:
      item.role === 'assistant'
        ? 'agent'
        : frame || (item.promptEntry === false && item.event !== 'interrupt')
          ? 'other'
          : 'person',
    id: transcriptAnchor(item.seq ?? 0),
    at: item.ts ?? null,
    cut: false,
    agentText: {
      text: shown(frame ? (frame[3] ?? '').replace(TURN_CLOSE_RULE, '').trim() : words),
      ...(frame?.[2] ? { sender: shown(frame[2]) } : {}),
    },
  }
}

/** Cut to a page's share. It was masked whole, so a cut never leaves half a secret unknown. */
function shortened(message: Message): Message {
  const { text } = message.agentText
  if (text.length <= MESSAGE_TEXT_MAX) return message
  const cut = pageOf(text, 0, MESSAGE_TEXT_MAX).text
  return { ...message, cut: true, agentText: { ...message.agentText, text: cut } }
}

const activity = (session: TaskSession): string => session.lastActiveAt ?? session.createdAt ?? ''

function sessionsOf(report: TaskReport): TaskSession[] {
  const sessions = (report.sessions ?? []) as readonly TaskSession[]
  return [...sessions].sort((a, b) => activity(b).localeCompare(activity(a)))
}

/** The page's messages oldest first, and the anchor of what is older. */
async function readPage(
  ctx: AssistantToolContext,
  sessionId: SessionId,
  before: string | undefined,
  limit: number,
): Promise<{ said: Said[]; older: string | null }> {
  const shown = await shownText(ctx)
  const newestFirst: Said[] = []
  let tools: Record<string, number> = {}
  let messages = 0
  let chars = 0
  let anchor = before
  const endRun = (): void => {
    const calls = Object.values(tools).reduce((sum, count) => sum + count, 0)
    if (calls > 0) newestFirst.push({ from: 'tools', calls, agentText: { tools } })
    tools = {}
  }
  for (let read = 0; read < READS_MAX; read++) {
    const page = await ctx.services.transcripts.read(
      { sessionId, direction: 'before', limit: ITEMS_PER_READ, ...(anchor ? { anchor } : {}) },
      { kind: 'user', id: ctx.principal.onBehalfOf },
      { positions: true },
    )
    for (const item of [...page.items].reverse()) {
      if (item.role === 'tool' && item.toolName) {
        const name = shown(item.toolName).slice(0, 80)
        tools[name] = (tools[name] ?? 0) + 1
      }
      const said = messageOf(item, shown)
      const message = said && shortened(said)
      if (message) {
        const size = message.agentText.text.length
        if (messages > 0 && (messages >= limit || chars + size > RESULT_TEXT_MAX)) {
          endRun()
          return { said: newestFirst.reverse(), older: anchor ?? null }
        }
        endRun()
        newestFirst.push(message)
        messages += 1
        chars += size
      }
      // Everything from this item on is told.
      if (item.seq !== undefined) anchor = transcriptAnchor(item.seq)
    }
    if (!page.hasMore || page.items.length === 0) {
      endRun()
      return { said: newestFirst.reverse(), older: null }
    }
  }
  endRun()
  return { said: newestFirst.reverse(), older: anchor ?? null }
}

/** One message by its id, all of it in pages. */
async function readMessage(
  ctx: AssistantToolContext,
  sessionId: SessionId,
  id: string,
  offset: number,
): Promise<{ message: Message; nextOffset: number | null } | undefined> {
  const seq = anchorSeq(id)
  if (seq === undefined) return undefined
  const page = await ctx.services.transcripts.read(
    { sessionId, direction: 'before', limit: 1, anchor: transcriptAnchor(seq + 1) },
    { kind: 'user', id: ctx.principal.onBehalfOf },
    { positions: true },
  )
  const item = page.items.find((each) => each.seq === seq)
  const message = item && messageOf(item, await shownText(ctx))
  if (!message) return undefined
  const { text, nextOffset } = pageOf(message.agentText.text, offset)
  return {
    message: { ...message, cut: nextOffset !== null, agentText: { ...message.agentText, text } },
    nextOffset,
  }
}

export const READ_MESSAGES_TOOL: AssistantTool = {
  name: 'read_messages',
  title: 'Read a task’s conversation',
  description:
    'What was said on a task: the messages to the agent and the agent\'s answers, newest page first, each page in reading order. Use it for "what did the agent say?", "why did it do that?" or "how far is it?". Tool calls are only counted. It changes nothing and does not disturb the agent. To answer or give new instructions, use the tools that write; for the code itself, use get_changes.',
  inputSchema: {
    type: 'object',
    properties: {
      task: TASK_ARGUMENT,
      session: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description:
          'Which agent’s conversation, when several worked on the task: an id from "conversations". Left out: the most recently active one.',
      },
      conversation: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'The old name of session.',
      },
      before: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'For the next older page: the "older" value of the answer before.',
      },
      message: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description:
          'Read one message in full, for one marked "cut": its id. Pass the same "session" with it.',
      },
      offset: {
        ...OFFSET_ARGUMENT,
        description: 'With "message": the nextOffset of the answer before, for a very long one.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
        description: 'The most messages to return.',
      },
    },
    required: ['task'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string' },
      url: { type: 'string', description: 'The conversation in Podium, for the person.' },
      session: {
        ...NULLABLE_TEXT,
        description: 'Whose conversation this is, by its id in conversations; null when none.',
      },
      conversation: { ...NULLABLE_TEXT, description: 'The old name of session.' },
      messages: {
        type: 'array',
        description: 'Oldest first.',
        items: {
          type: 'object',
          properties: {
            from: {
              type: 'string',
              enum: ['person', 'agent', 'other', 'tools'],
              description:
                "person: sent to the agent by the person, or by an assistant for them. agent: the agent's words. other: sent to the agent by another agent or by Podium. tools: tool calls made at this point.",
            },
            id: { type: 'string', description: 'The message, to read it in full.' },
            at: NULLABLE_TEXT,
            cut: { type: 'boolean', description: 'There is more: read it with "message".' },
            calls: { type: 'integer', description: 'For tools: how many calls.' },
            agentText: agentTextSchema('The words, or for tools the count of each tool.'),
          },
          required: ['from', 'agentText'],
        },
      },
      nextOffset: {
        ...NULLABLE_COUNT,
        description: 'With "message": pass as "offset" for more of it; null: the end.',
      },
      older: { ...NULLABLE_TEXT, description: 'Pass as "before" for older messages; null: none.' },
      conversations: {
        type: 'array',
        description: 'The conversations on this task, most recently active first.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            agent: { ...NULLABLE_TEXT, description: 'The coding agent, e.g. claude-code.' },
            lastActiveAt: NULLABLE_TEXT,
            url: { type: 'string' },
            agentText: agentTextSchema('Its title.'),
          },
          required: ['id', 'agent', 'lastActiveAt', 'url', 'agentText'],
        },
      },
    },
    required: ['task', 'url', 'session', 'conversation', 'messages', 'older', 'conversations'],
  },
  annotations: { title: 'Read a task’s conversation', ...READ_ONLY },
  async run(args, ctx) {
    const report = await readTask(ctx, String(args.task ?? ''))
    const before = typeof args.before === 'string' ? args.before : undefined
    if (before !== undefined && anchorSeq(before) === undefined)
      throw new ToolRefusal('"before" must be the "older" value of an earlier read_messages answer')
    const sessions = sessionsOf(report)
    const named = args.session ?? args.conversation
    const wanted = typeof named === 'string' ? named : undefined
    const session =
      wanted === undefined ? sessions[0] : sessions.find((each) => each.sessionId === wanted)
    if (wanted !== undefined && !session)
      throw new ToolRefusal(
        `${report.displayRef} has no conversation ${literal(wanted)}; call read_messages without "session" to see them`,
      )
    const linkOf = (id: SessionId): string =>
      formatPodiumLink(ctx.origin, { kind: 'session', session: id })
    const limit = typeof args.limit === 'number' ? args.limit : DEFAULT_LIMIT
    const one = typeof args.message === 'string' ? args.message : undefined
    const offset = typeof args.offset === 'number' ? args.offset : 0
    const full =
      session && one !== undefined
        ? await readMessage(ctx, session.sessionId, one, offset)
        : undefined
    if (one !== undefined && !full)
      throw new ToolRefusal(`this conversation has no message ${literal(one)}`)
    const page: { said: Said[]; older: string | null } = full
      ? { said: [full.message], older: null }
      : session
        ? await readPage(ctx, session.sessionId, before, limit)
        : { said: [], older: null }
    const shown = await shownText(ctx)
    const structured = {
      task: report.displayRef,
      url: session ? linkOf(session.sessionId) : issueUrl(ctx, report.displayRef),
      session: session?.sessionId ?? null,
      conversation: session?.sessionId ?? null,
      messages: page.said,
      ...(full ? { nextOffset: full.nextOffset } : {}),
      older: page.older,
      conversations: sessions.slice(0, CONVERSATIONS_MAX).map((each) => ({
        id: each.sessionId,
        agent: each.agentKind ?? null,
        lastActiveAt: each.lastActiveAt ?? null,
        url: linkOf(each.sessionId),
        agentText: { title: shown(each.name ?? each.title ?? '') },
      })),
    }
    if (!session)
      return textResult(
        `No conversation of this person’s on ${report.displayRef}: no agent has started on it, or somebody else’s did.\n${structured.url}`,
        structured,
      )
    if (page.said.length === 0)
      return textResult(
        `Nothing ${before ? 'older' : 'has been said yet'} in this conversation on ${report.displayRef}.\n${structured.url}`,
        structured,
      )
    const count = page.said.filter((each) => each.from !== 'tools').length
    const words = [
      `${report.displayRef}: ${count} message${count === 1 ? '' : 's'}, oldest first.`,
      ...(full?.nextOffset ? [`More of this message: offset=${full.nextOffset}`] : []),
      ...(page.older ? [`Older ones: before=${literal(page.older)}`] : []),
      ...(sessions.length > 1
        ? [`${sessions.length} conversations on this task; this is ${session.sessionId}.`]
        : []),
      structured.url,
    ].join('\n')
    return resultWithAgentText(words, page.said, structured)
  },
}
