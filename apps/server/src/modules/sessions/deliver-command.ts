/**
 * QUEUED MESSAGES REACH THE AGENT'S MACHINE AS MACHINE COMMANDS (POD-8062; design POD-8058).
 *
 * A row of `queued_messages` is handed to its session's machine by ONE `session.deliver` command
 * (`deliver:<row id>:<n>`, partition `session:<session id>`): the daemon reads the row's text and
 * its chat uploads as command files and gives the row to the session's delivery queue
 * (`apps/daemon/src/runtime/deliver-command.ts`). The server keeps nothing in memory about it,
 * waits for no answer and sends nothing again by itself: the command's end, saved with the
 * command, says what happens next, and the daemon's delivery events settle the row as before
 * (`SessionInbox.deliveryOutcome`).
 *
 * ORDER, ONCE, NEVER LOST. A session has at most one open `session.deliver`. The next one is
 * created by {@link ensureDeliverCommands} in the transaction that ended the previous one, and only
 * when that end did not leave the previous row waiting: a later row can never pass an earlier one,
 * whatever the link does. The command id is per row and try, and the daemon's delivery queue
 * answers a row it already holds without typing it again. A row stays queued until its own command
 * settled it; every end creates the next command or leaves a condition whose change calls
 * {@link ensureDeliverCommands} again (the queueing transaction, a deliver's end, a session change
 * seen by the machine's process, the removal of an access stop, the retry job
 * `sessions.queued-input`).
 *
 * Withdrawing a row ({@link withdrawQueuedRow}) deletes it while no machine holds it (and cancels a
 * command that was not handed over yet); a held row is pulled back by a `session.retract` command
 * (`retract:<row id>:<n>`, same partition, so it runs after the row's delivery).
 *
 * Every function here reads and writes rows only: it runs in any process (api, machine, background
 * worker). Only `prepare` asks the serving process (the one that holds the machine's socket, where
 * the hand-over happens) to check the sender and to tell a refused sender: that check reads the
 * people and agents of the workspace through its services ({@link registerSessionDeliverHandlers}).
 */
