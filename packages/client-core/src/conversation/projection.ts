import type { TranscriptTag } from '@podium/model'
import { deadLetterDeliveryLine, MessageDelivery, readDeliveryStatus } from '@podium/model'
import type { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import type { ConversationFile, ConversationMessage } from './contracts'

/** Where a retract of a bubble stands; see {@link ConversationBubble.retract}. */
export type ConversationRetract = 'requested' | 'waiting-for-machine' | 'too-late' | 'failed'

/**
 * A message this device is sending, from the composer until the server's
 * record of it arrives (POD-4764). After that the record says where it stands.
 */
export interface ConversationPendingTurn {
  /** Immutable dispatch choice, retained with the send for retries. */
  backend?: import('./contracts').ConversationBackendChoice
  id: string
  /** The message id the composer minted: the outbox entry, the server row and
   *  the synced record all carry it. */
  deliveryId: string
  text: string
  /** Exact payload delivered to the agent. Retry never reconstructs it from `text`. */
  wire: string
  at: number
  /** Transcript tail when this device sent it. Null means an empty transcript;
   * undefined is an older/restored send whose position was not captured. */
  afterTranscriptId?: string | null
  state: 'sending' | 'queued' | 'sent' | 'failed' | 'interrupted' | 'retracted'
  kind: 'message' | 'offer'
  error?: string
  /** False when a failed turn cannot succeed by being sent again as it is — the
   *  server refused these words, rather than never receiving them (POD-4762).
   *  Absent means a retry may work. */
  retryable?: boolean
  /** Out-of-band staged attachment refs delivered with this turn (POD-2408).
   *  Opaque here: the adapter's `deliver` is what puts them on the wire. */
  attachments?: readonly RuntimeAttachmentRef[]
  /** 1-based position the authority returned when this send entered its FIFO. */
  queuePosition?: number
  tags?: TranscriptTag[]
  toolPaths?: string[]
  files?: readonly ConversationFile[]
  /**
   * How the bubble learns the agent has the message. By default (`record`) from
   * the server's synced record: the bubble leaves when the history entry the
   * record names is on screen. A recordless send
   * leaves when the next user entry appears (`next-user-item`), whatever its
   * text. A creation prompt (`initial-prompt`)
   * adopts its marked record when it arrives, or settles on its user echo
   * when the harness took it on argv and made no record.
   */
  reconcile?: 'record' | 'next-user-item' | 'initial-prompt'
}

/** What a bubble says about delivery. */
export type ConversationBubbleState =
  /** Leaving this device. */
  | 'sending'
  /** The server holds it: waiting its turn, for the session to wake, or for its machine. */
  | 'queued'
  /** Handed on toward the agent (its machine holds it, `atMachine`), or confirmed and about to
   *  show in the history. */
  | 'sent'
  /** The agent program has it, but it is not yet in the agent's history
   *  (POD-4885): still on its way, and past retracting. */
  | 'accepted'
  /** Did not go (this device gave up) or will not arrive (the server says so). */
  | 'failed'
  /** Nobody can say whether it arrived. */
  | 'unknown'
  | 'interrupted'
  /** Taken back before the agent's machine started typing it (POD-4776). */
  | 'retracted'

/** One bubble below the transcript. */
export interface ConversationBubble extends Omit<ConversationPendingTurn, 'state'> {
  state: ConversationBubbleState
  /** A later server record's exact echo, used for restored notices with no
   * local anchor. Only server record times are compared to derive it. */
  beforeTranscriptId?: string
  /** The server's record of the message, once the feed carries it. */
  record?: ConversationMessage
  /** The sender may still take it back: its status still allows a retract to
   *  win, and none was asked for yet (POD-4776). */
  retractable: boolean
  /**
   * Where a retract of it stands (POD-4776): asked and still on its way to the
   * agent's machine (`requested`), asked and waiting for that machine to come
   * back (`waiting-for-machine`, POD-8292), answered too late — the machine had
   * already started typing it (`too-late`) — or ended with no answer
   * (`failed`: it could not be withdrawn). A retract that won is the
   * `retracted` state. Absent when nobody asked.
   */
  retract?: ConversationRetract
  /** Its session's machine holds it (POD-8292): "sent to <machine>". */
  atMachine?: true
  /** Why the server cannot hand it on yet (POD-8292), as the server named it. */
  waitingReason?: string
  /** Why this device's retract of it did not go through. */
  retractError?: string
  /** A failed or unknown message the SERVER holds: the way on is "send again"
   *  (a new message, by the user's choice) or dismissing the notice — never a
   *  resend of this one. Absent for a send this device never got through. */
  notice?: 'failed' | 'unknown'
}

export interface ConversationProjectionInput {
  readonly turns: readonly ConversationPendingTurn[]
  /** This session's records, as the feed carries them. */
  readonly records: readonly ConversationMessage[]
  /** Membership maintained when the transcript changes; projecting bubbles
   * asks only about the history entries named by their records. */
  readonly transcriptIds: Pick<ReadonlySet<string>, 'has'>
  /** Records this view saw before they were confirmed: only those may show a
   *  bubble once confirmed (an older confirmed record is history). */
  readonly seenOpen: ReadonlySet<string>
  /** Entries this view already rendered remain acknowledged after windowing. */
  readonly seenHistory?: ReadonlySet<string>
  /** A named compaction receipt also needs its grouped manual trigger. */
  readonly receiptIsProven?: (record: ConversationMessage) => boolean
  /** Message ids being dismissed right now: hidden meanwhile. */
  readonly hidden: ReadonlySet<string>
  /** This device's retracts still waiting for their answer to reach the record,
   *  and the ones that failed with why (POD-4776). */
  readonly retracting?: ReadonlyMap<string, { error?: string }>
}

/** A retract can still win: the lifecycle lets the status move to `cancelled`. */
const statusAllowsRetract = (status: ConversationMessage['status']): boolean =>
  MessageDelivery.canMove(status, 'cancelled')

/** A local send the server may hold and has not confirmed. */
const LOCAL_RETRACTABLE = new Set<ConversationPendingTurn['state']>(['sending', 'queued', 'sent'])

function retractOf(record: ConversationMessage): ConversationBubble['retract'] {
  if (!record.retractRequestedAt || record.status === 'cancelled') return undefined
  if (statusAllowsRetract(record.status)) {
    // Its queued row says where the machine's withdraw stands (POD-8292).
    if (record.queue?.retract === 'failed') return 'failed'
    if (record.queue?.retract === 'waiting') return 'waiting-for-machine'
    return 'requested'
  }
  if (
    record.status === 'typing' ||
    record.status === 'typed' ||
    record.status === 'accepted' ||
    record.status === 'confirmed'
  ) {
    return 'too-late'
  }
  // Failed or expired: its notice already says what happened.
  return undefined
}

function recordState(record: ConversationMessage): ConversationBubbleState {
  switch (record.status) {
    case 'stored':
    case 'dispatched':
      // In its session's queue (POD-8292): on the server until a delivery hands it to the
      // machine. A handed-on message no queue carries is on its way.
      if (record.queue) return record.queue.atMachine ? 'sent' : 'queued'
      return record.status === 'stored' ? 'queued' : 'sent'
    case 'reached-machine':
    case 'typing':
    case 'typed':
    case 'confirmed':
      return 'sent'
    case 'accepted':
      return 'accepted'
    case 'failed':
    case 'expired':
      return 'failed'
    case 'unknown':
      return 'unknown'
    case 'cancelled':
      return 'retracted'
  }
}

/**
 * Whether a record still needs a bubble: its sender has not dismissed its
 * notice, its history entry is not on screen, and — once confirmed — this view
 * watched it go out and the machine named the entry it became. A confirmed
 * record naming nothing has no id to wait for, so the history shows it without
 * a bubble; no text is ever compared.
 */
function recordShows(
  record: ConversationMessage,
  onScreen: Pick<ReadonlySet<string>, 'has'>,
  seenOpen: ReadonlySet<string>,
  seenHistory?: ReadonlySet<string>,
  receiptIsProven?: (record: ConversationMessage) => boolean,
): boolean {
  // Only a read by id carries a dismissal (POD-4811): the feed lets one go.
  if (record.noticeDismissedAt !== undefined) return false
  // The authoritative terminal outcome wins even if a history receipt was
  // previously shown. A contradictory receipt must never erase a failure.
  if (record.status === 'failed' || record.status === 'expired' || record.status === 'cancelled')
    return true
  if (
    record.transcriptItem &&
    (seenHistory?.has(record.transcriptItem.id) ||
      (onScreen.has(record.transcriptItem.id) && receiptIsProven?.(record) !== false))
  )
    return false
  if (record.status !== 'confirmed') return true
  return record.transcriptItem !== undefined && seenOpen.has(record.id)
}

function failureOf(record: ConversationMessage): string {
  if (record.status === 'expired') return 'not delivered · it waited too long'
  return deadLetterDeliveryLine(record.reason)
}

function fromRecord(received: ConversationMessage): ConversationBubble {
  // A record read by id arrives without a schema, and a newer server may name a
  // status this build does not know (POD-4885): read it as still on its way,
  // never let it reach the lifecycle table, which has no row for it.
  const record =
    readDeliveryStatus(received.status) === received.status
      ? received
      : { ...received, status: readDeliveryStatus(received.status) }
  const state = recordState(record)
  return {
    id: record.id,
    deliveryId: record.id,
    text: record.body,
    wire: record.body,
    at: Date.parse(record.createdAt) || 0,
    kind: 'message',
    ...(record.attachments?.length
      ? {
          files: record.attachments.map((attachment) => ({
            path: attachment.filename,
            kind: attachment.kind,
            ...(attachment.id ? { attachmentId: attachment.id } : {}),
          })),
        }
      : {}),
    state,
    record,
    retractable: statusAllowsRetract(record.status) && !record.retractRequestedAt,
    ...(retractOf(record) ? { retract: retractOf(record) } : {}),
    ...(state === 'sent' && record.queue?.atMachine ? { atMachine: true as const } : {}),
    ...(state === 'queued' && record.queue?.waitingReason
      ? { waitingReason: record.queue.waitingReason }
      : {}),
    ...(state === 'failed' ? { notice: 'failed' as const, error: failureOf(record) } : {}),
    ...(state === 'unknown' ? { notice: 'unknown' as const } : {}),
  }
}

/**
 * THE BUBBLES, BY ID (POD-4764). A local turn until the server's record of it
 * arrives, then the record; a record this device never sent (another device,
 * or a send from before a reload) is a bubble of its own. A bubble leaves when
 * the history entry its record names is on screen. Nothing here reads the text
 * of a transcript item.
 */
export function projectConversation(input: ConversationProjectionInput): ConversationBubble[] {
  const onScreen = input.transcriptIds
  const byId = new Map(input.records.map((record) => [record.id, record]))
  const bubbles: ConversationBubble[] = []
  const covered = new Set<string>()
  const retracting = input.retracting ?? new Map<string, { error?: string }>()
  /** This device's retract in flight shows as asked until the record says so. */
  const withLocalRetract = (bubble: ConversationBubble): ConversationBubble => {
    const local = retracting.get(bubble.deliveryId)
    if (local === undefined) return bubble
    if (local.error !== undefined) return { ...bubble, retractError: local.error }
    return { ...bubble, retractable: false, retract: bubble.retract ?? 'requested' }
  }
  for (const turn of input.turns) {
    covered.add(turn.deliveryId)
    if (input.hidden.has(turn.deliveryId)) continue
    const record = byId.get(turn.deliveryId)
    if (turn.state === 'retracted') {
      // Taken back on this device's word: it stays as the answer, whatever
      // the feed does with the record now.
      bubbles.push({ ...turn, retractable: false })
      continue
    }
    if (record === undefined) {
      bubbles.push(
        withLocalRetract({
          ...turn,
          retractable: turn.reconcile !== 'initial-prompt' && LOCAL_RETRACTABLE.has(turn.state),
        }),
      )
      continue
    }
    if (!recordShows(record, onScreen, input.seenOpen, input.seenHistory, input.receiptIsProven))
      continue
    const fromServer = withLocalRetract(fromRecord(record))
    bubbles.push(
      turn.state === 'interrupted'
        ? { ...fromServer, ...turn, state: 'interrupted', record, retractable: false }
        : {
            ...fromServer,
            id: turn.id,
            text: turn.text,
            wire: turn.wire,
            at: turn.at,
            ...(turn.afterTranscriptId !== undefined
              ? { afterTranscriptId: turn.afterTranscriptId }
              : {}),
            kind: turn.kind,
            ...(turn.tags ? { tags: turn.tags } : {}),
            ...(turn.files ? { files: turn.files } : {}),
            ...(turn.attachments ? { attachments: turn.attachments } : {}),
            ...(turn.queuePosition !== undefined && fromServer.state === 'queued'
              ? { queuePosition: turn.queuePosition }
              : {}),
          },
    )
  }
  for (const record of input.records) {
    if (covered.has(record.id) || input.hidden.has(record.id)) continue
    if (!recordShows(record, onScreen, input.seenOpen, input.seenHistory, input.receiptIsProven))
      continue
    bubbles.push(withLocalRetract(fromRecord(record)))
  }
  // A restored notice may predate messages already confirmed in the transcript.
  // Its server record and the confirmed record share a clock; the phone's send
  // time and the agent transcript timestamps do not.
  const restored = bubbles.filter(
    (bubble) => bubble.afterTranscriptId === undefined && bubble.record,
  )
  if (restored.length) {
    const echoes = input.records
      .filter(
        (record) =>
          record.status === 'confirmed' &&
          record.transcriptItem &&
          onScreen.has(record.transcriptItem.id),
      )
      .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
    for (const bubble of restored) {
      const createdAt = Date.parse(bubble.record?.createdAt ?? '')
      const next = echoes.find((record) => Date.parse(record.createdAt) > createdAt)
      if (next?.transcriptItem) bubble.beforeTranscriptId = next.transcriptItem.id
    }
  }
  return bubbles.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id))
}

/** Address an unresolved send in a transcript without sorting transcript rows
 * or comparing timestamps from different machines. The viewport keeps its
 * settled row indices; it draws the bubble just before the returned slot. */
export function conversationBubblePosition(
  bubble: Pick<ConversationBubble, 'afterTranscriptId' | 'beforeTranscriptId'>,
  positionOfItem: (id: string) => number | undefined,
): number | undefined {
  if (bubble.beforeTranscriptId !== undefined) {
    const before = positionOfItem(bubble.beforeTranscriptId)
    if (before !== undefined) return before
  }
  if (bubble.afterTranscriptId === null) return 0
  if (bubble.afterTranscriptId !== undefined) {
    const after = positionOfItem(bubble.afterTranscriptId)
    if (after !== undefined) return after + 1
  }
  return undefined
}
