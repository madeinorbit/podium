/**
 * ONE THREAD OF THE LOAD RUN'S DRIVER (POD-8488). Test support only.
 *
 * The load run (load.ts) gives each of its worker threads a few ACTIVE workspaces and drives
 * them through the test router, as their machines and client apps would, for as long as the run
 * lasts. Spreading them over threads keeps the driver's own event loop out of the figures it
 * measures; each thread reports its loop delay so a slow driver cannot pass for a slow server.
 *
 * PER ACTIVE WORKSPACE:
 * - TWO MACHINES, each a fake daemon (driver.ts) holding ten running sessions. A real daemon sends
 *   a session's terminal output only while a client app has it attached (POD-7760,
 *   `apps/daemon/src/output-scheduler.ts`), so only those sessions stream bytes, at the rate of
 *   the recorded trace (load-trace.json). Every session sends what a real daemon reports for a
 *   running agent: its agent state at each turn's start and end, and its activity facts at those
 *   edges and at most once a minute while it is active, one batch in flight per machine with only
 *   the newest value per session waiting (as the real daemon's value store sends them).
 * - THREE CLIENT APPS, each signed in on its own, each with its `/client` socket, a feed kept as
 *   a client app keeps it (pools.ts `LedgerFeed`: resume by position, heal over `/sync/delta`)
 *   and one session of its own attached and controlled, typed into in bursts as a person types.
 *   The daemon echoes every keystroke at once, as a terminal does: the client times each echo.
 * - WRITES THROUGH THE API POOL, each confirmed by its answer: a prompt (`sessions.sendText`) and a
 *   mail (`messages.send`) to running sessions, timed from the answer to the daemon's receipt of
 *   the `session.deliver` command; issue writes (create, title change, comment) and session
 *   renames, timed from the answer to their arrival on each client app's feed.
 * - AUTOMATIONS, one-off, due through the run: each is timed from its due time to the daemon's
 *   receipt of the `session.run` that starts it.
 *
 * Every confirmed write is kept in a ledger and handed back at `stop`; load.ts reads each one
 * back from the database.
 *
 * Messages in: `start`, `phase`, `burst`, `status`, `stop`. Out: `ready`, `metrics`, `status`,
 * `ledger`, `failed`.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { MachineId, SessionId } from '@podium/model'
import { CAP_TERMINAL_INPUT_BINARY_V1 } from '@podium/protocol'
import type { SigningKeyPair } from '@podium/runtime/signing'
import { agentStateBody } from '../agent-state-body'
import { callerAddressOf, FakeClient, FakeDaemon, type Isolation } from './driver'
import { LoadWrites } from './load-writes'
import { LedgerFeed } from './pools'
import type { ProvisionedWorkspace } from './provision'

declare const self: Worker

// ---- the messages ---------------------------------------------------------------------------

/** One active workspace, as load.ts seeded it. */
export interface LoadWorkspace {
  readonly workspace: ProvisionedWorkspace
  /** The second machine (the first is the workspace's own). */
  readonly second: { readonly machineId: MachineId; readonly key: SigningKeyPair }
  /** The sessions each machine holds: [first machine's, second machine's]. */
  readonly held: readonly [readonly SessionId[], readonly SessionId[]]
  /** The session each of the three client apps attaches and types into. */
  readonly typed: readonly SessionId[]
}

export interface LoadTrace {
  readonly capture: {
    readonly busyBytesPerSecond: number
    readonly busyWritesPerSecond: number
    readonly renderBytesPerTextChar: number
    readonly toolLineBytes: number
  }
  readonly durationS: number
  readonly busy: readonly (readonly [number, number])[]
  readonly text: readonly (readonly [number, number])[]
  readonly tools: readonly number[]
}

/** How often each workspace does what (seconds between, on average). */
export interface LoadRates {
  readonly promptEveryS: number
  readonly mailEveryS: number
  readonly issueEveryS: number
  readonly renameEveryS: number
  /** A typed line's keystrokes, and the pause between lines. */
  readonly lineKeys: readonly [number, number]
  readonly keyGapMs: readonly [number, number]
  readonly linePauseS: readonly [number, number]
  /** Automations per workspace and when they are due, ms after the run's steady start. */
  readonly automationDueMs: readonly number[]
}

export type ToLoadWorker =
  | {
      readonly type: 'start'
      readonly thread: number
      readonly routerUrl: string
      readonly workspaces: readonly LoadWorkspace[]
      readonly trace: LoadTrace
      readonly rates: LoadRates
      /** Epoch ms the automations' due times count from. */
      readonly dueFrom: number
    }
  | { readonly type: 'phase'; readonly name: string }
  | { readonly type: 'burst'; readonly writers: number }
  | { readonly type: 'status' }
  | { readonly type: 'stop' }

/** What a client app saw, as it happened. */
export interface ClientEvent {
  readonly at: number
  readonly workspace: string
  /** `app-<n>` (one of the three client apps), `machine-<n>`, `api`. */
  readonly who: string
  readonly kind: string
  readonly detail: string
}

