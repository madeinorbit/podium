/**
 * AN ANSWER TO AN AGENT'S QUESTION REACHES THE SESSION'S DRIVER AS A MACHINE COMMAND
 * (POD-8064; design POD-8058 task 5).
 *
 * When the driver on the machine applies an answer (`InteractionService.answeredByDriver`: a
 * `structured` ask, or a menu the driver presses), the hop is ONE `session.answer` command,
 * created by `InteractionService.answer` in the transaction that claims the question row. The
 * claim writes `deliveredVia: 'ordered'`; the command id is `answer:<row id>`, so a second create
 * for the same claim is a no-op. An answer to a REOPENED question is a command of its own
 * (`answer:<row id>:2`, ...): the ended one is never sent again. Nothing about it is held in a server process: no promise, no
 * timer, no map. The daemon's half is `apps/daemon/src/runtime/answer-command.ts`.
 *
 * - PARTITION `session:<session id>`: the answer must run after the session's start and must not
 *   overtake another command of the same session.
 * - START LIMIT: a pressed menu must not land on a later menu, so the answer to a
 *   `keystroke-emulated` ask must be handed over within {@link MENU_ANSWER_START_MS}; after the
 *   hand-over the driver itself refuses an ask it no longer shows. A `structured` ask has none:
 *   the driver matches the answer by its own request id, so it waits for the machine however
 *   long.
 * - NOT A PERSON'S REQUEST: no `status`, no effect record; nothing of the body is published. The
 *   answer can hold a person's text (it is also on the question row, its home), so the body is
 *   emptied when the command ends (`scrubOnEnd`).
 * - `recheck: false`: the claim was authorised when it was made. The one exception is an answer an
 *   outside ASSISTANT gave (POD-9278, `connection` in the stored body): it can wait long for an
 *   offline machine, and its person may revoke the assistant meanwhile, so `prepare` asks its
 *   connection's check again at the hand-over (`assistant-connections/hand-over-check.ts`). While the memberships
 *   cannot be read, the answer keeps waiting. The machine never sees the field.
 *
 * WHAT FOLLOWS THE END ({@link settleAnswer}), in the transaction that ended the command, as plain
 * rows of `pending_interactions` (and the session's answer event), whichever process ended it:
 * the machine process applying the result, the hand-over pass or the background worker's expiry,
 * a cancel, a machine's deletion. Every case writes the row only while it is still THIS claim
 * (answered, `ordered`, claimed at the body's `answeredAt`); any other row is left as it is.
 *
 * | end                                              | the question row                         |
 * | ------------------------------------------------ | ---------------------------------------- |
 * | succeeded                                        | delivered: `structured`, or `menu`       |
 * | failed `delivery-failed`, `not-yet-supported`    | reopened, unless the session is past it  |
 * | failed at the hand-over: `sender:...` (an        | reopened, unless the session is past it  |
 * | assistant refused), `prepare-failed`             |                                          |
 * | failed `already-answered`                        | superseded                               |
 * | failed `expired`                                 | expired                                  |
 * | failed `unknown-interaction` of a terminal menu  | reopened, unless the session is past it  |
 * | failed `unknown-interaction`, `partial-delivery` | answered, `unverified`                   |
 * | unknown, expired, cancelled, any other failure   | answered, `unverified`; a default answer |
 * |                                                  | is reopened, unless the session is past it |
 *
 * A TERMINAL MENU ITS DRIVER DOES NOT KNOW: a restarted driver gives the menu that stands a new id,
 * so it typed nothing and the agent may still ask. The card must not disappear with it; the next
 * state that asks nothing closes it.
 *
 * "The session is past it": a closer passed the row while its answer was out (`expired_at` set,
 * `InteractionsRepository.overtake`), the session ended or was deleted, or a fresh ask with the
 * same fingerprint is open (that one is the question now).
 *
 * The handler never throws for any of these and never writes a session row.
 */
import { createLogger } from '@podium/logger'
import { AssistantConnectionId, asSessionId, type MachineId, type SessionId } from '@podium/model'
import type {
  InteractionAnswer,
  InteractionAnsweredBy,
  InteractionAnswerOutcome,
} from '@podium/protocol'
import { SessionAnswerCommandBody, SessionAnswerCommandResult } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { InteractionRow } from '../../store/interactions'
import { connectionAtHandOver } from '../assistant-connections/hand-over-check'
import { localRefreshOf } from '../local-refresh'
import {
  type CommandEndedContext,
  createMachineCommand,
  defineCommandKind,
  getMachineCommand,
  type MachineCommandView,
  onCommandEnded,
  PrepareRefusal,
} from '../machine-commands'
import type { InboxPrincipalReference } from '../sessions/inbox'
import { sessionPartition } from '../sessions/run-command'
import { driverInteractionId } from './identity'

