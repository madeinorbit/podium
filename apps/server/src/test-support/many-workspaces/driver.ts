/**
 * THE LOAD DRIVER OF THE MANY-WORKSPACE HARNESS (POD-8183; design POD-8084, task 8a, DESIGN 3).
 *
 * For each provisioned workspace, everything goes through the test router, as a client app and a
 * daemon reach a hosted deployment:
 *
 * - a FAKE DAEMON: it signs the server's challenge with its machine key. The pairing scenario
 *   enrolls that key through a pair handshake first. On the link it does what a daemon does after
 *   a restart: its report handshake, its inventory, the list of sessions it holds (the workspace's
 *   one session, running, with its bind), its command mark. When the server tells it that a
 *   client attached the session (`sessionPriority`), it prints a MARKED byte stream that names its
 *   workspace. It answers each machine command once (`session.park`: succeeded) and counts the
 *   commands it received by id. It answers a `checkout.scan` query with an empty scan and refuses
 *   any other kind (`unknown-kind`). With `keepLinked` it redials 0.5 to 5 s after a close it did not
 *   ask for, as a daemon does.
 * - a CLIENT: it signs in through the api pool (`/auth/login`, password), opens `/client` (the
 *   request socket, on the workspace's machine process) and `/feed` (the Sync process), attaches
 *   the session's terminal, renames the session through a web request an api process serves
 *   (`sessions.rename`, tRPC) and reads the name back (`/sync/bootstrap`).
 *
 * Every text either of them receives is searched for the markers of other workspaces
 * (`provision.ts`); each one found is counted in {@link Isolation}.
 */
import { setTimeout as delay } from 'node:timers/promises'
import type { SessionId } from '@podium/model'
import {
  type BinaryEnvelopeHeader,
  CAP_MACHINE_QUERIES_V1,
  CAP_METADATA_DELTA,
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
  createHandshakeDialer,
  DaemonPtyInputMetadata,
  type DialerDeps,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  MachineChallenge,
  machineHelloTranscript,
  PtyOutputBinaryMetadata,
  TerminalInputReceipts,
  TerminalInputResultMessage,
  TRPC_REQUEST_HEADERS,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
  type SessionRunCommandBody,
} from '@podium/protocol/daemon'
import { machinePublicKeyWire, signWithMachine } from '@podium/runtime/machine-credential'
import { createTRPCClient, httpBatchLink, type TRPCClientError } from '@trpc/client'
import WebSocket from 'ws'
import { TerminalInputQueue } from '../../../../../packages/client-core/src/socket-transport/terminal-input-queue'
import type { AppRouter } from '../../router'
import { WORKSPACE_ID_HEADER, WORKSPACE_QUERY } from '../../workspace-edge'
import { fixtureInventory } from '../daemon-inventory'
import { liveDial } from '../live-dial'
import { inventoryValueItems } from '../machine-reports'
import { SYNC_WIRE_HEADERS } from '../sync-wire-header'
import { markersIn, type ProvisionedWorkspace } from './provision'
import { HarnessReportSender } from './report-sender'

const DAEMON_CAPS = [
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
]

/** What the driver counted against isolation, for one workspace. */
export interface Isolation {
  /** Markers of another workspace in anything the client received (frames, feed, bodies). */
  foreignRecords: number
  /** Markers of another workspace in the terminal bytes the client received. */
  foreignBytes: number
  /** Markers of another workspace in a frame the daemon received. */
  foreignDaemonFrames: number
}

/** A JSON frame a socket of the harness received. */
export type Frame = { type: string; [key: string]: unknown }

/** The answer to one request the harness sent: its status, code and (shortened) text. */
export interface CallOutcome {
  readonly ok: boolean
  readonly status: number
  readonly code: string
  readonly text: string
  /** Markers of another workspace in the text. */
  readonly foreign: number
  /** The whole text, uncut (POD-8447: a case checks it holds the caller's own data). */
  readonly full: string
  /** The whole answer of a call that succeeded. */
  readonly value?: unknown
}

/** Rejects with the socket's close (`closed <code> <reason>`); never resolves. */
function closedBeforeWelcome(socket: WebSocket): Promise<never> {
  return new Promise<never>((_, reject) => {
    const fail = (code: number, reason: string) =>
      reject(new Error(`closed ${code} ${reason}`.trim()))
    if (socket.readyState === WebSocket.CLOSED) fail(1006, 'closed before the welcome')
    else socket.once('close', (code, reason) => fail(code, reason.toString()))
  })
}

/**
 * Frames received on a socket, with waiters that wake when one arrives (no polling). Positions
 * (`length`, the `from` of a wait) count every frame ever received; {@link trim} drops the
 * oldest frames of a long run (POD-8488) without moving them.
 */