/** One window's samples (ms), by what they time. */
export interface LoadSamples {
  echo: number[]
  /** POD-8862: the part of an echo spent in the client app's queue, before its first send. */
  echoQueued: number[]
  /** POD-8862: from the keystroke's last send to its echo. */
  echoFromSend: number[]
  /** POD-8862: from a keystroke's send to the daemon's answer for it reaching the client app. */
  inputAnswer: number[]
  promptToDaemon: number[]
  mailToDaemon: number[]
  automationToDaemon: number[]
  syncFromAnswer: number[]
  syncFromSend: number[]
  apiWrite: number[]
  burstWrite: number[]
  reportAck: number[]
}

export interface LoadCounts {
  keystrokes: number
  keystrokesUnsent: number
  keystrokesLost: number
  /** POD-8862: keystrokes the client app sent more than once, and `retry` answers it had. */
  keystrokesResent: number
  inputRetries: number
  outputFrames: number
  outputBytes: number
  reportsSent: number
  reportsCoalesced: number
  reportsFailed: number
  apiCalls: number
  apiFailed: number
  burstWrites: number
  burstFailed: number
  syncMissing: number
  /** Feeds that never carried a write a newer write to the same row replaced (newest value wins). */
  syncSuperseded: number
  prompts: number
  mails: number
  issueWrites: number
  renames: number
}

export interface LoadMetrics {
  readonly type: 'metrics'
  readonly thread: number
  readonly phase: string
  readonly from: number
  readonly to: number
  readonly samples: LoadSamples
  readonly counts: LoadCounts
  readonly events: readonly ClientEvent[]
  /** This thread's event-loop delay p99 and max over the window, ms. */
  readonly loopP99Ms: number
  readonly loopMaxMs: number
}

export interface WorkspaceStatus {
  readonly id: string
  readonly daemonsLinked: number
  readonly appsAttached: number
  readonly feedsOpen: number
  /** Each machine and client app, as it stands: for a workspace that is not served. */
  readonly detail: string
}

export interface LoadLedger {
  readonly type: 'ledger'
  readonly thread: number
  readonly renames: {
    workspaceId: string
    sessionId: string
    last: string | undefined
    triedAfter: string[]
  }[]
  readonly issues: {
    workspaceId: string
    issueId: string
    title: string
    triedAfter: string[]
    comments: number
  }[]
  readonly reports: { workspaceId: string; machineId: string; through: number }[]
  readonly prompts: { workspaceId: string; sessionId: string; token: string }[]
  readonly mails: { workspaceId: string; sessionId: string; token: string }[]
  readonly automations: { workspaceId: string; automationId: string; dueAt: number }[]
  readonly automationStarts: { workspaceId: string; sessionId: string; at: number }[]
}

export type FromLoadWorker =
  | { readonly type: 'ready'; readonly thread: number; readonly failures: readonly string[] }
  | LoadMetrics
  | { readonly type: 'status'; readonly thread: number; readonly workspaces: WorkspaceStatus[] }
  | LoadLedger
  | { readonly type: 'failed'; readonly thread: number; readonly error: string }

// ---- state ----------------------------------------------------------------------------------

const post = (message: FromLoadWorker) => self.postMessage(message)

let thread = 0
let phase = 'setup'
let running = false
let windowFrom = Date.now()
const loop = monitorEventLoopDelay({ resolution: 10 })
loop.enable()

const emptySamples = (): LoadSamples => ({
  echo: [],
  echoQueued: [],
  echoFromSend: [],
  inputAnswer: [],
  promptToDaemon: [],
  mailToDaemon: [],
  automationToDaemon: [],
  syncFromAnswer: [],
  syncFromSend: [],
  apiWrite: [],
  burstWrite: [],
  reportAck: [],
})
const emptyCounts = (): LoadCounts => ({
  keystrokes: 0,
  keystrokesUnsent: 0,
  keystrokesLost: 0,
  keystrokesResent: 0,
  inputRetries: 0,
  outputFrames: 0,
  outputBytes: 0,
  reportsSent: 0,
  reportsCoalesced: 0,
  reportsFailed: 0,
  apiCalls: 0,
  apiFailed: 0,
  burstWrites: 0,
  burstFailed: 0,
  syncMissing: 0,
  syncSuperseded: 0,
  prompts: 0,
  mails: 0,
  issueWrites: 0,
  renames: 0,
})
let samples = emptySamples()
let counts = emptyCounts()
let events: ClientEvent[] = []

function event(workspace: string, who: string, kind: string, detail: string): void {
  events.push({ at: Date.now(), workspace, who, kind, detail: detail.slice(0, 240) })
}

/** Send this window's figures and start the next. */
function flush(): void {
  const to = Date.now()
  post({
    type: 'metrics',
    thread,
    phase,
    from: windowFrom,
    to,
    samples,
    counts,
    events,
    loopP99Ms: loop.percentile(99) / 1e6,
    loopMaxMs: loop.max / 1e6,
  })
  loop.reset()
  samples = emptySamples()
  counts = emptyCounts()
  events = []
  windowFrom = to
}