import { createLogger, describeError } from '@podium/logger'
import {
  asSessionId,
  type IssueId,
  isMessagePending,
  type MachineId,
  machinePathBasename,
  type SessionId,
} from '@podium/model'
import {
  MACHINE_COMMAND_FILE_MAX_BYTES,
  type Refusal,
  RetractTooLate,
  SESSION_DELIVER_ATTACHMENTS_MAX,
  SESSION_DELIVER_TEXT_FILE,
  SessionDeliverCommandBody,
  SessionDeliverCommandResult,
  SessionRetractCommandBody,
  SessionRetractCommandResult,
  sessionDeliverUploadFile,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { MachineCommandRow } from '../../store/machine-commands'
import { moved } from '../../store/messages'
import type { MessageRow, SessionRow } from '../../store/types'
import { setupNotice } from '../cloud/project-environment'
import { blobDeletionsFor } from '../files/delete-blobs-later'
import { fileJobStorage } from '../files/job-storage'
import { IssueArtifactStore } from '../issues/artifact-store'
import {
  type CommandEndedContext,
  type CommandFileDeclaration,
  type CommandFileSource,
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
  PrepareRefusal,
  viewOfRow,
} from '../machine-commands'
import { commitMessages } from '../messages/writer'
import {
  isInitialPromptRow,
  NOT_ACCEPTING_INPUT_WAIT,
  type QueuedInboxMessage,
  sentByAPerson,
} from './inbox'
import { credentialNamedBy } from './launch-config'
import { scheduleQueuedInputRetry } from './queued-input-retry'
import { inboxRowOf } from './queued-row'
import { SESSION_RUN_KIND, sessionPartition } from './run-command'

const log = createLogger('server:session-deliver')

export const SESSION_DELIVER_KIND = 'session.deliver' as const
export const SESSION_RETRACT_KIND = 'session.retract' as const

/** The largest text file: a message is at most 32,768 characters, four UTF-8 bytes each. */
export const SESSION_DELIVER_TEXT_MAX_BYTES = 32_768 * 4

/** The id prefix of a row's tries of `kind`: `deliver:<row id>:` or `retract:<row id>:`. */
/** The id prefix of a row's tries of `kind`; each try is the prefix and its number. */
export const triesPrefix = (kind: 'deliver' | 'retract', rowId: string): string =>
  `${kind}:${rowId}:`

/**
 * The tries of one row, newest first. The next try's number is one more than the highest number
 * among them (never a count: the purge removes old ones first, so a count could name an id that
 * still exists).
 */
export async function triesOf(
  store: SessionStore,
  sessionId: SessionId,
  kind: 'deliver' | 'retract',
  rowId: string,
): Promise<{ next: string; tries: MachineCommandView[] }> {
  const prefix = triesPrefix(kind, rowId)
  const rows: MachineCommandRow[] = await store.machineCommands.ofKindInPartitionWithIdPrefix(
    sessionPartition(sessionId),
    kind === 'deliver' ? SESSION_DELIVER_KIND : SESSION_RETRACT_KIND,
    prefix,
  )
  let highest = 0
  const numbered: { n: number; view: MachineCommandView }[] = []
  for (const row of rows) {
    const n = Number(row.id.slice(prefix.length))
    if (!Number.isSafeInteger(n) || n < 1) continue
    highest = Math.max(highest, n)
    numbered.push({ n, view: viewOfRow(row) })
  }
  numbered.sort((a, b) => b.n - a.n)
  return { next: `${prefix}${highest + 1}`, tries: numbered.map((entry) => entry.view) }
}

// ---------------------------------------------------------------------------
// What the serving process does at the hand-over
// ---------------------------------------------------------------------------

/** The sender check of the serving process (the session inbox's authorization port). */
export interface SessionDeliverHandlers {
  /**
   * May the row's sender still send it? Checked at the hand-over, exactly as the sender was
   * checked when the row was queued. On a refusal the sender has been told (today's notice) and
   * the row deleted, in the hand-over's transaction.
   */
  admit(
    sessionId: SessionId,
    row: QueuedInboxMessage,
  ): Promise<{ ok: true } | { ok: false; reason: string }>
  /** Fail the row for its sender with `reason` and delete it, in the current transaction. */
  reject(sessionId: SessionId, row: QueuedInboxMessage, reason: string): Promise<void>
  /** An access stop for the session is being judged in this process's memory (POD-7591). */
  holding?(sessionId: SessionId, credential: string | null): boolean
  /**
   * A shell's row was typed (POD-8383): its command's raw terminal write is its end, as a driver's
   * delivery event is an agent's. The message is applied and a draft holding the same text
   * clears; the end deletes the row.
   */
  typed(sessionId: SessionId, row: QueuedInboxMessage): Promise<void>
  /**
   * A menu holds a shell, by its machine's answer (POD-8383): the row stays queued, reported held
   * once to its sender. The server never holds a row on its own copy of the session's state.
   */
  held(sessionId: SessionId, row: QueuedInboxMessage): Promise<void>
}

const handlers = new WeakMap<SessionStore, SessionDeliverHandlers>()

/** The serving process's sender check for `store`'s deliveries. */
export function registerSessionDeliverHandlers(
  store: SessionStore,
  h: SessionDeliverHandlers,
): void {
  handlers.set(store, h)
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function queuedRow(
  store: SessionStore,
  sessionId: SessionId,
  rowId: string,
): Promise<QueuedInboxMessage | undefined> {
  const raw = (await store.sync.listQueuedMessages(sessionId)).find((row) => row.id === rowId)
  return raw === undefined ? undefined : inboxRowOf(raw)
}

/** The credential the session's row names, as the access stops read it. */
const credentialOf = (session: SessionRow) =>
  credentialNamedBy({
    ...(session.credentialId ? { credentialId: session.credentialId } : {}),
    ...(session.accountId ? { accountId: session.accountId } : {}),
  })

/** The access stop saved on the session's row holds its input (POD-7591, POD-7880). */
function stopHolds(session: SessionRow): boolean {
  const stopping = session.stopping
  if (!stopping) return false
  return 'member' in stopping.for || stopping.for.credential === credentialOf(session)
}

/** A chat upload of `issueId`: the panel entry that holds its bytes, `moving`, or none. */
async function chatUploadEntry(
  store: SessionStore,
  issueId: IssueId,
  uploadId: string,
): Promise<{ artifactId: string; entry: string } | 'moving' | undefined> {
  if ((await store.pendingUploads.get(uploadId))?.move) return 'moving'
  const entry = (await store.issues.panel.read(issueId)).artifacts.find(
    (artifact) => artifact.chatUploadId === uploadId && artifact.artifactId,
  )
  if (!entry?.artifactId) return undefined
  const current = await store.pendingUploads.get(uploadId)
  if (current?.move) return 'moving'
  // The day-old pending row may have expired while its permanent panel artifact stays.
  if (current && current.claimed?.issueId !== issueId) return undefined
  return {
    artifactId: entry.artifactId,
    entry: entry.entry ?? machinePathBasename(entry.path) ?? '',
  }
}

const artifactsOf = (store: SessionStore): IssueArtifactStore =>
  new IssueArtifactStore({
    deletions: blobDeletionsFor(store),
    files: fileJobStorage(store.database).files.forWorkspace(store.workspaceId),
    uploads: store.artifactUploads,
    rpc: {
      readSlice: async () => {
        throw new Error('a delivery reads no machine')
      },
      listDir: async () => {
        throw new Error('a delivery reads no machine')
      },
    },
  })

const bytesSource = (bytes: Uint8Array): CommandFileSource => ({
  size: bytes.byteLength,
  read: async (offset, length) => bytes.slice(offset, offset + length),
})

async function streamBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer())
}

