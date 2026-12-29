/**
 * A TURN FOR A SESSION, QUEUED FROM ITS ROW (POD-8372, POD-8383).
 *
 * Every turn to an agent is one durable row of `queued_messages` under the message's id, handed
 * to its machine by a `session.deliver` command (POD-4795, POD-8062). For a running agent, what
 * the machine process's `SessionInbox.queueText` does for that turn reads and writes rows only:
 * the send's admission (a person's snoozes of the session end, a person's send moves past its
 * offer, the inbox event), the message's hand-off in the ledger, then the row and the session's
 * next delivery in one transaction. This module does the same from the session's row, so any
 * process serves it: mail and `sessions.continue` to a running agent need no session object.
 *
 * A TURN FOR A PARKED AGENT WAKES IT, FROM ITS ROW TOO (POD-8383). The machine process's
 * `queueText` and `enqueueWithWake` read and write rows only for it as well: the same admission
 * and hand-off, the wake's sender check (`queued-input-authz.ts`) and the credential the run
 * would start on, then the row, the session's `session.run` and its next delivery in one
 * transaction, so the delivery is numbered after the run in the session's partition. A wake that
 * is refused or cannot be asked for keeps the row queued and tells the message's senders
 * (`MessageDeliveryService.onWakeUnavailable`), as the machine process does.
 *
 * A SHELL'S TURN IS A ROW TOO (POD-8383). A plain-terminal shell (POD-4278) has no driver: its
 * row's `session.deliver` types the text into its terminal on the machine, and that write is the
 * row's end (`deliver-command.ts`). A parked shell is woken like an agent, with no conversation to
 * resume. Whether a menu holds the shell is the machine's to answer when it types: the server
 * never holds a row on its copy of the session's state.
 *
 * A QUEUED TURN TAKEN BACK IS ITS ROW TOO (POD-8408). A message's cancel withdraws its row here
 * while no machine holds it; a row its machine holds waits for that machine's answer to a
 * `session.retract` (`withdrawQueuedRow`, POD-8062).
 *
 * The machine process holds no part of a send: every session's turn is answered here.
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type { AgentKind, Attribution, IssueId, SessionId, UserId } from '@podium/model'
import type { TurnReceipt } from '@podium/protocol/daemon'
import { driverFamilyForId } from '../../harness-manifest'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionRow, SessionStore } from '../../store'
import { spanOpen } from '../../store/executor/executor'
import { resolveSessionAccess } from '../credentials/access'
import { commandEndedContext } from '../machine-commands'
import type { MessageWriter } from '../messages/writer'
import { ensureDeliverCommands, withdrawQueuedRow } from './deliver-command'
import {
  archivedSessionSendReason,
  type InboxPrincipalReference,
  inboxActorColumns,
  MESSAGE_ENDED_REASON,
  type QueuedRetract,
  queuedDeliveryFor,
  SYSTEM_INBOX_PRINCIPAL,
} from './inbox'
import { storedCredentialOf } from './launch-config'
import { holdRunForLogin } from './login-start'
import { PlannedRestartRefused, restartablePlan, restartPlannedStart } from './planned-restart'
import { authorizeQueuedInput, type QueuedInputAuthzPorts } from './queued-input-authz'
import { enqueueWithRetry } from './queued-input-retry'
import { inboxRowOf } from './queued-row'
import { attachmentsBelonging, type ReceiptSendInput, type ReceiptSendResult } from './receipt-send'
import { runCommandId } from './run-command'
import { createRunCommand } from './run-request'
import type { ColumnWriter, SessionColumnWrites } from './session-column-writes'
import { canStartFresh, liveSessionRow } from './session-gate-rows'
import { SESSION_LAUNCH_KIND, SessionLaunchInput } from './session-launch-kind'

const log = createLogger('server:turn-rows')

/** What a session's turn is queued with: the workspace's rows and the services that write them. */
export interface TurnRowParts {
  readonly store: SessionStore
  readonly columns: Pick<SessionColumnWrites, 'clearOffer'>
  /**
   * The message moves to handed-on in the ledger before its row exists (POD-4776): false when
   * it ended meanwhile, and then no row is written (`MessageDeliveryService.onQueuedInputHandingOn`).
   */
  handingOn(writer: MessageWriter, messageId: string, sessionId: SessionId): Promise<boolean>
  /** Who uploaded the chat upload `uploadId` of `issueId` (POD-2148); undefined when none. */
  chatUploadOwner(issueId: IssueId, uploadId: string): Promise<UserId | null | undefined>
  /** The wake's sender check (POD-8383): what the machine's `SessionAuthz` reads, from rows. */
  readonly authz: QueuedInputAuthzPorts
  /**
   * A parked agent's wake was refused or could not be asked for: the senders of the messages
   * waiting for it are told, and the rows stay queued (`MessageDeliveryService.onWakeUnavailable`).
   */
  onWakeUnavailable(sessionId: SessionId, reason: string): Promise<void>
  now(): number
}