const between = (range: readonly [number, number]) =>
  range[0] + Math.random() * (range[1] - range[0])

// ---- the output trace -----------------------------------------------------------------------

interface TraceTable {
  readonly busy: Uint8Array
  /** Bytes a second's text and tool events render as. */
  readonly burst: Float64Array
  readonly writeBytes: number
  readonly writesPerSecond: number
}

function traceTable(trace: LoadTrace): TraceTable {
  const busy = new Uint8Array(trace.durationS + 1)
  for (const [from, to] of trace.busy) busy.fill(1, from, Math.min(to + 1, busy.length))
  const burst = new Float64Array(trace.durationS + 1)
  for (const [at, chars] of trace.text) {
    burst[at] = (burst[at] ?? 0) + chars * trace.capture.renderBytesPerTextChar
  }
  for (const at of trace.tools) burst[at] = (burst[at] ?? 0) + trace.capture.toolLineBytes
  return {
    busy,
    burst,
    writesPerSecond: trace.capture.busyWritesPerSecond,
    writeBytes: Math.round(trace.capture.busyBytesPerSecond / trace.capture.busyWritesPerSecond),
  }
}

const FILLER = Buffer.from(
  '\x1b[2K\x1b[1G\x1b[38;5;174m✻\x1b[39m Working… (esc to interrupt) '.repeat(64),
  'utf8',
)

// ---- one active workspace -------------------------------------------------------------------

interface SessionState {
  readonly id: SessionId
  readonly daemon: FakeDaemon
  readonly offsetS: number
  carry: number
  burstLeft: number
  lastSecond: number
  busy: boolean
  workingMsTotal: number
  workingSince: number
  lastActivityReport: number
  lastOutputAt: number
}

interface PendingDelivery {
  readonly kind: 'prompt' | 'mail'
  readonly sentAt: number
  readonly answeredAt: number
}

class Reporter {
  private readonly pending = new Map<string, { kind: string; body: unknown }>()
  private inFlight = false
  constructor(private readonly daemon: FakeDaemon) {}

  offer(key: string, item: { kind: string; body: unknown }): void {
    if (this.pending.has(key)) counts.reportsCoalesced++
    this.pending.set(key, item)
    this.flush()
  }

  flush(): void {
    if (this.inFlight || this.pending.size === 0 || !this.daemon.linked) return
    const items = [...this.pending.values()]
    this.pending.clear()
    this.inFlight = true
    const started = performance.now()
    counts.reportsSent += items.length
    void this.daemon
      .sendReports(items)
      .then(
        () => samples.reportAck.push(performance.now() - started),
        () => {
          counts.reportsFailed += items.length
        },
      )
      .finally(() => {
        this.inFlight = false
        this.flush()
      })
  }
}

class ActiveWorkspace {
  readonly isolation: Isolation = { foreignRecords: 0, foreignBytes: 0, foreignDaemonFrames: 0 }
  readonly daemons: readonly [FakeDaemon, FakeDaemon]
  readonly reporters: readonly [Reporter, Reporter]
  readonly apps: FakeClient[] = []
  readonly feeds: LedgerFeed[] = []
  readonly sessions: SessionState[] = []
  /** Sessions no client app types into: prompts and mail go to them. */
  readonly quiet: SessionId[] = []
  readonly id: string
  readonly marker: string
  private serial = 0
  private readonly pendingKeys: Map<number, number>[] = []
  private readonly deliveries = new Map<string, PendingDelivery[]>()
  private readonly writes = new LoadWrites(
    () => this.apps.length,
    (fromAnswer, fromSend) => {
      samples.syncFromAnswer.push(fromAnswer)
      samples.syncFromSend.push(fromSend)
    },
  )
  private readonly closesSeen = new Map<object, number>()
  private readonly feedSeen = new Map<
    LedgerFeed,
    { closes: number; resumes: number; heals: number; errors: number }
  >()
  readonly ledger = {
    renames: new Map<string, { last: string | undefined; triedAfter: string[] }>(),
    issues: new Map<string, { title: string; triedAfter: string[]; comments: number }>(),
    prompts: [] as { sessionId: string; token: string }[],
    mails: [] as { sessionId: string; token: string }[],
    automations: [] as { automationId: string; dueAt: number }[],
    automationStarts: [] as { sessionId: string; at: number }[],
  }
  private readonly dueAutomations: number[] = []