const deliverBodyOf = (command: MachineCommandView): SessionDeliverCommandBody | undefined => {
  const parsed = SessionDeliverCommandBody.safeParse(command.body)
  return parsed.success ? parsed.data : undefined
}

/** The `index`th attachment of a delivery, resolved from its session's issue when it has no path. */
function uploadFile(index: number): CommandFileDeclaration {
  return {
    maxBytes: MACHINE_COMMAND_FILE_MAX_BYTES,
    from: async (store, command) => {
      const body = deliverBodyOf(command)
      const attachment = body?.attachments?.[index]
      if (!body || !attachment || attachment.path !== undefined) return undefined
      const session = await store.sessions.getSession(asSessionId(body.sessionId))
      if (!session?.issueId) return undefined
      const found = await chatUploadEntry(store, session.issueId, attachment.id)
      if (!found || found === 'moving') return undefined
      const artifacts = artifactsOf(store)
      const head = await artifacts.readStream(
        session.issueId,
        found.artifactId as never,
        found.entry,
        { offset: 0, length: 1 },
      )
      if (!head) return undefined
      await head.body.cancel().catch(() => undefined)
      return {
        size: head.size,
        read: async (offset, length) => {
          const part = await artifacts.readStream(
            session.issueId as IssueId,
            found.artifactId as never,
            found.entry,
            { offset, length },
          )
          if (!part) throw new Error('the upload is gone')
          return await streamBytes(part.body)
        },
      }
    },
  }
}

const uploadFiles: Record<string, CommandFileDeclaration> = Object.fromEntries(
  Array.from({ length: SESSION_DELIVER_ATTACHMENTS_MAX }, (_, index) => [
    sessionDeliverUploadFile(index),
    uploadFile(index),
  ]),
)

// ---------------------------------------------------------------------------
// The kind
// ---------------------------------------------------------------------------

defineCommandKind<SessionDeliverCommandBody>({
  kind: SESSION_DELIVER_KIND,
  schema: SessionDeliverCommandBody,
  // The sender is checked again in `prepare`, not the machine's use.
  recheck: false,
  // The body holds a person's attachments' names; the text is a file and never stored.
  scrubOnEnd: true,
  writeTurns: (body) => {
    const sessionId = (body as { sessionId?: unknown } | null)?.sessionId
    return typeof sessionId === 'string' ? [sessionId] : []
  },
  files: {
    in: {
      // RESOLVED, never copied (POD-8060): the queue row's text, read when the daemon reads.
      [SESSION_DELIVER_TEXT_FILE]: {
        maxBytes: SESSION_DELIVER_TEXT_MAX_BYTES,
        from: async (store, command) => {
          const body = deliverBodyOf(command)
          if (!body) return undefined
          const row = await queuedRow(store, asSessionId(body.sessionId), body.rowId)
          return row === undefined ? undefined : bytesSource(new TextEncoder().encode(row.text))
        },
      },
      ...uploadFiles,
    },
  },
  prepare: async (command, store) => {
    const body = deliverBodyOf(command)
    if (!body) throw new PrepareRefusal('row-gone')
    const sessionId = asSessionId(body.sessionId)
    const row = await queuedRow(store, sessionId, body.rowId)
    if (!row) throw new PrepareRefusal('row-gone')
    const h = handlers.get(store)
    if (!h) throw new Error('this process holds no session.deliver handlers for the workspace')
    const session = await store.sessions.getSession(sessionId)
    if (!session || session.deletedAt) throw new PrepareRefusal('row-gone')
    const admitted = await h.admit(sessionId, row)
    if (!admitted.ok) throw new PrepareRefusal(`sender:${admitted.reason}`)
    // Each chat upload by its record, not its bytes (no storage call in a transaction).
    for (const attachment of row.attachments ?? []) {
      if (attachment.path !== undefined) continue
      const found = session.issueId
        ? await chatUploadEntry(store, session.issueId, attachment.id)
        : undefined
      if (found === 'moving') throw new PrepareRefusal('upload-moving')
      if (!found) {
        await h.reject(
          sessionId,
          row,
          `${attachment.filename} is no longer stored with this session's issue`,
        )
        throw new PrepareRefusal('sender:upload-gone')
      }
    }
    if (stopHolds(session) || h.holding?.(sessionId, credentialOf(session))) {
      throw new PrepareRefusal('held')
    }
    // Duplicate custody is the daemon's to absorb (POD-4687): a row handed over before goes as a
    // recovery its delivery queue answers by id without typing it again.
    const recovery = row.attempts > 0 || row.deliveryOwner === 'daemon'
    // A row the program holds durably (POD-4886) goes to the new owner saying so.
    const heldDurably =
      recovery &&
      row.sourceMessageId !== null &&
      (await store.messages.getMessage(row.sourceMessageId))?.held === 'durable'
    // The reservation precedes the hand-over: a crash after it is ambiguous, never a permission
    // to type the row again, unless the daemon's database is the one the row was first handed to
    // and it has no record of the row (POD-7957). A row handed on before keeps that database.
    if (row.deliveryOwner !== 'daemon') {
      if (row.attempts === 0) {
        const heads = await store.machineCommands.heads(command.machineId, Date.now())
        await store.sync.reserveQueuedDelivery(row.id, heads.databaseId)
      } else {
        await store.sync.holdQueuedDelivery(row.id)
      }
    }
    const initialPrompt = isInitialPromptRow(sessionId, row)
    const notice =
      initialPrompt && session.agentKind !== 'shell'
        ? await setupNotice(store, command.machineId, session.cwd)
        : undefined
    const prepared: SessionDeliverCommandBody = {
      sessionId,
      rowId: row.id,
      origin: row.inputOrigin,
      delivery: row.delivery,
      recovery,
      ...(heldDurably ? { held: 'durable' as const } : {}),
      initialPrompt,
      ...(notice ? { setupNotice: notice } : {}),
      ...(recovery && row.deliveryJournal ? { deliveryJournal: row.deliveryJournal } : {}),
      attempts: row.attempts,
      ...(row.attachments?.length
        ? {
            attachments: row.attachments.map((attachment) => ({
              id: attachment.id,
              ...(attachment.path !== undefined ? { path: attachment.path } : {}),
              filename: attachment.filename,
              mediaType: attachment.mediaType,
              kind: attachment.kind,
            })),
          }
        : {}),
    }
    return prepared
  },
})