/**
 * What a send into a session writes (the machine's `prepareInboxSend`, on rows): activity ends
 * every person's snooze of it, a person's send (`clearOffer`) moves the conversation past its
 * offer, and the inbox event names who sent.
 */
export async function recordInboxSendOnRows(
  parts: Pick<TurnRowParts, 'store' | 'columns' | 'now'>,
  writer: ColumnWriter,
  sessionId: SessionId,
  input: { attribution: Attribution; kind: 'text' | 'answer'; clearOffer: boolean },
): Promise<void> {
  const { store } = parts
  if (await store.sessions.hasAnySnooze(sessionId)) {
    await writer.commit({
      write: async (scope) => await store.sessions.clearAllSnoozes(scope, sessionId),
    })
  }
  if (input.clearOffer) await parts.columns.clearOffer(writer, sessionId)
  await store.events.appendEvent({
    ts: new Date(parts.now()).toISOString(),
    kind: input.kind === 'answer' ? 'session.inbox.answer' : 'session.inbox.send',
    subject: sessionId,
    payload: { sessionId, attribution: input.attribution },
  })
}

/** The two statuses of a session with no process: a turn to its agent wakes it. */
const isParked = (status: string): boolean => status === 'hibernated' || status === 'exited'

/**
 * Queue one turn for `input.sessionId`, running or parked (a parked one is woken for it), and
 * answer with the queue's receipt (`onReceipt` with the queue's answer, once).
 */