class FrameLog<T extends { type: string }> {
  frames: T[] = []
  /** Frames dropped by `trim`: the position of `frames[0]`. */
  private dropped = 0
  private readonly waiters = new Set<() => void>()
  /** Every frame received so far: the position the next one gets. */
  get length(): number {
    return this.dropped + this.frames.length
  }
  push(frame: T): void {
    this.frames.push(frame)
    for (const wake of [...this.waiters]) wake()
  }
  wake(): void {
    for (const wake of [...this.waiters]) wake()
  }
  /** Keep only the newest `keep` frames, when no wait is pending. */
  trim(keep: number): void {
    if (this.waiters.size > 0 || this.frames.length <= keep) return
    const drop = this.frames.length - keep
    this.frames = this.frames.slice(drop)
    this.dropped += drop
  }
  async waitFor<U extends T>(
    matches: (frame: T) => frame is U,
    timeoutMs = 20_000,
    from = 0,
  ): Promise<U> {
    const find = () => this.frames.slice(Math.max(0, from - this.dropped)).find(matches)
    const found = find()
    if (found) return found
    return await new Promise<U>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(wake)
        reject(new Error(`no matching frame within ${timeoutMs} ms`))
      }, timeoutMs)
      const wake = () => {
        const hit = find()
        if (!hit) return
        clearTimeout(timer)
        this.waiters.delete(wake)
        resolve(hit)
      }
      this.waiters.add(wake)
    })
  }
  async until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
    if (check()) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(wake)
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`))
      }, timeoutMs)
      const wake = () => {
        if (!check()) return
        clearTimeout(timer)
        this.waiters.delete(wake)
        resolve()
      }
      this.waiters.add(wake)
    })
  }
}

/**
 * The header that names a caller's address to the test router (its `callerHeader`): each driver
 * stands for a computer of its own (router.ts, "Many callers on one computer").
 */
export const CALLER_HEADER = 'x-harness-caller'

/** The caller address of driver `index`: one per workspace, from a test range (198.18.0.0/15). */
export const callerAddressOf = (index: number) =>
  `198.18.${Math.floor(index / 250)}.${(index % 250) + 1}`

const wsUrl = (routerUrl: string, path: string) => `${routerUrl.replace(/^http/, 'ws')}${path}`

/** How a socket the server ended was closed. */
export interface CloseRecord {
  readonly code: number
  readonly reason: string
  readonly at: number
}

// ---------------------------------------------------------------------------------------------
// The fake daemon
// ---------------------------------------------------------------------------------------------

export class FakeDaemon {
  /** The server hello accepted on each link, including its update trust advertisement. */
  readonly hellos: Record<string, unknown>[] = []

  received(): readonly ControlMessage[] {
    return this.log.frames
  }
  private socket: WebSocket | undefined
  private readonly log = new FrameLog<ControlMessage>()
  private readonly reports
  private commandEpoch = 0
  private commandMark = 0
  private printed = 0
  /** The sessions a `session.park` stopped: it no longer says it holds them. */
  private readonly parkedSessions = new Set<string>()
  /** Shells started by a command after the daemon's initial held-session fixture. */
  private readonly startedSessions = new Set<SessionId>()
  private readonly startedSessionCwds = new Map<string, string>()
  private redial: Promise<void> | undefined
  /** Redial after a close this daemon did not ask for. */
  keepLinked = false
  /**
   * The sessions it holds, as it says after a link (POD-8169: a machine with many); unset, the
   * workspace's one session.
   */
  heldSessions: readonly SessionId[] | undefined
  /** Run shell starts and sends for the api process proof; other harness callers only park. */
  executeShellCommands = false
  /** Machine commands received, by id: kind, how many times, and when first (ms epoch). */
  readonly commands = new Map<
    string,
    { kind: string; count: number; at: number; sessionId: string | undefined }
  >()
  readonly closes: CloseRecord[] = []
  /** Machine queries asked, by kind. */
  readonly queries: Record<string, number> = {}
  /** Frames received from the server, by type. */
  readonly frameTypes: Record<string, number> = {}
  /** Times the link was established (the first included). */
  links = 0
  /** When the last link was established. */
  linkedAt = 0
  /** The highest report number the server confirmed saved (`machineReportsSaved`). */
  confirmedReport = 0
  /** The caller address it dials from (the router's `callerHeader`). */
  caller: string
  /** Headers added to every dial (a dial straight to a process: what the router would add). */
  extraHeaders: Record<string, string> = {}
  /** Capabilities added to every link, a redial's included (POD-8488: binary terminal input). */
  extraCaps: string[] = []
  private readonly inputReceipts = new Map<string, TerminalInputReceipts>()
  /** Fault injection: lose daemon receipts while preserving writes. */
  dropInputReceipts = false
  /** Sessions a client app has attached, by the server's `sessionPriority` (POD-8488). */
  readonly watched = new Set<string>()
  /** Terminal input the server handed over (binary `ptyInput`), as it arrives (POD-8488). */
  onPtyInput: ((sessionId: string, bytes: Uint8Array) => void) | undefined
  /** A machine command received for the first time, with when (POD-8488). */
  onCommandReceived: ((command: MachineCommandMessage, at: number) => void) | undefined

  constructor(
    private readonly workspace: ProvisionedWorkspace,
    private readonly routerUrl: () => string,
    private readonly isolation: Isolation,
  ) {
    this.reports = new HarnessReportSender(`mw-database-${workspace.marker}`)
    this.caller = callerAddressOf(workspace.index)
  }

  get linked(): boolean {
    return this.socket?.readyState === WebSocket.OPEN
  }

  /** Open `/daemon` through the router and run the handshake to its end. */
  private async dial(options: DialerDeps): Promise<{ socket: WebSocket; rest: string[] }> {
    const dialer = createHandshakeDialer({ ...options, peerRole: 'machine' })
    const hello = dialer.hello()
    const socket = new WebSocket(liveDial(wsUrl(this.routerUrl(), '/daemon')), {
      headers: {
        [WORKSPACE_ID_HEADER]: this.workspace.id,
        [CALLER_HEADER]: this.caller,
        ...this.extraHeaders,
      },
      perMessageDeflate: false,
    })
    const frames: string[] = []
    let wake: (() => void) | undefined
    let closed: string | undefined
    socket.on('message', (raw, binary) => {
      if (binary) return
      frames.push(raw.toString())
      wake?.()
    })
    socket.once('close', (code, reason) => {
      closed = `${code} ${reason.toString()}`
      wake?.()
    })
    socket.once('unexpected-response', (_request, response) => {
      let body = ''
      response.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      response.on('end', () => {
        closed = `${response.statusCode} ${body}`
        wake?.()
      })
    })
    socket.on('error', () => {})
    socket.once('open', () => socket.send(JSON.stringify(hello)))
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const raw = frames.shift()
      if (raw === undefined) {
        if (closed !== undefined) break
        await new Promise<void>((resolve) => {
          wake = resolve
          setTimeout(resolve, 1_000)
        })
        continue
      }
      const challenge = MachineChallenge.safeParse(JSON.parse(raw))
      if (challenge.success) {
        if (hello.credential.kind !== 'machineKey') throw new Error('unexpected key challenge')
        socket.send(
          JSON.stringify({
            ...hello,
            credential: {
              ...hello.credential,
              proof: {
                nonce: challenge.data.nonce,
                installationId: challenge.data.installationId,
                connectionId: challenge.data.connectionId,
                signature: signWithMachine(
                  this.workspace.key,
                  machineHelloTranscript(challenge.data),
                ),
              },
            },
          }),
        )
        continue
      }
      const reply = dialer.receive(raw)
      if (reply.action === 'established') {
        this.hellos.push(JSON.parse(raw))
        socket.removeAllListeners('message')
        // Frames the server sent right after its answer are the link's first.
        return { socket, rest: frames }
      }
      socket.terminate()
      throw new Error(`daemon handshake of ${this.workspace.id}: ${JSON.stringify(reply)}`)
    }
    socket.terminate()
    throw new Error(`daemon of ${this.workspace.id} not linked: ${closed ?? 'timed out'}`)
  }

  /** Enroll the key on a short-lived socket. The real link opens with proof of that key. */
  async pair(code: string): Promise<void> {
    const { machineId, marker, key } = this.workspace
    const { socket } = await this.dial({
      credential: { kind: 'pairCode', code, publicKey: machinePublicKeyWire(key) },
      claims: { machineId, name: `${marker}box`, hostname: `${marker}host` },
    })
    if (socket.readyState === WebSocket.CLOSED) return
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close()
    await closed
  }

  /** Link with the machine key and run what a daemon runs on a new link. */
  async connect(options: Pick<DialerDeps, 'build' | 'caps'> = {}): Promise<void> {
    const { socket, rest } = await this.dial({
      ...options,
      credential: { kind: 'machineKey', machineHint: this.workspace.machineId },
      caps: [...DAEMON_CAPS, ...this.extraCaps, ...(options.caps ?? [])],
    })
    this.socket = socket
    const from = this.log.length
    const receive = (text: string) => {
      this.isolation.foreignDaemonFrames += markersIn(text).filter(
        (index) => index !== this.workspace.index,
      ).length
      let frame: ControlMessage
      try {
        frame = JSON.parse(text) as ControlMessage
      } catch {
        return
      }
      this.frameTypes[frame.type] = (this.frameTypes[frame.type] ?? 0) + 1
      this.log.push(frame)
      this.onFrame(frame)
    }
    for (const text of rest) receive(text)
    socket.on('message', (raw, binary) => {
      if (!binary) {
        receive(raw.toString())
        return
      }
      if (this.onPtyInput === undefined) return
      const decoded = decodeBinaryEnvelope(new Uint8Array(raw as Buffer), DaemonPtyInputMetadata)
      const { sessionId, input } = decoded.metadata
      if (!input) {
        this.onPtyInput(sessionId, decoded.payload)
        return
      }
      let receipts = this.inputReceipts.get(sessionId)
      if (!receipts) {
        receipts = new TerminalInputReceipts()
        this.inputReceipts.set(sessionId, receipts)
      }
      const outcome = receipts.receive(input, () => {
        this.onPtyInput?.(sessionId, decoded.payload)
        return true
      })
      if (!this.dropInputReceipts)
        this.send({
          type: 'terminalInputResult',
          sessionId,
          clientId: input.clientId,
          input: { stream: input.stream, seq: input.seq },
          outcome,
        })
    })
    socket.once('close', (code, reason) => {
      this.closes.push({ code, reason: reason.toString(), at: Date.now() })
      this.log.wake()
      if (this.socket === socket) {
        this.socket = undefined
        this.reports.linkDown()
      }
      if (this.keepLinked) this.scheduleRedial()
    })
    const link = {
      send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
      waitFor: <T extends ControlMessage>(
        matches: (frame: ControlMessage) => frame is T,
        timeoutMs?: number,
      ) => this.log.waitFor(matches, timeoutMs, from),
    }
    await this.reports.attach(link).catch((error: unknown) => {
      throw new Error(
        `machine ${this.workspace.machineId} report handshake: ${String(error)}; frames: ${this.log.frames
          .slice(from)
          .map((frame) => frame.type)
          .join(',')}; closes: ${JSON.stringify(this.closes)}`,
      )
    })
    // What it saved while unlinked goes first, as a daemon's outbox does (POD-8501).
    const flushed = await this.reports.flush()
    if (flushed) this.confirmedReport = Math.max(this.confirmedReport, flushed.through)
    const saved = await this.reports.send(inventoryValueItems(fixtureInventory()))
    this.confirmedReport = Math.max(this.confirmedReport, saved.through)
    link.send({
      type: 'machineCommandsReceived',
      databaseId: `mw-database-${this.workspace.marker}`,
      epoch: this.commandEpoch,
      mark: this.commandMark,
    })
    this.links += 1
    this.linkedAt = Date.now()
  }

  private scheduleRedial(): void {
    if (this.redial) return
    this.redial = (async () => {
      let wait = 500
      while (this.keepLinked && !this.linked) {
        await delay(wait + Math.floor(Math.random() * 250))
        try {
          await this.connect()
        } catch {
          wait = Math.min(5_000, wait * 2)
        }
      }
    })().finally(() => {
      this.redial = undefined
    })
  }

  /** Resume ordinary daemon redials after a scenario deliberately held it offline. */
  startRedial(): void {
    this.keepLinked = true
    this.scheduleRedial()
  }

  private send(message: DaemonMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  private heldCwd(sessionId: string): string {
    return (
      this.startedSessionCwds.get(sessionId) ??
      (sessionId === this.workspace.sessionId
        ? this.workspace.cwd
        : `${this.workspace.cwd}-${sessionId.slice(-3)}`)
    )
  }

  private onFrame(frame: ControlMessage): void {
    this.reports.receive(frame)
    if (frame.type === 'machineSessionsHeldRequest') {
      const { sessionId } = this.workspace
      const held = [...new Set([...(this.heldSessions ?? [sessionId]), ...this.startedSessions])]
      this.send({
        type: 'machineSessionsHeld',
        requestId: frame.requestId,
        sessions: held
          .filter((id) => !this.parkedSessions.has(id))
          .map((id) => ({
            sessionId: id,
            durableLabel: `podium-${id}`,
            state: 'running' as const,
            bind: {
              cmd: 'shell',
              // A session of the many (`heldSessions`) works in a folder named by its id's end.
              cwd: this.heldCwd(id),
              agentKind: 'shell',
              geometry: { cols: 80, rows: 24 },
            },
          })),
        otherDurableLabels: [],
      })
      return
    }
    if (frame.type === 'sessionPriority') {
      if (frame.attached === true) this.watched.add(frame.sessionId)
      else this.watched.delete(frame.sessionId)
    }
    if (
      frame.type === 'sessionPriority' &&
      frame.sessionId === this.workspace.sessionId &&
      frame.attached === true
    ) {
      this.print()
      return
    }
    if (frame.type === 'machineCommand') this.onCommand(frame as MachineCommandMessage)
    if (frame.type === 'machineQuery') {
      const query = frame as { id: string; kind: string }
      this.queries[query.kind] = (this.queries[query.kind] ?? 0) + 1
      // A checkout scan finds nothing on this machine; a file search finds one MARKED path (the
      // answer names its workspace, POD-8447); it runs no other kind.
      const answer =
        query.kind === 'checkout.scan'
          ? { repositories: [], diagnostics: [] }
          : query.kind === 'file.search'
            ? { paths: [`${this.workspace.marker}found.ts`] }
            : undefined
      this.send(
        (answer !== undefined
          ? { type: 'machineQueryAnswer', id: query.id, ok: true, answer }
          : {
              type: 'machineQueryAnswer',
              id: query.id,
              ok: false,
              reason: 'unknown-kind',
            }) as DaemonMessage,
      )
    }
  }

  private onCommand(command: MachineCommandMessage): void {
    const seen = this.commands.get(command.id)
    this.commands.set(command.id, {
      kind: command.kind,
      count: (seen?.count ?? 0) + 1,
      at: seen?.at ?? Date.now(),
      sessionId: (command.body as { sessionId?: string } | undefined)?.sessionId,
    })
    this.commandEpoch = command.epoch
    this.commandMark = Math.max(this.commandMark, command.seq)
    this.send({
      type: 'machineCommandsReceived',
      databaseId: `mw-database-${this.workspace.marker}`,
      epoch: this.commandEpoch,
      mark: this.commandMark,
    })
    if (seen) return
    this.onCommandReceived?.(command, Date.now())
    void this.executeCommand(command)
      .then((outcome) =>
        this.reports.send([
          {
            kind: 'machineCommandResult',
            body: {
              epoch: command.epoch,
              id: command.id,
              ...outcome,
            },
          },
        ]),
      )
      .catch(() => undefined)
  }

  private async executeCommand(
    command: MachineCommandMessage,
  ): Promise<{ state: 'succeeded'; result: unknown } | { state: 'failed'; reason: string }> {
    const sessionId =
      (command.body as { sessionId?: string })?.sessionId ?? this.workspace.sessionId
    if (command.kind === 'session.park') {
      this.parkedSessions.add(sessionId)
      return { state: 'succeeded', result: { wasRunning: true } }
    }
    if (this.executeShellCommands && command.kind === 'session.run') {
      const body = command.body as SessionRunCommandBody
      const setup = body.setup
      if (setup?.spawn.agentKind !== 'shell') {
        return { state: 'failed', reason: 'the harness only starts shells' }
      }
      const held =
        !this.parkedSessions.has(body.sessionId) &&
        ((this.heldSessions ?? [this.workspace.sessionId]).includes(body.sessionId) ||
          this.startedSessions.has(body.sessionId))
      // The real daemon first joins a held process and restates its bind, regardless of
      // attachOnly. A replace wish starts afresh; attachOnly on an absent process fails.
      const replacing = body.wish.replace === true && !setup.attachOnly
      if (held && !replacing) {
        const cwd = this.heldCwd(body.sessionId)
        this.send({
          type: 'bind',
          sessionId: body.sessionId,
          cmd: 'shell',
          agentKind: 'shell',
          cwd,
          geometry: setup.spawn.geometry ?? { cols: 80, rows: 24 },
        })
        return { state: 'succeeded', result: { cwd, already: true } }
      }
      if (setup.attachOnly)
        return { state: 'failed', reason: 'this machine does not run the session' }
      const cwd = setup.workFolder?.path ?? setup.spawn.cwd
      const requestId = `material:${command.id}`
      this.send({
        type: 'sessionStartMaterialRequest',
        requestId,
        commandId: command.id,
        sessionId: body.sessionId,
        cwd,
      })
      const material = await this.log.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
          frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
      )
      if (!material.ok)
        return { state: 'failed', reason: material.reason ?? 'start material refused' }
      this.parkedSessions.delete(body.sessionId)
      this.startedSessions.add(body.sessionId)
      this.startedSessionCwds.set(body.sessionId, cwd)
      this.send({
        type: 'bind',
        sessionId: body.sessionId,
        cmd: 'shell',
        agentKind: 'shell',
        cwd,
        geometry: setup.spawn.geometry ?? { cols: 80, rows: 24 },
      })
      return { state: 'succeeded', result: { cwd } }
    }
    if (this.executeShellCommands && command.kind === 'session.deliver') {
      if (this.parkedSessions.has(sessionId)) return { state: 'failed', reason: 'not_running' }
      return { state: 'succeeded', result: { shellInput: 'typed' } }
    }
    return { state: 'failed', reason: 'the harness daemon runs no other command' }
  }

  /**
   * Reports of any kind on the link, numbered after the last (POD-8169: a session's agent state,
   * which the machine process writes on the session's row). Resolves once the server saved them.
   */
  async sendReports(
    items: ReadonlyArray<{ kind: string; body?: unknown }>,
  ): Promise<{ through: number }> {
    const saved = await this.reports.send(items)
    if (saved.refused.length > 0)
      throw new Error(`machine reports refused: ${JSON.stringify(saved.refused)}`)
    this.confirmedReport = Math.max(this.confirmedReport, saved.through)
    return { through: saved.through }
  }

  /**
   * Reports a daemon makes whether or not it is linked (POD-8501): sent now when linked, else
   * saved and sent after the next link's handshake. Answers the highest number they took.
   */
  async saveReports(
    items: ReadonlyArray<{ kind: string; body?: unknown }>,
  ): Promise<{ through: number; sent: boolean }> {
    if (this.linked) return { ...(await this.sendReports(items)), sent: true }
    return { ...this.reports.save(items), sent: false }
  }

  /** Reports saved while unlinked that wait for the next link. */
  get reportsWaiting(): number {
    return this.reports.waiting
  }

  /**
   * One write through the machine process that holds the link: the inventory report again (or
   * the one given), with the next number. Resolves once the server confirmed it saved (`machineReportsSaved`), with
   * the time that took and the number confirmed.
   */
  async report(inventory = fixtureInventory()): Promise<{ ms: number; through: number }> {
    if (!this.linked) throw new Error(`the daemon of ${this.workspace.id} is not linked`)
    const started = performance.now()
    const saved = await this.reports.send(inventoryValueItems(inventory))
    this.confirmedReport = Math.max(this.confirmedReport, saved.through)
    return { ms: performance.now() - started, through: saved.through }
  }

  /**
   * Terminal output of any session it holds, as one daemon flush (POD-8488). A real daemon sends
   * only a watched session's output (POD-7760); the caller decides, by {@link watched}.
   */
  output(sessionId: string, bytes: Uint8Array): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    this.socket.send(
      encodeBinaryEnvelope(
        { v: 1, type: 'ptyOutput', sessionId, sourceFrames: 1 } as BinaryEnvelopeHeader,
        bytes,
      ),
    )
    return true
  }

  /** Any frame a daemon sends (POD-9057: a session's runtime events); false when not linked. */
  sendFrame(message: DaemonMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify(message))
    return true
  }

  /** Keep only the newest `keep` frames it received (a long run, POD-8488). */
  trimLog(keep = 200): void {
    this.log.trim(keep)
  }

  /** Print one marked line to the session's terminal. */
  print(): void {
    this.printed += 1
    const text = `${this.workspace.marker}bytes-${this.printed}\r\n`
    if (this.socket?.readyState !== WebSocket.OPEN) return
    this.socket.send(
      encodeBinaryEnvelope(
        {
          v: 1,
          type: 'ptyOutput',
          sessionId: this.workspace.sessionId,
          sourceFrames: 1,
        } as BinaryEnvelopeHeader,
        Buffer.from(text, 'latin1'),
      ),
    )
  }

  /**
   * End the link at once, as a daemon whose heartbeat timed out does (scenario l): with
   * `keepLinked` it redials.
   */
  drop(): void {
    this.socket?.terminate()
  }

  /** Close the link, as a daemon that stops does; no redial. */
  async disconnect(): Promise<void> {
    this.keepLinked = false
    const socket = this.socket
    if (!socket || socket.readyState === WebSocket.CLOSED) return
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close(1000, 'daemon stops')
    await closed
  }
}

// ---------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------

export class FakeClient {
  cookie = ''
  private socket: WebSocket | undefined
  private feed: WebSocket | undefined
  private readonly log = new FrameLog<Frame>()
  private readonly feedLog = new FrameLog<Frame>()
  private output = ''
  private reopen: Promise<void> | undefined
  /** Reopen both sockets and attach again after a close it did not ask for. */
  keepOpen = false
  /** Whether a reopen attaches the terminal again (false once the session is parked). */
  wantsTerminal = true
  /** The `/client` socket the terminal was last attached on. */
  private attachedOn: WebSocket | undefined
  readonly closes: CloseRecord[] = []
  /** When the client last saw its own marked bytes. */
  lastOwnBytesAt = 0
  /** Sign-ins the per-address limit answered 429, and the time waited for them. */
  signInWaits = 0
  signInWaitMs = 0
  /** Socket opens answered "come back" (503 `server_not_ready` or `workspace_loading`). */
  retriedOpens = 0
  /** Socket opens that failed for good (what a person would see as an error), with the answer. */
  readonly failedOpens: string[] = []
  /** The caller address it comes from (the router's `callerHeader`). */
  caller: string
  /** Headers added to every request (a dial straight to a process: what the router would add). */
  extraHeaders: Record<string, string> = {}
  /** Where `/feed` goes when the client dials a process straight (only the Sync pool serves it). */
  feedUrl: (() => string) | undefined
  /**
   * THE LOAD RUN'S CLIENT APP (POD-8488). `withFeed` false: it opens `/client` only (its feed is
   * kept elsewhere, pools.ts `LedgerFeed`). `sessionId`: the session whose terminal it attaches
   * (default the workspace's one). `takeControl`: after each attach it asks for control, as the
   * client app a person types in does. `keepOutput` false: terminal text is not accumulated.
   * `onOutput` sees every terminal frame of any session, decoded.
   */
  withFeed = true
  sessionId: SessionId
  takeControl = false
  keepOutput = true
  onOutput: ((sessionId: string, text: string) => void) | undefined
  /** POD-8862: each send of a keystroke batch (a resend too), and each answer to one. */
  onInputSend: ((data: string, inputSeq: number) => void) | undefined
  onInputResult: ((inputSeq: number, outcome: string) => void) | undefined
  /** The `welcome` of the current `/client` socket acknowledged binary terminal input. */
  private binaryInput = false
  private clientId = ''
  private controllerId: string | null = null
  private readonly inputQueue = new TerminalInputQueue({
    ready: () => this.attached && this.controllerId === this.clientId,
    refused: () => {
      throw new Error('terminal input refused')
    },
    send: ({ data, input }) => {
      this.onInputSend?.(data, input.seq)
      const bytes = Buffer.from(data, 'utf8')
      if (this.binaryInput)
        this.socket?.send(
          encodeBinaryEnvelope({ v: 1, type: 'ptyInput', sessionId: this.sessionId, input }, bytes),
        )
      else
        this.socket?.send(
          JSON.stringify({
            type: 'input',
            sessionId: this.sessionId,
            data: bytes.toString('base64'),
            input,
          }),
        )
    },
  })

  constructor(
    private readonly workspace: ProvisionedWorkspace,
    private readonly routerUrl: () => string,
    private readonly isolation: Isolation,
  ) {
    this.caller = callerAddressOf(workspace.index)
    this.sessionId = workspace.sessionId
  }

  private headers(): Record<string, string> {
    return {
      [WORKSPACE_ID_HEADER]: this.workspace.id,
      cookie: this.cookie,
      [CALLER_HEADER]: this.caller,
      ...this.extraHeaders,
    }
  }

  private countForeign(text: string, into: 'foreignRecords' | 'foreignBytes'): void {
    this.isolation[into] += markersIn(text).filter((index) => index !== this.workspace.index).length
  }

  /**
   * Sign in with the password, through the api pool. Every client of the harness comes from one
   * address (the router's peer), so the sign-in library's limit per address answers 429 at
   * times: the client waits its `retry-after` and tries again, and counts the wait.
   */
  async signIn(): Promise<void> {
    const deadline = Date.now() + 10 * 60_000
    for (;;) {
      const response = await fetch(`${this.routerUrl()}/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [WORKSPACE_ID_HEADER]: this.workspace.id,
          [CALLER_HEADER]: this.caller,
        },
        body: JSON.stringify({ email: this.workspace.email, password: this.workspace.password }),
      })
      const body = await response.text()
      this.countForeign(body, 'foreignRecords')
      if (response.status === 429 && Date.now() < deadline) {
        const retry = Number(response.headers.get('retry-after'))
        const waitMs = (Number.isFinite(retry) && retry > 0 ? retry : 5) * 1_000
        this.signInWaits += 1
        this.signInWaitMs += waitMs
        await delay(waitMs + Math.floor(Math.random() * 500))
        continue
      }
      if (response.status !== 200) {
        throw new Error(`sign-in of ${this.workspace.id}: ${response.status} ${body}`)
      }
      this.cookie = response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .join('; ')
      if (!this.cookie) throw new Error(`sign-in of ${this.workspace.id} set no cookie`)
      return
    }
  }

  /**
   * Open a socket, as a client app does: an answer that says to come back (`server_not_ready`,
   * `workspace_loading`) is tried again after a short wait, for up to 30 s; each is counted.
   */
  private async open(path: string, log: FrameLog<Frame>, caps: string[]): Promise<WebSocket> {
    const deadline = Date.now() + 30_000
    for (;;) {
      try {
        return await this.openOnce(path, log, caps)
      } catch (error) {
        const message = (error as Error).message
        if (!/ 503 .*(server_not_ready|workspace_loading)/.test(message) || Date.now() > deadline) {
          this.failedOpens.push(message.slice(0, 300))
          throw error
        }
        this.retriedOpens += 1
        await delay(500)
      }
    }
  }

  private async openOnce(path: string, log: FrameLog<Frame>, caps: string[]): Promise<WebSocket> {
    const base = path === '/feed' && this.feedUrl ? this.feedUrl() : this.routerUrl()
    const socket = new WebSocket(liveDial(wsUrl(base, `${path}?cap=${CAP_SYNC_HTTP_V1}`)), {
      headers: this.headers(),
      perMessageDeflate: false,
    })
    socket.on('error', () => {})
    socket.on('message', (raw, binary) => {
      if (binary) {
        const decoded = decodeBinaryEnvelope(new Uint8Array(raw as Buffer), PtyOutputBinaryMetadata)
        const text = Buffer.from(decoded.payload).toString('latin1')
        this.countForeign(text, 'foreignBytes')
        this.onOutput?.(decoded.metadata.sessionId, text)
        if (decoded.metadata.sessionId === this.sessionId) {
          if (this.keepOutput) this.output += text
          if (text.includes(`${this.workspace.marker}bytes-`)) this.lastOwnBytesAt = Date.now()
        }
        log.wake()
        return
      }
      const text = raw.toString()
      this.countForeign(text, 'foreignRecords')
      try {
        const frame = JSON.parse(text) as Frame
        if (path === '/client') {
          if (frame.type === 'controllerChanged' || frame.type === 'attached') {
            this.controllerId = typeof frame.controllerId === 'string' ? frame.controllerId : null
            this.inputQueue.flush()
          }
          if (frame.type === 'terminalInputResult') {
            const result = TerminalInputResultMessage.parse(frame)
            this.onInputResult?.(result.input.seq, result.outcome)
            this.inputQueue.result(result)
          }
        }
        log.push(frame)
      } catch {
        // Not a frame.
      }
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('unexpected-response', (_request, response) => {
        let body = ''
        response.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        response.on('end', () =>
          reject(new Error(`${path} of ${this.workspace.id}: ${response.statusCode} ${body}`)),
        )
      })
      socket.once('close', (code) => reject(new Error(`${path} closed ${code} before it opened`)))
    })
    socket.send(
      JSON.stringify({
        type: 'hello',
        clientId: '',
        viewport: { cols: 80, rows: 24, dpr: 1 },
        caps,
        wireVersion: CLIENT_WIRE_VERSION,
      }),
    )
    return socket
  }

  /** Open `/client` (the machine process) and `/feed` (the Sync process). */
  async openSockets(): Promise<void> {
    const clientFrom = this.log.length
    const client = await this.open('/client', this.log, [
      CAP_TERMINAL_OUTPUT_BINARY_V1,
      CAP_SYNC_HTTP_V1,
      ...(this.takeControl ? [CAP_TERMINAL_INPUT_BINARY_V1] : []),
    ])
    this.socket = client
    this.binaryInput = false
    this.watchClose(client)
    // A socket accepted and closed at once (4504 held elsewhere, 4503, 4429) fails the open
    // with its close, as a client app reads it, rather than waiting out the welcome.
    const welcome = await Promise.race([
      this.log.waitFor((frame): frame is Frame => frame.type === 'welcome', 20_000, clientFrom),
      closedBeforeWelcome(client),
    ])
    this.clientId = String(welcome.clientId)
    this.inputQueue.transport('ready')
    this.binaryInput =
      Array.isArray(welcome.caps) && welcome.caps.includes(CAP_TERMINAL_INPUT_BINARY_V1)
    if (!this.withFeed) return
    const feedFrom = this.feedLog.length
    const feed = await this.open('/feed', this.feedLog, [CAP_SYNC_HTTP_V1, CAP_METADATA_DELTA])
    this.feed = feed
    this.watchClose(feed)
    // A feed with no cursor may say nothing until a change: any first frame, or still open.
    await this.feedLog
      .waitFor((frame): frame is Frame => typeof frame.type === 'string', 2_000, feedFrom)
      .catch(() => undefined)
    if (feed.readyState !== WebSocket.OPEN) {
      throw new Error(`/feed of ${this.workspace.id} closed at admission`)
    }
  }

  private watchClose(socket: WebSocket): void {
    socket.once('close', (code, reason) => {
      if (socket === this.socket) this.inputQueue.transport('pending')
      this.closes.push({ code, reason: reason.toString(), at: Date.now() })
      if (this.socket === socket) this.socket = undefined
      if (this.feed === socket) this.feed = undefined
      this.log.wake()
      if (this.keepOpen) this.scheduleReopen()
    })
  }

  private scheduleReopen(): void {
    if (this.reopen) return
    this.reopen = (async () => {
      let wait = 500
      while (this.keepOpen) {
        await delay(wait + Math.floor(Math.random() * 250))
        try {
          if (!this.socketOpen || (this.withFeed && !this.feedOpen)) {
            this.closeSockets()
            await this.openSockets()
          }
          // A parked session has no terminal to attach.
          if (this.wantsTerminal && this.attachedOn !== this.socket) await this.attach()
          // A close while this ran found the reopen still running and left it to this loop:
          // done only when the sockets are open and the terminal attached on the open one.
          if (
            this.socketOpen &&
            (!this.withFeed || this.feedOpen) &&
            (!this.wantsTerminal || this.attachedOn === this.socket)
          )
            return
        } catch {
          wait = Math.min(5_000, wait * 2)
        }
      }
    })().finally(() => {
      this.reopen = undefined
    })
  }

  get socketOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN
  }
  get feedOpen(): boolean {
    return this.feed?.readyState === WebSocket.OPEN
  }

  /** Attach the session's terminal; the daemon then prints its marked bytes. */
  async attach(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    const { sessionId } = this
    const first = this.log.length
    for (;;) {
      const from = this.log.length
      this.socket?.send(JSON.stringify({ type: 'attach', sessionId }))
      try {
        await this.log.waitFor(
          (frame): frame is Frame => frame.type === 'attached' && frame.sessionId === sessionId,
          3_000,
          from,
        )
        this.attachedOn = this.socket
        // Typing then shows whether control came (keystrokes not echoed are counted).
        if (this.takeControl) await this.requestControl().catch(() => undefined)
        this.inputQueue.flush()
        return
      } catch (error) {
        // The session is bound once the daemon's held list was applied: ask again.
        if (Date.now() > deadline) {
          const seen = new Map<string, number>()
          for (const frame of this.log.frames.slice(first)) {
            seen.set(frame.type, (seen.get(frame.type) ?? 0) + 1)
          }
          const answers = this.log.frames
            .slice(first)
            .filter((frame) => /attach|error|refus|outcome/i.test(frame.type))
            .slice(-2)
          throw new Error(
            `attach of ${sessionId} not answered: ${(error as Error).message}; frames since: ` +
              `${JSON.stringify(Object.fromEntries(seen))}; last answers: ${JSON.stringify(answers)}`,
          )
        }
      }
    }
  }

  /**
   * Take control of the attached session (POD-1081 §3), as the client app a person types in does,
   * and wait for the server's `controllerChanged` that names it.
   */
  async requestControl(timeoutMs = 10_000): Promise<void> {
    const from = this.log.length
    this.socket?.send(
      JSON.stringify({
        type: 'requestControl',
        sessionId: this.sessionId,
        geometry: { cols: 120, rows: 40 },
      }),
    )
    await this.log.waitFor(
      (frame): frame is Frame =>
        frame.type === 'controllerChanged' && frame.sessionId === this.sessionId,
      timeoutMs,
      from,
    )
  }

  /** Keystrokes into the attached session, as the client app sends them; false when not open. */
  input(text: string): boolean {
    const socket = this.socket
    if (socket?.readyState !== WebSocket.OPEN) return false
    this.inputQueue.push(this.sessionId, text)
    return true
  }

  /** Whether the current socket has its terminal attached (a reopen attaches again). */
  get attached(): boolean {
    return this.socket !== undefined && this.attachedOn === this.socket && this.socketOpen
  }

  /** Keep only the newest frames of both sockets (a long run, POD-8488). */
  trimLogs(keep = 200): void {
    this.log.trim(keep)
    this.feedLog.trim(keep)
  }

  /** Resolve once the client has its own daemon's marked bytes (received at or after `since`). */
  async ownBytes(since = 0, timeoutMs = 20_000): Promise<void> {
    await this.log.until(
      () => this.lastOwnBytesAt >= since && this.lastOwnBytesAt > 0,
      `${this.workspace.id}'s marked bytes`,
      timeoutMs,
    )
  }

  get terminalText(): string {
    return this.output
  }

  private trpc() {
    return createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `${this.routerUrl()}/trpc`,
          headers: () => ({ ...this.headers(), ...TRPC_REQUEST_HEADERS }),
        }),
      ],
    })
  }

  /** A page of a session's conversation, as the chat reads it, through the api pool (POD-9057). */
  async transcriptPage(input: {
    sessionId: SessionId
    anchor?: string
    direction: 'before' | 'after'
    limit: number
  }) {
    return await this.trpc().sessions.transcriptRead.query(input)
  }

  async pairingCode(): Promise<string> {
    return (await this.trpc().machines.pairingCode.mutate({ podiumManaged: false })).code
  }

  /** Rename the session through the api pool; answers the name it wrote. */
  async rename(): Promise<string> {
    const name = `${this.workspace.marker}renamed-${Date.now()}`
    const answer = await this.trpc().sessions.rename.mutate({
      sessionId: this.workspace.sessionId,
      name,
    } as never)
    this.countForeign(JSON.stringify(answer ?? null), 'foreignRecords')
    return name
  }

  /** Archive the session through the api pool: its park is a machine command for the daemon. */
  async archive(): Promise<unknown> {
    const answer = await this.trpc().sessions.setArchived.mutate({
      sessionId: this.workspace.sessionId,
      archived: true,
    } as never)
    this.countForeign(JSON.stringify(answer ?? null), 'foreignRecords')
    return answer
  }

  /**
   * The workspace's saved data through the api pool, its selector as `?workspace=` (the router
   * rewrites it): the whole body, searched for other workspaces' markers.
   */
  async bootstrap(): Promise<string> {
    const response = await fetch(
      `${this.routerUrl()}/sync/bootstrap?${WORKSPACE_QUERY}=${this.workspace.id}`,
      { headers: { cookie: this.cookie, [CALLER_HEADER]: this.caller, ...SYNC_WIRE_HEADERS } },
    )
    const body = await response.text()
    this.countForeign(body, 'foreignRecords')
    if (response.status !== 200) {
      throw new Error(`/sync/bootstrap of ${this.workspace.id}: ${response.status} ${body}`)
    }
    return body
  }

  /**
   * Any tRPC procedure through the api pool, with this client's workspace and cookie (or the
   * `selector` and `cookie` given, for cross use). Never throws: the answer or the refusal, and
   * whether its text holds another workspace's marker.
   */
  async call(
    path: string,
    input: unknown,
    kind: 'query' | 'mutation',
    as: { selector?: string; cookie?: string; sent?: readonly string[] } = {},
  ): Promise<CallOutcome> {
    const headers = {
      ...this.headers(),
      ...(as.selector === undefined ? {} : { [WORKSPACE_ID_HEADER]: as.selector }),
      ...(as.cookie === undefined ? {} : { cookie: as.cookie }),
    }
    const client = createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `${this.routerUrl()}/trpc`,
          headers: () => ({ ...headers, ...TRPC_REQUEST_HEADERS }),
        }),
      ],
    })
    let target: unknown = client
    for (const part of path.split('.')) target = (target as Record<string, unknown>)[part]
    const procedure = target as Record<'query' | 'mutate', (input: unknown) => Promise<unknown>>
    try {
      const answer = await (kind === 'query' ? procedure.query(input) : procedure.mutate(input))
      const text = JSON.stringify(answer ?? null)
      return {
        ok: true,
        status: 200,
        code: 'OK',
        text: text.slice(0, 400),
        foreign: this.foreignIn(text, as.sent),
        full: text,
        value: answer,
      }
    } catch (error) {
      const failure = error as TRPCClientError<AppRouter>
      const data = failure.data
      const response = failure.meta?.response as Response | undefined
      const body = failure.meta?.responseJSON
      // The workspace edge and router can refuse before tRPC runs. Its client calls
      // that a transform failure; keep the HTTP answer instead of reporting status 0.
      const refusal =
        !data &&
        body !== null &&
        typeof body === 'object' &&
        'error' in body &&
        typeof body.error === 'string'
          ? body.error
          : undefined
      const text = refusal === undefined ? failure.message : JSON.stringify(body)
      return {
        ok: false,
        status: data?.httpStatus ?? response?.status ?? 0,
        code: data?.code ?? refusal ?? 'UNKNOWN',
        text: text.slice(0, 400),
        foreign: this.foreignIn(text, as.sent),
        full: text,
      }
    }
  }

  /** An HTTP request through the router with this client's selector and cookie (or others). */
  async http(
    path: string,
    init: {
      method?: string
      body?: unknown
      selector?: string
      cookie?: string
      sent?: readonly string[]
    } = {},
  ): Promise<CallOutcome> {
    const response = await fetch(`${this.routerUrl()}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(path.startsWith('/trpc/') ? TRPC_REQUEST_HEADERS : {}),
        ...(path.startsWith('/sync/') ? SYNC_WIRE_HEADERS : {}),
        ...this.headers(),
        ...(init.selector === undefined ? {} : { [WORKSPACE_ID_HEADER]: init.selector }),
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const text = await response.text()
    let code = String(response.status)
    try {
      const parsed = JSON.parse(text) as { error?: unknown }
      if (typeof parsed.error === 'string') code = parsed.error
    } catch {
      // Not JSON.
    }
    return {
      ok: response.status < 400,
      status: response.status,
      code,
      text: text.slice(0, 400),
      foreign: this.foreignIn(text, init.sent),
      full: text,
    }
  }

  /** Other workspaces' markers in `text`, not counting the ids the caller sent itself. */
  private foreignIn(text: string, sent: readonly string[] = []): number {
    let rest = text
    for (const id of sent) rest = rest.split(id).join('')
    return markersIn(rest).filter((index) => index !== this.workspace.index).length
  }

  /**
   * Subscribe a topic key on the `/client` socket: the server's first answer for that key
   * (`topicSnapshot`, or `topicClosed` with its reason).
   */
  async topic(key: string, timeoutMs = 10_000): Promise<Frame> {
    const from = this.log.length
    this.socket?.send(JSON.stringify({ type: 'topicSubscribe', key }))
    return await this.log.waitFor(
      (frame): frame is Frame =>
        (frame.type === 'topicSnapshot' || frame.type === 'topicClosed') && frame.key === key,
      timeoutMs,
      from,
    )
  }

  /**
   * Ask to attach `sessionId` on the `/client` socket, once: the first answer that names it
   * (`attached`, or any refusal or error frame), or none within the time.
   */
  async attachOnce(sessionId: string, timeoutMs = 5_000): Promise<Frame | undefined> {
    const from = this.log.length
    this.socket?.send(JSON.stringify({ type: 'attach', sessionId }))
    return await this.log
      .waitFor(
        (frame): frame is Frame =>
          JSON.stringify(frame).includes(sessionId) &&
          /attach|error|refus|outcome|denied|gone|closed/i.test(frame.type),
        timeoutMs,
        from,
      )
      .catch(() => undefined)
  }

  /** Every frame the `/client` socket received, parsed, in order (binary terminal bytes aside). */
  get clientFrames(): readonly Frame[] {
    return this.log.frames
  }

  /** Every frame the `/feed` socket received, parsed, in order. */
  get feedFrames(): readonly Frame[] {
    return this.feedLog.frames
  }

  /** Send one frame as it is on the `/client` socket (a presence room's join or update). */
  send(frame: unknown): void {
    this.socket?.send(JSON.stringify(frame))
  }

  /** Resolve with the first `/client` frame from index `from` on that `matches`. */
  async clientFrame(matches: (frame: Frame) => boolean, timeoutMs = 10_000, from = 0) {
    return await this.log.waitFor((frame): frame is Frame => matches(frame), timeoutMs, from)
  }

  /** Resolve once the feed brought a change whose text holds `text`. */
  async feedHas(text: string, timeoutMs = 20_000): Promise<void> {
    await this.feedLog.waitFor(
      (frame): frame is Frame => frame.type === 'feedDelta' && JSON.stringify(frame).includes(text),
      timeoutMs,
    )
  }

  private closeSockets(): void {
    for (const socket of [this.socket, this.feed]) {
      if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate()
    }
  }

  /**
   * End both sockets at once, as a client app whose heartbeat timed out does (scenario l): with
   * `keepOpen` it reopens them.
   */
  drop(): void {
    this.closeSockets()
  }

  /** Close both sockets, as a client app that is closed does; no reopen. */
  async disconnect(): Promise<void> {
    this.inputQueue.clear()
    this.inputQueue.transport('pending')
    this.keepOpen = false
    const sockets = [this.socket, this.feed].filter(
      (socket): socket is WebSocket => socket !== undefined && socket.readyState === WebSocket.OPEN,
    )
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once('close', () => resolve())
            socket.close(1000, 'client closes')
          }),
      ),
    )
  }
}

/** One workspace's daemon and client, and what was counted against isolation. */
export class WorkspaceDriver {
  readonly isolation: Isolation = { foreignRecords: 0, foreignBytes: 0, foreignDaemonFrames: 0 }
  readonly daemon: FakeDaemon
  readonly client: FakeClient

  constructor(
    readonly workspace: ProvisionedWorkspace,
    routerUrl: () => string,
    /** Where the client goes, when not where the daemon goes (scenario l). */
    clientUrl: () => string = routerUrl,
  ) {
    this.daemon = new FakeDaemon(workspace, routerUrl, this.isolation)
    this.client = new FakeClient(workspace, clientUrl, this.isolation)
  }

  /**
   * The first visit signs in, links the daemon, opens both client sockets, attaches, sees the
   * marked bytes, renames through the api pool and reads the name back (bootstrap and feed).
   */
  async firstVisit(): Promise<{ renamed: string }> {
    const pairing = this.workspace.pairing
    if (pairing) {
      await this.client.signIn()
      const code = pairing.source === 'api' ? await this.client.pairingCode() : pairing.code
      await this.daemon.pair(code)
    }
    await this.daemon.connect()
    if (!pairing) await this.client.signIn()
    await this.client.openSockets()
    await this.client.attach()
    await this.client.ownBytes()
    const renamed = await this.client.rename()
    const body = await this.client.bootstrap()
    if (!body.includes(renamed)) {
      throw new Error(`${this.workspace.id}: the rename is not in its bootstrap`)
    }
    await this.client.feedHas(renamed)
    return { renamed }
  }

  /** Link again and open the client again (after a disconnect or a drop). */
  async visitAgain(): Promise<void> {
    const since = Date.now()
    await this.daemon.connect()
    await this.client.openSockets()
    await this.client.attach()
    await this.client.ownBytes(since)
  }

  async disconnect(): Promise<void> {
    await this.client.disconnect()
    await this.daemon.disconnect()
  }
}