defineCommandKind<SessionRetractCommandBody>({
  kind: SESSION_RETRACT_KIND,
  schema: SessionRetractCommandBody,
  recheck: false,
  // The machine has the withdraw now (POD-8292): the row reads "withdrawing", no longer waiting
  // for its machine. A row settled meanwhile is gone, and the update writes nothing.
  prepare: async (command, store) => {
    const parsed = SessionRetractCommandBody.safeParse(command.body)
    if (parsed.success) await store.sync.markQueuedRetract(parsed.data.rowId, 'sent')
    return command.body
  },
})

// ---------------------------------------------------------------------------
// The one creator
// ---------------------------------------------------------------------------

/** Ends after which the row waits for the retry job, not for the next call: the machine said no. */
const WAITS_FOR_RETRY = (view: MachineCommandView): boolean =>
  view.state === 'failed' && (view.handedOver || view.reason === 'upload-moving')

/**
 * The session's input may go to its machine now: every condition is a row read in the caller's
 * transaction. Not while a move is open (`handoff_target_machine_id`, POD-8072: its every end
 * calls {@link ensureDeliverCommands}), nor while a saved access stop holds its input.
 */
async function sessionTakesInput(store: SessionStore, session: SessionRow): Promise<boolean> {
  if (session.deletedAt || session.archived) return false
  if (session.handoffTargetMachineId) return false
  // A start that waits for its repository's clone has no run yet (POD-8115): the clone's end
  // creates the run, then calls {@link ensureDeliverCommands}, so the first prompt follows it.
  if (session.startWaitsOn) return false
  if (stopHolds(session)) return false
  if (session.status === 'live') return true
  const partition = sessionPartition(session.id)
  if (await store.machineCommands.openOfKindInPartition(partition, SESSION_RUN_KIND)) return true
  if (session.status !== 'starting') return false
  // A starting session WITH transcript history is rebinding after a restart (POD-4360): it takes
  // input once live. A new session (no transcript) takes it from admission. The history is the
  // row's flag (POD-9054), which no retention clears.
  return !session.hasTranscript
}

/**
 * Create the session's next `session.deliver`, when it may have one: for the OLDEST queued row
 * that is not settled, not reported failed, and not held by the machine already. Database only;
 * the ONLY creator of the kind, also called by the move of a session (POD-8072). A refusal of
 * the command (`partition-backlog-full`, `machine-unknown`, ...) is an outcome: the row stays
 * queued, the retry job tries again, and nothing throws.
 */
