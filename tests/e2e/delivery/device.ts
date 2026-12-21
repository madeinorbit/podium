/**
 * A DEVICE, WITHOUT THE PIXELS (POD-4779).
 *
 * What a phone or a browser tab does with a chat message, assembled from the
 * same client-core pieces the apps assemble — not a re-implementation of them:
 *
 *  - the kernel outbox (`openKernelEngineOutbox`) over a store that outlives the
 *    device's process, so a RELOAD finds what the last life queued;
 *  - `sendChatThroughOutbox` under an id minted before the first attempt, the
 *    one chat send path both apps take since POD-4762;
 *  - a `Conversation` per session, wired as `the shared React useConversation hook` wires
 *    it (deliver through the outbox, retract, discard, dismiss, and the
 *    catch-up by id on start and on every reconnect, POD-4811), fed by a real
 *    `/client` socket following the item store (`transcriptSubscribe` /
 *    `transcriptItems` / `transcriptFollowing`, POD-9057), and by the metadata
 *    feed's `message` records (POD-4764) on a real `/feed` socket (the Sync
 *    child's, POD-7769) for where each sent message stands — pushed, never
 *    polled. The device's connection is its request socket, as the apps' is the
 *    hub's: down when it closes, back when it opens again.
 *
 * The network is the device's own: `setOnline(false)` fails every request and
 * closes the socket, exactly what a phone in a tunnel sees. A server restart is
 * NOT an offline device — the device stays "online" and its requests fail
 * until the server answers again, which is what a browser sees.
 */

import { randomUUID } from 'node:crypto'
import {
  Conversation,
  type ConversationBubbleState,
  type ConversationPendingTurn,
  type ConversationRecords,
  DraftStore,
  discardChatThroughOutbox,
  OutboxSettlements,
  outboxChatSends,
  type Sends,
  sendChatThroughOutbox,
  type TranscriptLog,
} from '@podium/client-core/conversation'
import { type EngineOutbox, openKernelEngineOutbox } from '@podium/client-core/runtime-root'
import { HttpDeltaSource } from '@podium/client-core/sync-stream'
import type { TranscriptFollowEvent } from '@podium/client-core/transcript'
import { here } from '@podium/client-graph/lookup'
import { ingestMessageRecords } from '@podium/client-graph/message-models'
import { MobxPool } from '@podium/client-graph/pool'
import {
  asMutationId,
  type MessageRecordWire,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type MetadataChangeLenient,
  TRPC_REQUEST_HEADERS,
} from '@podium/protocol'
import { InMemoryOutboxStore } from '@podium/sync/outbox'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import WebSocket from 'ws'
import type { AppRouter } from '../../../apps/server/src/router'
import { liveDial } from '../../../apps/server/src/test-support/live-dial'

export type DeviceApi = ReturnType<typeof createTRPCClient<AppRouter>>

/** Everything a device's storage keeps across a reload. */
export interface DeviceDisk {
  readonly outbox: InMemoryOutboxStore
}

export function newDeviceDisk(): DeviceDisk {
  return { outbox: new InMemoryOutboxStore([]) }
}

/** What one message looks like on one device's screen. */
export interface MessageOnScreen {
  /** How many bubbles carry this message id — 1 is the only right answer. */
  readonly bubbles: number
  /** What the user is told, in the device's own words. */
  readonly shownAs: 'in-transcript' | `pending:${ConversationBubbleState}` | 'absent'
  /** The words on a failed bubble, when it has some. */
  readonly error?: string
}

/** The id every lane message carries in its text, so a typed prompt, a
 *  transcript entry and a ledger row can all be traced to one message. */
export function messageText(id: string, label: string): string {
  return `[${id}] ${label}`
}

const MESSAGE_ID_IN_TEXT = /\[(msg_[0-9a-f-]+)\]/g

export function messageIdsIn(text: string): string[] {
  return [...text.matchAll(MESSAGE_ID_IN_TEXT)].map((match) => match[1] as string)
}

/** One change row as either wire spells it: v1 keys the target `id`, v2
 *  `entityId`, and v2 may `evict` a row this principal can no longer see. */