  constructor(
    readonly load: LoadWorkspace,
    private readonly routerUrl: () => string,
    private readonly trace: TraceTable,
    private readonly rates: LoadRates,
  ) {
    const { workspace, second, held } = load
    this.id = workspace.id
    this.marker = workspace.marker
    const first = new FakeDaemon(workspace, routerUrl, this.isolation)
    const other = new FakeDaemon(
      { ...workspace, machineId: second.machineId, key: second.key },
      routerUrl,
      this.isolation,
    )
    this.daemons = [first, other]
    this.reporters = [new Reporter(first), new Reporter(other)]
    for (const [index, daemon] of this.daemons.entries()) {
      daemon.heldSessions = held[index]
      daemon.executeShellCommands = true
      daemon.extraCaps = [CAP_TERMINAL_INPUT_BINARY_V1]
      // A terminal echoes what is typed at once.
      daemon.onPtyInput = (sessionId, bytes) => {
        daemon.output(sessionId, bytes)
      }
      daemon.onCommandReceived = (command, at) => this.commandReceived(command, at)
      for (const id of held[index] ?? []) {
        this.sessions.push({
          id,
          daemon,
          offsetS: Math.floor(Math.random() * trace.busy.length),
          carry: 0,
          burstLeft: 0,
          lastSecond: -1,
          busy: false,
          workingMsTotal: 0,
          workingSince: 0,
          lastActivityReport: 0,
          lastOutputAt: 0,
        })
        if (!load.typed.includes(id)) this.quiet.push(id)
      }
    }
    for (const [index, sessionId] of load.typed.entries()) {
      const app = new FakeClient(workspace, routerUrl, this.isolation)
      // Each client app is a computer of its own (the sign-in limit is per address).
      app.caller = callerAddressOf(1000 + workspace.index * 3 + index)
      app.withFeed = false
      app.sessionId = sessionId
      app.takeControl = true
      app.keepOutput = false
      const pending = new Map<number, number>()
      this.pendingKeys.push(pending)
      // POD-8862: when each keystroke left the client app's queue (first and last send), so an
      // echo splits into its wait in the queue and the rest.
      const sends = new Map<number, { first: number; last: number }>()
      // The daemon echoes before it answers, so the answer is timed from its own send.
      const byInputSeq = new Map<number, number>()
      app.onInputSend = (data, inputSeq) => {
        const match = /~k(\d+)~/.exec(data)
        if (!match) return
        const seq = Number(match[1])
        const now = performance.now()
        const sent = sends.get(seq)
        if (sent) {
          if (sent.last === sent.first) counts.keystrokesResent++
          sent.last = now
        } else sends.set(seq, { first: now, last: now })
        byInputSeq.set(inputSeq, now)
      }
      app.onInputResult = (inputSeq, outcome) => {
        if (outcome === 'retry') counts.inputRetries++
        const sentAt = byInputSeq.get(inputSeq)
        if (sentAt !== undefined) samples.inputAnswer.push(performance.now() - sentAt)
        byInputSeq.delete(inputSeq)
      }
      app.onOutput = (on, text) => {
        if (on !== sessionId) return
        const now = performance.now()
        for (const match of text.matchAll(/~k(\d+)~/g)) {
          const seq = Number(match[1])
          const sent = pending.get(seq)
          if (sent === undefined) continue
          pending.delete(seq)
          samples.echo.push(now - sent)
          const sentAt = sends.get(seq)
          if (sentAt) {
            samples.echoQueued.push(sentAt.first - sent)
            samples.echoFromSend.push(now - sentAt.last)
            sends.delete(seq)
          }
        }
      }
      this.apps.push(app)
    }
  }

  private token(kind: string): string {
    this.serial += 1
    return `${this.marker}${kind}${this.serial}x`
  }

  /** Sign in the three client apps, link both machines, open, attach, take control, feeds. */
  async visit(): Promise<void> {
    for (const daemon of this.daemons) await daemon.connect()
    for (const [index, app] of this.apps.entries()) {
      await app.signIn()
      await app.openSockets()
      await app.attach(60_000)
      const feed = new LedgerFeed(`${this.id} app-${index}`, {
        routerUrl: this.routerUrl,
        workspace: this.load.workspace,
        cookie: app.cookie,
        syncs: () => [],
      })
      feed.keepSeen = false
      feed.heal = true
      feed.redialAttempts = Number.POSITIVE_INFINITY
      feed.onChange = (change) => this.writes.changeArrived(index, change)
      await feed.connect()
      feed.keepOpen = true
      this.feeds.push(feed)
      this.feedSeen.set(feed, { closes: 0, resumes: 1, heals: 0, errors: 0 })
    }
    for (const daemon of this.daemons) daemon.keepLinked = true
    for (const app of this.apps) app.keepOpen = true
  }

  /** The one-off automations, due through the run (each starts a session on a machine). */
  async scheduleAutomations(dueFrom: number): Promise<void> {
    for (const offset of this.rates.automationDueMs) {
      const dueAt = dueFrom + offset + Math.floor(Math.random() * 60_000)
      const answer = await this.api('automations.create', {
        name: `${this.marker}automation-${offset}`,
        scheduleKind: 'once',
        runAt: new Date(dueAt).toISOString(),
        agentKind: 'shell',
        prompt: `${this.token('a')} scheduled`,
        repoPath: this.load.workspace.cwd,
        // Created disabled unless asked (automations/service.ts).
        enabled: true,
      })
      if (!answer.ok) throw new Error(`automations.create: ${answer.status} ${answer.text}`)
      const id = String(
        (answer.value as { id?: string; automation?: { id?: string } })?.id ??
          (answer.value as { automation?: { id?: string } })?.automation?.id ??
          '',
      )
      this.ledger.automations.push({ automationId: id, dueAt })
      this.dueAutomations.push(dueAt)
    }
    this.dueAutomations.sort((a, b) => a - b)
  }