export async function ensureDeliverCommands(
  store: SessionStore,
  sessionId: SessionId,
  opts: {
    readonly now?: number
    /** The retry job's own call: its due time is the wait, so a refused try goes again now. */
    readonly retry?: boolean
  } = {},
): Promise<MachineCommandView | undefined> {
  return await store.transact(async () => {
    const session = await store.sessions.getSession(sessionId)
    if (!session || !(await sessionTakesInput(store, session))) return undefined
    const partition = sessionPartition(sessionId)
    if (await store.machineCommands.openOfKindInPartition(partition, SESSION_DELIVER_KIND)) {
      return undefined
    }
    const now = opts.now ?? Date.now()
    let journal: string | null | undefined
    for (const raw of await store.sync.listQueuedMessages(sessionId)) {
      // A shell's row reported held by a menu (released: nothing typed) goes when asked again: the
      // report keeps it from the retry job only, and the menu's clearing asks (POD-8383).
      const heldShellRow = session.agentKind === 'shell' && raw.deliveryOwner !== 'daemon'
      if (raw.failureReportedAt !== null && !heldShellRow) continue
      const { next, tries } = await triesOf(store, sessionId, 'deliver', raw.id)
      const newest = tries[0]
      if (
        !opts.retry &&
        newest &&
        WAITS_FOR_RETRY(newest) &&
        !(heldShellRow && newest.reason === 'needs_user') &&
        now < (newest.endedAt ?? 0) + RETRY_AFTER_MS
      ) {
        // The row keeps its place: nothing behind it goes first.
        return undefined
      }
      if (raw.deliveryOwner === 'daemon' && newest?.state === 'succeeded') {
        // The machine holds it and its delivery event will settle it, unless that machine's
        // database was replaced since (POD-7957): then it goes again, as a recovery.
        journal ??= (await store.machineCommands.heads(session.machineId, now)).databaseId
        if (!raw.deliveryJournal || !journal || raw.deliveryJournal === journal) continue
      }
      return await createDeliver(store, session.machineId, next, inboxRowOf(raw), sessionId, now)
    }
    return undefined
  })
}

/**
 * A FRESH BIND LOST WHAT THE MACHINE HELD (POD-8062). The daemon's delivery queue lives in its
 * process: a new agent process, or a daemon that started again, holds none of the rows the old
 * one took and had not typed. Its journal survives and tells a row it took from one it typed. So
 * on a fresh bind each row a machine held, whose delivery ended, loses its custody (attempts and
 * journal stay), and the session's next deliveries hand them over again as recoveries: the
 * daemon types a row its journal says it never started, and reports one it started as
 * unconfirmed. A row whose delivery is still open is left to it. Database only.
 */
export async function lapseHeldDeliveries(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  await store.transact(async () => {
    for (const raw of await store.sync.listQueuedMessages(sessionId)) {
      if (raw.deliveryOwner !== 'daemon' || raw.failureReportedAt !== null) continue
      const { tries } = await triesOf(store, sessionId, 'deliver', raw.id)
      if (tries.some((view) => view.endedAt === null)) continue
      await store.sync.lapseQueuedCustody(raw.id)
    }
  })
}

/** The wait after a machine refused a delivery: the retry job's own period. */
const RETRY_AFTER_MS = 60_000

async function createDeliver(
  store: SessionStore,
  machineId: MachineId,
  id: string,
  row: QueuedInboxMessage,
  sessionId: SessionId,
  now: number,
): Promise<MachineCommandView | undefined> {
  const body: SessionDeliverCommandBody = {
    sessionId,
    rowId: row.id,
    origin: row.inputOrigin,
    delivery: row.delivery,
  }
  try {
    const { command, created } = await createMachineCommand(
      store,
      { id, machineId, kind: SESSION_DELIVER_KIND, partition: sessionPartition(sessionId), body },
      { now },
    )
    if (!created && command.endedAt !== null) {
      // Each id names one try (header rule 3c): an ended one under a fresh id is a broken count.
      log.error('a fresh delivery id named an ended command', { id })
      return undefined
    }
    // It goes now: no longer waiting for a refusal. An agent that took no input keeps its reason
    // across the tries (POD-9032): the message reads why it waits until it is typed.
    if (row.deliveryWaitingReason && row.deliveryWaitingReason !== NOT_ACCEPTING_INPUT_WAIT)
      await store.sync.markQueuedWaiting(row.id, null)
    return command
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    log.warn('a queued row waits: its delivery was refused', {
      sessionId,
      rowId: row.id,
      reason: error.refusal,
    })
    // The message reads "queued" with the reason (design point 3); the job tries again.
    if (row.deliveryWaitingReason !== error.refusal)
      await store.sync.markQueuedWaiting(row.id, error.refusal)
    await scheduleQueuedInputRetry(store)
    return undefined
  }
}

// ---------------------------------------------------------------------------
// The end of a delivery
// ---------------------------------------------------------------------------

/**
 * Refusals that PROVE the delivery typed nothing (POD-4622): the reservation taken for it is
 * released. `file-gone`: the daemon could not read the text or an upload, before the delivery
 * queue. Every other refusal keeps the reservation: the next try is a recovery the queue answers
 * by id, while a wrong release could type the same row twice.
 */
