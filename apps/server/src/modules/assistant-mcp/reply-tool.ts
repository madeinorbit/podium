/**
 * THE STEERING TOOL `reply` (POD-9278; November's POD-6316, design 2.4a).
 *
 * One call covers the ways an agent waits on its person, and does what the person would do in
 * Podium for each:
 *
 *  - `choice` on an OFFER (`offer:<sessionId>@<createdAt>`): the action's prompt, with `input`
 *    appended for an input action as the web's offer bar composes it (`composeOfferPrompt`,
 *    apps/web/src/features/chat/OfferBar.tsx), is sent to that session as the person's turn. The
 *    offer clears because the person spoke.
 *  - `choice` on a PENDING INTERACTION (`interaction:<id>`): the saved answer the web gives. One
 *    somebody already answered comes back as `already-answered`.
 *  - `choice` on the task's NEEDS-HUMAN question (`needs-human:<issueId>@<at>`): the Tray's
 *    answer, while the session that asked is on the task, bound to that question.
 *  - `text` with no choice: the person's message to the task, labelled with the assistant it came
 *    through ("via ChatGPT"). Podium delivers it to whoever works the task and wakes or starts a
 *    session when none is live. `session` names one agent instead, and `urgency: now` stops the
 *    turn that runs so it is read at once (POD-9317).
 *
 * SEEN OR QUEUED (POD-9317). A message is stored at once and read later. The answer says which:
 * it waits a moment for the agent's conversation to show it, and a repeat with the same requestId
 * says it again later.
 *
 * A task in `review` is steered like any other (POD-6342).
 *
 * SCOPE is the connection guard's. The task is read as the connection first, so one outside the
 * assistant's reach is refused before anything is sent, and the steering port then decides
 * every form as a WRITE on the task (POD-6328). It is decided again at delivery (steering.ts).
 * IDEMPOTENCY: a `requestId` and the words become the message's own id, so a repeat is the same message
 * (POD-4763); an answer is given once whatever id it carries, since the question is claimed.
 */

import { createHash } from 'node:crypto'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { asIssueId, isIssueClosed } from '@podium/model'
import { connectionName } from '../assistant-connections/service'
import { agentNameOf, namedSeat, SESSION_ARG, seatOf } from './seats'
import { type AnswerOutcome, assistantSteering } from './steering'
import {
  askRefusalOf,
  asksOf,
  issueUrl,
  literal,
  quoted,
  readTask,
  TASK_LINE_PROPERTIES,
  type TaskReport,
  ToolRefusal,
  taskState,
  textResult,
} from './task-tools'
import type { AssistantTool, AssistantToolContext } from './tools'
import { patience, until } from './until'

const TEXT_MAX = 32_000
const OPTION_MAX = 2_000
const INPUT_MAX = 16_000
const REQUEST_ID_MAX = 200
const ASK_ID_MAX = 400
/** How long a sent message is watched for before the answer says it is queued. */
const SEEN_WITHIN_MS = 6_000

/**
 * The message id a `requestId` names: the ledger's own `msg_<uuid>` form, derived from the
 * connection, the id, the task and the words, so a retry sends under the same id and the ledger
 * answers it with the message it already stored. An id used again for other words names another
 * message: the ledger would otherwise answer with the first one and the new words be lost.
 */
export function replyMessageId(
  connectionId: string,
  requestId: string,
  taskId: string,
  words: unknown,
): string {
  const hex = createHash('sha256')
    .update(JSON.stringify(['assistant-reply', connectionId, requestId, taskId, words]))
    .digest('hex')
  // A UUID's shape (version 8, RFC 9562 variant): the ledger's id regex.
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)
  return `msg_${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** The web's offer bar: the person's feedback rides the action's prompt as one turn. */
export function composeOfferPrompt(prompt: string, input: string): string {
  return `${prompt}\n\n${input.trim()}`
}

/** The person's words as the agent and Podium show them, with the assistant they came through. */
export function labelledText(text: string, assistant: string): string {
  return `${text.trim()}\n\n(via ${assistant})`
}

type ParsedAsk =
  | { kind: 'offer'; sessionId: string; createdAt: string }
  | { kind: 'interaction'; id: string }
  | { kind: 'needs-human'; issueId: string; askedAt: string }

/** The inverse of task-tools.ts `askIdOf`. */
function parseAskId(askId: string): ParsedAsk {
  const colon = askId.indexOf(':')
  const kind = askId.slice(0, colon)
  const rest = askId.slice(colon + 1)
  const at = rest.indexOf('@')
  if (kind === 'interaction' && rest) return { kind, id: rest }
  if ((kind === 'offer' || kind === 'needs-human') && at > 0) {
    const head = rest.slice(0, at)
    const stamp = rest.slice(at + 1)
    return kind === 'offer'
      ? { kind, sessionId: head, createdAt: stamp }
      : { kind, issueId: head, askedAt: stamp }
  }
  throw new ToolRefusal(
    `${literal(askId)} is not an ask id. Use an id from get_task's asks (offer:…, interaction:… or needs-human:…).`,
  )
}

