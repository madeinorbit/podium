/**
 * THE STEERING TOOL `reply` (POD-6316, design §2.4a).
 *
 * One call covers the three ways an agent waits on its person, and does what
 * the person would do in Podium for each:
 *
 *  - `choice` on an OFFER (`offer:<sessionId>@<createdAt>`): the action's
 *    prompt, with `input` appended for an input action exactly as the web's
 *    offer bar composes it (apps/web/src/features/chat/OfferBar.tsx
 *    `composeOfferPrompt`), is sent to that session as the person's turn. The
 *    standing offer clears because the person spoke (steering.ts).
 *  - `choice` on a PENDING INTERACTION (`interaction:<id>`): answered through
 *    the web's `interactions.answer` (InteractionService → deliverAnswerToSession).
 *    An ask somebody already answered comes back as the typed `already-answered`.
 *  - `choice` on the task's NEEDS-HUMAN question (`needs-human:<issueId>@<at>`):
 *    `issues.answerQuestion`, the Tray's answer, while the session that asked
 *    is still seated on the task, and bound to that question and that session.
 *  - `text` with no choice: the person's message to the task's issue, labelled
 *    with the assistant it came through ("via ChatGPT"). Podium delivers it to
 *    whoever works the issue and wakes or starts a session when none is live
 *    (messages/service.ts, issue-addressed `wake`).
 *
 * REVIEW STAGE: a task in `review` waits for the person to decide on landing.
 * A choice there is refused with a link to Podium, so no assistant can press
 * "Merge"; free text still goes through and sends the work back with it.
 *
 * SCOPE is the connection guard's: the task is read with `issues.get` as the
 * connection first, so a ref outside the home issue's subtree is refused before
 * anything is sent, and every form is then decided as a WRITE on the task by
 * the steering port before the member's call, so the connection's current repo
 * allowlist and the member's write rights hold for replies too (POD-6328).
 * IDEMPOTENCY is the message ledger's: a `requestId` becomes the message's own
 * id, and a repeat under it is the same message (POD-4763).
 */