const NO_WRITE_REASONS: ReadonlySet<string> = new Set<Refusal['reason'] | 'file-gone' | 'held'>([
  'not_running',
  'unsupported',
  'staging_failed',
  'file-gone',
  'held',
])

/** Refusals of the delivery queue that type nothing now and keep the row's place. */
const REFUSAL_REASONS: ReadonlySet<string> = new Set<string>([
  'needs_user',
  'lease_held',
  'no_resume_ref',
  'session_ended',
  'busy',
  'no_archive_yet',
  'invalid_value',
  'turn_ended',
  'input_held',
])

/**
 * The row's fate is lost: the machine took the command and could not prove the text landed, or
 * its history was replaced. `unknown`, never failed (POD-4775), reported once (POD-7911): the
 * mark on the row, the message's move and the event rows commit together in the ending
 * transaction. The text is not written back into the draft: it may still arrive.
 */
async function reportUnconfirmed(
  ctx: CommandEndedContext,
  sessionId: SessionId,
  row: QueuedInboxMessage,
  reason: string,
): Promise<void> {
  const { store } = ctx
  if (!(await store.sync.markQueuedFailureReported(row.id, Date.now()))) return
  const at = new Date().toISOString()
  if (row.sourceMessageId) {
    const message = await store.messages.getMessage(row.sourceMessageId)
    if (message) {
      const outcome = await commitMessages(
        ctx.ledger.writes.system('messages.daemon'),
        async (scope) => await store.messages.markUnknown(scope, message.id, sessionId),
      )
      if (moved(outcome)) {
        await appendMessageTransition(
          store,
          { ...message, deliveryStatus: 'unknown', deliveredTo: sessionId },
          'message.unknown',
          { reason, deliveryConfirmed: false },
          at,
        )
      }
    }
  }
  if (!sentByAPerson(row)) return
  const session = await store.sessions.getSession(sessionId)
  const initialPrompt = isInitialPromptRow(sessionId, row)
  await store.events.appendEvent({
    ts: at,
    kind: initialPrompt ? 'session.initial_prompt_failed' : 'session.input_unconfirmed',
    subject: sessionId,
    payload: {
      sessionId,
      ownerUserId: session?.ownerUserId ?? null,
      text: row.text,
      reason,
      unconfirmed: true,
    },
  })
}

/** A message's saved transition, as the message ledger writes it. */
async function appendMessageTransition(
  store: SessionStore,
  message: MessageRow,
  kind: string,
  extra: Record<string, unknown>,
  ts: string,
): Promise<void> {
  await store.events.appendEvent({
    ts,
    kind,
    subject: message.id,
    payload: {
      messageId: message.id,
      threadId: message.threadId,
      fromKind: message.fromKind,
      ...(message.fromName ? { fromName: message.fromName } : {}),
      ...(message.fromIssue ? { fromIssue: message.fromIssue } : {}),
      ...(message.fromSession ? { fromSession: message.fromSession } : {}),
      toKind: message.toKind,
      ...(message.toId ? { toId: message.toId } : {}),
      kind: message.kind,
      urgency: message.urgency,
      lifecycle: message.lifecycle,
      deliveryStatus: message.deliveryStatus,
      ...(message.hop ? { hop: message.hop } : {}),
      ...(message.clampedFrom ? { clampedFrom: message.clampedFrom } : {}),
      ...(message.deliveredTo ? { deliveredTo: message.deliveredTo } : {}),
      ...extra,
    },
  })
}

/** What one end of a delivery leaves; exported for the tests. */
export type DeliverEndAction = 'next' | 'wait' | 'release' | 'unconfirmed'

/** How an end of `session.deliver` is read (design point 8). `handedOver` decides, not the reason. */
export function deliverEndAction(command: MachineCommandView): DeliverEndAction {
  if (command.state === 'succeeded') return 'next'
  const reason = command.reason ?? ''
  if (!command.handedOver) {
    // Nothing reached the machine. A gone row (refused sender, settled) lets the next one go;
    // every other end (`held`, `prepare-failed`, `body-too-large`, `machine-deleted`, a cancel)
    // keeps the row queued for the next call. A cancel's row is read: a withdraw deleted it.
    if (reason === 'row-gone' || reason.startsWith('sender:')) return 'next'
    return 'wait'
  }
  if (command.state === 'failed' && NO_WRITE_REASONS.has(reason)) return 'release'
  if (command.state === 'failed' && REFUSAL_REASONS.has(reason)) return 'wait'
  return 'unconfirmed'
}