/** The person's paths for this call, as the connection's member. */
const steeringOf = (ctx: AssistantToolContext) => assistantSteering(ctx.services, ctx.principal)

type Outcome = 'delivered' | 'already-answered'

interface Delivered {
  kind: 'offer' | 'interaction' | 'needs-human' | 'text'
  askId: string | null
  messageId: string | null
  disposition: string | null
}

type Seen = 'seen' | 'queued' | 'not-delivered'

const NOT_DELIVERED: ReadonlySet<string> = new Set(['failed', 'expired', 'cancelled'])

/** Whether the agent's conversation shows the message yet. */
async function seenOf(
  ctx: AssistantToolContext,
  messageId: string,
  watchMs: number,
): Promise<Seen> {
  const status = await until({
    runs: ctx.runs,
    kinds: ['message'],
    matters: (change) => 'all' in change || change.ids.includes(messageId),
    read: async () => (await ctx.services.messages.message(messageId))?.deliveryStatus,
    reached: (now) => now === 'confirmed' || (now !== undefined && NOT_DELIVERED.has(now)),
    timeoutMs: patience(ctx, watchMs),
    signal: ctx.signal,
  })
  if (status === 'confirmed') return 'seen'
  return status !== undefined && NOT_DELIVERED.has(status) ? 'not-delivered' : 'queued'
}

const SEEN_TEXT: Readonly<Record<Seen, string>> = {
  seen: 'The agent has it.',
  queued:
    'Queued: the agent has not seen it yet. It gets it when its current step ends, or when its machine is back.',
  'not-delivered': 'It was not delivered: get_task shows the task as it is now.',
}

async function answer(
  ctx: AssistantToolContext,
  report: TaskReport,
  outcome: Outcome,
  delivered: Delivered,
  note: string,
  /** How long to watch whether the agent sees the message: not while it works on. */
  watchMs = SEEN_WITHIN_MS,
): Promise<CallToolResult> {
  ctx.noteSteering({ result: outcome })
  const { messageId } = delivered
  const seen = messageId === null ? null : await seenOf(ctx, messageId, watchMs)
  const state = await taskState(ctx, report.id)
  const ref = report.displayRef
  const structured = {
    task: ref,
    url: issueUrl(ctx, ref),
    word: state.word,
    wordLabel: state.wordLabel,
    stage: state.stage,
    outcome,
    delivered: { ...delivered, seen },
  }
  return textResult(
    `${ref}: ${note}${seen ? ` ${SEEN_TEXT[seen]}` : ''}\nNow: ${state.wordLabel} · ${state.stage}\n${structured.url}`,
    structured,
  )
}

/** The action an `option` names: its label (any case) or its 1-based number. */
function pickAction<T extends { label: string }>(actions: readonly T[], option: string): T {
  const wanted = option.trim()
  const byLabel = actions.find((a) => a.label.trim().toLowerCase() === wanted.toLowerCase())
  if (byLabel) return byLabel
  if (/^\d+$/.test(wanted)) {
    const byNumber = actions[Number(wanted) - 1]
    if (byNumber) return byNumber
  }
  throw new ToolRefusal(
    `The offer has no action ${literal(wanted)}. Its actions are: ${actions.map((a, i) => `${i + 1}) ${quoted(a.label, 80)}`).join(', ')}.`,
  )
}

/**
 * The sessions the deck seats on THIS task right now. Every session an ask
 * names is checked against this set and never taken from the caller: an id from
 * another task, even one the member owns, is not this task's ask.
 */
async function seatsOf(ctx: AssistantToolContext, report: TaskReport) {
  const state = await taskState(ctx, report.id)
  return { state, seats: state.node.sessions.map((s) => s.sessionId) }
}

const notThisTasksAsk = (askId: string, report: TaskReport): ToolRefusal =>
  new ToolRefusal(
    `${literal(askId)} is not one of ${report.displayRef}'s asks. Nothing was sent. Call get_task for its current asks.`,
  )