const log = createLogger('server:session-answer')

export const SESSION_ANSWER_COMMAND_KIND = 'session.answer' as const

/** How long a menu answer may wait for its hand-over; later it would land on a later menu. */
export const MENU_ANSWER_START_MS = 60_000

/** The command of the `attempt`th answer to the question row `rowId`; reopened, it takes another. */
export const answerCommandId = (rowId: string, attempt = 1): string =>
  attempt === 1 ? `answer:${rowId}` : `answer:${rowId}:${attempt}`

/** The latest answer command of the question row, and the id the next answer takes. */
async function latestAnswerCommand(
  store: SessionStore,
  rowId: string,
): Promise<{ command: MachineCommandView | undefined; nextId: string }> {
  let command: MachineCommandView | undefined
  for (let attempt = 1; ; attempt++) {
    const id = answerCommandId(rowId, attempt)
    const found = await getMachineCommand(store, id)
    if (!found) return { command, nextId: id }
    command = found
  }
}

/** The driver refusals that prove the answer did not land and the ask is still open. */
const KEEPS_ASK_OPEN: ReadonlySet<string> = new Set(['delivery-failed', 'not-yet-supported'])

/** The reason of an answer its sender may no longer give: this prefix, then the check's words. */
const SENDER_REFUSED = 'sender:'

/** The hand-over ended the command itself: its machine never had it, so nothing was applied. */
const neverHandedOver = (command: MachineCommandView, reason: string): boolean =>
  !command.handedOver && (reason === 'prepare-failed' || reason.startsWith(SENDER_REFUSED))

/** The driver refusals that leave the row answered and its delivery unproven. */
const UNPROVEN: ReadonlySet<string> = new Set(['unknown-interaction', 'partial-delivery'])

/** The body as the server stores it: the machine's, and who sent it when an assistant did. */
const StoredAnswerBody = SessionAnswerCommandBody.extend({
  connection: AssistantConnectionId.optional(),
})
type StoredAnswerBody = SessionAnswerCommandBody & { connection?: AssistantConnectionId }

// STATUS (docs/agents/command-status.md): the question row is this command's natural status
// record. The claim writes it `ordered` (pending) and every end rewrites it, so the kind declares
// no `status` and writes no effect record; a client app shows "Answer sent, waiting for
// <machine>" from the `ordered` row and the machine's online reading.
defineCommandKind<StoredAnswerBody>({
  kind: SESSION_ANSWER_COMMAND_KIND,
  schema: StoredAnswerBody,
  recheck: false,
  scrubOnEnd: true,
  prepare: async (command, store) => {
    const { connection, ...body } = StoredAnswerBody.parse(command.body)
    if (connection === undefined) return body
    const allowed = await connectionAtHandOver(store, connection, {
      kind: 'session',
      id: asSessionId(body.sessionId),
    })
    if (!allowed.ok) throw new PrepareRefusal(`${SENDER_REFUSED}${allowed.reason}`)
    return body
  },
})

const bodyOf = (command: MachineCommandView): SessionAnswerCommandBody | undefined => {
  const parsed = SessionAnswerCommandBody.safeParse(command.body)
  return parsed.success ? parsed.data : undefined
}

/** The driver's words about a refusal, from the command's result. */
export const answerCommandDetail = (command: MachineCommandView): string | undefined => {
  const parsed = SessionAnswerCommandResult.safeParse(command.result)
  return parsed.success ? parsed.data.detail : undefined
}

export interface OrderAnswerInput {
  readonly row: InteractionRow
  readonly answer: InteractionAnswer
  readonly answeredBy: InteractionAnsweredBy
  /** The claim's `answered_at`. */
  readonly answeredAt: string
  readonly principal: InboxPrincipalReference
  readonly machineId: MachineId
  readonly now: number
}

/**
 * The machine an answer to the session goes to: the one running it. `undefined` when the
 * session is gone, deleted, has no owner or is not running (live or starting), which the claim
 * then retires `expired`, as the old delivery answered.
 */
export async function answerMachineOf(
  store: SessionStore,
  sessionId: SessionId,
): Promise<MachineId | undefined> {
  const row = await store.sessions.getSession(sessionId)
  if (!row || row.deletedAt || !row.ownerUserId) return undefined
  return row.status === 'live' || row.status === 'starting'
    ? (row.machineId ?? undefined)
    : undefined
}