onCommandEnded(SESSION_DELIVER_KIND, async (command, ctx) => {
  const body = deliverBodyOf(command)
  if (!body) return
  const { store } = ctx
  const sessionId = asSessionId(body.sessionId)
  const action = deliverEndAction(command)
  try {
    switch (action) {
      case 'next': {
        const result = SessionDeliverCommandResult.safeParse(command.result)
        if (command.state === 'succeeded' && result.success && 'shellInput' in result.data) {
          // A shell has no driver delivery event: the command's raw terminal write is its end.
          const row = await queuedRow(store, sessionId, body.rowId)
          if (row) {
            await handlers.get(store)?.typed(sessionId, row)
            await store.sync.deleteQueuedMessage(body.rowId)
          }
        }
        break
      }
      case 'release':
        // A refusal proves only THIS try typed nothing: a reservation an earlier try took stays.
        if (!body.recovery) await store.sync.releaseQueuedDelivery(body.rowId, body.attempts ?? 0)
        await scheduleQueuedInputRetry(store)
        return
      case 'wait': {
        // A row withdrawn while its command waited is gone: the next row goes.
        const row = await queuedRow(store, sessionId, body.rowId)
        if (!row) break
        if (
          command.reason === 'needs_user' &&
          (await store.sessions.getSession(sessionId))?.agentKind === 'shell'
        ) {
          // A MENU HOLDS THE SHELL (POD-8383): its machine typed nothing and said so, so the row
          // loses this try's custody and is reported held once. No retry is due: the menu's
          // clearing asks again (`SessionInbox.stateChanged`).
          if (!body.recovery) await store.sync.releaseQueuedDelivery(body.rowId, body.attempts ?? 0)
          await handlers.get(store)?.held(sessionId, row)
          return
        }
        await scheduleQueuedInputRetry(store)
        return
      }
      case 'unconfirmed': {
        const row = await queuedRow(store, sessionId, body.rowId)
        if (row && !body.recovery) {
          await reportUnconfirmed(
            ctx,
            sessionId,
            row,
            "the agent's machine could not confirm the message",
          )
        } else if (row) {
          // A recovery re-asked an id the machine already had (POD-5296): an unproven answer
          // says nothing about that custody, so the message does not move. The row is never sent
          // again by the server; it stays for the machine's delivery event.
          await store.sync.markQueuedFailureReported(row.id, Date.now())
        }
        break
      }
    }
    await ensureDeliverCommands(store, sessionId)
  } catch (error) {
    // Never thrown on (header rule 3b): the retry job takes the session up again.
    log.warn('a delivery end could not be applied in full', {
      id: command.id,
      err: describeError(error),
    })
  }
})

// ---------------------------------------------------------------------------
// Withdraw
// ---------------------------------------------------------------------------

/** What a withdraw did: deleted here, or a `session.retract` asks the machine. */
export type WithdrawOutcome = 'cancelled' | 'waiting'

/**
 * Withdraw one queued row (POD-4776, design point 10), in one transaction. A row no machine
 * holds is deleted here; a delivery command that was not handed over is cancelled with it. A row
 * the machine holds is pulled back by a `session.retract`: only its end settles it.
 */
export async function withdrawQueuedRow(
  store: SessionStore,
  session: Pick<SessionRow, 'id' | 'machineId'>,
  row: Pick<QueuedInboxMessage, 'id' | 'deliveryOwner'>,
  opts: { readonly now?: number } = {},
): Promise<WithdrawOutcome> {
  const sessionId = session.id
  const now = opts.now ?? Date.now()
  return await store.transact(async () => {
    // Only a row no machine ever had is deleted here: one handed on before (attempts above zero)
    // may have been typed by a process that is gone, and only the machine's journal knows.
    const current = await queuedRow(store, sessionId, row.id)
    // Settled or withdrawn meanwhile: its own end told the message.
    if (current === undefined) return 'waiting'
    if (
      current.attempts === 0 &&
      current.deliveryOwner !== 'daemon' &&
      (await store.sync.deleteUnreservedQueuedMessage(row.id))
    ) {
      const open = await store.machineCommands.openOfKindInPartition(
        sessionPartition(sessionId),
        SESSION_DELIVER_KIND,
      )
      if (open && open.afterSeq === null && deliverBodyOf(viewOfRow(open))?.rowId === row.id) {
        await cancelMachineCommand(store, open.id, { now })
      } else {
        await ensureDeliverCommands(store, sessionId, { now })
      }
      return 'cancelled'
    }
    const { next } = await triesOf(store, sessionId, 'retract', row.id)
    try {
      await createMachineCommand(
        store,
        {
          id: next,
          machineId: session.machineId,
          kind: SESSION_RETRACT_KIND,
          partition: sessionPartition(sessionId),
          body: { sessionId, rowId: row.id } satisfies SessionRetractCommandBody,
        },
        { now },
      )
      // It waits for the machine until its hand-over (POD-8292): "withdrawing, waiting for it".
      await store.sync.markQueuedRetract(row.id, 'waiting')
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      log.warn('a withdraw could not be asked of the machine', {
        sessionId,
        rowId: row.id,
        reason: error.refusal,
      })
      // Nothing will ask the machine: the row keeps its state and could not be withdrawn.
      await store.sync.markQueuedRetract(row.id, 'failed')
    }
    return 'waiting'
  })
}