export async function sendTurnOnRows(
  parts: TurnRowParts,
  via: 'now' | 'queue' | 'interrupt',
  input: ReceiptSendInput,
  onReceipt?: (receipt: TurnReceipt) => void | Promise<void>,
): Promise<ReceiptSendResult> {
  const { store } = parts
  const sessionId = input.sessionId
  const receipt = async (answer: TurnReceipt): Promise<void> => {
    if (onReceipt === undefined) return
    try {
      await onReceipt(answer)
    } catch (error) {
      // An in-unit receipt is part of admission: failure must roll back the message,
      // turn and receipt together. A standalone admission has already committed.
      if (spanOpen()) throw error
      // As the machine's sender: reconciliation may have partly committed, so it is reported
      // for inspection and neither replayed nor the message sent again.
      log.error('reconciliation failed', {
        sessionId,
        sourceMessageId: input.sourceMessageId,
        via,
        outcome: answer.outcome,
        error,
      })
    }
  }
  const refused = async (
    reason: Extract<TurnReceipt, { outcome: 'refused' }>['refusal']['reason'],
    detail: string,
  ): Promise<ReceiptSendResult> => {
    await receipt({ outcome: 'refused', refusal: { reason, detail } })
    return { ok: false, reason: detail }
  }

  const row = await liveSessionRow(store, sessionId)
  const shell = row === undefined || row.agentKind === 'shell'
  // A session with no driver behind it takes no file (a shell; one with no row at all).
  const noFiles = async (): Promise<ReceiptSendResult> =>
    await refused('unsupported', 'this agent cannot accept file attachments')
  if (row === undefined) {
    return input.attachments?.length ? await noFiles() : { ok: false, reason: 'unknown session' }
  }
  const parked = isParked(row.status)
  const archived = archivedSessionSendReason(row)
  if (archived) return { ok: false, reason: archived }
  const issueId = row.issueId ?? undefined
  const attachments = await attachmentsBelonging(input, (_sessionId, uploadId) =>
    issueId ? parts.chatUploadOwner(issueId, uploadId) : undefined,
  )
  if (!attachments) {
    return await refused(
      'staging_failed',
      'file attachment reference was not staged for this session',
    )
  }
  if (shell && input.attachments?.length) return await noFiles()
  // A parked agent's conversation is lost without its resume reference: the caller spawns in its
  // place (`MessageDeliveryService`, spawn-on-wake). A shell has none to lose.
  if (parked && !shell && (!row.resumeKind || !row.resumeValue) && !canStartFresh(row)) {
    return await refused('no_resume_ref', 'no resume ref')
  }

  const queued = async (): Promise<ReceiptSendResult> => {
    // The table's real depth, as the machine's durable queue answers it.
    const position = (await store.sync.listQueuedMessages(sessionId)).length
    await receipt({
      outcome: 'queued',
      position,
      deliveredAs: 'queue',
      at: new Date(parts.now()).toISOString(),
    })
    return { ok: true, queued: true, position }
  }
  const principal = input.principal ?? SYSTEM_INBOX_PRINCIPAL
  const sourceMessageId = input.sourceMessageId
  const origin = input.inputOrigin ?? 'controller'
  const actor = inboxActorColumns(principal.attribution.actor)
  const queuedRow: QueuedRowInput = {
    id: sourceMessageId ?? input.mutationId ?? randomUUID(),
    sessionId,
    text: input.text,
    queuedAt: parts.now(),
    inputOrigin: origin,
    principalKind: principal.kind,
    principalRef: principal.principalRef,
    delegationRef: principal.delegation,
    actorKind: actor.actorKind,
    actorId: actor.actorId,
    onBehalfOf: principal.attribution.onBehalfOf,
    sourceMessageId: sourceMessageId ?? null,
    delivery: via === 'interrupt' ? 'interrupt' : queuedDeliveryFor(origin),
    attachmentsJson: attachments.length ? JSON.stringify(attachments) : null,
  }
  // ONE ADMISSION ACROSS PROCESSES (POD-7808): check the durable row under the workspace's
  // write lock, then save its admission event, hand-off and enqueue together. A repeat asks
  // for the existing turn's delivery without clearing another offer or appending another event.
  // Its first start never ran: there is nothing to resume, so the message asks for it again below.
  const neverRan = restartablePlan(row) !== undefined
  const admitted = await store.transact(async () => {
    const rows = await store.sync.listQueuedMessages(sessionId)
    if (rows.some((entry) => entry.id === queuedRow.id)) {
      if (neverRan) return true
      if (parked) await wakeForQueuedRow(parts, row, principal, undefined)
      else await ensureDeliverCommands(store, sessionId)
      return true
    }
    if (
      sourceMessageId !== undefined &&
      !(await parts.handingOn(input.writer, sourceMessageId, sessionId))
    ) {
      return false
    }
    await recordInboxSendOnRows(parts, input.writer, sessionId, {
      attribution: principal.attribution,
      kind: 'text',
      clearOffer: origin === 'human' || origin === 'controller',
    })
    if (neverRan) await enqueueWithRetry(store, queuedRow)
    else if (parked) await wakeForQueuedRow(parts, row, principal, queuedRow)
    else {
      await enqueueWithRetry(store, queuedRow)
      await ensureDeliverCommands(store, sessionId)
    }
    return true
  })
  if (!admitted) return await refused('not_running', MESSAGE_ENDED_REASON)
  if (neverRan) await startAgainForQueuedRow(parts, row, principal)
  return await queued()
}

/** A queued row, as `queued_messages` stores it. */
type QueuedRowInput = Parameters<SessionStore['sync']['enqueueMessage']>[0]

export interface TurnRetractParts extends Pick<TurnRowParts, 'store' | 'now'> {
  /** The message was withdrawn before any machine had it (`onQueuedInputWithdrawn`). */
  withdrawn(messageId: string): Promise<void>
}

/**
 * TAKE A QUEUED TURN BACK, FROM ITS ROWS (POD-8408; POD-4776, POD-8062). The message's row is
 * withdrawn in one transaction ({@link withdrawQueuedRow}): deleted while no machine holds it,
 * and the message moves to `cancelled` (`withdrawn`); a row the machine holds gets a
 * `session.retract`, whose end settles it (`waiting`). No row carries the message: `not-queued`.
 */