  private commandReceived(command: { kind: string; body?: unknown }, at: number): void {
    const sessionId = String((command.body as { sessionId?: string } | undefined)?.sessionId ?? '')
    if (command.kind === 'session.deliver') {
      const waiting = this.deliveries.get(sessionId)
      const first = waiting?.shift()
      if (first === undefined) return
      const ms = Math.max(0, at - first.answeredAt)
      if (first.kind === 'prompt') samples.promptToDaemon.push(ms)
      else samples.mailToDaemon.push(ms)
      return
    }
    if (
      command.kind === 'session.run' &&
      !this.load.held.some((list) => list.includes(sessionId as SessionId))
    ) {
      // A start of a session the machines did not hold: an automation's.
      this.ledger.automationStarts.push({ sessionId, at })
      const due = this.dueAutomations.shift()
      if (due !== undefined) samples.automationToDaemon.push(at - due)
    }
  }

  private async api(path: string, input: unknown, kind: 'query' | 'mutation' = 'mutation') {
    counts.apiCalls++
    const app = this.apps[Math.floor(Math.random() * this.apps.length)] as FakeClient
    const answer = await app.call(path, input, kind)
    if (!answer.ok) {
      counts.apiFailed++
      event(this.id, 'api', 'api-error', `${path} ${answer.status} ${answer.code} ${answer.text}`)
    }
    return answer
  }

  /** One write through the api pool whose token the feeds carry; answers whether confirmed. */
  private async trackedWrite(
    path: string,
    input: unknown,
    /** The token the feeds carry; undefined for a write the feed does not carry as text. */
    token: string | undefined,
    burst = false,
    entity?: string,
  ): Promise<{ ok: boolean; value?: unknown }> {
    const { answer, sentAt, answeredAt } = await this.writes.track(
      () => this.api(path, input),
      token,
      entity,
    )
    if (burst) {
      if (answer.ok) {
        counts.burstWrites++
        samples.burstWrite.push(answeredAt - sentAt)
      } else counts.burstFailed++
    } else if (answer.ok) samples.apiWrite.push(answeredAt - sentAt)
    return { ok: answer.ok, value: answer.value }
  }

  async rename(burst = false): Promise<void> {
    const session = this.sessions[Math.floor(Math.random() * this.sessions.length)] as SessionState
    const name = this.token('r')
    const entry = this.ledger.renames.get(session.id) ?? { last: undefined, triedAfter: [] }
    this.ledger.renames.set(session.id, entry)
    entry.triedAfter.push(name)
    const done = await this.trackedWrite(
      'sessions.rename',
      { sessionId: session.id, name },
      name,
      burst,
      `session:${session.id}`,
    )
    if (done.ok) {
      entry.last = name
      entry.triedAfter = []
      counts.renames++
    }
  }

  async issueWrite(burst = false): Promise<void> {
    const issues = [...this.ledger.issues.keys()]
    const roll = Math.random()
    if (issues.length < 3 || (!burst && roll < 0.2)) {
      const title = this.token('i')
      const done = await this.trackedWrite(
        'issues.create',
        {
          repoPath: this.load.workspace.cwd,
          machineId: this.load.workspace.machineId,
          title,
          startNow: false,
        },
        title,
        burst,
      )
      const id = issueIdOf(done.value)
      if (id) this.writes.setEntity(title, `issue:${id}`)
      if (done.ok && id) {
        this.ledger.issues.set(id, { title, triedAfter: [], comments: 0 })
        counts.issueWrites++
      }
      return
    }
    const id = issues[Math.floor(Math.random() * issues.length)] as string
    const entry = this.ledger.issues.get(id) as {
      title: string
      triedAfter: string[]
      comments: number
    }
    if (burst || roll < 0.6) {
      const title = this.token('t')
      entry.triedAfter.push(title)
      const done = await this.trackedWrite(
        'issues.update',
        { id, patch: { title } },
        title,
        burst,
        `issue:${id}`,
      )
      if (done.ok) {
        entry.title = title
        entry.triedAfter = []
        counts.issueWrites++
      }
      return
    }
    const body = this.token('c')
    // A comment moves its issue on the feed, but not with its body: not timed as a delivery.
    const done = await this.trackedWrite('issues.addComment', { id, body }, undefined, burst)
    if (done.ok) {
      entry.comments += 1
      counts.issueWrites++
    }
  }

