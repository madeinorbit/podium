/**
 * A FAKE `codex app-server`, SPEAKING THE RECORDED SHAPES (POD-1761 W6).
 *
 * ---------------------------------------------------------------------------
 * WHAT IS REAL HERE AND WHAT IS FAKE
 * ---------------------------------------------------------------------------
 *
 * REAL: every line of the driver, the JSON-RPC client, the frame parsing, the
 * notification mapping, the receipt logic, the approval inversion — AND THE
 * FRAMING AT THE CLIENT CONTRACT. This server writes newline-delimited JSON over
 * an in-memory duplex, it omits the `jsonrpc` member from
 * its responses because the real one does, it answers nothing before
 * `initialize`, and its server→client request ids start at ZERO. Each of those
 * is a property the recorded fixtures pin and a real client would trip over.
 *
 * FAKE: the agent. No model runs, nothing waits out a timing ladder. That is
 * what makes the conformance run deterministic end to end.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS UNIT FAKE IS NOT THE PRODUCTION UNIX LISTENER
 * ---------------------------------------------------------------------------
 *
 * Production adapts WebSocket text frames over a mode-0600 Unix socket into the
 * small `CodexTransport` surface below. The daemon host test exercises that real
 * handshake and pins both directory and socket modes. Rebuilding WebSocket here
 * would duplicate the host test while obscuring the runtime behaviours this fake
 * exists to drive: request ordering, notifications, approvals and close fan-out.
 */

import type { CodexTransport } from '../client.js'
import type { CodexTurn } from '../protocol.js'

/**
 * The server→client half of the pipe.
 *
 * SYNCHRONOUS DELIVERY, matching the transport callback contract. It also makes the
 * corpus's synchronous control surface meaningful — `askInteraction` returns an
 * id, and the very next `interactions()` must already see the ask, exactly as a
 * caller reading a session that just blocked must.
 *
 * Lines written before the client registers its reader are BUFFERED rather than
 * dropped. The client registers during construction, so this only covers the
 * fixture's own ordering, but dropping them would make a lost frame look like a
 * driver bug.
 */
interface Pipe {
  push(line: string): void
  end(): void
  attach(handler: { line(line: string): void; closed(): void }): void
}

function makePipe(): Pipe {
  const buffered: string[] = []
  let handler: { line(line: string): void; closed(): void } | undefined
  let ended = false
  return {
    push(line) {
      if (ended) return
      if (handler) {
        handler.line(line)
        return
      }
      buffered.push(line)
    },
    end() {
      if (ended) return
      ended = true
      handler?.closed()
    },
    attach(next) {
      handler = next
      for (const line of buffered.splice(0)) handler.line(line)
      if (ended) handler.closed()
    },
  }
}

export interface FakeAppServerOptions {
  /** Thread ids to mint, in order. Deterministic so a test can name them. */
  threadIds?: readonly string[]
  /**
   * THE ROLLOUT FILES, WHICH OUTLIVE THE app-server (POD-2703, review 1).
   *
   * Codex writes each thread to its own rollout JSONL on disk, and that file is
   * the entire reason `thread/resume` and a byte-faithful `export()` are
   * possible: the child dies with the daemon, the file does not. This fixture
   * kept nothing, so `thread/read` answered `{ turns: [] }` for every thread and
   * a resumed session came back EMPTY — indistinguishable from a fresh one, and
   * therefore unable to fail any property that asked only about the ref.
   *
   * Keyed by thread id, so passing ONE map across every server a world starts
   * models the disk rather than the process. Omitted, the server keeps its own.
   */
  rollouts?: Map<string, Record<string, unknown>[]>
  /**
   * WHICH THREADS EXIST IN THIS WORLD (POD-2775, review 2).
   *
   * A thread id names a conversation ON DISK, and `thread/resume` against an id
   * Codex has never written REFUSES. This fixture answered it by echoing the id
   * back, so a resume of `thr-someone-elses-conversation` resolved as happily as
   * a resume of the real one — which made "the resumed session is the RIGHT
   * conversation" unfalsifiable at every level above it. A wrong-thread mutant
   * in `codex/runtime.ts` survived the entire driver corpus because of this line
   * alone: 355 passed, zero red.
   *
   * So the set of started threads is now kept, and a resume outside it is an
   * error. Pass ONE set across every server a world starts — like `rollouts`,
   * it models the disk rather than the process, and a server that only knew what
   * IT minted would refuse the legitimate resume that follows a restart.
   * Omitted, the server keeps its own, which is the strict default: a fixture
   * that never shares one cannot resume across an incarnation, and that is the
   * truthful answer rather than the convenient one.
   */
  threads?: Set<string>
  /**
   * The model provider `thread/start` and `thread/resume` report, as Codex
   * 0.169 does at the top of the answer and on the thread. Omitted: `openai`,
   * what the recording shows.
   */
  modelProvider?: string
}