/**
 * Create the claim's `session.answer` command, in the caller's transaction (the claim's). A
 * refusal of the mechanism (`MachineCommandRefusedError`: a full backlog, a revoked machine)
 * throws, so the claim rolls back with it and the question stays open.
 */
export async function orderAnswerCommand(
  store: SessionStore,
  input: OrderAnswerInput,
): Promise<MachineCommandView> {
  const { row, principal } = input
  const body: StoredAnswerBody = {
    sessionId: row.sessionId,
    // The driver answers by the id it minted (POD-7763).
    interactionId: driverInteractionId(row),
    rowId: row.id,
    answeredAt: input.answeredAt,
    answeredBy: input.answeredBy,
    answer: input.answer as unknown as Record<string, unknown>,
    principal: { kind: principal.kind, ref: principal.principalRef },
    attribution: principal.attribution,
    ...(principal.viaConnection ? { connection: principal.viaConnection } : {}),
  }
  const { command: latest, nextId } = await latestAnswerCommand(store, row.id)
  const created = await createMachineCommand(
    store,
    {
      id: latest && !latest.endedAt ? latest.id : nextId,
      machineId: input.machineId,
      kind: SESSION_ANSWER_COMMAND_KIND,
      partition: sessionPartition(row.sessionId),
      body,
      ...(principal.attribution.onBehalfOf ? { onBehalfOf: principal.attribution.onBehalfOf } : {}),
      ...(row.answerable === 'structured' ? {} : { startBy: input.now + MENU_ANSWER_START_MS }),
    },
    { now: input.now },
  )
  return created.command
}

/** The session's own record that an answer reached it (what the old delivery appended). */
async function appendAnsweredEvent(
  store: SessionStore,
  body: SessionAnswerCommandBody,
  at: string,
): Promise<void> {
  const session = await store.sessions.getSession(asSessionId(body.sessionId))
  await store.events.appendEvent({
    ts: at,
    kind: 'session.inbox.answered',
    subject: body.sessionId,
    payload: {
      sessionId: body.sessionId,
      ownerUserId: session?.ownerUserId ?? null,
      attribution: body.attribution,
    },
  })
}

/**
 * Put the ask back on the list, unless the session is past it (see the header). Returns whether
 * it was reopened.
 */
async function reopenUnlessPast(
  store: SessionStore,
  row: InteractionRow,
  body: SessionAnswerCommandBody,
): Promise<boolean> {
  if (row.expiredAt !== null) return false
  const session = await store.sessions.getSession(row.sessionId as SessionId)
  if (!session || session.deletedAt || session.status === 'exited') return false
  // A fresh ask with the same fingerprint is the question now; the partial unique index refuses
  // a second open one.
  if (await store.interactions.openByFingerprint(row.sessionId, row.fingerprint)) return false
  return await store.interactions.reopenOrdered(row.id, body.answeredAt)
}

/**
 * The question row after its `session.answer` command ended (the header's table), in the ending
 * transaction. Database only; safe for a command whose row moved, was deleted or already settled.
 */
export async function settleAnswer(
  store: SessionStore,
  command: MachineCommandView,
): Promise<void> {
  const body = bodyOf(command)
  if (!body) return
  const row = await store.interactions.get(body.rowId)
  if (
    !row ||
    row.status !== 'answered' ||
    row.deliveredVia !== 'ordered' ||
    row.answeredAt !== body.answeredAt
  ) {
    return
  }
  const at = new Date(command.endedAt ?? Date.now()).toISOString()
  const unverified = async () => {
    await store.interactions.settleOrdered(row.id, body.answeredAt, 'unverified')
  }
  if (command.state === 'succeeded') {
    // WHAT ACTUALLY HAPPENED: a `structured` ask was answered over the harness's own protocol; a
    // menu was pressed by the driver.
    await store.interactions.settleOrdered(
      row.id,
      body.answeredAt,
      row.answerable === 'structured' ? 'structured' : 'menu',
    )
    await appendAnsweredEvent(store, body, at)
    return
  }
  const refusal = command.state === 'failed' ? (command.reason ?? '') : ''
  const menuNotKnown = refusal === 'unknown-interaction' && row.answerable === 'keystroke-emulated'
  if (KEEPS_ASK_OPEN.has(refusal) || menuNotKnown || neverHandedOver(command, refusal)) {
    if (!(await reopenUnlessPast(store, row, body))) await unverified()
    return
  }
  if (refusal === 'already-answered' || refusal === 'expired') {
    await store.interactions.retireOrdered(
      row.id,
      body.answeredAt,
      refusal === 'expired' ? 'expired' : 'superseded',
      at,
    )
    return
  }
  if (UNPROVEN.has(refusal)) {
    await unverified()
    return
  }
  // NOT PROVEN EITHER WAY: the machine restarted under it, the start limit passed, it was
  // cancelled, or the mechanism failed. The answer may have landed, so it is never applied again;
  // a default answer that may not have landed hands the question back to a person.
  if (body.answeredBy === 'policy' && (await reopenUnlessPast(store, row, body))) {
    log.info('a default answer could not be confirmed; the question goes back to a person', {
      id: row.id,
      state: command.state,
      reason: command.reason,
    })
    return
  }
  await unverified()
}