export async function retractTurnOnRows(
  parts: TurnRetractParts,
  sessionId: SessionId,
  sourceMessageId: string,
): Promise<QueuedRetract> {
  return await parts.store.transact(async (): Promise<QueuedRetract> => {
    const session = await parts.store.sessions.getSession(sessionId)
    if (session?.deletedAt) return 'not-queued'
    if (session === undefined) {
      // A wake's launch owns its message before the session and its first queue row
      // exist. The launch, absence of the session, and withdrawal share the write lock:
      // a concurrent start either sees the retract or commits its row before this read.
      const launch = await parts.store.effects.newestOnTarget(
        SESSION_LAUNCH_KIND,
        { kind: 'session', id: sessionId },
        'active',
      )
      const input = launch === undefined ? undefined : SessionLaunchInput.safeParse(launch.input)
      if (!input?.success || input.data.spawnAgent?.wakeMessageId !== sourceMessageId)
        return 'not-queued'
      const message = await parts.store.messages.getMessage(sourceMessageId)
      if (
        message?.deliveryStatus !== 'dispatched' ||
        message.deliveredTo !== sessionId ||
        !message.retractRequestedAt
      )
        return 'not-queued'
      await parts.withdrawn(sourceMessageId)
      return 'cancelled'
    }
    const row = (await parts.store.sync.listQueuedMessages(sessionId)).find(
      (entry) => entry.sourceMessageId === sourceMessageId,
    )
    if (row === undefined) return 'not-queued'
    const outcome = await withdrawQueuedRow(
      parts.store,
      { id: sessionId, machineId: session.machineId },
      inboxRowOf(row),
      { now: parts.now() },
    )
    if (outcome === 'waiting') return 'waiting'
    await parts.withdrawn(sourceMessageId)
    return 'cancelled'
  })
}

/**
 * THE RECIPIENT READ ITS MAIL IN THE INBOX (POD-9031): the copy queued for the agent must not be
 * typed after it. The message is already confirmed, so nothing here moves it. A row no machine
 * was given is deleted; a running session's machine is asked to withdraw the row it holds
 * (`session.retract`, whose end deletes it, or leaves it to its typing that already began); a
 * session that is not running holds the row in no live queue, so the row is deleted and nothing
 * hands it over again on a resume.
 */
export async function withdrawReadTurnOnRows(
  parts: Pick<TurnRowParts, 'store' | 'now'>,
  sessionId: SessionId,
  sourceMessageId: string,
): Promise<void> {
  const { store } = parts
  await store.transact(async () => {
    const session = await store.sessions.getSession(sessionId)
    if (!session || session.deletedAt) return
    const row = (await store.sync.listQueuedMessages(sessionId)).find(
      (entry) => entry.sourceMessageId === sourceMessageId,
    )
    if (row === undefined) return
    if (session.status === 'live' || session.status === 'starting') {
      await withdrawQueuedRow(
        store,
        { id: sessionId, machineId: session.machineId },
        inboxRowOf(row),
        { now: parts.now() },
      )
      return
    }
    await store.sync.deleteQueuedMessage(row.id)
    if ((await store.sync.listQueuedMessages(sessionId)).length === 0)
      await store.messages.clearTurnHop(sessionId)
  })
}

/**
 * A MESSAGE TO AN AGENT WHOSE FIRST START FAILED asks for that start again, with its code and its
 * first prompt, as Retry does; a plain run would put it on the machine without them. In its own
 * transaction: a start that cannot be repeated writes nothing, and the message stays queued.
 */
async function startAgainForQueuedRow(
  parts: TurnRowParts,
  row: SessionRow,
  principal: InboxPrincipalReference,
): Promise<void> {
  const { store } = parts
  const sessionId = row.id
  if (process.env.PODIUM_REHEARSAL === '1') return
  const authorized = await authorizeQueuedInput(parts.authz, {
    sessionId,
    principal,
    sourceMessageId: null,
  })
  if (!authorized.ok) return await parts.onWakeUnavailable(sessionId, `refused: ${authorized.reason}`)
  // Its sandbox was never there: only a new one helps (`cloud.retry`).
  if (await store.machines.awaitsEnrollment(row.machineId))
    return await parts.onWakeUnavailable(
      sessionId,
      row.spawnFailure ?? 'its first start never ran',
    )
  try {
    await asSystemWrite(
      async () =>
        await commandEndedContext(store)
          .ledger.writes.system('sessions.lifecycle')
          .commit({
            write: async (scope) => {
              const now = await store.sessions.getSession(sessionId)
              if (!now || restartablePlan(now) === undefined) return
              const refused = await restartPlannedStart(store, scope, now, now.machineId)
              if (refused) throw new PlannedRestartRefused(refused.refused)
            },
          }),
    )
  } catch (error) {
    if (!(error instanceof PlannedRestartRefused)) throw error
    await parts.onWakeUnavailable(sessionId, error.message)
  }
}