interface FeedRow {
  readonly seq: number
  readonly entity: string
  readonly id?: string
  readonly entityId?: string
  readonly op: string
  readonly value?: unknown
}

/**
 * The `message` records this device's feed carries (POD-4764), folded from
 * the pushed `feedDelta` frames after one
 * catch-up read. Each session's conversation borrows its records directly
 * from this fixture's pushed-feed owner.
 */
export class RecordsView {
  private byRowId = new Map<string, string>()
  private readonly pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.now() })
  readonly messageRecords = {
    read: (id: string) => here(this.pool.model('messageRecord', id)),
    ingest: (rows: readonly MessageRecordWire[]) => ingestMessageRecords(this.pool, rows),
  }
  dispose(): void {
    this.pool.dispose()
  }
  private snapshot: { messageRecords: readonly MessageRecordWire[] } = { messageRecords: [] }
  private readonly listeners = new Set<() => void>()
  cursor = 0
  forSession(sessionId: SessionId): ConversationRecords {
    let source = this.snapshot
    let mine = source.messageRecords.filter((record) => record.sessionId === sessionId)
    return {
      getSnapshot: () => {
        if (source !== this.snapshot) {
          source = this.snapshot
          mine = source.messageRecords.filter((record) => record.sessionId === sessionId)
        }
        return mine
      },
      subscribe: (listener) => {
        this.listeners.add(listener)
        return () => {
          this.listeners.delete(listener)
        }
      },
    }
  }

  apply(changes: readonly (FeedRow | MetadataChangeLenient)[], through: number): void {
    let touched = false
    for (const change of changes as readonly FeedRow[]) {
      if (change.seq <= this.cursor) continue
      const rowId = change.entityId ?? change.id
      if (change.entity !== 'message' || rowId === undefined) continue
      touched = true
      if (change.op === 'upsert' && change.value) {
        const record = change.value as MessageRecordWire
        this.byRowId.set(rowId, record.id)
        ingestMessageRecords(this.pool, [record])
      } else {
        const id = this.byRowId.get(rowId)
        this.byRowId.delete(rowId)
        if (id && ![...this.byRowId.values()].includes(id))
          this.pool.apply({
            type: 'update',
            rows: [{ kind: 'messageRecord', id, value: undefined }],
          })
      }
    }
    this.cursor = Math.max(this.cursor, through)
    if (!touched) return
    this.snapshot = {
      messageRecords: [...new Set(this.byRowId.values())].flatMap((id) => {
        const record = this.messageRecords.read(id)
        return record ? [record as MessageRecordWire] : []
      }),
    }
    for (const listener of this.listeners) listener()
  }

  /**
   * One pushed `feedDelta`. Applied only when its range starts at or below this
   * view's cursor; one that starts above it would certify rows this view never
   * received (the catch-up read still in flight when the socket's first frame
   * arrives, or a lost frame). That frame is not applied, and `false` tells the
   * caller to read the gap by cursor: the real Replica's rule (D13, a delta is
   * accepted iff it starts at the cursor, otherwise heal). A view that moved its
   * cursor past the gap would skip those rows when the read brought them.
   */
  applyPushed(frame: { fromSeq?: number; seq?: number; changes: readonly FeedRow[] }): boolean {
    if (frame.fromSeq !== undefined && frame.fromSeq > this.cursor) return false
    this.apply(frame.changes, frame.seq ?? this.cursor)
    return true
  }

  /** Every record, keyed as the feed keys it — for a lane's own assertions. */
  all(): readonly MessageRecordWire[] {
    return this.snapshot.messageRecords
  }
}

export interface DeviceOptions {
  readonly name: string
  readonly serverPort: number
  /** The operator's login cookie, on every request and socket. */
  readonly cookie: string
  readonly sessionIds: readonly SessionId[]
  readonly disk: DeviceDisk
}