async function replyToOffer(
  ctx: AssistantToolContext,
  report: TaskReport,
  askId: string,
  ask: Extract<ParsedAsk, { kind: 'offer' }>,
  option: string,
  input: string | undefined,
  messageId: string | undefined,
): Promise<CallToolResult> {
  const { state, seats } = await seatsOf(ctx, report)
  // The target is the deck's own seat, never the caller's string.
  const seat = seats.find((id) => String(id) === ask.sessionId)
  if (!seat) throw notThisTasksAsk(askId, report)
  const current = (await asksOf(ctx, report, state.node)).find(
    (a) => a.kind === 'offer' && a.sessionId === String(seat),
  )
  if (!current) {
    return await answer(
      ctx,
      report,
      'already-answered',
      { kind: 'offer', askId, messageId: null, disposition: null },
      'that offer is no longer standing; it was already answered. Nothing was sent.',
    )
  }
  if (current.at !== ask.createdAt) {
    throw new ToolRefusal(
      `${literal(askId)} is stale: the agent has made a newer offer (${current.id}). Nothing was sent. Call get_task and answer the current one.`,
    )
  }
  const actions = current.agentText.actions as Array<{
    label: string
    prompt: string
    input: boolean
  }>
  const action = pickAction(actions, option)
  if (action.input && !input?.trim()) {
    throw new ToolRefusal(
      `${quoted(action.label, 80)} takes the person's words: pass them as choice.input. Nothing was sent.`,
    )
  }
  if (!action.input && input?.trim()) {
    throw new ToolRefusal(
      `${quoted(action.label, 80)} takes no input. Send it without choice.input, or send your words as text. Nothing was sent.`,
    )
  }
  const body = action.input ? composeOfferPrompt(action.prompt, input ?? '') : action.prompt
  const sent = await steeringOf(ctx).sendAsPerson({
    task: asIssueId(report.id),
    to: { kind: 'session', sessionId: seat },
    body,
    ...(messageId ? { messageId } : {}),
  })
  if (sent.disposition === 'dead_letter') {
    throw new ToolRefusal(
      `${quoted(action.label, 80)} was not delivered: ${sent.reason ? quoted(sent.reason) : 'the session cannot take it'}.`,
    )
  }
  return await answer(
    ctx,
    report,
    'delivered',
    { kind: 'offer', askId, messageId: sent.id, disposition: sent.disposition },
    `${quoted(action.label, 80)} sent to the agent as the person's answer to its offer.`,
  )
}

async function replyToInteraction(
  ctx: AssistantToolContext,
  report: TaskReport,
  askId: string,
  ask: Extract<ParsedAsk, { kind: 'interaction' }>,
  option: string,
): Promise<CallToolResult> {
  const { seats } = await seatsOf(ctx, report)
  const row = await ctx.reads.interaction(ask.id)
  // It must belong to a session the deck seats on this task.
  if (!row || !seats.some((id) => String(id) === String(row.sessionId))) {
    throw notThisTasksAsk(askId, report)
  }
  const done = { kind: 'interaction' as const, askId, messageId: null, disposition: null }
  if (row.status !== 'asked') {
    return await answer(
      ctx,
      report,
      'already-answered',
      done,
      'that question was already answered. Nothing was sent.',
    )
  }
  // Why nothing outside the terminal can answer it (POD-6338), as get_task shows it: refused
  // before the member acts, so the question stays open.
  const refusal = askRefusalOf(row)
  if (refusal !== null) {
    throw new ToolRefusal(`The answer was not delivered: ${literal(refusal)}. Nothing was sent.`)
  }
  const result = await steeringOf(ctx).answerInteraction({
    task: asIssueId(report.id),
    sessionId: row.sessionId,
    id: row.id,
    text: option,
  })
  if (result.ok) {
    return await answer(
      ctx,
      report,
      'delivered',
      result.ordered ? { ...done, disposition: 'queued' } : done,
      result.ordered
        ? `answer ${literal(option.trim())} sent; its machine has not confirmed it yet.`
        : `answered ${literal(option.trim())}.`,
    )
  }
  if (result.reason === 'already-answered' || result.reason === 'expired') {
    return await answer(
      ctx,
      report,
      'already-answered',
      done,
      result.reason === 'expired'
        ? 'that question is gone: its session ended. Nothing was sent.'
        : 'that question was already answered. Nothing was sent.',
    )
  }
  throw notAnswered(result)
}

/** An answer that did not go through, in its own words: they may quote the agent's options. */
const notAnswered = (result: Extract<AnswerOutcome, { ok: false }>): ToolRefusal =>
  new ToolRefusal(
    `The answer was not delivered (${quoted(result.reason, 80)}${result.detail ? `: ${literal(result.detail)}` : ''}).`,
  )

