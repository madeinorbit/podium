/**
 * WHICH OF A SESSION'S ROWS ITS MACHINE HOLDS (POD-9031): the `session.custody` machine command.
 *
 * A queued row handed to a machine by its `session.deliver` stays the machine's until the
 * daemon's delivery event settles it (`deliver-command.ts`). Nothing told the server when the
 * machine lost such a row while the session kept running (a queue a daemon restart replaced, a
 * hand-over that never reached the queue), and nothing ended the rows of a session that would
 * never take them again. Both read one command, in the session's partition, so it runs after
 * every earlier delivery of the session:
 *
 * - A CHECK ({@link askCustody}) asks which rows the session's live delivery queue holds. Each row
 *   the server handed over before the check and the answer lacks loses its custody and goes again
 *   as a recovery, through the existing journal path: the daemon types a row its journal says it
 *   never started, and reports one it started as unconfirmed. A row the queue holds, however long
 *   it waits behind a turn, is left alone. Asked when the daemon lists a session it already ran
 *   (its link came back) and at each turn boundary, only while a handed-over row is still open.
 * - A RELEASE ({@link releaseQueuedInput}) ends rows that will never be handed over again: their
 *   session's issue was closed or archived, or they waited past the queued-row expiry for a
 *   session that is not running. A row no machine was given ends at once. For a row a machine
 *   was given, only that machine's journal says whether typing started: the release asks it,
 *   the daemon forgets those journal records, and the answer ends each message, `unknown` when
 *   typing started and failed when it never did. No answer (the machine never came back before
 *   the release's deadline) ends them as "may have arrived". A session that stopped with no
 *   conversation to resume fails its messages at once, and its release only empties the
 *   machine's queue ({@link dropQueuedInput}).
 *
 * Rows only, in any process; the message moves go through the serving process's message service
 * ({@link registerSessionCustodyHandlers}), as a delivery's sender check does.
 */