export class Device {
  readonly name: string
  readonly api: DeviceApi
  private online = true
  /** tRPC procedures whose NEXT answer is lost after the server handled it. */
  private readonly loseAnswers: string[] = []
  /** Answers actually lost — so a lane can prove its own setup fired. */
  answersLost = 0
  /** Requests this device made, per tRPC procedure. */
  readonly calls = new Map<string, number>()
  private readonly onlineListeners = new Set<() => void>()
  /** Whether the socket is up — what the apps read from the hub's health. */
  private connected = false
  private readonly connectionListeners = new Set<(connected: boolean) => void>()
  private readonly settlements = new OutboxSettlements()
  private outbox: EngineOutbox | undefined
  private readonly transcripts = new Map<SessionId, TranscriptLog>()
  private readonly conversations = new Map<SessionId, Conversation>()
  /** Follow observers by session (POD-9057): one shared transcriptSubscribe per session. */
  private readonly follows = new Map<
    SessionId,
    Set<{ fromRev: () => number; listener: (event: TranscriptFollowEvent) => void }>
  >()
  private drafts: DraftStore | undefined
  private records = new RecordsView()
  private readonly deltaSource: HttpDeltaSource
  private feedIdentity: { feedId: string; epoch: string } | undefined
  private socket: WebSocket | undefined
  private socketTimer: ReturnType<typeof setTimeout> | undefined
  /** The saved-data socket (`/feed`), beside the request socket. */
  private feedSocket: WebSocket | undefined
  private feedTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private nextId: string | undefined
  /** Frames this device's socket received, by type — the first thing to read
   *  when a screen looks wrong. */
  readonly socketFrames = new Map<string, number>()
  /** The feed read by cursor in flight, and whether another must follow it. */
  private catchingUp: Promise<void> | undefined
  private catchUpAgain = false
  /** Sends this life started and has not yet seen settle. */
  private readonly inFlight = new Set<Promise<unknown>>()