export interface FakeAppServer {
  /** The pipe the driver's client talks over. */
  transport: CodexTransport
  /** A fresh, initially unsubscribed client on this same engine. */
  reconnect(): CodexTransport
  /** Unload the thread while preserving its rollout and the live engine. */
  closeThread(): void
  /** The params of every resume, including failed calls. */
  resumeParams: Record<string, unknown>[]
  /** The params of every `initialize` received. */
  initializeParams: Record<string, unknown>[]
  /** Push an `error` notification, as Codex does while it retries a request. */
  notifyError(params: Record<string, unknown>): void
  scriptNextResume(answer: { result: unknown } | { error: { code: number; message: string } }): void
  closedClients: number
  /** Is the child still running? Flipped by `crash()` and by a kill. */
  alive: boolean
  /** The thread this server started or resumed, once it has. */
  threadId: string | undefined
  /** Names written through Codex's non-turn persistence method. */
  threadNames: string[]
  /** Thread ids `thread/compact/start` was called with (POD-7657). */
  compactions: string[]
  /**
   * How many `turn/start` calls have been ACCEPTED.
   *
   * KEPT SEPARATE FROM {@link steers} on purpose. The corpus's `textDeliveries`
   * witness is the SUM of the two — a native steer delivers the caller's words
   * without opening a turn — and the conformance fixture adds them there,
   * deliberately and with the contract's rule 2 cited. Exposing one pre-summed
   * number here would hide which of the two moved, which is the distinction the
   * whole redesign was about.
   */
  turnStarts: number
  lastTurnInput: readonly unknown[] | undefined
  /** What `turn/start` was asked to run on, as it arrived. The model rides on
   *  the turn in this protocol, so this is the only place it is observable. */
  lastTurnModel: { model?: string; effort?: string } | undefined
  /** `turn/steer` calls that were accepted into an open turn. */
  steers: number
  /**
   * The `clientUserMessageId` of every accepted `turn/start` and `turn/steer`,
   * in arrival order — `null` for a call that named none (POD-4835). The real
   * server stores it as the `clientId` of the `userMessage` item it records.
   */
  clientUserMessageIds: { method: 'turn/start' | 'turn/steer'; id: string | null }[]
  /** `thread/resume` calls received, including rejoining a surviving engine. */
  resumes: number
  /** Make the next `turn/start` answer a JSON-RPC error. */
  failNextTurn(): void
  /**
   * Answer the next `thread/read` with exactly this — a result recorded from
   * the real server, or an error (POD-4887). Unscripted, a read answers one
   * turn carrying the rollout, `inProgress` while a turn is open.
   */
  scriptThreadRead(answer: { result: unknown } | { error: { code: number; message: string } }): void
  /** The params of every `thread/read` received, in order. */
  threadReads: Record<string, unknown>[]
  /** Swallow the next request without answering it — a server that is still
   *  thinking. The only way to have a request genuinely IN FLIGHT when the pipe
   *  dies, which is what the "one dead pipe rejects them all" guarantee is
   *  about. */
  stallNextRequest(): void
  /**
   * Hold `turn/started` back after the next `turn/start` ack, so a test can act
   * INSIDE the ack-before-open window instead of around it. This is the live
   * ordering, held still: the turn is acked but not yet steerable.
   */
  deferTurnStarted(): void
  /** Let the held-back `turn/started` through. */
  releaseTurnStarted(): void
  /**
   * Another client on this thread starts a turn (the stock TUI attached to
   * it): `turn/started` arrives with no `turn/start` of ours behind it.
   * Returns the turn's id.
   */
  openForeignTurn(): string
  /**
   * Another client's turn opens just before Codex processes our NEXT
   * `turn/start`, so that call lands on a running turn (POD-4849). Codex then
   * answers it with the RUNNING turn's id and holds the message like a steer
   * (measured on 0.155.0: `docs/measurements/pod-4834-receipt-proof/
   * codex-0.155.0/app-server/s3-turnstart/`).
   */
  raceForeignTurnOnNextTurnStart(): void
  /** Raise a server→client approval request; returns its JSON-RPC request id,
   *  stringified. The driver's ask id is `askIdOf(<connection scope>, id)`. */
  askCommandApproval(options?: { canAlwaysAllow?: boolean; command?: string }): string
  /** Raise Codex 0.151's profile-shaped permission approval. */
  askPermissionsApproval(): string
  /** Raise an MCP elicitation request. */
  askElicitation(message?: string): string
  /** Answers received for server→client requests, by request id. */
  answers: Map<number, unknown>
  /** Drive the open turn to completion with a verdict Codex would report. A
   *  failed turn carries `errorMessage` (default `provider exploded`). */
  completeTurn(status?: 'completed' | 'interrupted' | 'failed', errorMessage?: string): void
  /**
   * Announce a thread rename the way the real server does: a `thread/started`
   * carrying the thread's `name`. What the driver's `session.title` — and
   * therefore `snapshot().title` — is folded from.
   */
  renameThread(name: string): void
  /**
   * Announce the user's own message back, as codex does: `item/started` then
   * `item/completed` for a `userMessage`. Its started half is the one the
   * viewer least needs previewed — they typed it.
   *
   * `clientId` is the `clientUserMessageId` the send carried, which codex
   * (0.136.0+) echoes on the item; `null`, the default, is what it records for
   * a send that named none (POD-4835). `turnId` defaults to the open turn.
   */
  emitUserMessage(
    text: string,
    itemId?: string,
    options?: { clientId?: string | null; turnId?: string },
  ): void
  /**
   * Emit an agent-message item, as `item/started` then `item/completed`.
   *
   * `startedText` is what the STARTED half carries, and it defaults to empty
   * because that is the cheap case. The real server does not promise empty: it
   * has been observed publishing the prefix it has so far, and an
   * `agentMessage` whose started half carries text is the one shape that maps
   * to a real transcript item — an empty one maps to nothing, so a fixture that
   * only ever emits empty cannot exercise the started path at all.
   */
  emitAgentMessage(text: string, itemId?: string, startedText?: string): void
  /** Emit a token fragment. Suppressed when the handshake opted out, exactly as
   *  the real server suppresses it. */
  /** Start a command execution and hand back the closer for it — the in-place
   *  item update that only becomes durable when it finishes. */
  emitCommandExecution(
    command: string,
    output: string,
    itemId?: string,
  ): { complete: () => void; id: string }
  emitDelta(itemId: string, delta: string): void
  /**
   * Start a reasoning item as Codex does (POD-9068): `item/started` at
   * `startedAtMs`, then summary or content fragments, then `item/completed`
   * at `completedAtMs` with the finished parts. Fragments a handshake muted
   * are not sent, as the real server does not send them.
   */
  emitReasoning(options: { id?: string; startedAtMs: number }): {
    id: string
    summary(delta: string, index?: number): void
    content(delta: string, index?: number): void
    complete(final: { summary: string[]; content: string[]; completedAtMs: number }): void
  }
  /** Did this connection's handshake opt out of the ASSISTANT-MESSAGE deltas?
   *  The one `emitDelta` speaks, and so the one a fragment test turns on. */
  optedOutOfDeltas: boolean
  /** EXACTLY what the handshake asked this server to mute, in the order it was
   *  asked. A test that only reads `optedOutOfDeltas` can tell that fragments
   *  flow but not what else got dropped to make them flow — and the mute list
   *  takes any method name, so an over-eager entry costs a lifecycle event and
   *  says nothing when it does. */
  mutedNotificationMethods: readonly string[]
  /**
   * Hold the NEXT `thread/resume` unanswered until `releaseResume()`.
   *
   * Kept for `resume()`/`adopt()`, which are the paths that still speak
   * `thread/resume`. It used to exist for the fine upgrade's commit window as
   * well; that upgrade is gone (POD-2745), so this no longer has anything to do
   * with watch levels.
   */
  gateNextResume(): void
  releaseResume(): void
  /** The child died. Closes the pipe, which is the only liveness signal this
   *  transport has. */
  crash(): void
  close(): void
}