import { randomUUID } from 'node:crypto'
import { createLogger, describeError } from '@podium/logger'
import { asIssueId, asSessionId, type IssueId, type SessionId } from '@podium/model'
import {
  SESSION_CUSTODY_ROWS_MAX,
  SessionCustodyCommandBody,
  SessionCustodyCommandResult,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import type { SessionRow, SessionStore } from '../../store'
import {
  createMachineCommand,
  defineCommandKind,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'
import { ensureDeliverCommands, triesOf } from './deliver-command'
import { sessionPartition } from './run-command'

const log = createLogger('server:session-custody')

export const SESSION_CUSTODY_KIND = 'session.custody' as const

/** A check not handed over by then is dropped: the next boundary or reconnect asks again. */
export const CUSTODY_CHECK_START_BY_MS = 10 * 60_000

/** A release waits this long for its machine; then its rows end as "may have arrived". */
export const CUSTODY_RELEASE_START_BY_MS = 7 * 24 * 60 * 60_000

/** Why rows are released: their session's issue ended, or they expired. */
export interface QueuedInputEnd {
  readonly why: 'issue-ended' | 'expired'
  readonly endedIssueId?: IssueId
}

/** The message service's moves a release makes (`MessageDeliveryService`). */
export interface SessionMailEnds {
  /** In `scope`: every open message bound to `sessionIds`, except `leftToMachine`. */
  stoppedSessions(
    scope: WriteScope,
    sessionIds: readonly SessionId[],
    end: QueuedInputEnd,
    leftToMachine: ReadonlySet<string>,
    mayHaveArrived: ReadonlySet<string>,
  ): Promise<void>
  /** In `scope`: these messages of `sessionId`. */
  messages(
    scope: WriteScope,
    sessionId: SessionId,
    messageIds: readonly string[],
    end: QueuedInputEnd,
    mayHaveArrived: ReadonlySet<string>,
  ): Promise<void>
}

/** The serving process's move for a released row's message, after its machine answered. */
export interface SessionCustodyHandlers {
  ended(
    sessionId: SessionId,
    messageId: string,
    end: QueuedInputEnd & { readonly mayHaveArrived: boolean },
  ): Promise<void>
}

const handlers = new WeakMap<SessionStore, SessionCustodyHandlers>()

/** The serving process's message moves for `store`'s releases. */
export function registerSessionCustodyHandlers(
  store: SessionStore,
  h: SessionCustodyHandlers,
): void {
  handlers.set(store, h)
}

const bodyOf = (command: MachineCommandView): SessionCustodyCommandBody | undefined => {
  const parsed = SessionCustodyCommandBody.safeParse(command.body)
  return parsed.success ? parsed.data : undefined
}

defineCommandKind<SessionCustodyCommandBody>({
  kind: SESSION_CUSTODY_KIND,
  schema: SessionCustodyCommandBody,
  // The server's own question: nobody's access to re-check.
  recheck: false,
})

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** A row a machine was given and has not settled: still open, and its delivery ended. */
async function handedAndOpen(
  store: SessionStore,
  sessionId: SessionId,
  raw: { id: string; deliveryOwner: string | null; failureReportedAt: number | null },
): Promise<MachineCommandView | undefined> {
  if (raw.deliveryOwner !== 'daemon' || raw.failureReportedAt !== null) return undefined
  const newest = (await triesOf(store, sessionId, 'deliver', raw.id)).tries[0]
  return newest && newest.endedAt !== null && newest.state === 'succeeded' ? newest : undefined
}

/**
 * Ask the session's machine which rows it holds (POD-9031), when a row it was given is still
 * open and no check waits already. Database only; a refused create is an outcome (the next
 * boundary asks again), never a throw.
 */
export async function askCustody(
  store: SessionStore,
  sessionId: SessionId,
  opts: { readonly now?: number } = {},
): Promise<MachineCommandView | undefined> {
  // Asked at every turn boundary: a session no machine holds a row for costs one queue read, and
  // nothing else (no session read, no transaction).
  const held = (raw: { deliveryOwner: string | null; failureReportedAt: number | null }) =>
    raw.deliveryOwner === 'daemon' && raw.failureReportedAt === null
  if (!(await store.sync.listQueuedMessages(sessionId)).some(held)) return undefined
  return await store.transact(async () => {
    const session = await store.sessions.getSession(sessionId)
    if (!session || session.deletedAt || session.status !== 'live') return undefined
    if (session.handoffTargetMachineId) return undefined
    const partition = sessionPartition(sessionId)
    for (const open of await store.machineCommands.openAllOfKindInPartition(
      partition,
      SESSION_CUSTODY_KIND,
    )) {
      const body = SessionCustodyCommandBody.safeParse(JSON.parse(open.bodyJson))
      if (body.success && !body.data.release) return undefined
    }
    const rowIds: string[] = []
    for (const raw of await store.sync.listQueuedMessages(sessionId)) {
      if (rowIds.length >= SESSION_CUSTODY_ROWS_MAX) break
      if (await handedAndOpen(store, sessionId, raw)) rowIds.push(raw.id)
    }
    if (rowIds.length === 0) return undefined
    const now = opts.now ?? Date.now()
    try {
      const { command } = await createMachineCommand(
        store,
        {
          id: `custody:${sessionId}:${randomUUID()}`,
          machineId: session.machineId,
          kind: SESSION_CUSTODY_KIND,
          partition,
          body: { sessionId, rowIds } satisfies SessionCustodyCommandBody,
          startBy: now + CUSTODY_CHECK_START_BY_MS,
        },
        { now },
      )
      return command
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      log.debug('a custody check was refused', { sessionId, reason: error.refusal })
      return undefined
    }
  })
}

/**
 * THE CHECK'S ANSWER: each row the check named, handed over before it (a lower number on the
 * same machine), that the machine neither holds nor settled loses its custody, and the session's next delivery
 * hands it over again as a recovery. Exported for the tests.
 */
export async function applyCustodyAnswer(
  store: SessionStore,
  command: MachineCommandView,
  sessionId: SessionId,
  held: ReadonlySet<string>,
): Promise<string[]> {
  const asked = new Set(bodyOf(command)?.rowIds ?? [])
  const lapsed: string[] = []
  for (const raw of await store.sync.listQueuedMessages(sessionId)) {
    if (!asked.has(raw.id) || held.has(raw.id)) continue
    const newest = await handedAndOpen(store, sessionId, raw)
    if (!newest || newest.machineId !== command.machineId || newest.seq > command.seq) continue
    await store.sync.lapseQueuedCustody(raw.id)
    lapsed.push(raw.id)
  }
  if (lapsed.length > 0) {
    log.warn('the machine lost queued rows it was given; they go again as recoveries', {
      sessionId,
      rows: lapsed,
    })
    await ensureDeliverCommands(store, sessionId)
  }
  return lapsed
}

// ---------------------------------------------------------------------------
// The release
// ---------------------------------------------------------------------------

/** The rows open releases of the session name: their machine's answer will end them. */
async function releasingRows(store: SessionStore, sessionId: SessionId): Promise<Set<string>> {
  const out = new Set<string>()
  for (const open of await store.machineCommands.openAllOfKindInPartition(
    sessionPartition(sessionId),
    SESSION_CUSTODY_KIND,
  )) {
    const body = SessionCustodyCommandBody.safeParse(JSON.parse(open.bodyJson))
    if (body.success && body.data.release) for (const id of body.data.rowIds ?? []) out.add(id)
  }
  return out
}

/** A row some machine was given: only that machine can say whether typing started. */
const wasHandedOver = (raw: { attempts: number; deliveryOwner: string | null }): boolean =>
  raw.attempts > 0 || raw.deliveryOwner === 'daemon'

/**
 * Release `rowIds` of a session (all of its rows when absent) in the caller's transaction: rows
 * no machine was given are deleted and answered for here; the others are kept from every further
 * hand-over (`failure_reported_at`) and named by a release the session's machine answers. Returns
 * the message ids left to the machine and those that may have arrived (a refused release).
 */
async function releaseRows(
  store: SessionStore,
  sessionId: SessionId,
  end: QueuedInputEnd,
  rowIds: ReadonlySet<string> | undefined,
  now: number,
): Promise<{ leftToMachine: Set<string>; mayHaveArrived: Set<string>; settled: string[] }> {
  const leftToMachine = new Set<string>()
  const mayHaveArrived = new Set<string>()
  const settled: string[] = []
  const session = await store.sessions.getSession(sessionId)
  if (!session) {
    // No session row to ask a machine about: the rows go, and one a machine was given may have
    // arrived.
    for (const raw of await store.sync.listQueuedMessages(sessionId)) {
      if (rowIds && !rowIds.has(raw.id)) continue
      await store.sync.deleteQueuedMessage(raw.id)
      if (!raw.sourceMessageId) continue
      settled.push(raw.sourceMessageId)
      if (wasHandedOver(raw)) mayHaveArrived.add(raw.sourceMessageId)
    }
    return { leftToMachine, mayHaveArrived, settled }
  }
  const releasing = await releasingRows(store, sessionId)
  const handed: { id: string; messageId: string | null }[] = []
  for (const raw of await store.sync.listQueuedMessages(sessionId)) {
    if (rowIds && !rowIds.has(raw.id)) continue
    if (releasing.has(raw.id)) {
      if (raw.sourceMessageId) leftToMachine.add(raw.sourceMessageId)
      continue
    }
    if (
      raw.failureReportedAt !== null &&
      raw.failureReportedAt + CUSTODY_RELEASE_START_BY_MS <= now
    ) {
      // Released or reported long ago and never settled (a machine that never answered): it ends
      // now, and nobody can say it never arrived.
      await store.sync.deleteQueuedMessage(raw.id)
      if (raw.sourceMessageId) {
        mayHaveArrived.add(raw.sourceMessageId)
        settled.push(raw.sourceMessageId)
      }
      continue
    }
    if (!wasHandedOver(raw)) {
      await store.sync.deleteQueuedMessage(raw.id)
      if (raw.sourceMessageId) settled.push(raw.sourceMessageId)
      continue
    }
    await store.sync.markQueuedFailureReported(raw.id, now)
    handed.push({ id: raw.id, messageId: raw.sourceMessageId })
  }
  for (let i = 0; i < handed.length; i += SESSION_CUSTODY_ROWS_MAX) {
    const chunk = handed.slice(i, i + SESSION_CUSTODY_ROWS_MAX)
    try {
      await createMachineCommand(
        store,
        {
          id: `custody:${sessionId}:${randomUUID()}`,
          machineId: session.machineId,
          kind: SESSION_CUSTODY_KIND,
          partition: sessionPartition(sessionId),
          body: {
            sessionId,
            release: true,
            rowIds: chunk.map((row) => row.id),
            ending: end.why,
            ...(end.endedIssueId ? { issueId: end.endedIssueId } : {}),
          } satisfies SessionCustodyCommandBody,
          startBy: now + CUSTODY_RELEASE_START_BY_MS,
        },
        { now },
      )
      for (const row of chunk) if (row.messageId) leftToMachine.add(row.messageId)
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      // Nothing will ask the machine: the rows end now, and nobody can say they never arrived.
      log.warn('a release could not be asked of the machine; its rows may have arrived', {
        sessionId,
        reason: error.refusal,
      })
      for (const row of chunk) {
        await store.sync.deleteQueuedMessage(row.id)
        if (row.messageId) {
          mayHaveArrived.add(row.messageId)
          settled.push(row.messageId)
        }
      }
    }
  }
  if ((await store.sync.listQueuedMessages(sessionId)).length === 0)
    await store.messages.clearTurnHop(sessionId)
  return { leftToMachine, mayHaveArrived, settled }
}

/**
 * THE MAIL OF SESSIONS THAT WILL NOT TAKE IT AGAIN (POD-9031), in the caller's transaction
 * `scope`: their issue was closed or archived. Every row queued to them is released, and every
 * open message bound to them ends with its sender's notice, those a machine was given once that
 * machine answered.
 */
export async function releaseQueuedInput(
  store: SessionStore,
  scope: WriteScope,
  ends: Pick<SessionMailEnds, 'stoppedSessions'>,
  sessionIds: readonly SessionId[],
  end: QueuedInputEnd,
  opts: { readonly now?: number } = {},
): Promise<void> {
  if (sessionIds.length === 0) return
  const now = opts.now ?? Date.now()
  const leftToMachine = new Set<string>()
  const mayHaveArrived = new Set<string>()
  for (const sessionId of sessionIds) {
    const released = await releaseRows(store, sessionId, end, undefined, now)
    for (const id of released.leftToMachine) leftToMachine.add(id)
    for (const id of released.mayHaveArrived) mayHaveArrived.add(id)
  }
  await ends.stoppedSessions(scope, sessionIds, end, leftToMachine, mayHaveArrived)
}

/**
 * THE QUEUE OF A SESSION THAT STOPS WITH NO CONVERSATION TO RESUME (POD-5284) goes, in the
 * caller's transaction or its own; its messages failed already. THE MACHINE IS TOLD (POD-9301):
 * a row it was given waits in the agent's live delivery queue, and the park that ends that
 * process can still be taken back. An agent that never told its conversation can be started
 * again (`Session.neverBound`), and a wake cancels a park its machine has not run (POD-7756):
 * the agent would then type a message whose sender was told it failed. The release is numbered
 * before that wake's run, and no wake cancels it. It has no latest start, as the park has none.
 */
export async function dropQueuedInput(
  store: SessionStore,
  session: Pick<SessionRow, 'id' | 'machineId'>,
  opts: { readonly now?: number } = {},
): Promise<void> {
  await store.transact(async () => {
    const handed = (await store.sync.listQueuedMessages(session.id))
      .filter(wasHandedOver)
      .map((raw) => raw.id)
    await store.sync.deleteQueuedMessagesForSession(session.id)
    // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
    await store.messages.clearTurnHop(session.id)
    for (let i = 0; i < handed.length; i += SESSION_CUSTODY_ROWS_MAX) {
      try {
        await createMachineCommand(
          store,
          {
            id: `custody:${session.id}:${randomUUID()}`,
            machineId: session.machineId,
            kind: SESSION_CUSTODY_KIND,
            partition: sessionPartition(session.id),
            body: {
              sessionId: session.id,
              release: true,
              rowIds: handed.slice(i, i + SESSION_CUSTODY_ROWS_MAX),
            } satisfies SessionCustodyCommandBody,
          },
          opts.now !== undefined ? { now: opts.now } : {},
        )
      } catch (error) {
        if (!(error instanceof MachineCommandRefusedError)) throw error
        log.warn('a stopped session’s machine could not be told to drop the rows it holds', {
          sessionId: session.id,
          reason: error.refusal,
        })
      }
    }
  })
}

/**
 * THE QUEUED-ROW EXPIRY (POD-9031), in the caller's transaction: the rows `rowIds` of a session
 * that is not running waited past their horizon. Each ends as a release does; the messages of
 * the rows no machine was given end here. Returns how many rows it took.
 */
export async function expireQueuedInput(
  store: SessionStore,
  scope: WriteScope,
  ends: Pick<SessionMailEnds, 'messages'>,
  sessionId: SessionId,
  rowIds: readonly string[],
  opts: { readonly now?: number } = {},
): Promise<void> {
  if (rowIds.length === 0) return
  const end: QueuedInputEnd = { why: 'expired' }
  const released = await releaseRows(store, sessionId, end, new Set(rowIds), opts.now ?? Date.now())
  await ends.messages(scope, sessionId, released.settled, end, released.mayHaveArrived)
}

/**
 * Which rows of a session the queued-row expiry takes now, and when to look again: rows queued at
 * or before `through`, except those an open release names (their machine's answer ends them; the
 * release's own deadline is when to look again).
 */
export async function queuedExpiryPlan(
  store: SessionStore,
  sessionId: SessionId,
  through: number,
  horizonMs: number,
  limit: number,
): Promise<{ rowIds: string[]; next: number | undefined }> {
  const releasing = await releasingRows(store, sessionId)
  const rowIds: string[] = []
  let next: number | undefined
  const later = (at: number) => {
    next = next === undefined ? at : Math.min(next, at)
  }
  for (const raw of await store.sync.listQueuedMessages(sessionId)) {
    if (releasing.has(raw.id)) {
      later((raw.failureReportedAt ?? raw.queuedAt) + CUSTODY_RELEASE_START_BY_MS)
      continue
    }
    if (raw.queuedAt > through || rowIds.length >= limit) {
      later(raw.queuedAt + horizonMs)
      continue
    }
    rowIds.push(raw.id)
  }
  return { rowIds, next }
}

// ---------------------------------------------------------------------------
// The end
// ---------------------------------------------------------------------------

/**
 * How a release ended: with the machine's answer, each named row still queued and not held by a
 * live queue is claimed and its message ended, `unknown` when typing started; with no answer, as
 * "may have arrived". A row a live queue holds stays for its own delivery event. Exported for the
 * tests.
 */
export async function applyReleaseEnd(
  store: SessionStore,
  command: MachineCommandView,
  body: SessionCustodyCommandBody,
): Promise<void> {
  const sessionId = asSessionId(body.sessionId)
  const result =
    command.state === 'succeeded' ? SessionCustodyCommandResult.safeParse(command.result) : null
  const answered = result?.success ? result.data : undefined
  const held = new Set(answered?.held ?? [])
  const started = answered ? new Set(answered.started ?? []) : undefined
  const h = handlers.get(store)
  if (!h) {
    // Nothing here can move a message (the worker expired the release): the rows stay, and the
    // queued-row expiry ends them as "may have arrived".
    log.warn('a release ended where no message service is registered', { id: command.id })
    return
  }
  const end: QueuedInputEnd = {
    why: body.ending ?? 'issue-ended',
    ...(body.issueId ? { endedIssueId: asIssueId(body.issueId) } : {}),
  }
  for (const rowId of body.rowIds ?? []) {
    if (held.has(rowId)) continue
    const row = await store.sync.claimQueuedMessage(rowId)
    if (!row?.sourceMessageId) continue
    await h.ended(sessionId, row.sourceMessageId, {
      ...end,
      mayHaveArrived: started === undefined || started.has(rowId),
    })
  }
  if ((await store.sync.listQueuedMessages(sessionId)).length === 0)
    await store.messages.clearTurnHop(sessionId)
}

onCommandEnded(SESSION_CUSTODY_KIND, async (command, ctx) => {
  const body = bodyOf(command)
  if (!body) return
  const { store } = ctx
  const sessionId = asSessionId(body.sessionId)
  try {
    if (body.release) {
      await applyReleaseEnd(store, command, body)
      return
    }
    if (command.state !== 'succeeded') return
    const result = SessionCustodyCommandResult.safeParse(command.result)
    if (!result.success) return
    await applyCustodyAnswer(store, command, sessionId, new Set(result.data.held))
  } catch (error) {
    // Never thrown on: the next boundary asks again, the expiry releases again.
    log.warn('a custody end could not be applied in full', {
      id: command.id,
      err: describeError(error),
    })
  }
})