  async deliver(kind: 'prompt' | 'mail'): Promise<void> {
    const sessionId = this.quiet[Math.floor(Math.random() * this.quiet.length)] as SessionId
    const token = this.token(kind === 'prompt' ? 'p' : 'm')
    const sentAt = Date.now()
    const answer =
      kind === 'prompt'
        ? await this.api('sessions.sendText', {
            sessionId,
            text: `${token} please continue`,
            mutationId: `msg_${crypto.randomUUID()}`,
          })
        : await this.api('messages.send', { to: sessionId, body: `${token} a note for you` })
    if (!answer.ok) return
    const waiting = this.deliveries.get(sessionId) ?? []
    waiting.push({ kind, sentAt, answeredAt: Date.now() })
    this.deliveries.set(sessionId, waiting)
    if (kind === 'prompt') {
      counts.prompts++
      this.ledger.prompts.push({ sessionId, token })
    } else {
      counts.mails++
      this.ledger.mails.push({ sessionId, token })
    }
  }

  /** One client app typing: a line at a person's pace, Enter, a pause; again. */
  async type(index: number): Promise<void> {
    const app = this.apps[index] as FakeClient
    const pending = this.pendingKeys[index] as Map<number, number>
    let seq = 0
    await delay(Math.random() * 10_000)
    while (running) {
      const keys = Math.round(between(this.rates.lineKeys))
      for (let key = 0; key < keys && running; key++) {
        seq += 1
        counts.keystrokes++
        const last = key === keys - 1
        if (app.attached && app.input(`~k${seq}~${last ? '\r' : ''}`)) {
          pending.set(seq, performance.now())
        } else counts.keystrokesUnsent++
        await delay(between(this.rates.keyGapMs))
      }
      await delay(between(this.rates.linePauseS) * 1_000)
    }
  }

  /** Writes through the api pool at the workspace's rates, until the run stops. */
  async write(): Promise<void> {
    const next = (every: number) => Date.now() + every * 1_000 * (0.5 + Math.random())
    let prompt = next(this.rates.promptEveryS)
    let mail = next(this.rates.mailEveryS)
    let issue = next(this.rates.issueEveryS)
    let rename = next(this.rates.renameEveryS)
    while (running) {
      const now = Date.now()
      const work: Promise<void>[] = []
      if (now >= prompt) {
        prompt = next(this.rates.promptEveryS)
        work.push(this.deliver('prompt'))
      }
      if (now >= mail) {
        mail = next(this.rates.mailEveryS)
        work.push(this.deliver('mail'))
      }
      if (now >= issue) {
        issue = next(this.rates.issueEveryS)
        work.push(this.issueWrite())
      }
      if (now >= rename) {
        rename = next(this.rates.renameEveryS)
        work.push(this.rename())
      }
      await Promise.allSettled(work)
      await delay(250)
    }
  }

  /** One step of every session's output and reports (called every 100 ms). */
  tick(now: number, startedAt: number, dtS: number): void {
    const elapsedS = (now - startedAt) / 1000
    for (const session of this.sessions) {
      const second = Math.floor(elapsedS + session.offsetS) % this.trace.busy.length
      const busy = this.trace.busy[second] === 1
      const watched = session.daemon.watched.has(session.id)
      if (second !== session.lastSecond) {
        if (session.lastSecond >= 0 && watched) session.burstLeft += this.trace.burst[second] ?? 0
        session.lastSecond = second
      }
      if (busy !== session.busy) this.turnEdge(session, busy, now)
      if (busy && now - session.lastActivityReport >= 60_000) this.reportActivity(session, now)
      if (!watched) {
        session.carry = 0
        session.burstLeft = 0
        continue
      }
      let writes = 0
      if (busy) {
        session.carry += this.trace.writesPerSecond * dtS
        writes = Math.floor(session.carry)
        session.carry -= writes
      }
      for (let n = 0; n < writes; n++) this.emit(session, this.trace.writeBytes, now)
      for (let n = 0; n < 3 && session.burstLeft >= 1; n++) {
        const size = Math.min(1_500, Math.round(session.burstLeft))
        session.burstLeft -= size
        this.emit(session, size, now)
      }
    }
    for (const reporter of this.reporters) reporter.flush()
  }

  private emit(session: SessionState, size: number, now: number): void {
    const head = Buffer.from(this.marker, 'latin1')
    const bytes = Buffer.concat([head, FILLER.subarray(0, Math.max(0, size - head.length))])
    if (session.daemon.output(session.id, bytes)) {
      counts.outputFrames++
      counts.outputBytes += bytes.length
      session.lastOutputAt = now
    }
  }

  private turnEdge(session: SessionState, busy: boolean, now: number): void {
    session.busy = busy
    if (busy) session.workingSince = now
    else session.workingMsTotal += now - session.workingSince
    const reporter = this.reporters[this.daemons.indexOf(session.daemon)] as Reporter
    reporter.offer(`state:${session.id}`, {
      kind: 'sessionAgentState',
      body: agentStateBody({
        sessionId: session.id,
        state: {
          phase: busy ? 'working' : 'idle',
          since: new Date(now).toISOString(),
          workingMsTotal: session.workingMsTotal,
          nativeSubagentCount: 0,
        },
      }),
    })
    this.reportActivity(session, now)
  }