import { createHash } from 'node:crypto'
import type { CallToolResult, JsonSchemaType } from '@modelcontextprotocol/server'
import { asIssueId } from '@podium/model'
import {
  asksOf,
  isClosed,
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

const TEXT_MAX = 32_000
const OPTION_MAX = 2_000
const INPUT_MAX = 16_000
const REQUEST_ID_MAX = 200
const ASK_ID_MAX = 400

/**
 * The message id a `requestId` names: the ledger's own `msg_<uuid>` form, derived
 * from (connection, requestId) so a retry sends under the same id and the
 * ledger answers it with the message it already stored.
 */
export function replyMessageId(connectionId: string, requestId: string): string {
  const hex = createHash('sha256')
    .update(`assistant:${connectionId}:reply:${requestId}`)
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
export function labelledText(text: string, clientName: string): string {
  return `${text.trim()}\n\n(via ${clientName})`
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

type Outcome = 'delivered' | 'already-answered'

interface Delivered {
  kind: 'offer' | 'interaction' | 'needs-human' | 'text'
  askId: string | null
  messageId: string | null
  disposition: string | null
}

async function answer(
  ctx: AssistantToolContext,
  report: TaskReport,
  outcome: Outcome,
  delivered: Delivered,
  note: string,
): Promise<CallToolResult> {
  ctx.noteSteering({ result: outcome })
  const state = await taskState(ctx, report.id)
  const ref = report.displayRef
  const structured = {
    task: ref,
    url: issueUrl(ctx, ref),
    word: state.word,
    wordLabel: state.wordLabel,
    stage: state.stage,
    outcome,
    delivered,
  }
  return textResult(
    `${ref}: ${note}\nNow: ${state.wordLabel} · ${state.stage}\n${structured.url}`,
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
  const sent = await ctx.steering.sendAsPerson(ctx.principal, {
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
  // The aggregate's own predicate (POD-6338), the one get_task shows as
  // `answerable`: an ask nothing can answer is refused before the member acts.
  const refusal = await ctx.reads.answerRefusal(row)
  if (refusal) {
    throw new ToolRefusal(
      `The answer was not delivered (${quoted(refusal.reason, 80)}: ${literal(refusal.detail)}). Nothing was sent.`,
    )
  }
  const result = await ctx.steering.answerInteraction(ctx.principal, {
    task: asIssueId(report.id),
    id: row.id,
    text: option,
  })
  if (result.ok) {
    return await answer(ctx, report, 'delivered', done, `answered ${literal(option.trim())}.`)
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
  throw new ToolRefusal(
    `The answer was not delivered (${quoted(result.reason, 80)}${result.detail ? `: ${literal(result.detail)}` : ''}).`,
  )
}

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
  await ctx.steering.answerQuestion(ctx.principal, {
    task: asIssueId(report.id),
    answer: option.trim(),
    askedBy: asker,
    askedAt,
  })
  return await answer(ctx, report, 'delivered', done, `answered ${literal(option.trim())}.`)
}

async function sendText(
  ctx: AssistantToolContext,
  report: TaskReport,
  text: string,
  messageId: string | undefined,
): Promise<CallToolResult> {
  const sent = await ctx.steering.sendAsPerson(ctx.principal, {
    task: asIssueId(report.id),
    to: { kind: 'issue', issueId: asIssueId(report.id) },
    body: labelledText(text, ctx.connection.clientName),
    ...(messageId ? { messageId } : {}),
  })
  if (sent.disposition === 'dead_letter') {
    throw new ToolRefusal(
      `The message was not delivered: ${sent.reason ? quoted(sent.reason) : 'the task cannot take it'}.`,
    )
  }
  const sentBack =
    report.stage === 'review' ? ' The task was in review; this sends it back with your words.' : ''
  return await answer(
    ctx,
    report,
    'delivered',
    { kind: 'text', askId: null, messageId: sent.id, disposition: sent.disposition },
    `message sent to the task's agent as the person's.${sentBack}`,
  )
}

const replyTool: AssistantTool = {
  name: 'reply',
  title: 'Reply to a task',
  description:
    "Steer a task the way the person would in Podium. Pass `choice` to answer one of get_task's asks: an offer's action (by label or number; add `input` when the action takes words), a pending question's option, or the task's own question. Or pass `text` to send the agent new instructions; it reaches whoever works the task and starts one if none is running. While a task is in review, choices are refused (landing stays with the person in Podium) but text still sends it back with your words. Pass a requestId so a retry never sends twice.",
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
      choice: {
        type: 'object',
        properties: {
          askId: {
            type: 'string',
            minLength: 1,
            maxLength: ASK_ID_MAX,
            description: "An ask's id from get_task.",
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
        description: 'Your id for this reply; a retry with the same id is not sent twice.',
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
        },
        required: ['kind', 'askId', 'messageId', 'disposition'],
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
 * first; nothing the member may do happens before the review rule and the
 * ask's own checks have passed, and every target handed to the steering port
 * is re-derived here from the task (its id, its deck seats), never the caller's.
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
  if (isClosed(report)) {
    throw new ToolRefusal(
      `${report.displayRef} is closed; there is nothing to steer. Start a new task instead.`,
    )
  }
  const requestId = typeof args.requestId === 'string' ? args.requestId : undefined
  const messageId = requestId ? replyMessageId(ctx.connection.id, requestId) : undefined
  if (text !== undefined) {
    if (!text.trim()) throw new ToolRefusal('The text is empty.')
    return await sendText(ctx, report, text, messageId)
  }
  const picked = choice as { askId: string; option: string; input?: string }
  if (report.stage === 'review') {
    throw new ToolRefusal(
      `${report.displayRef} is in review: whether it lands is the person's decision, so its offer is answered in Podium, not here. Open ${issueUrl(ctx, report.displayRef)} to approve it. To send it back instead, reply with text.`,
    )
  }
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