/**
 * WAKE A PARKED AGENT FOR A QUEUED ROW (POD-8383; the machine's `enqueueWithWake`, on rows). The
 * sender is checked as at every apply, and the credential the run would start on is judged as
 * the run's request judges it; then the row (when `queuedRow` is new), the `session.run` and the
 * session's next delivery commit together. A refused or unavailable wake still queues the row,
 * and the messages waiting for the session learn why.
 */
async function wakeForQueuedRow(
  parts: TurnRowParts,
  row: SessionRow,
  principal: InboxPrincipalReference,
  queuedRow: QueuedRowInput | undefined,
): Promise<void> {
  const { store } = parts
  const sessionId = row.id
  // Rehearsal queues only: no authorization, command or forward pass.
  if (process.env.PODIUM_REHEARSAL === '1') {
    if (queuedRow) await enqueueWithRetry(store, queuedRow)
    return
  }
  const unavailable = async (reason: string): Promise<void> => {
    if (queuedRow) await enqueueWithRetry(store, queuedRow)
    await parts.onWakeUnavailable(sessionId, reason)
  }
  const authorized = await authorizeQueuedInput(parts.authz, {
    sessionId,
    principal,
    sourceMessageId: null,
  })
  if (!authorized.ok) {
    log.warn('wake refused — input stays queued for an explicit resume', {
      sessionId,
      reason: authorized.reason,
    })
    await unavailable(`refused: ${authorized.reason}`)
    return
  }
  const credential = await runCredentialRefusal(store, row)
  if (credential !== undefined) {
    log.warn('wake-on-queue failed', { sessionId, reason: credential })
    await unavailable(credential)
    return
  }
  // The cause and its run commit together (POD-7919); the row's delivery is created after the
  // run, so it is numbered after it in the session's partition (POD-8062). A repeated id inserts
  // nothing and joins the session's open run.
  await store.transact(async () => {
    if (queuedRow) await enqueueWithRetry(store, queuedRow)
    // The status again, in the transaction: a session that started meanwhile takes the row.
    const now = await store.sessions.getSession(sessionId)
    if (now && isParked(now.status)) {
      const run = {
        id: runCommandId.fresh(sessionId, randomUUID()),
        wish: { origin: 'queued-message' as const },
      }
      // In a sandbox it may wait for the sandbox itself, or for its login.
      const { result: hold } = await asSystemWrite(
        async () =>
          await commandEndedContext(store)
            .ledger.writes.system('sessions.lifecycle')
            .commit({ write: async (scope) => await holdRunForLogin(store, scope, now, run) }),
      )
      if (hold === undefined)
        await createRunCommand(store, {
          ...run,
          sessionId,
          machineId: now.machineId,
          cwd: now.cwd,
        })
      else if (hold !== 'held') await parts.onWakeUnavailable(sessionId, hold.refused)
    }
    await ensureDeliverCommands(store, sessionId)
  })
}

/**
 * Why a run of the session could not start on the credential its row names, as the run's request
 * judges it (`SessionRun.credentialFor`); undefined when it can. The hand-over judges it again.
 */
async function runCredentialRefusal(
  store: SessionStore,
  row: SessionRow,
): Promise<string | undefined> {
  if (!row.ownerUserId) return undefined
  const harness = row.agentKind as AgentKind
  const stored = await storedCredentialOf(store, {
    harness,
    ...(row.credentialId ? { credentialId: row.credentialId } : {}),
    ...(row.accountId ? { accountId: row.accountId } : {}),
    ownerUserId: row.ownerUserId,
    machineId: row.machineId,
    sessionId: row.id,
  })
  if (!stored.ok) return stored.message
  // A shell runs on no harness credential: only the stored one is judged.
  if (harness === 'shell') return undefined
  const selected = row.selectedDriverId ?? undefined
  const driverId =
    row.requestedDriverId ??
    (selected && driverFamilyForId(selected) === 'server' ? selected : undefined)
  const named = await resolveSessionAccess(store, {
    harness,
    ...(driverId ? { driverId } : {}),
    credentialId: stored.credentialId,
    actingUserId: row.ownerUserId,
    machineId: row.machineId,
    sessionId: row.id,
  })
  return named.ok ? undefined : named.message
}