  private reportActivity(session: SessionState, now: number): void {
    session.lastActivityReport = now
    const reporter = this.reporters[this.daemons.indexOf(session.daemon)] as Reporter
    const output = session.lastOutputAt > 0 ? new Date(session.lastOutputAt).toISOString() : null
    reporter.offer(`activity:${session.id}`, {
      kind: 'sessionActivity',
      body: {
        sessionId: session.id,
        active: session.busy,
        busy: false,
        lastInputAt: null,
        lastHumanInputAt: null,
        lastOutputAt: output,
        activityAt: new Date(now).toISOString(),
        submittedAt: null,
        personSubmittedAt: null,
        observedAt: new Date(now).toISOString(),
      },
    })
  }

  /** What changed for the client apps and machines since the last call: closes, resumes, errors. */
  collect(now: number): void {
    for (const [index, app] of this.apps.entries()) {
      const seen = this.closesSeen.get(app) ?? 0
      for (const close of app.closes.slice(seen)) {
        event(this.id, `app-${index}`, 'client-close', `${close.code} ${close.reason}`)
      }
      this.closesSeen.set(app, app.closes.length)
      const failed = this.closesSeen.get(app.failedOpens) ?? 0
      for (const failure of app.failedOpens.slice(failed)) {
        event(this.id, `app-${index}`, 'client-open-failed', failure)
      }
      this.closesSeen.set(app.failedOpens, app.failedOpens.length)
      app.trimLogs()
      // A keystroke not echoed within 30 s is lost (a person would have seen it vanish).
      const pending = this.pendingKeys[index] as Map<number, number>
      for (const [seq, sent] of pending) {
        if (performance.now() - sent < 30_000) continue
        pending.delete(seq)
        counts.keystrokesLost++
        event(this.id, `app-${index}`, 'keystroke-lost', `k${seq}`)
      }
    }
    for (const [index, feed] of this.feeds.entries()) {
      const seen = this.feedSeen.get(feed) as {
        closes: number
        resumes: number
        heals: number
        errors: number
      }
      for (const close of feed.closes.slice(seen.closes)) {
        event(this.id, `app-${index}`, 'feed-close', `${close.code} ${close.reason}`)
      }
      for (const resume of feed.resumes.slice(seen.resumes)) {
        const reload = resume.type !== 'feedResume'
        event(
          this.id,
          `app-${index}`,
          reload ? 'feed-reload' : 'feed-resume',
          `${resume.type} ${resume.presented ?? '-'}->${resume.seq ?? '-'} ${resume.reason ?? ''}`,
        )
      }
      for (const heal of feed.heals.slice(seen.heals)) {
        event(
          this.id,
          `app-${index}`,
          'feed-heal',
          `${heal.why} ${heal.from}->${heal.to} ${heal.status} rows=${heal.rows} ${Math.round(heal.ms)}ms`,
        )
      }
      for (const error of feed.dialErrors.slice(seen.errors)) {
        event(this.id, `app-${index}`, 'feed-dial-failed', error)
      }
      this.feedSeen.set(feed, {
        closes: feed.closes.length,
        resumes: feed.resumes.length,
        heals: feed.heals.length,
        errors: feed.dialErrors.length,
      })
    }
    for (const [index, daemon] of this.daemons.entries()) {
      const seen = this.closesSeen.get(daemon) ?? 0
      for (const close of daemon.closes.slice(seen)) {
        event(this.id, `machine-${index}`, 'daemon-close', `${close.code} ${close.reason}`)
      }
      this.closesSeen.set(daemon, daemon.closes.length)
      daemon.trimLog()
    }
    for (const write of this.writes.collect(now)) {
      if (write.superseded) {
        counts.syncSuperseded += this.apps.length - write.seen
        continue
      }
      counts.syncMissing += this.apps.length - write.seen
      event(
        this.id,
        'api',
        'sync-missing',
        `${write.token} seen by ${write.seen}/${this.apps.length}`,
      )
    }
  }

  status(): WorkspaceStatus {
    return {
      id: this.id,
      daemonsLinked: this.daemons.filter((daemon) => daemon.linked).length,
      appsAttached: this.apps.filter((app) => app.attached).length,
      feedsOpen: this.feeds.filter((feed) => feed.open).length,
      detail: [
        ...this.daemons.map(
          (daemon, index) =>
            `machine-${index} ${daemon.linked ? 'linked' : 'unlinked'} last close ` +
            `${daemon.closes.at(-1)?.code ?? '-'} ${daemon.closes.at(-1)?.reason ?? ''}`,
        ),
        ...this.apps.map(
          (app, index) =>
            `app-${index} socket ${app.socketOpen ? 'open' : 'closed'} ` +
            `${app.attached ? 'attached' : 'unattached'} closes ${app.closes.length} last ` +
            `${app.closes.at(-1)?.code ?? '-'} ${app.closes.at(-1)?.reason ?? ''} failed opens ` +
            `${app.failedOpens.length} ${app.failedOpens.at(-1) ?? ''} feed ` +
            `${this.feeds[index]?.open ? 'open' : 'closed'} ${this.feeds[index]?.dialErrors.at(-1) ?? ''}`,
        ),
      ].join(' | '),
    }
  }