  private constructor(private readonly options: DeviceOptions) {
    this.name = options.name
    const gatedFetch: typeof fetch = async (input, init) => {
      if (!this.online) throw new TypeError('fetch failed (device offline)')
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const procedures = new Set(new URL(url).pathname.replace(/^\/trpc\//, '').split(','))
      // The kernel sends logical commands through sync.submit. Fault injection
      // names the command, so it still loses THIS send's acknowledged answer,
      // including when another command shares the tRPC batch.
      if (procedures.has('sync.submit') && typeof init?.body === 'string') {
        const commands = (value: unknown): void => {
          if (!value || typeof value !== 'object') return
          const row = value as Record<string, unknown>
          if (typeof row.command === 'string') procedures.add(row.command)
          else for (const nested of Object.values(row)) commands(nested)
        }
        commands(JSON.parse(init.body))
      }
      for (const procedure of procedures)
        this.calls.set(procedure, (this.calls.get(procedure) ?? 0) + 1)
      const response = await fetch(input, init)
      const lose = this.loseAnswers.findIndex((procedure) => procedures.has(procedure))
      if (lose >= 0) {
        // The request reached the server and did its work; the answer is what
        // goes missing — the one failure a sender cannot tell from a lost request.
        this.loseAnswers.splice(lose, 1)
        this.answersLost += 1
        throw new TypeError('fetch failed (answer lost)')
      }
      return response
    }
    this.api = createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `http://127.0.0.1:${options.serverPort}/trpc`,
          fetch: gatedFetch,
          headers: { ...TRPC_REQUEST_HEADERS, cookie: options.cookie },
        }),
      ],
    })
    this.deltaSource = new HttpDeltaSource({
      origin: `http://127.0.0.1:${options.serverPort}`,
      streamingFetch: {
        fetch: gatedFetch,
        headers: () => ({ cookie: options.cookie }),
      },
    })
  }

  static async open(options: DeviceOptions): Promise<Device> {
    const device = new Device(options)
    await device.boot()
    return device
  }

  /** One life of the app: queue, conversations and socket, over the device's disk. */
  private async boot(): Promise<void> {
    const create = await openKernelEngineOutbox({
      store: this.options.disk.outbox,
      principal: 'delivery-outage-operator',
      api: this.api as never,
      onDegraded: (detail) => {
        throw detail instanceof Error ? detail : new Error(String(detail))
      },
    })
    const outbox = create({
      api: this.api as never,
      replica: {} as never,
      notices: { error: () => {}, info: () => {} } as never,
      onSettled: (mutationId, settlement) => this.settlements.settle(mutationId, settlement),
      isOnline: () => this.online,
      onlineEvents: {
        add: (listener) => this.onlineListeners.add(listener),
        remove: (listener) => this.onlineListeners.delete(listener),
      },
    })
    outbox.attach()
    this.outbox = outbox
    this.drafts = new DraftStore({
      storage: { get: () => null, set: () => {} },
      hub: {
        on: () => () => {},
        sendDraftEdit: () => false,
        connectionHealth: () => ({ status: 'down', since: Date.now() }),
      } as never,
    })
    for (const sessionId of this.options.sessionIds) {
      // What a reload restores (the shared React useConversation hook): every send the outbox still
      // holds comes back as the bubble it was, and the conversation waits on it.
      const held: ConversationPendingTurn[] = outboxChatSends(outbox, sessionId).map(
        (send, index) => ({
          id: `outbox-${index}-${send.mutationId}`,
          deliveryId: send.mutationId,
          text: send.text,
          wire: send.text,
          at: send.queuedAt,
          state: send.state,
          kind: 'message',
          ...(send.failure ? { error: send.failure.message } : {}),
        }),
      )
      const conversation = new Conversation({
        sessionId,
        drafts: this.drafts,
        connection: {
          connected: () => this.connected,
          subscribe: (listener) => {
            this.connectionListeners.add(listener)
            return () => {
              this.connectionListeners.delete(listener)
            }
          },
        },
        transcript: {
          source: {
            read: (request) => this.api.sessions.transcriptRead.query(request),
            follow: (sessionId, fromRev, listener) => {
              let observers = this.follows.get(sessionId)
              if (!observers) {
                observers = new Set()
                this.follows.set(sessionId, observers)
              }
              const observer = { fromRev, listener }
              observers.add(observer)
              this.subscribeTranscript(sessionId)
              return {
                refollow: () => {
                  if (this.follows.get(sessionId)?.has(observer))
                    this.subscribeTranscript(sessionId)
                },
                close: () => {
                  const current = this.follows.get(sessionId)
                  if (!current?.delete(observer)) return
                  if (current.size > 0) return
                  this.follows.delete(sessionId)
                  if (this.socket?.readyState === WebSocket.OPEN)
                    this.socket.send(JSON.stringify({ type: 'transcriptUnsubscribe', sessionId }))
                },
              }
            },
          },
        },
        sends: {
          initialPending: held,
          createDeliveryId: () => {
            const id = this.nextId ?? `msg_${randomUUID()}`
            this.nextId = undefined
            return id
          },
          deliver: (turn) =>
            this.track(
              sendChatThroughOutbox(
                { outbox, settlements: this.settlements },
                { sessionId, text: turn.wire, wake: false },
                asMutationId(turn.deliveryId),
              ),
            ),
          records: this.records.forSession(sessionId),
          messageRecords: this.records.messageRecords,
          lookupRecords: (ids) =>
            this.api.messages.records.query({ ids: [...ids] }).then((answer) => answer.records),
          retract: (id) =>
            this.api.messages.cancel.mutate({ id }).then((message) => message.deliveryStatus),
          discard: (deliveryId) => discardChatThroughOutbox(outbox, asMutationId(deliveryId)),
          dismissNotice: (id) =>
            this.api.messages.dismissNotice.mutate({ id }).then(() => undefined),
        },
      })
      this.transcripts.set(sessionId, conversation.transcript)
      this.conversations.set(sessionId, conversation)
      conversation.start()
    }
    await this.catchUp()
    this.openSocket()
  }

  /** The HTTP feed read a reconnecting client heals through:
   *  everything after this device's cursor, then the pushed frames carry on.
   *  One read at a time; one asked for meanwhile runs after it, so it starts
   *  after the request (a pushed frame's gap is read past that frame). */
  private catchUp(): Promise<void> {
    if (this.catchingUp) {
      this.catchUpAgain = true
      return this.catchingUp
    }
    const run = (async () => {
      try {
        do {
          this.catchUpAgain = false
          await this.readAfterCursor()
        } while (this.catchUpAgain && !this.closed)
      } finally {
        this.catchingUp = undefined
      }
    })()
    this.catchingUp = run
    return run
  }

  private async readAfterCursor(): Promise<void> {
    if (this.closed || !this.online || !this.feedIdentity) return
    try {
      const result = await this.deltaSource.changesRange({
        ...this.feedIdentity,
        seq: this.records.cursor,
      })
      if (!(Symbol.asyncIterator in result)) return
      for await (const frame of result) {
        if (frame.kind !== 'delta') continue
        this.records.apply(
          frame.changes.map((change) => ({ ...change, value: change.payload })),
          frame.seq,
        )
      }
    } catch {
      // Offline or restarting: the next socket open reads again.
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.finally(() => this.inFlight.delete(tracked))
    this.inFlight.add(tracked)
    return tracked
  }

  private openFeedSocket(): void {
    if (this.closed || !this.online || this.feedSocket) return
    const ws = new WebSocket(
      `ws://127.0.0.1:${this.options.serverPort}/feed?v=${CLIENT_WIRE_VERSION}&cap=${CAP_SYNC_HTTP_V1}`,
      { headers: { cookie: this.options.cookie } },
    )
    this.feedSocket = ws
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          clientId: '',
          viewport: { cols: 80, rows: 24, dpr: 1 },
          wireVersion: CLIENT_WIRE_VERSION,
          caps: [CAP_SYNC_HTTP_V1],
        }),
      )
    })
    ws.on('message', (data) => {
      let frame: {
        type?: string
        fromSeq?: number
        seq?: number
        feedId?: string
        epoch?: string
        changes?: FeedRow[]
      }
      try {
        frame = JSON.parse(String(data)) as typeof frame
      } catch {
        return
      }
      const key = `feed:${frame.type ?? '?'}`
      this.socketFrames.set(key, (this.socketFrames.get(key) ?? 0) + 1)
      if (frame.type === 'feedResume' && frame.feedId && frame.epoch) {
        this.feedIdentity = { feedId: frame.feedId, epoch: frame.epoch }
        void this.catchUp()
        return
      }
      if (frame.type === 'feedDelta' && Array.isArray(frame.changes)) {
        if (!this.records.applyPushed({ ...frame, changes: frame.changes })) void this.catchUp()
      }
    })
    const lost = (): void => {
      if (this.feedSocket !== ws) return
      this.feedSocket = undefined
      if (this.closed || !this.online) return
      this.feedTimer = setTimeout(() => this.openFeedSocket(), 500)
    }
    ws.on('close', (code, reason) => {
      const key = `feed:close:${code}:${String(reason)}`
      this.socketFrames.set(key, (this.socketFrames.get(key) ?? 0) + 1)
      lost()
    })
    ws.on('error', (error) => {
      const key = `feed:error:${error.message}`
      this.socketFrames.set(key, (this.socketFrames.get(key) ?? 0) + 1)
      lost()
    })
  }

  private emitFollow(sessionId: SessionId, event: TranscriptFollowEvent): void {
    for (const observer of [...(this.follows.get(sessionId) ?? [])]) observer.listener(event)
  }

  /** Follow a conversation again from the lowest rev its observers hold. */
  private subscribeTranscript(sessionId: SessionId): void {
    const observers = this.follows.get(sessionId)
    if (!observers || observers.size === 0) return
    let fromRev = Number.POSITIVE_INFINITY
    for (const observer of observers.values()) fromRev = Math.min(fromRev, observer.fromRev())
    if (!Number.isFinite(fromRev) || fromRev < 0) fromRev = 0
    for (const observer of [...observers]) observer.listener({ kind: 'subscribing' })
    if (this.socket?.readyState !== WebSocket.OPEN) return
    this.socket.send(
      JSON.stringify({
        type: 'transcriptSubscribe',
        sessionId,
        fromRev: Math.floor(fromRev),
      }),
    )
  }

  private openSocket(): void {
    this.openFeedSocket()
    if (this.closed || !this.online || this.socket) return
    const ws = new WebSocket(
      liveDial(
        `ws://127.0.0.1:${this.options.serverPort}/client?v=${CLIENT_WIRE_VERSION}&cap=${CAP_SYNC_HTTP_V1}`,
      ),
      {
        headers: { cookie: this.options.cookie },
      },
    )
    this.socket = ws
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          clientId: '',
          viewport: { cols: 80, rows: 24, dpr: 1 },
          wireVersion: CLIENT_WIRE_VERSION,
          caps: [CAP_SYNC_HTTP_V1],
        }),
      )
      this.setConnected(true)
      for (const sessionId of this.follows.keys()) this.subscribeTranscript(sessionId)
      void this.catchUp()
    })
    ws.on('message', (data) => {
      let frame: {
        type?: string
        sessionId?: string
        items?: TranscriptItem[]
        rev?: number
        seq?: number
        feedId?: string
        epoch?: string
        changes?: FeedRow[]
      }
      try {
        frame = JSON.parse(String(data)) as typeof frame
      } catch {
        return
      }
      this.socketFrames.set(frame.type ?? '?', (this.socketFrames.get(frame.type ?? '?') ?? 0) + 1)
      if (!frame.sessionId) return
      const sessionId = frame.sessionId as SessionId
      if (frame.type === 'transcriptItems' && Array.isArray(frame.items)) {
        this.emitFollow(sessionId, { kind: 'items', items: frame.items })
      } else if (frame.type === 'transcriptFollowing' && typeof frame.rev === 'number') {
        this.emitFollow(sessionId, { kind: 'following', rev: frame.rev })
      } else if (frame.type === 'transcriptReread') {
        this.emitFollow(sessionId, { kind: 'reread' })
      }
    })
    const lost = (): void => {
      if (this.socket !== ws) return
      this.socket = undefined
      this.setConnected(false)
      if (this.closed || !this.online) return
      this.socketTimer = setTimeout(() => this.openSocket(), 500)
    }
    ws.on('close', (code, reason) => {
      this.socketFrames.set(
        `close:${code}:${String(reason)}`,
        (this.socketFrames.get(`close:${code}:${String(reason)}`) ?? 0) + 1,
      )
      lost()
    })
    ws.on('error', (error) => {
      this.socketFrames.set(
        `error:${error.message}`,
        (this.socketFrames.get(`error:${error.message}`) ?? 0) + 1,
      )
      lost()
    })
  }

  /** The next call to `procedure` (e.g. `sessions.sendText`) reaches the
   *  server, and its answer is lost on the way back. */
  loseNextAnswer(procedure: string): void {
    this.loseAnswers.push(procedure)
  }

  private setConnected(connected: boolean): void {
    if (this.connected === connected) return
    this.connected = connected
    for (const listener of this.connectionListeners) listener(connected)
  }

  setOnline(online: boolean): void {
    if (this.online === online) return
    this.online = online
    if (!online) {
      this.socket?.terminate()
      this.socket = undefined
      this.feedSocket?.terminate()
      this.feedSocket = undefined
      this.setConnected(false)
      return
    }
    this.openSocket()
    for (const listener of this.onlineListeners) listener()
  }

  /**
   * Type `label` into one session's composer and press send. Resolves with the
   * message id as soon as the send STARTED; `settled` resolves when the device
   * heard the server's answer or gave up.
   */
  send(sessionId: SessionId, label: string): { id: string; settled: Promise<void> } {
    const conversation = this.conversation(sessionId)
    const id = `msg_${randomUUID()}`
    this.nextId = id
    const settled = conversation.sends.submit({ text: messageText(id, label) }).then(
      () => undefined,
      () => undefined,
    )
    return { id, settled }
  }

  /** The user's retry of a failed bubble — the same message, the same id. */
  async retry(sessionId: SessionId, messageId: string): Promise<void> {
    const bubble = this.bubble(sessionId, messageId)
    if (!bubble) throw new Error(`${this.name}: no bubble for ${messageId} to retry`)
    await this.conversation(sessionId)
      .sends.retry(bubble.id)
      .catch(() => undefined)
  }

  /** Retract a queued message by its id — from ANY device, as the web does
   *  from the queued bubble's menu. */
  async retract(sessionId: SessionId, messageId: string): Promise<void> {
    // A person retracts what they SEE: on a device that did not send it, the
    // bubble appears when the feed carries the record — wait for it, as they would.
    const deadline = Date.now() + 15_000
    let bubble = this.bubble(sessionId, messageId)
    while (!bubble && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      bubble = this.bubble(sessionId, messageId)
    }
    if (!bubble) {
      throw new Error(
        `${this.name}: no bubble for ${messageId} to retract (frames: ${JSON.stringify([...this.socketFrames])}, records: ${this.records.all().length})`,
      )
    }
    await this.conversation(sessionId)
      .sends.retract(bubble.id)
      .catch(() => undefined)
  }

  private bubble(sessionId: SessionId, messageId: string) {
    return this.conversation(sessionId).sends.bubbles.find(
      (candidate) => candidate.deliveryId === messageId,
    )
  }

  /** The `message` records this device's feed carries right now. */
  messageRecords(): readonly MessageRecordWire[] {
    return this.records.all()
  }

  /** Close the app and open it again over the same disk. */
  async reload(): Promise<void> {
    this.teardown()
    this.closed = false
    await this.boot()
  }

  conversation(sessionId: SessionId): Conversation {
    const conversation = this.conversations.get(sessionId)
    if (!conversation) throw new Error(`${this.name}: no conversation for ${sessionId}`)
    return conversation
  }

  /** The chat sends this device's queue still holds for a session: `sending`
   *  (no answer yet) or `failed` (gave up — the user's "not sent"). */
  heldSends(sessionId: SessionId): { mutationId: string; state: 'sending' | 'failed' }[] {
    const outbox = this.outbox
    if (!outbox) return []
    return outboxChatSends(outbox, sessionId).map((send) => ({
      mutationId: send.mutationId,
      state: send.state === 'failed' ? 'failed' : 'sending',
    }))
  }

  /** Catch up on the feed now, as a reconnecting client does. */
  async refresh(): Promise<void> {
    await this.catchUp()
  }

  /** Every message id this device shows for a session, and how. */
  screen(sessionId: SessionId): Map<string, MessageOnScreen> {
    return bubblesOf(
      this.conversation(sessionId).sends,
      this.transcripts.get(sessionId)?.items ?? [],
    )
  }

  close(): void {
    this.teardown()
  }

  private teardown(): void {
    this.closed = true
    if (this.socketTimer) clearTimeout(this.socketTimer)
    if (this.feedTimer) clearTimeout(this.feedTimer)
    this.socket?.terminate()
    this.socket = undefined
    this.feedSocket?.terminate()
    this.feedSocket = undefined
    // A reload starts with no socket; its first open is the edge the new
    // conversations catch up on (they also catch up as they start).
    this.connected = false
    for (const conversation of this.conversations.values()) conversation.dispose()
    this.drafts?.dispose()
    this.drafts = undefined
    this.conversations.clear()
    this.transcripts.clear()
    this.follows.clear()
    this.records.dispose()
    this.records = new RecordsView()
    this.outbox?.dispose()
    this.outbox = undefined
    this.onlineListeners.clear()
    this.connectionListeners.clear()
  }
}

/**
 * The bubbles a chat surface draws for one session, counted per message id:
 * the conversation's bubbles (this device's sends and the synced records, by
 * id) and the transcript's user entries. A message drawn twice is a duplicate
 * bubble no matter which two of these drew it.
 */
export function bubblesOf(
  state: Pick<Sends, 'bubbles'>,
  transcript: readonly TranscriptItem[],
): Map<string, MessageOnScreen> {
  const drawn = new Map<string, MessageOnScreen>()
  const draw = (
    ids: readonly string[],
    shownAs: MessageOnScreen['shownAs'],
    error?: string,
  ): void => {
    for (const id of ids) {
      const current = drawn.get(id)
      const words = current?.error ?? error
      drawn.set(id, {
        bubbles: (current?.bubbles ?? 0) + 1,
        shownAs: current?.shownAs ?? shownAs,
        ...(words ? { error: words } : {}),
      })
    }
  }
  for (const item of transcript) {
    if (item.role === 'user') draw(messageIdsIn(item.text), 'in-transcript')
  }
  for (const bubble of state.bubbles)
    draw([bubble.deliveryId], `pending:${bubble.state}`, bubble.error)
  return drawn
}