onCommandEnded(SESSION_ANSWER_COMMAND_KIND, async (command, ctx: CommandEndedContext) => {
  await settleAnswer(ctx.store, command)
})

// ---------------------------------------------------------------------------
// What a caller that waits is told
// ---------------------------------------------------------------------------

/** The driver's refusals, by name, as a person reads them. */
const REFUSAL_SENTENCES: Readonly<Record<string, string>> = {
  'delivery-failed': "The answer did not reach the agent's program; the question is open again.",
  'not-yet-supported':
    "The agent's program cannot take this answer here; the question is open again. Answer it in the terminal.",
  'already-answered': 'The question was already answered.',
  expired: 'The question is no longer open.',
  'unknown-interaction':
    'Podium lost track of this question, for example in a restart. If the agent still asks, answer it in the terminal.',
  'partial-delivery': 'Only part of the answer reached the agent; check the session.',
}

const NOT_CONFIRMED =
  'The answer was sent, but its machine did not confirm it; check the session before answering again.'

const NOT_TAKEN_IN_TIME =
  "The agent's machine did not take the answer within a minute, so it was not pressed; check the session."

/** The question row and its command, as a caller that waited finds them. */
export interface AnswerSettlement {
  readonly row: InteractionRow | null
  readonly command: MachineCommandView | undefined
}

/**
 * What a caller that waited for the answer says (the old delivery's reply shape): still
 * ordered, delivered, or the refusal and its sentence. Read from the row and its command.
 */
export function answerOutcomeOf(
  settled: AnswerSettlement,
): InteractionAnswerOutcome & { detail?: string } {
  const { row, command } = settled
  if (row?.status === 'answered' && row.deliveredVia === 'ordered')
    return { ok: true, ordered: true }
  if (
    row?.status === 'answered' &&
    (row.deliveredVia === 'structured' || row.deliveredVia === 'menu')
  )
    return { ok: true }
  const reason = command?.state === 'failed' ? (command.reason ?? '') : ''
  if (reason.startsWith(SENDER_REFUSED)) {
    return { ok: false, reason: 'delivery-failed', detail: reason.slice(SENDER_REFUSED.length) }
  }
  const sentence = REFUSAL_SENTENCES[reason]
  if (sentence !== undefined && command !== undefined) {
    const detail = answerCommandDetail(command)
    return {
      ok: false,
      reason: reason as Extract<InteractionAnswerOutcome, { ok: false }>['reason'],
      detail: detail === undefined ? sentence : `${sentence} (${detail})`,
    }
  }
  return {
    ok: false,
    reason: 'delivery-failed',
    detail: command?.state === 'expired' ? NOT_TAKEN_IN_TIME : NOT_CONFIRMED,
  }
}

/**
 * The question row once its `session.answer` command has ended (the row is no longer
 * `ordered`), or as it stands after `timeoutMs`; with its command. Woken by the change notices
 * of any process (every end rewrites the row), so it works whichever process ended the command.
 * Subscribes BEFORE it reads. Aborting stops only the wait.
 */
export async function awaitAnswerSettled(
  store: SessionStore,
  rowId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AnswerSettlement> {
  const open = (row: InteractionRow | null) =>
    row?.status === 'answered' && row.deliveredVia === 'ordered'
  let arrived: () => void = () => undefined
  const ended = new Promise<void>((resolve) => {
    arrived = resolve
  })
  const unsubscribe = localRefreshOf(store).on(['pendingInteraction'], async () => {
    if (!open(await store.interactions.get(rowId))) arrived()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => arrived()
  try {
    if (open(await store.interactions.get(rowId)) && signal?.aborted !== true) {
      signal?.addEventListener('abort', onAbort, { once: true })
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      })
      await Promise.race([ended, timedOut])
    }
    return {
      row: await store.interactions.get(rowId),
      command: (await latestAnswerCommand(store, rowId)).command,
    }
  } finally {
    unsubscribe()
    signal?.removeEventListener('abort', onAbort)
    if (timer !== undefined) clearTimeout(timer)
  }
}