  async stop(): Promise<void> {
    for (const feed of this.feeds) await feed.close().catch(() => undefined)
    for (const app of this.apps) await app.disconnect().catch(() => undefined)
    for (const daemon of this.daemons) await daemon.disconnect().catch(() => undefined)
  }
}

function issueIdOf(value: unknown): string | undefined {
  const record = value as { id?: unknown; issue?: { id?: unknown } } | undefined
  const id = record?.issue?.id ?? record?.id
  return typeof id === 'string' ? id : undefined
}

// ---- the thread -----------------------------------------------------------------------------

let active: ActiveWorkspace[] = []
const loops: Promise<void>[] = []
let bursting: Promise<void>[] = []
let burstOn = false

async function start(message: Extract<ToLoadWorker, { type: 'start' }>): Promise<void> {
  thread = message.thread
  const table = traceTable(message.trace)
  active = message.workspaces.map(
    (load) => new ActiveWorkspace(load, () => message.routerUrl, table, message.rates),
  )
  const failures: string[] = []
  await Promise.all(
    active.map(async (workspace) => {
      try {
        await workspace.visit()
        await workspace.scheduleAutomations(message.dueFrom)
      } catch (error) {
        failures.push(`${workspace.id}: ${(error as Error).message.slice(0, 400)}`)
      }
    }),
  )
  running = true
  const startedAt = Date.now()
  let last = startedAt
  loops.push(
    (async () => {
      while (running) {
        await delay(100)
        const now = Date.now()
        const dt = (now - last) / 1000
        last = now
        for (const workspace of active) workspace.tick(now, startedAt, dt)
      }
    })(),
  )
  for (const workspace of active) {
    for (let index = 0; index < workspace.apps.length; index++) loops.push(workspace.type(index))
    loops.push(workspace.write())
  }
  loops.push(
    (async () => {
      while (running) {
        await delay(5_000)
        const now = Date.now()
        for (const workspace of active) workspace.collect(now)
        flush()
      }
    })(),
  )
  post({ type: 'ready', thread, failures })
}

function startBurst(writers: number): void {
  burstOn = writers > 0
  if (!burstOn) return
  bursting = Array.from({ length: writers }, async (_, index) => {
    const workspace = active[index % active.length] as ActiveWorkspace
    while (burstOn && running) {
      await (index % 2 === 0 ? workspace.issueWrite(true) : workspace.rename(true)).catch(
        () => undefined,
      )
    }
  })
}

async function stop(): Promise<void> {
  burstOn = false
  await Promise.allSettled(bursting)
  running = false
  await Promise.allSettled(loops)
  for (const workspace of active) workspace.collect(Date.now() + 120_000)
  flush()
  await Promise.all(active.map((workspace) => workspace.stop()))
  post({
    type: 'ledger',
    thread,
    renames: active.flatMap((workspace) =>
      [...workspace.ledger.renames].map(([sessionId, entry]) => ({
        workspaceId: workspace.id,
        sessionId,
        last: entry.last,
        triedAfter: entry.triedAfter,
      })),
    ),
    issues: active.flatMap((workspace) =>
      [...workspace.ledger.issues].map(([issueId, entry]) => ({
        workspaceId: workspace.id,
        issueId,
        title: entry.title,
        triedAfter: entry.triedAfter,
        comments: entry.comments,
      })),
    ),
    reports: active.flatMap((workspace) =>
      workspace.daemons.map((daemon, index) => ({
        workspaceId: workspace.id,
        machineId:
          index === 0
            ? (workspace.load.workspace.machineId as string)
            : (workspace.load.second.machineId as string),
        through: daemon.confirmedReport,
      })),
    ),
    prompts: active.flatMap((workspace) =>
      workspace.ledger.prompts.map((entry) => ({ workspaceId: workspace.id, ...entry })),
    ),
    mails: active.flatMap((workspace) =>
      workspace.ledger.mails.map((entry) => ({ workspaceId: workspace.id, ...entry })),
    ),
    automations: active.flatMap((workspace) =>
      workspace.ledger.automations.map((entry) => ({ workspaceId: workspace.id, ...entry })),
    ),
    automationStarts: active.flatMap((workspace) =>
      workspace.ledger.automationStarts.map((entry) => ({ workspaceId: workspace.id, ...entry })),
    ),
  })
}

self.onmessage = (event: MessageEvent<ToLoadWorker>) => {
  const message = event.data
  const fail = (error: unknown) =>
    post({ type: 'failed', thread, error: (error as Error).stack ?? String(error) })
  if (message.type === 'start') void start(message).catch(fail)
  else if (message.type === 'phase') {
    flush()
    phase = message.name
  } else if (message.type === 'burst') {
    if (message.writers === 0) {
      burstOn = false
      void Promise.allSettled(bursting).then(() => flush())
    } else startBurst(message.writers)
  } else if (message.type === 'status') {
    post({ type: 'status', thread, workspaces: active.map((workspace) => workspace.status()) })
  } else if (message.type === 'stop') void stop().catch(fail)
}