async function replyToNeedsHuman(
  ctx: AssistantToolContext,
  report: TaskReport,
  askId: string,
  ask: Extract<ParsedAsk, { kind: 'needs-human' }>,
  option: string,
): Promise<CallToolResult> {
  if (ask.issueId !== report.id) throw notThisTasksAsk(askId, report)
  const done = { kind: 'needs-human' as const, askId, messageId: null, disposition: null }
  if (!report.needsHuman) {
    return await answer(
      ctx,
      report,
      'already-answered',
      done,
      'that question was already answered. Nothing was sent.',
    )
  }
  const askedAt = report.humanQuestionAskedAt ?? ''
  if (askedAt !== ask.askedAt) {
    throw new ToolRefusal(
      `${literal(askId)} is stale: the agent has asked a newer question. Nothing was sent. Call get_task and answer the current one.`,
    )
  }
  // The answer goes to the session that asked, so that session must be one the
  // deck seats on this task now, as an offer's or an interaction's must
  // (POD-6329). One that has since moved to other work, perhaps outside this
  // connection's subtree, is not this task's to answer.
  const { seats } = await seatsOf(ctx, report)
  const asker = seats.find((id) => String(id) === report.humanQuestionAskedBy)
  if (!asker) {
    throw new ToolRefusal(
      `The session that asked ${literal(askId)} is no longer on ${report.displayRef}. Nothing was sent. Answer it in Podium (${issueUrl(ctx, report.displayRef)}), or reply with text to reach whoever works the task now.`,
    )
  }
  const result = await steeringOf(ctx).answerQuestion({
    task: asIssueId(report.id),
    answer: option.trim(),
    askedBy: asker,
    askedAt,
  })
  if (!result.ok) throw notAnswered(result)
  return await answer(ctx, report, 'delivered', done, `answered ${literal(option.trim())}.`)
}

/** The person's message to the task, for whoever works it. */
async function sendText(
  ctx: AssistantToolContext,
  report: TaskReport,
  text: string,
  messageId: string | undefined,
  options: { session: string | undefined; now: boolean },
): Promise<CallToolResult> {
  const { node } = await taskState(ctx, report.id)
  const seat = options.session === undefined ? undefined : namedSeat(report, node, options.session)
  const busy = (seat ?? seatOf(node))?.phase === 'working' && !options.now
  const sent = await steeringOf(ctx).sendAsPerson({
    task: asIssueId(report.id),
    to: seat
      ? { kind: 'session', sessionId: seat.sessionId }
      : { kind: 'issue', issueId: asIssueId(report.id) },
    body: labelledText(text, connectionName(ctx.connection)),
    ...(options.now ? { now: true } : {}),
    ...(messageId ? { messageId } : {}),
  })
  if (sent.disposition === 'dead_letter') {
    throw new ToolRefusal(
      `The message was not delivered: ${sent.reason ? quoted(sent.reason) : 'the task cannot take it'}.`,
    )
  }
  return await answer(
    ctx,
    report,
    'delivered',
    { kind: 'text', askId: null, messageId: sent.id, disposition: sent.disposition },
    `message sent to ${seat ? agentNameOf(seat) : "the task's agent"} as the person's.`,
    busy ? 0 : SEEN_WITHIN_MS,
  )
}