const clientIdOf = (params: Record<string, unknown>): string | null =>
  typeof params.clientUserMessageId === 'string' ? params.clientUserMessageId : null

export function startFakeAppServer(options: FakeAppServerOptions = {}): FakeAppServer {
  const connections = new Map<Pipe, { ready: boolean; subscribed: boolean }>()
  function openTransport(): CodexTransport {
    const pipe = makePipe()
    connections.set(pipe, { ready: false, subscribed: false })
    return {
      write: (line) => handle(line, pipe),
      onLine: (handler) => pipe.attach(handler),
      close() {
        if (!connections.delete(pipe)) return
        server.closedClients += 1
        pipe.end()
      },
    }
  }
  const threadIds = [...(options.threadIds ?? ['thr-1', 'thr-2', 'thr-3', 'thr-4', 'thr-5'])]
  let mintedThreads = 0
  const rollouts = options.rollouts ?? new Map<string, Record<string, unknown>[]>()
  /** @see {@link FakeAppServerOptions.threads} */
  const threads = options.threads ?? new Set<string>()
  /** Append one item to the thread's rollout — the on-disk record the test
   *  world's `readHistory` and `export()` are built from (`thread/read`
   *  intentionally answers empty: history must come from the Store port). */
  const record = (item: Record<string, unknown>): void => {
    const threadId = server.threadId
    if (!threadId) return
    const log = rollouts.get(threadId) ?? []
    log.push(item)
    rollouts.set(threadId, log)
  }
  let loaded = false
  let nextResumeAnswer:
    | { result: unknown }
    | { error: { code: number; message: string } }
    | undefined
  let failNext = false
  const scriptedReads: ({ result: unknown } | { error: { code: number; message: string } })[] = []
  let stallNext = false
  const modelProvider = options.modelProvider ?? 'openai'
  let deferStarted = false
  let raceForeignTurn = false
  let pendingStart: (() => void) | undefined
  /**
   * THE TURN IS STEERABLE ONLY ONCE `turn/started` HAS BEEN SENT.
   *
   * Two variables rather than one, because the live server has two states and
   * the gap between them is the whole hazard: `turn/start` answers with an
   * `inProgress` turn (that is `pendingTurn`), and only later does
   * `turn/started` arrive (that is `openTurn`). A steer in between is refused
   * with "no active turn to steer" — recorded in
   * `../__fixtures__/steer-interrupt.json`. A fake that collapsed the two would
   * let a driver treat the ack as the open turn and still pass.
   */
  let pendingTurn: string | undefined
  let openTurn: string | undefined
  let lastCompletedTurn: CodexTurn | undefined
  let turnSeq = 0
  let itemSeq = 0
  /** SERVER→CLIENT REQUEST IDS START AT ZERO, as the real server's do. A driver
   *  with a truthiness check on the id drops the first approval of every
   *  session, so the fixture makes that the FIRST case exercised rather than an
   *  edge one. */
  let nextRequestId = 0

  let resumeGate = false
  let releaseResumeGate: (() => void) | undefined
  const server: FakeAppServer = {
    transport: openTransport(),
    reconnect: openTransport,
    closeThread() {
      notify('thread/closed', { threadId: server.threadId })
      loaded = false
      openTurn = undefined
      pendingTurn = undefined
      for (const connection of connections.values()) connection.subscribed = false
    },
    resumeParams: [],
    initializeParams: [],
    notifyError: (params) => notify('error', params),
    scriptNextResume: (answer) => {
      nextResumeAnswer = answer
    },
    closedClients: 0,
    alive: true,
    threadId: undefined,
    threadNames: [],
    compactions: [],
    turnStarts: 0,
    lastTurnInput: undefined,
    lastTurnModel: undefined,
    steers: 0,
    clientUserMessageIds: [],
    resumes: 0,
    answers: new Map(),
    optedOutOfDeltas: false,
    mutedNotificationMethods: [],
    gateNextResume() {
      resumeGate = true
    },
    releaseResume() {
      releaseResumeGate?.()
    },
    failNextTurn() {
      failNext = true
    },
    scriptThreadRead(answer) {
      scriptedReads.push(answer)
    },
    threadReads: [],
    stallNextRequest() {
      stallNext = true
    },
    deferTurnStarted() {
      deferStarted = true
    },
    releaseTurnStarted() {
      deferStarted = false
      const release = pendingStart
      pendingStart = undefined
      release?.()
    },
    openForeignTurn() {
      const turnId = `turn-${++turnSeq}`
      announceStarted(turnId)
      return turnId
    },
    raceForeignTurnOnNextTurnStart() {
      raceForeignTurn = true
    },
    askCommandApproval(opts) {
      const id = nextRequestId++
      request(id, 'item/commandExecution/requestApproval', {
        threadId: server.threadId ?? 'thr-0',
        turnId: openTurn ?? 'turn-0',
        itemId: `exec-${id}`,
        startedAtMs: 1_786_699_418_214,
        command: opts?.command ?? "/bin/bash -lc 'echo hi'",
        cwd: '/tmp/conformance-codex',
        // The RECORDED live shape: `accept`, an amendment arm, and `cancel` —
        // and NO `acceptForSession` unless the test asks for one. That absence
        // is what makes `canAlwaysAllow: false` the honest answer.
        availableDecisions: opts?.canAlwaysAllow
          ? ['accept', 'acceptForSession', 'decline', 'cancel']
          : ['accept', 'cancel'],
      })
      return String(id)
    },
    askPermissionsApproval() {
      const id = nextRequestId++
      request(id, 'item/permissions/requestApproval', {
        threadId: server.threadId ?? 'thr-0',
        turnId: openTurn ?? 'turn-0',
        itemId: `permissions-${id}`,
        environmentId: null,
        startedAtMs: 1_786_699_418_214,
        cwd: '/tmp/conformance-codex',
        reason: 'network access',
        permissions: { network: { enabled: true }, fileSystem: null },
      })
      return String(id)
    },
    askElicitation(message) {
      const id = nextRequestId++
      request(id, 'mcpServer/elicitation/request', {
        threadId: server.threadId ?? 'thr-0',
        message: message ?? 'Which environment?',
        requestedSchema: { type: 'object', properties: {} },
      })
      return String(id)
    },
    completeTurn(status = 'completed', errorMessage = 'provider exploded') {
      const turnId = openTurn ?? pendingTurn
      if (!turnId) {
        if (lastCompletedTurn) {
          notify('turn/completed', { threadId: server.threadId, turn: lastCompletedTurn })
        }
        return
      }
      const turn = {
        id: turnId,
        items: [],
        status,
        error: status === 'failed' ? { message: errorMessage } : null,
        startedAt: 1_786_700_009,
        completedAt: 1_786_700_071,
        durationMs: 62_603,
      }
      openTurn = undefined
      pendingTurn = undefined
      lastCompletedTurn = turn
      notify('thread/status/changed', {
        threadId: server.threadId,
        status: { type: 'idle' },
      })
      notify('turn/completed', { threadId: server.threadId, turn })
    },
    renameThread(name: string) {
      const threadId = server.threadId
      if (!threadId) return
      notify('thread/started', {
        thread: { ...(threadPayload(threadId) as Record<string, unknown>), name },
      })
    },
    emitUserMessage(text, itemId, options) {
      const id = itemId ?? `usr_${++itemSeq}`
      const turnId = options?.turnId ?? openTurn
      // `content` parts, which is the shape `map.ts` reads — a bare `text`
      // field maps to nothing and would make this fixture prove nothing.
      const item = {
        type: 'userMessage',
        id,
        clientId: options?.clientId ?? null,
        content: [{ type: 'text', text }],
      }
      notify('item/started', {
        threadId: server.threadId,
        turnId,
        item,
        startedAtMs: 1_786_700_069_000,
      })
      notify('item/completed', {
        threadId: server.threadId,
        turnId,
        item,
        completedAtMs: 1_786_700_069_500,
      })
    },
    emitAgentMessage(text, itemId, startedText) {
      const id = itemId ?? `msg_${++itemSeq}`
      const item = {
        type: 'agentMessage',
        id,
        text: startedText ?? '',
        phase: 'commentary',
        memoryCitation: null,
      }
      notify('item/started', {
        threadId: server.threadId,
        turnId: openTurn,
        item,
        startedAtMs: 1_786_700_070_000,
      })
      const completed = { ...item, text, phase: 'final_answer' }
      notify('item/completed', {
        threadId: server.threadId,
        turnId: openTurn,
        item: completed,
        completedAtMs: 1_786_700_071_000,
      })
      // Written to the rollout as well: what the client is told and what the
      // file holds must be the same conversation, or a resume reads a different
      // history than the live stream showed.
      record(completed)
    },
    emitCommandExecution(command, output, itemId) {
      const id = itemId ?? `cmd_${++itemSeq}`
      // ONE ITEM, UPDATED IN PLACE — which is the codex shape the driver's
      // durable path refuses to publish twice, and the reason the fine plane
      // carries the in-progress half instead.
      notify('item/started', {
        threadId: server.threadId,
        turnId: openTurn,
        item: { type: 'commandExecution', id, command, status: 'inProgress' },
        startedAtMs: 1_786_700_072_000,
      })
      return {
        complete: () => {
          notify('item/completed', {
            threadId: server.threadId,
            turnId: openTurn,
            item: {
              type: 'commandExecution',
              id,
              command,
              status: 'completed',
              aggregatedOutput: output,
            },
            completedAtMs: 1_786_700_073_000,
          })
        },
        id,
      }
    },
    emitDelta(itemId, delta) {
      // THE SERVER HONOURS ITS OWN OPT-OUT, and that is what makes a fragment
      // ARRIVING mean something. The driver no longer expresses the watch level
      // through the mute (POD-2745), so this is not modelling the level any
      // more — it is modelling the wire, so that a test which sees a fragment
      // knows the notification really crossed and the driver really chose to
      // emit it, rather than the fake having decided for it.
      if (server.optedOutOfDeltas) return
      notify('item/agentMessage/delta', {
        threadId: server.threadId,
        turnId: openTurn,
        itemId,
        delta,
      })
    },
    emitReasoning({ id: given, startedAtMs }) {
      const id = given ?? `rs_${++itemSeq}`
      const turnId = openTurn
      notify('item/started', {
        threadId: server.threadId,
        turnId,
        item: { type: 'reasoning', id, summary: [], content: [] },
        startedAtMs,
      })
      const fragment = (method: string, delta: string, key: string, index: number) => {
        if (server.mutedNotificationMethods.includes(method)) return
        notify(method, { threadId: server.threadId, turnId, itemId: id, delta, [key]: index })
      }
      return {
        id,
        summary: (delta, index = 0) =>
          fragment('item/reasoning/summaryTextDelta', delta, 'summaryIndex', index),
        content: (delta, index = 0) =>
          fragment('item/reasoning/textDelta', delta, 'contentIndex', index),
        complete: ({ summary, content, completedAtMs }) =>
          notify('item/completed', {
            threadId: server.threadId,
            turnId,
            item: { type: 'reasoning', id, summary, content },
            completedAtMs,
          }),
      }
    },
    crash() {
      server.alive = false
      for (const pipe of connections.keys()) pipe.end()
      connections.clear()
    },
    close() {
      server.alive = false
      for (const pipe of connections.keys()) pipe.end()
      connections.clear()
    },
  }

  const notify = (method: string, params: unknown): void => {
    for (const [pipe, connection] of connections) {
      if (connection.subscribed)
        pipe.push(
          JSON.stringify({ jsonrpc: '2.0', method, params, emittedAtMs: 1_786_700_000_000 }),
        )
    }
  }
  const request = (id: number, method: string, params: unknown): void => {
    const subscribed = [...connections].filter(([, connection]) => connection.subscribed).at(-1)
    subscribed?.[0].push(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  }

  /** Move a turn from ACKED to STEERABLE, which is what `turn/started` means. */
  function announceStarted(turnId: string): void {
    pendingTurn = undefined
    openTurn = turnId
    notify('thread/status/changed', {
      threadId: server.threadId,
      status: { type: 'active', activeFlags: [] },
    })
    notify('turn/started', {
      threadId: server.threadId,
      turn: {
        id: turnId,
        items: [],
        status: 'inProgress',
        error: null,
        startedAt: 1_786_700_009,
        completedAt: null,
        durationMs: null,
      },
    })
  }

  function threadPayload(id: string): unknown {
    return {
      id,
      sessionId: id,
      forkedFromId: null,
      parentThreadId: null,
      preview: '',
      status: { type: 'idle' },
      path: `/home/agent/.codex/sessions/rollout-${id}.jsonl`,
      modelProvider,
      cwd: '/tmp/conformance-codex',
      createdAt: 1_786_700_008,
      updatedAt: 1_786_700_008,
    }
  }

  function handle(line: string, pipe: Pipe): void {
    if (!server.alive) return
    const connection = connections.get(pipe)
    if (!connection) return
    /** Responses OMIT `jsonrpc`, as the real server's do. */
    const respond = (id: number | string, result: unknown): void =>
      pipe.push(JSON.stringify({ id, result }))
    const respondError = (id: number | string, code: number, message: string): void =>
      pipe.push(JSON.stringify({ id, error: { code, message } }))
    let frame: {
      id?: number | string
      method?: string
      params?: Record<string, unknown>
      result?: unknown
    }
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }

    // A RESPONSE TO ONE OF OUR REQUESTS — the approval answer.
    if (frame.id !== undefined && frame.method === undefined) {
      server.answers.set(Number(frame.id), frame.result)
      notify('serverRequest/resolved', { threadId: server.threadId, requestId: Number(frame.id) })
      return
    }

    const { method, params = {}, id } = frame

    if (method === 'initialized') {
      return
    }

    /**
     * NOTHING IS ANSWERED BEFORE `initialize` — WITH SILENCE, NOT AN ERROR.
     *
     * This is the measured behaviour and it is the reason the client refuses to
     * send early rather than trying and recovering: on the real server an early
     * call also POISONS the connection, so there is nothing to recover to.
     */
    if (!connection.ready && method !== 'initialize') return

    if (id === undefined) return

    if (stallNext) {
      // Received, understood, and never answered. The request stays in flight
      // until the pipe decides otherwise.
      stallNext = false
      return
    }

    switch (method) {
      case 'initialize': {
        const capabilities = (params.capabilities ?? {}) as {
          optOutNotificationMethods?: string[]
        }
        const muted = capabilities.optOutNotificationMethods ?? []
        server.mutedNotificationMethods = [...muted]
        server.optedOutOfDeltas = muted.includes('item/agentMessage/delta')
        server.initializeParams.push(params)
        connection.ready = true
        respond(id, {
          userAgent: 'podium/0.147.0 (fake)',
          codexHome: '/home/agent/.codex',
          platformFamily: 'unix',
          platformOs: 'linux',
        })
        return
      }
      case 'getAuthStatus':
        respond(id, { authMethod: 'chatgpt', authToken: null, requiresOpenaiAuth: true })
        return
      case 'config/read':
        respond(id, {
          config: { model: 'gpt-5-codex', model_reasoning_effort: null },
          origins: {},
          layers: null,
        })
        return
      case 'model/list':
        respond(id, {
          data: [
            { model: 'gpt-5-codex', defaultReasoningEffort: 'medium', isDefault: true },
            { model: 'gpt-5.1-codex-max', defaultReasoningEffort: 'high', isDefault: false },
          ],
        })
        return
      case 'thread/start': {
        const threadId = threadIds[mintedThreads++] ?? `thr-${mintedThreads}`
        server.threadId = threadId
        threads.add(threadId)
        loaded = true
        connection.subscribed = true
        respond(id, { thread: threadPayload(threadId), modelProvider })
        notify('thread/started', { thread: threadPayload(threadId) })
        return
      }
      case 'thread/resume': {
        server.resumes += 1
        server.resumeParams.push(params)
        const scripted = nextResumeAnswer
        nextResumeAnswer = undefined
        if (scripted && 'error' in scripted) {
          respondError(id, scripted.error.code, scripted.error.message)
          return
        }
        const threadId = String(params.threadId)
        /**
         * NO SUCH THREAD IS AN ERROR, not a thread. Codex looks the id up among
         * its rollout files and fails when it is not there; echoing it back is
         * what let a session resume onto a conversation that never existed.
         */
        if (!threads.has(threadId)) {
          respondError(id, -32000, `no rollout file for thread ${threadId}`)
          return
        }
        const answer = (): void => {
          server.threadId = threadId
          loaded = true
          connection.subscribed = true
          respond(
            id,
            scripted && 'result' in scripted
              ? scripted.result
              : { thread: threadPayload(threadId), modelProvider },
          )
          notify('thread/started', { thread: threadPayload(threadId) })
        }
        if (resumeGate) {
          resumeGate = false
          releaseResumeGate = () => {
            releaseResumeGate = undefined
            answer()
          }
          return
        }
        answer()
        return
      }
      case 'thread/name/set':
        server.threadNames.push(String(params.name))
        respond(id, {})
        return
      case 'thread/read': {
        server.threadReads.push(params)
        const scripted = scriptedReads.shift()
        if (scripted && 'error' in scripted) {
          respondError(id, scripted.error.code, scripted.error.message)
          return
        }
        if (scripted) {
          respond(id, scripted.result)
          return
        }
        // NO ITEMS, INTENTIONALLY: history moved to the Store port, so the
        // driver must never read `transcript.history` from here. Answering the
        // real rollout would let a regressed driver pass the suite while
        // reading the live process; answering no items makes that regression
        // go red (history misses the witness the Store holds). The `rollouts`
        // map is still what `export()` and the test world's `readHistory`
        // read — the disk, not this RPC. The turn's status is real, as the
        // measured read carries it (POD-4887): `inProgress` for a running
        // turn, which is all the not-recorded proof reads from a default
        // answer; a test that needs items scripts the read.
        const status = openTurn || pendingTurn ? 'inProgress' : 'completed'
        respond(id, { thread: { turns: [{ items: [], status }] } })
        return
      }
      case 'turn/start': {
        if (!loaded || params.threadId !== server.threadId) {
          respondError(id, -32600, `thread not found: ${params.threadId}`)
          return
        }
        if (failNext) {
          failNext = false
          // A REFUSED TURN, not an unprovable one. There is no verification
          // window in this family: the call either answered with a turn or it
          // answered an error, and the corpus pushes at `unverified` here.
          respondError(id, -32000, 'model provider refused the turn')
          return
        }
        if (raceForeignTurn) {
          raceForeignTurn = false
          server.openForeignTurn()
        }
        server.turnStarts += 1
        server.clientUserMessageIds.push({ method: 'turn/start', id: clientIdOf(params) })
        if (openTurn) {
          /**
           * A `turn/start` ON A RUNNING TURN IS SILENTLY A STEER, as measured
           * (POD-4863, S3): the answer names the RUNNING turn, no turn opens,
           * and the message is recorded only at that turn's next model call —
           * `emitUserMessage` — or never, if the turn is stopped first.
           */
          respond(id, {
            turn: {
              id: openTurn,
              items: [],
              itemsView: 'notLoaded',
              status: 'inProgress',
              error: null,
              startedAt: 1_786_700_009,
              completedAt: null,
              durationMs: null,
            },
          })
          return
        }
        server.lastTurnInput = Array.isArray(params.input) ? params.input : undefined
        server.lastTurnModel = {
          ...(typeof params.model === 'string' ? { model: params.model } : {}),
          ...(typeof params.effort === 'string' ? { effort: params.effort } : {}),
        }
        // THE PROMPT LANDS IN THE ROLLOUT, as Codex writes it when the turn
        // opens. `userMessage` with `content: [{type:'text'}]` is the shape
        // `threadItemToItems` reads.
        record({
          id: `item-user-${++itemSeq}`,
          type: 'userMessage',
          clientId: clientIdOf(params),
          content: Array.isArray(params.input) ? params.input : [],
        })
        const turnId = `turn-${++turnSeq}`
        pendingTurn = turnId
        /**
         * THE ACK LANDS BEFORE `turn/started`, EXACTLY AS MEASURED. The gap is
         * what makes a naive steer race, so the fixture reproduces it rather
         * than smoothing it out: the notification is pushed after the response,
         * and — crucially — the turn is not STEERABLE until it is. A driver that
         * treats the ack as an open turn gets the recorded refusal.
         */
        respond(id, {
          turn: {
            id: turnId,
            items: [],
            itemsView: 'notLoaded',
            status: 'inProgress',
            error: null,
            startedAt: 1_786_700_009,
            completedAt: null,
            durationMs: null,
          },
        })
        if (deferStarted) {
          // Held open so a test can act INSIDE the window rather than around it.
          pendingStart = () => announceStarted(turnId)
          return
        }
        announceStarted(turnId)
        return
      }
      case 'turn/steer': {
        const expected = String(params.expectedTurnId)
        if (!openTurn) {
          respondError(id, -32600, 'no active turn to steer')
          return
        }
        if (expected !== openTurn) {
          respondError(id, -32600, `expected active turn id ${expected} but found ${openTurn}`)
          return
        }
        server.steers += 1
        server.clientUserMessageIds.push({ method: 'turn/steer', id: clientIdOf(params) })
        respond(id, { turnId: openTurn })
        return
      }
      case 'turn/interrupt': {
        const named = String(params.turnId)
        if (!openTurn) {
          respondError(id, -32600, `expected active turn id ${named} but found none`)
          return
        }
        if (named !== openTurn) {
          respondError(id, -32600, `expected active turn id ${named} but found ${openTurn}`)
          return
        }
        respond(id, {})
        // The FENCE arrives as its own notification, on the provider's schedule
        // — never synthesized by the driver. That is what makes
        // `fenceOnProviderConfirmation` testable.
        server.completeTurn('interrupted')
        return
      }
      case 'thread/compact/start':
        server.compactions.push(String(params.threadId))
        respond(id, {})
        return
      case 'thread/fork': {
        const forked = `${server.threadId}-fork`
        threads.add(forked)
        respond(id, { thread: threadPayload(forked) })
        return
      }
      default:
        respondError(id, -32601, `fake app-server does not implement ${String(method)}`)
    }
  }

  return server
}