/** The open `session.retract` of a row, when one waits: the row reads "withdrawing". */
export async function openRetractOf(
  store: SessionStore,
  sessionId: SessionId,
  rowId: string,
): Promise<MachineCommandView | undefined> {
  const { tries } = await triesOf(store, sessionId, 'retract', rowId)
  return tries.find((view) => view.endedAt === null)
}

/**
 * How a retract ended. `withdrawn`: the row and the message are withdrawn (`cancelled`) and the
 * next row may go. `tooLate: 'typing'`: the message is on its way in. Anything else (already
 * delivered, failed, unknown, cancelled): the row keeps its state; it could not be withdrawn,
 * which the row says (`retract_state = 'failed'`, POD-8292) until it settles or is withdrawn
 * again.
 */
onCommandEnded(SESSION_RETRACT_KIND, async (command, ctx) => {
  const parsed = SessionRetractCommandBody.safeParse(command.body)
  if (!parsed.success) return
  const { store } = ctx
  const sessionId = asSessionId(parsed.data.sessionId)
  try {
    const result =
      command.state === 'succeeded' ? SessionRetractCommandResult.safeParse(command.result) : null
    if (!result?.success || !result.data.withdrawn) {
      await store.sync.markQueuedRetract(parsed.data.rowId, 'failed')
    }
    if (command.state === 'failed' && command.reason === 'not_running') {
      // The session stopped before its machine was asked (POD-9031): no live queue holds the
      // row. One whose message already ended (read in the inbox) goes, so no resume types it.
      const row = await queuedRow(store, sessionId, parsed.data.rowId)
      const message = row?.sourceMessageId
        ? await store.messages.getMessage(row.sourceMessageId)
        : undefined
      if (row && message && !isMessagePending(message.deliveryStatus)) {
        await store.sync.claimQueuedMessage(row.id)
        await ensureDeliverCommands(store, sessionId)
      }
    }
    if (!result?.success) return
    if (result.data.withdrawn) {
      const row = await store.sync.claimQueuedMessage(parsed.data.rowId)
      if (row?.sourceMessageId)
        await settleMessage(ctx, sessionId, row.sourceMessageId, 'cancelled')
      await ensureDeliverCommands(store, sessionId)
      return
    }
    if (result.data.tooLate === RetractTooLate.enum.typing) {
      const row = await queuedRow(store, sessionId, parsed.data.rowId)
      if (row?.sourceMessageId) await settleMessage(ctx, sessionId, row.sourceMessageId, 'typing')
    }
  } catch (error) {
    log.warn('a retract end could not be applied in full', {
      id: command.id,
      err: describeError(error),
    })
  }
})

/** The message moves as the message ledger moves it on a withdraw's answer (POD-4776). */
async function settleMessage(
  ctx: CommandEndedContext,
  sessionId: SessionId,
  messageId: string,
  to: 'cancelled' | 'typing',
): Promise<void> {
  await moveWithdrawnMessage(
    ctx.store,
    ctx.ledger.writes.system('messages.daemon'),
    sessionId,
    messageId,
    to,
  )
}

/**
 * A withdrawn row's message moves with `writer`, and its transition is saved: `cancelled` when
 * the row was withdrawn before it was typed, `typing` when it was too late. `onlyFrom` moves it
 * only from that status. Rows only: a stop moves the message of a row it deleted, or one the
 * server still holds, in its create's unit of work (POD-8016).
 */
export async function moveWithdrawnMessage(
  store: SessionStore,
  writer: Parameters<typeof commitMessages>[0],
  sessionId: SessionId,
  messageId: string,
  to: 'cancelled' | 'typing',
  onlyFrom?: MessageRow['deliveryStatus'],
): Promise<void> {
  const outcome = await commitMessages(writer, async (scope) =>
    to === 'cancelled'
      ? await store.messages.markCancelled(scope, messageId, onlyFrom ? { onlyFrom } : {})
      : await store.messages.markTyping(scope, messageId),
  )
  if (!moved(outcome)) return
  const message = await store.messages.getMessage(messageId)
  if (message) {
    await appendMessageTransition(
      store,
      to === 'typing' ? { ...message, deliveredTo: message.deliveredTo ?? sessionId } : message,
      to === 'cancelled' ? 'message.cancelled' : 'message.typing',
      {},
      new Date().toISOString(),
    )
  }
}

/** For the result's shape in tests. */
export const sessionDeliverResultOf = (command: MachineCommandView) =>
  SessionDeliverCommandResult.safeParse(command.result)