const replyTool: AssistantTool = {
  name: 'reply',
  title: 'Reply to a task',
  description:
    "Answer one of a task's open asks with choice, or give its agent new instructions with text: one of the two. choice takes an offer's action (label or number, with input when it takes words), a question's option, or the answer in words. text reaches whoever works on the task and starts an agent if none runs. delivered.seen says whether the agent has it: seen, queued or not-delivered. Pass a requestId: a retry with the same id and words is not sent twice and says whether it was seen meanwhile.",
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', minLength: 1, description: 'The task ref, e.g. POD-123.' },
      text: {
        type: 'string',
        minLength: 1,
        maxLength: TEXT_MAX,
        description: 'New instructions or feedback for the agent, from the person.',
      },
      session: SESSION_ARG,
      urgency: {
        type: 'string',
        enum: ['next', 'now'],
        default: 'next',
        description:
          'For text. next: the agent reads it when its current step ends. now: its current step is stopped and it reads the text at once; use it when the person says to stop or change course.',
      },
      choice: {
        type: 'object',
        properties: {
          askId: {
            type: 'string',
            minLength: 1,
            maxLength: ASK_ID_MAX,
            description: "An open ask's id, from list_tasks or get_task.",
          },
          option: {
            type: 'string',
            minLength: 1,
            maxLength: OPTION_MAX,
            description:
              "For an offer: the action's label or number. For a question: the chosen option, or the answer in words.",
          },
          input: {
            type: 'string',
            maxLength: INPUT_MAX,
            description: "The person's words, for an offer action that takes input.",
          },
        },
        required: ['askId', 'option'],
        additionalProperties: false,
      },
      requestId: {
        type: 'string',
        minLength: 1,
        maxLength: REQUEST_ID_MAX,
        description: 'Your id for this reply; the same id with the same words is not sent twice.',
      },
    },
    required: ['task'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      ...TASK_LINE_PROPERTIES,
      outcome: {
        type: 'string',
        enum: ['delivered', 'already-answered'],
        description:
          '`already-answered`: the ask was answered before this reply; nothing was sent.',
      },
      delivered: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['offer', 'interaction', 'needs-human', 'text'] },
          askId: { type: ['string', 'null'] },
          messageId: {
            type: ['string', 'null'],
            description: "Podium's message id, when a message was sent.",
          },
          disposition: { type: ['string', 'null'] },
          seen: {
            type: ['string', 'null'],
            enum: ['seen', 'queued', 'not-delivered', null],
            description:
              'seen: the agent has the message. queued: it has not seen it yet. null: no message was sent.',
          },
        },
        required: ['kind', 'askId', 'messageId', 'disposition', 'seen'],
      },
    },
    required: ['task', 'url', 'word', 'wordLabel', 'stage', 'outcome', 'delivered'],
  },
  annotations: {
    title: 'Reply to a task',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async run(args, ctx) {
    const named = (args.choice ?? undefined) as { askId?: unknown } | undefined
    if (typeof named?.askId === 'string') ctx.noteSteering({ ask: named.askId })
    try {
      return await steer(args, ctx)
    } catch (error) {
      // The audit line says a refused reply was refused, whatever refused it.
      ctx.noteSteering({ result: 'refused' })
      throw error
    }
  },
}

/**
 * One reply. The order is the guard: the task is reached as the connection
 * first; nothing the member may do happens before the ask's own checks have
 * passed, and every target handed to the steering port is re-derived here
 * from the task (its id, its deck seats), never the caller's.
 */
async function steer(
  args: Record<string, unknown>,
  ctx: AssistantToolContext,
): Promise<CallToolResult> {
  const report = await readTask(ctx, String(args.task ?? ''))
  const text = typeof args.text === 'string' ? args.text : undefined
  const choice = (args.choice ?? undefined) as
    | { askId: string; option: string; input?: string }
    | undefined
  if (text !== undefined && choice !== undefined) {
    throw new ToolRefusal('Pass either text or choice, not both.')
  }
  if (text === undefined && choice === undefined) {
    throw new ToolRefusal(
      "Pass text (new instructions) or choice (an answer to one of get_task's asks).",
    )
  }
  if (isIssueClosed(report)) {
    throw new ToolRefusal(
      `${report.displayRef} is closed; there is nothing to steer. Start a new task instead.`,
    )
  }
  if (choice !== undefined && (args.session !== undefined || args.urgency !== undefined)) {
    throw new ToolRefusal(
      'session and urgency go with text; an ask names its own agent. Nothing was sent.',
    )
  }
  const requestId = typeof args.requestId === 'string' ? args.requestId : undefined
  // With the words, so an id used again for something else is a message of its own, not a lost one.
  const messageId = requestId
    ? replyMessageId(ctx.connection.id, requestId, report.id, text ?? choice)
    : undefined
  if (text !== undefined) {
    if (!text.trim()) throw new ToolRefusal('The text is empty.')
    return await sendText(ctx, report, text, messageId, {
      session: typeof args.session === 'string' ? args.session.trim() : undefined,
      now: args.urgency === 'now',
    })
  }
  const picked = choice as { askId: string; option: string; input?: string }
  const ask = parseAskId(picked.askId)
  if (ask.kind !== 'offer' && picked.input !== undefined) {
    throw new ToolRefusal(
      'choice.input is only for an offer action that takes input; put the answer in choice.option.',
    )
  }
  switch (ask.kind) {
    case 'offer':
      return await replyToOffer(
        ctx,
        report,
        picked.askId,
        ask,
        picked.option,
        picked.input,
        messageId,
      )
    case 'interaction':
      return await replyToInteraction(ctx, report, picked.askId, ask, picked.option)
    case 'needs-human':
      return await replyToNeedsHuman(ctx, report, picked.askId, ask, picked.option)
  }
}

export const REPLY_TOOL: AssistantTool = replyTool
