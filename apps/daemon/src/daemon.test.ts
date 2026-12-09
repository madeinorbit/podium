import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  agentStateProviderFor,
  claudeProjectSlug,
  type LaunchOptions,
  manifestFor,
  shellCommand,
} from '@podium/harness'
import type {
  CodexRuntimeHost,
  CodexTransport,
  GrokAcpRuntimeHost,
  GrokAcpTransport,
} from '@podium/harness/driver/host'
import {
  createMemoryAttachmentStager,
  testEngineTerms,
  testHarnessContext,
} from '@podium/harness/driver/testing'
import type { ConversationDiagnosticWire, ConversationSummaryWire, Inventory } from '@podium/model'
import {
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  asUserId,
  type SessionId,
} from '@podium/model'
import {
  CAP_CHECKOUT_CHANGED_V1,
  CAP_MACHINE_PROCESSES_V1,
  CAP_TOPICS_V1,
  checkoutTopicId,
  DAEMON_WIRE_VERSION,
  type PeerHelloReply,
  parseTopicKey,
  topicKey,
} from '@podium/protocol'
import { hasLegacyAbduco, legacyAbducoBin } from '../../../packages/pty/src/legacy-abduco-fixture'
import { memoryMarkers, SessionAccessStore } from './control/access'

/**
 * A member id, as a FIXTURE (A2). The daemon opens no instance, so
 * `firstAdminMemberId()` — which resolves the earliest admin member of one — has
 * no answer in this process.
 */
const A_MEMBER = asUserId('mem_0ujtsYcgvSTl8PAuAdqWYSMnLOv')

import {
  codexEngineFacts,
  createCodexSessionRuntime,
  createGrokSessionRuntime,
  grokEngineFacts,
} from '@podium/harness/driver/host'
import {
  abducoHasSession,
  directPtyDurableForTests,
  hostHasSession,
  isHostAvailable,
  killAbducoSession,
  killHostSession,
  listLiveHostLabels,
  reapAbducoTestSessions,
  waitForAbducoSocket,
} from '@podium/process/durable'
import {
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type DaemonMessage,
  parseDaemonMessage,
  encodeDaemonMessage as protocolEncode,
} from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import { openDatabase } from '@podium/runtime/sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket as WS } from 'ws'
import type { DaemonContext } from './control/context'
import { launchServerDriverSession, sessionHandlers, stopSessionProcess } from './control/session'
import {
  controlFrameByteLength,
  createLimiter,
  createReattachGates,
  type DaemonHandle,
  noDurableBackendWarning,
  normalizeAgentKind,
  resolveDurableBackend,
  startDaemon,
} from './daemon'
import { type MemoryBreakdownJobInput, runMemoryBreakdownJob } from './discovery-jobs'
import { parseBackendArg } from './durable-backend'
import {
  answerMachineReports,
  type FakeReportServerState,
  fakeReportServerState,
  type ReceivedFrame,
} from './fixtures/report-server'
import { handleFor, runtimeHandlers } from './runtime/handlers'
import { createDaemonMachineRuntime } from './runtime/machine-runtime'
import {
  codexAppServerVersionProbe,
  createVersionProbeCache,
  grokAcpVersionProbe,
  resetCodexAppServerVersionProbe,
  resetGrokAcpVersionProbe,
} from './runtime/version-probe'
import { driverSlotsOver } from './session/driver-slots.js'
import { testSessions } from './session/testing.js'
import { createSessionObservers, type ReattachControl } from './session-observers'
import { sessionRuntimeDir } from './session-posture'
import { TopicWatchRegistry } from './topics/watch-registry'
import { DiscoveryWorkerClient, type WorkerLike } from './worker-client'

// POD-518: every mkdtemp in this file is tracked and removed when the file's
// tests finish, so a suite run leaves nothing behind in tmp.
const tmpDirs: string[] = []
function trackTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
afterAll(async () => {
  // POD-107: the per-test killHostSession calls sit inside try/finally blocks
  // that a mid-phase assertion failure can bypass (ab-restart-seed's first phase
  // detaches WITHOUT killing by design). Sweep every label this file can create,
  // for this pid (this run, pass or fail) and for dead pids (crashed prior runs).
  // Before the tmp rm below: unlinking a socket dir orphans its host forever.
  if (isHostAvailable()) {
    for (const label of await listLiveHostLabels()) {
      const m = /^podium-(?:ab-[a-z-]+|survive|reattach)-(\d+)$/.exec(label)
      if (m && (Number(m[1]) === process.pid || !pidAlive(Number(m[1]))))
        await killHostSession(label)
    }
  }
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: alive, owned by someone else. Only ESRCH means the run is gone.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const FIXTURE = fileURLToPath(
  new URL('../../../packages/pty/test/fixtures/fixture-tui.mjs', import.meta.url),
)

/**
 * A DiscoveryWorkerClient whose "worker" runs the real /proc job inline. Node-based
 * vitest cannot spawn the daemon's `.ts` worker (its bare imports have no TS loader
 * inside the Worker), so this exercises the same daemon→worker-client→job path
 * without a real thread; the live daemon (Bun) uses a real spawned worker, and the
 * real-worker spawn itself is proven by apps/daemon/test/worker-isolation.bun.test.ts.
 */
function inlineWorkerClient(): DiscoveryWorkerClient {
  return new DiscoveryWorkerClient({
    spawn: (): WorkerLike => {
      const handlers: Array<(m: unknown) => void> = []
      return {
        postMessage(m: unknown) {
          const job = m as { id: string; kind: string; input: MemoryBreakdownJobInput }
          const value = runMemoryBreakdownJob(job.input)
          // Reply on a turn of the loop, like a real worker thread would.
          queueMicrotask(() => {
            for (const h of handlers) h({ id: job.id, ok: true, value })
          })
        },
        on(ev, cb) {
          if (ev === 'message') handlers.push(cb)
        },
        terminate() {},
      }
    },
  })
}

type ConversationDelta = {
  changed: ConversationSummaryWire[]
  removed: string[]
  diagnostics: ConversationDiagnosticWire[]
}

/**
 * A DiscoveryWorkerClient whose `indexRefresh` job returns a fixed delta (and runs
 * the /proc memoryBreakdown job inline). Node-based vitest can't spawn the daemon's
 * real `.ts` worker (now the owner of discovery.db), so the periodic + on-demand
 * delta paths are exercised through this injected fake; the real worker spawn +
 * cache ownership are proven by apps/daemon/test/worker-isolation.bun.test.ts.
 */
function fakeDeltaWorkerClient(delta: ConversationDelta): DiscoveryWorkerClient {
  return new DiscoveryWorkerClient({
    spawn: (): WorkerLike => {
      const handlers: Array<(m: unknown) => void> = []
      return {
        postMessage(m: unknown) {
          const job = m as { id: string; kind: string; input: MemoryBreakdownJobInput }
          const value = job.kind === 'indexRefresh' ? delta : runMemoryBreakdownJob(job.input)
          queueMicrotask(() => {
            for (const h of handlers) h({ id: job.id, ok: true, value })
          })
        },
        on(ev, cb) {
          if (ev === 'message') handlers.push(cb)
        },
        terminate() {},
      }
    },
  })
}

/**
 * Like fakeDeltaWorkerClient but RECORDS the `full` flag of every `indexRefresh`
 * input, so a test can assert the connect-time + on-demand scans request a full
 * snapshot (`full: true`) while the periodic loop forwards only the delta (`full`
 * falsy). Returns the recorder array alongside the client.
 */
function recordingDeltaWorkerClient(delta: ConversationDelta): {
  client: DiscoveryWorkerClient
  fullFlags: Array<boolean | undefined>
} {
  const fullFlags: Array<boolean | undefined> = []
  const client = new DiscoveryWorkerClient({
    spawn: (): WorkerLike => {
      const handlers: Array<(m: unknown) => void> = []
      return {
        postMessage(m: unknown) {
          const job = m as {
            id: string
            kind: string
            input: MemoryBreakdownJobInput & { full?: boolean }
          }
          if (job.kind === 'indexRefresh') fullFlags.push(job.input.full)
          const value = job.kind === 'indexRefresh' ? delta : runMemoryBreakdownJob(job.input)
          queueMicrotask(() => {
            for (const h of handlers) h({ id: job.id, ok: true, value })
          })
        },
        on(ev, cb) {
          if (ev === 'message') handlers.push(cb)
        },
        terminate() {},
      }
    },
  })
  return { client, fullFlags }
}
const G = { cols: 80, rows: 24 }
const TEST_BINDING_USER = asUserId('daemon-runtime-test-user')

/**
 * Runtime tests exercise authenticated server traffic. Supply the binding
 * instruction that production server composition writes; the dedicated
 * session-binding control tests bypass this helper to prove absence refuses.
 *
 * That instruction carries the server-authored delegation (POD-3961): the
 * binding store refuses a spawn or reattach without one (`delegation-missing`),
 * so a helper that sent only the principal had every spawn below refused.
 * The record is the one `binding-mint.ts` writes for a user's root session.
 */
function testDelegation(sessionId: string) {
  return {
    actor: asAgentIdentityId(sessionId),
    onBehalfOf: TEST_BINDING_USER,
    grantedScope: { kind: 'none' as const },
    parentBindingId: null,
    revision: 1,
  }
}

function withTestBindingInstruction(message: unknown): unknown {
  if (!message || typeof message !== 'object') return message
  const frame = message as Record<string, unknown>
  if (frame.binding !== undefined) return message
  const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : 'unknown'
  if (frame.type === 'spawn') {
    return {
      ...frame,
      binding: {
        transitionId: `test:spawn:${sessionId}`,
        machineAccess: 'allowed',
        principal: { kind: 'user', userId: TEST_BINDING_USER },
        delegation: testDelegation(sessionId),
      },
    }
  }
  if (frame.type === 'reattach') {
    return {
      ...frame,
      binding: {
        transitionId: `test:reattach:${sessionId}:${String(frame.observationGeneration ?? 1)}`,
        machineAccess: 'allowed',
        sessionAccess: 'allowed',
        principal: { kind: 'user', userId: TEST_BINDING_USER },
        delegation: testDelegation(sessionId),
      },
    }
  }
  return message
}

const encode: typeof protocolEncode = (message) =>
  protocolEncode(withTestBindingInstruction(message) as never)
const decode = (b64: string): string => Buffer.from(b64, 'base64').toString('utf8')
// The daemon now relays PTY output as coalesced `agentFrameBatch` messages
// (one batch per session per flush) rather than one `agentFrame` per frame.
// Flatten each batch back into per-frame {sessionId, data} so the existing
// frame-content assertions below keep reading individual frames.
type AgentFrameBatch = Extract<DaemonMessage, { type: 'agentFrameBatch' }>
type FlatFrame = { sessionId: SessionId; data: string }

// The daemon now authenticates before doing anything: its FIRST frame is a `hello`
// handshake (driven by machineToken: 'test' below) and it waits for `helloOk` before
// starting background work / accepting control messages. Every fake server here must
// therefore answer the handshake. This helper replies `helloOk` to the first frame (the
// hello), then records every subsequent DaemonMessage — exactly what the old bare
// `on('message')` did, minus the (now non-DaemonMessage) handshake frame.
//
// It also stands for the server's half of machine reports (POD-7725): it answers the report
// handshake and saves every batch, and records each saved report as one flat frame.
/**
 * THE FAKE SERVER HAS A DEVICE ON EVERY FIXTURE TERMINAL (POD-7760). The daemon
 * sends a session's output only while the server says a device has it attached,
 * so the fake server says so right after each spawn and again at each bind, as
 * the real server does for a session a device has open. Server-family kinds are
 * left alone: their view signal belongs to their own tests.
 */
const WATCHED_KINDS = new Set(['claude-code', 'shell'])
const watchFrame = (sessionId: string) =>
  ({ type: 'sessionPriority', sessionId, priority: 0, attached: true }) as never
function sendWatched(ws: WS, msg: unknown): void {
  ws.send(encode(msg as never))
  const m = msg as { type?: string; sessionId?: string; agentKind?: string }
  if (m.type === 'spawn' && m.sessionId && WATCHED_KINDS.has(m.agentKind ?? '')) {
    ws.send(encode(watchFrame(m.sessionId)))
  }
}

function handshakeAndCollect(
  ws: WS,
  received: ReceivedFrame[],
  bindingConfirmations?: import('@podium/protocol').BindingConfirmations,
  reports: FakeReportServerState = fakeReportServerState(),
): Promise<void> {
  let authed = false
  let resolveHandshake!: () => void
  const handshake = new Promise<void>((resolve) => {
    resolveHandshake = resolve
  })
  ws.on('message', (raw) => {
    if (!authed) {
      authed = true
      const ok: PeerHelloReply = {
        type: 'peerHelloOk',
        v: DAEMON_WIRE_VERSION,
        // A server of this build: it accepts the agent state the daemon owns (POD-7682), the
        // held sessions' durable end reports (POD-7684) and machine reports (POD-7725).
        caps: [CAP_SESSION_AGENT_STATE_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1],
        name: 'test',
        ...(bindingConfirmations ? { bindingConfirmations } : {}),
      }
      ws.send(JSON.stringify(ok), resolveHandshake)
      return
    }
    const message = parseDaemonMessage(raw.toString())
    received.push(message)
    // A device watches every terminal here: the server restates `attached` at every bind,
    // as the real one does for a session a device has open (POD-7760).
    if (message.type === 'bind' && WATCHED_KINDS.has(message.agentKind)) {
      ws.send(encode(watchFrame(message.sessionId)))
    }
    const saved = answerMachineReports(reports, message, (answer) =>
      ws.send(JSON.stringify(answer)),
    )
    if (saved) received.push(...saved)
  })
  return handshake
}

describe('daemon multi-bridge', () => {
  let wss: WebSocketServer
  let serverSocket: WS
  let received: ReceivedFrame[]
  let daemon: DaemonHandle
  let launchOpts: LaunchOptions[]

  beforeEach(async () => {
    received = []
    launchOpts = []
    wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverSocket = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })
    daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      // direct Bun.Terminal path keeps these fixtures/assertions deterministic
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      workerClient: fakeDeltaWorkerClient({ changed: [], removed: [], diagnostics: [] }),
      // inject the deterministic fixture instead of real claude/codex
      launch: (_kind, opts) => {
        launchOpts.push(opts)
        return shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd })
      },
    })
    await connected
  })

  afterEach(async () => {
    await daemon.close()
    // A reconnect test leaves the superseded server-side socket in ws's client
    // set until its close handshake drains. Terminate any residue after the daemon
    // is stopped so WebSocketServer.close cannot wait out the hook timeout.
    for (const client of wss.clients) client.terminate()
    await Promise.race([
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 100)),
    ])
  })

  const send = (msg: unknown): void => sendWatched(serverSocket, msg)
  const frames = (): FlatFrame[] =>
    received
      .filter((m): m is AgentFrameBatch => m.type === 'agentFrameBatch')
      .flatMap((b) => b.frames.map((data) => ({ sessionId: b.sessionId, data })))
  const fixtureFrame = (sid: string): FlatFrame | undefined =>
    frames().find((f) => f.sessionId === sid && decode(f.data).includes('PODIUM-FIXTURE'))
  async function waitFor(fn: () => boolean, timeout = 5000): Promise<void> {
    const start = Date.now()
    while (!fn()) {
      if (Date.now() - start > timeout) throw new Error('waitFor timed out')
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  /**
   * POD-2290: the DECISION has to reach the server before the LAUNCH does.
   *
   * `bind` already carries the driver and carries it too late — it is the frame
   * that marks a session live, so on the drive instance an `opencode` session
   * went twelve seconds with no driver fact at all while its server booted. The
   * web panel has to choose a view during that window, and with nothing to go on
   * it chose the terminal, which for a server-family session is a pane that can
   * never attach.
   *
   * Asserted as an ORDER, not a presence: a `driverSelected` that arrived after
   * `bind` would satisfy every "is the field there" check and fix nothing.
   */
  it('announces the selected driver BEFORE the bind that follows it', async () => {
    send({ type: 'spawn', sessionId: 'sel1', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sel1'))
    const order = received
      .filter(
        (m) =>
          (m.type === 'driverSelected' || m.type === 'bind') &&
          (m as { sessionId?: string }).sessionId === 'sel1',
      )
      .map((m) => m.type)
    expect(order[0]).toBe('driverSelected')
    const selected = received.find(
      (m) => m.type === 'driverSelected' && (m as { sessionId?: string }).sessionId === 'sel1',
    ) as { driverId?: string } | undefined
    // Claude Code declares no server driver, so it never reaches a probe: the
    // answer is its terminal driver and it is knowable without starting
    // anything, which is why this arrives first.
    expect(selected?.driverId).toBe('generic-pty')
  })

  it('spawns independent bridges and tags bind + frames by sessionId', async () => {
    send({ type: 'spawn', sessionId: 's1', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    send({ type: 'spawn', sessionId: 's2', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 's1'))
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 's2'))
    await waitFor(() => fixtureFrame('s1') !== undefined)
    await waitFor(() => fixtureFrame('s2') !== undefined)
    const sids = new Set(frames().map((f) => f.sessionId))
    expect([...sids].sort()).toEqual(['s1', 's2'])
  })

  // Grok writes no session directory until its first turn, so a spawned-but-idle
  // session had nothing to discover and its chat stayed empty. The daemon now
  // names the session at spawn, which both makes grok create it at boot and lets
  // the observer bind it without waiting for the user to type. [POD-386]
  it('mints a native session id for a fresh grok spawn and binds it immediately', async () => {
    send({
      type: 'spawn',
      sessionId: 'g1',
      agentKind: 'grok',
      cwd: '/tmp',
      geometry: G,
      // Explicit headed terminal for the idle grok case under test.
      requestedDriverId: 'generic-pty',
    })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'g1'))

    const minted = launchOpts.at(-1)?.newSessionId
    expect(minted).toMatch(/^[0-9a-f-]{36}$/)

    // Nothing exists under ~/.grok for this id — the binding comes from the
    // minted id alone, which is exactly the idle case that used to stay unbound.
    await waitFor(() =>
      received.some(
        (m) =>
          m.type === 'sessionResumeRef' &&
          m.sessionId === 'g1' &&
          m.resume.kind === 'grok-session' &&
          m.resume.value === minted,
      ),
    )
  })

  it('does not mint a native session id for harnesses that cannot be told one', async () => {
    send({ type: 'spawn', sessionId: 'c1', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'c1'))
    expect(launchOpts.at(-1)?.newSessionId).toBeUndefined()
  })

  it('resumes grok by its recorded id instead of minting a new one', async () => {
    send({
      type: 'spawn',
      sessionId: 'g2',
      agentKind: 'grok',
      cwd: '/tmp',
      geometry: G,
      resume: { kind: 'grok-session', value: 'existing-grok-id' },
    })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'g2'))
    expect(launchOpts.at(-1)?.newSessionId).toBeUndefined()
  })

  it('reports a changed cwd from the hook payload as the sessionCwd value (de-duped)', async () => {
    send({ type: 'spawn', sessionId: 's1', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 's1'))

    // Every Claude hook carries cwd; it follows EnterWorktree / cd. Simulate the
    // agent moving into a worktree by POSTing a hook with the new cwd.
    const post = (cwd: string): Promise<unknown> =>
      fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/s1`, {
        method: 'POST',
        body: JSON.stringify({ hook_event_name: 'PostToolUse', cwd }),
      })
    await post('/repo/.worktrees/feat')
    await waitFor(() =>
      received.some(
        (m) => m.type === 'sessionCwd' && m.sessionId === 's1' && m.cwd === '/repo/.worktrees/feat',
      ),
    )

    // A second hook with the SAME cwd reports nothing further (daemon de-dup).
    const count = (): number => received.filter((m) => m.type === 'sessionCwd').length
    const before = count()
    await post('/repo/.worktrees/feat')
    await new Promise((r) => setTimeout(r, 100))
    expect(count()).toBe(before)
  })

  it('resolves a hook cwd inside a worktree to its root, and reports the branch and repo', async () => {
    // A cd into a SUBDIRECTORY of the same worktree must not regroup the session:
    // the daemon resolves the hook cwd to its git toplevel and forwards that, with
    // the facts only it can read (POD-665) — what the directory IS, the branch live
    // in it, and the repo it belongs to.
    const repo = join(trackTmp('podium-cwd-git-'), 'repo')
    mkdirSync(join(repo, 'packages', 'web'), { recursive: true })
    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init'])
    const wt = join(repo, '.worktrees', 'feat')
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt])
    mkdirSync(join(wt, 'packages', 'web'), { recursive: true })

    send({ type: 'spawn', sessionId: 'sGit', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sGit'))
    await fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/sGit`, {
      method: 'POST',
      body: JSON.stringify({ hook_event_name: 'PostToolUse', cwd: join(wt, 'packages', 'web') }),
    })
    await waitFor(() =>
      received.some((m) => m.type === 'sessionCwd' && m.sessionId === 'sGit' && m.cwd === wt),
    )
    expect(received.find((m) => m.type === 'sessionCwd' && m.sessionId === 'sGit')).toMatchObject({
      cwd: wt,
      kind: 'worktree',
      branch: 'feat',
      repoRoot: repo,
    })
    // The raw subdirectory path never went over the wire.
    expect(
      received.some((m) => m.type === 'sessionCwd' && m.cwd === join(wt, 'packages', 'web')),
    ).toBe(false)

    // …and the repo's MAIN checkout never captures the session: an
    // agent stepping into it to run one command must stay in the worktree it works in.
    await fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/sGit`, {
      method: 'POST',
      body: JSON.stringify({ hook_event_name: 'PostToolUse', cwd: join(repo, 'packages', 'web') }),
    })
    await new Promise((r) => setTimeout(r, 150))
    expect(received.filter((m) => m.type === 'sessionCwd' && m.sessionId === 'sGit')).toHaveLength(
      1,
    )
  })

  it('session.setWorktree on the loopback relay restamps the session worktree locally', async () => {
    // The agent-initiated channel: `podium worktree <path>` POSTs to the agent-relay
    // loopback; the daemon handles session.setWorktree itself (never forwarded to
    // the server's tracker relay) — validate, resolve to git toplevel, report sessionCwd.
    const repo = join(trackTmp('podium-setwt-'), 'repo')
    mkdirSync(join(repo, 'sub'), { recursive: true })
    execFileSync('git', ['-C', repo, 'init', '-q'])

    send({ type: 'spawn', sessionId: 'sWt', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sWt'))
    const post = (input: unknown): Promise<Response> =>
      fetch(`http://127.0.0.1:${daemon.agentRelayPort}/agent/sWt`, {
        method: 'POST',
        body: JSON.stringify({ router: 'session', proc: 'setWorktree', input }),
      })

    const ok = (await (await post({ path: join(repo, 'sub') })).json()) as {
      ok: boolean
      result?: { worktree: string }
    }
    expect(ok).toEqual({ ok: true, result: { worktree: repo } })
    await waitFor(() =>
      received.some((m) => m.type === 'sessionCwd' && m.sessionId === 'sWt' && m.cwd === repo),
    )

    // Relative and nonexistent paths are rejected without a sessionCwd report.
    const rel = (await (await post({ path: 'sub' })).json()) as { ok: boolean }
    expect(rel.ok).toBe(false)
    const gone = (await (await post({ path: join(repo, 'nope') })).json()) as { ok: boolean }
    expect(gone.ok).toBe(false)
  })

  it('routes resize to the right bridge; kill stops only the targeted one', async () => {
    send({ type: 'spawn', sessionId: 's1', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    send({ type: 'spawn', sessionId: 's2', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => fixtureFrame('s1') !== undefined)
    await waitFor(() => fixtureFrame('s2') !== undefined)

    send({ type: 'kill', sessionId: 's1' })
    send({ type: 'resize', sessionId: 's2', cols: 90, rows: 30 })
    // s2 repaints at the new width...
    await waitFor(() =>
      frames().some((f) => f.sessionId === 's2' && decode(f.data).includes('cols=90')),
    )
    await new Promise((r) => setTimeout(r, 100))
    // ...and the killed s1 never reports the new size (resize was routed only to s2).
    expect(frames().some((f) => f.sessionId === 's1' && decode(f.data).includes('cols=90'))).toBe(
      false,
    )
  })

  it('reports the state it owns as one whole value, with no state frame on the wire (POD-7682)', async () => {
    // A server restart no longer loses the state: the server stored the last report, and the
    // daemon sends a report again until the server confirms it. A reattach of a session it
    // still holds does not need to push anything.
    const sessionId = 'srv-restart-repush'
    send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
    const idleStates = () =>
      received.filter(
        (m): m is Extract<ReceivedFrame, { type: 'sessionAgentState' }> =>
          m.type === 'sessionAgentState' && m.sessionId === sessionId && m.state.phase === 'idle',
      )
    await waitFor(() => idleStates().length >= 1)
    expect(idleStates()[0]?.seq).toEqual(expect.any(Number))
    expect(received.some((m) => (m.type as string) === 'agentState')).toBe(false)
    expect(
      received.some(
        (m) => m.type === 'runtimeEvent' && m.sessionId === sessionId && m.event.t === 'state',
      ),
    ).toBe(false)
  }, 15000)

  it('adopts a fresh causal lease after websocket recovery with a surviving daemon', async () => {
    const sessionId = 'causal-ws-survivor'
    const providerSessionId = 'claude-ws-survivor'
    const cwd = trackTmp('podium-causal-ws-')
    const transcriptPath = join(cwd, 'claude-ws-survivor.jsonl')
    writeFileSync(transcriptPath, '')
    // The daemon decides each observation itself and keeps the checkpoint (POD-7682, POD-7757):
    // the server sees the folded state and, when it changes, the observer's identity.
    const identities = () =>
      received.filter(
        (message): message is Extract<ReceivedFrame, { type: 'sessionObserverIdentity' }> =>
          message.type === 'sessionObserverIdentity' && message.sessionId === sessionId,
      )
    const states = (from = 0) =>
      received
        .slice(from)
        .filter(
          (message): message is Extract<ReceivedFrame, { type: 'sessionAgentState' }> =>
            message.type === 'sessionAgentState' && message.sessionId === sessionId,
        )
    const postHook = (hook_event_name: string, extra: Record<string, unknown> = {}) =>
      fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/${sessionId}`, {
        method: 'POST',
        body: JSON.stringify({
          hook_event_name,
          session_id: providerSessionId,
          transcript_path: transcriptPath,
          cwd,
          ...extra,
        }),
      })

    send({
      type: 'spawn',
      sessionId,
      agentKind: 'claude-code',
      cwd,
      resume: { kind: 'claude-session', value: providerSessionId },
      geometry: G,
      observationGeneration: 7,
      observationBindingVersion: 2,
      observationProviderSessionId: providerSessionId,
    })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
    await postHook('SessionStart')
    await waitFor(() => identities().length >= 1 && states().length >= 1)
    expect(identities()[0]).toMatchObject({
      observerGeneration: 7,
      bindingVersion: 2,
      providerSessionId,
    })

    // Model server-only restart / websocket recovery: the PTY bridge and daemon
    // observer survive while the remote socket is replaced.
    const reauthenticated = new Promise<void>((resolve) => {
      wss.once('connection', (ws) => {
        serverSocket = ws
        void handshakeAndCollect(ws, received).then(resolve)
      })
    })
    serverSocket.close()
    await reauthenticated
    const reconnectStart = received.length
    send({
      type: 'reattach',
      sessionId,
      durableLabel: `podium-${sessionId}`,
      agentKind: 'claude-code',
      cwd,
      resume: { kind: 'claude-session', value: providerSessionId },
      pathHint: transcriptPath,
      lastKnownGeometry: G,
      observationGeneration: 8,
      observationBindingVersion: 2,
      observationProviderSessionId: providerSessionId,
    })
    // The reattach is applied once the daemon binds the session again: the base test waited for
    // the new generation's bootstrap observation here. A hook posted before that races the
    // reattach's binding transition and is refused by the native-receipt step.
    await waitFor(() =>
      received.slice(reconnectStart).some((m) => m.type === 'bind' && m.sessionId === sessionId),
    )
    // The new generation's bootstrap folds the same transcript again. The daemon decides it
    // against its own checkpoint (a duplicate of what it holds is refused), which the server
    // never sent it: no server answer is awaited and nothing below depends on one.
    expect(
      received.slice(reconnectStart).some((message) => (message.type as string) === 'agentState'),
    ).toBe(false)

    // A real prompt and its end: the new generation accepts both live, with no server answer.
    await postHook('UserPromptSubmit', { prompt: 'one real prompt', prompt_id: 'prompt-1' })
    await waitFor(() => states(reconnectStart).some((m) => m.state.phase === 'working'))
    const working = states(reconnectStart).findIndex((m) => m.state.phase === 'working')
    await postHook('Stop')
    await waitFor(() =>
      states(reconnectStart)
        .slice(working + 1)
        .some((m) => m.state.phase !== 'working'),
    )
    // The new generation's identity is reported once, and once it is nothing of the predecessor
    // generation follows. (Before it, the reconnect may send the unconfirmed generation 7
    // report again.)
    const first = identities().findIndex((m) => m.observerGeneration === 8)
    expect(identities()[first]).toMatchObject({ bindingVersion: 2, providerSessionId })
    expect(identities().slice(first)).toHaveLength(1)
  }, 15000)

  it('scanRequest forwards the worker delta as a wire-valid scanResult', async () => {
    // The scan now runs on the worker and returns a delta; the on-demand scanResult
    // carries the same delta fields (changed → `conversations`, plus `removed`),
    // tagged with the requestId. Node-based vitest can't spawn the real `.ts` worker,
    // so a fake worker client (injected via the daemon's workerClient seam) returns a
    // known delta. parseDaemonMessage (beforeEach) schema-validates every received
    // message, so a malformed wire summary would fail at parse.
    const changed: ConversationSummaryWire[] = [
      {
        id: 'sess-9',
        agentKind: 'claude-code',
        providerId: 'claude-code-jsonl',
        resume: { kind: 'claude-session', value: 'sess-9' },
        createdAt: '2026-06-01T00:00:00.000Z',
      },
    ]
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const received: ReceivedFrame[] = []
    let serverWs: WS | undefined
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverWs = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      metrics: { background: false },
      workerClient: fakeDeltaWorkerClient({ changed, removed: ['gone-1'], diagnostics: [] }),
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    })
    await connected
    try {
      serverWs?.send(encode({ type: 'scanRequest', requestId: 'req-1' } as never))
      const start = Date.now()
      while (!received.some((m) => m.type === 'scanResult')) {
        if (Date.now() - start > 5000) throw new Error('scanResult timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
    const result = received.find(
      (m): m is Extract<DaemonMessage, { type: 'scanResult' }> => m.type === 'scanResult',
    )
    expect(result?.requestId).toBe('req-1')
    expect(result?.removed).toEqual(['gone-1'])
    const conv = result?.conversations.find((c) => c.id === 'sess-9')
    expect(conv).toMatchObject({
      agentKind: 'claude-code',
      providerId: 'claude-code-jsonl',
      resume: { kind: 'claude-session', value: 'sess-9' },
    })
    expect(typeof conv?.createdAt).toBe('string')
  })

  it('scanReposRequest returns a wire-valid repository for a seeded repo root', async () => {
    // Hand-build a minimal git repo (mirrors packages/harness git scanner fixtures).
    const root = trackTmp('podium-repos-')
    const repo = join(root, 'app')
    const gitDir = join(repo, '.git')
    await mkdir(join(gitDir, 'refs', 'heads'), { recursive: true })
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(gitDir, 'refs', 'heads', 'main'), `${'1'.repeat(40)}\n`)

    send({ type: 'scanReposRequest', requestId: 'rr-1', roots: [root], includeHome: false })
    await waitFor(() => received.some((m) => m.type === 'scanReposResult'))

    const result = received.find(
      (m): m is Extract<DaemonMessage, { type: 'scanReposResult' }> => m.type === 'scanReposResult',
    )
    expect(result?.requestId).toBe('rr-1')
    expect(result?.repositories.map((r) => r.path)).toContain(repo)
    const found = result?.repositories.find((r) => r.path === repo)
    expect(found?.branch).toBe('main')
    expect(Array.isArray(found?.worktrees)).toBe(true)
  }, 10_000)

  it('processes control frames sent immediately after helloOk', async () => {
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const root = trackTmp('podium-immediate-control-')
    await writeFile(join(root, 'file.txt'), 'ok\n')
    const received: ReceivedFrame[] = []
    const malformedControlWarnings: unknown[][] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args) => {
      if (String(args[0]).includes('dropped malformed inbound control frame')) {
        malformedControlWarnings.push(args)
      }
    })
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        let authed = false
        ws.on('message', (raw) => {
          if (!authed) {
            authed = true
            const ok: PeerHelloReply = {
              type: 'peerHelloOk',
              v: DAEMON_WIRE_VERSION,
              caps: [],
              name: 'test',
            }
            ws.send(JSON.stringify(ok))
            ws.send(
              encode({
                type: 'dirListRequest',
                requestId: 'dl-immediate',
                root,
                path: root,
              }),
            )
            r()
            return
          }
          received.push(parseDaemonMessage(raw.toString()))
        })
      })
    })
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      metrics: { background: false },
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    })
    await connected
    try {
      const start = Date.now()
      while (!received.some((m) => m.type === 'dirListResult')) {
        if (Date.now() - start > 1000) throw new Error('dirListResult timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
      warnSpy.mockRestore()
    }
    expect(malformedControlWarnings).toEqual([])
    const result = received.find(
      (m): m is Extract<DaemonMessage, { type: 'dirListResult' }> => m.type === 'dirListResult',
    )
    // The listing's own error first, so a refusal says why.
    expect(result?.error).toBeUndefined()
    expect(result).toMatchObject({
      requestId: 'dl-immediate',
      ok: true,
      path: root,
    })
    expect(result?.entries.some((e) => e.name === 'file.txt')).toBe(true)
  })

  it('scanReposRequest with no roots discovers repositories under HOME', async () => {
    const home = trackTmp('podium-home-repos-')
    const repo = join(home, 'src', 'app')
    const gitDir = join(repo, '.git')
    await mkdir(join(gitDir, 'refs', 'heads'), { recursive: true })
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(gitDir, 'refs', 'heads', 'main'), `${'2'.repeat(40)}\n`)

    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      send({ type: 'scanReposRequest', requestId: 'rr-home', roots: [] })
      await waitFor(() =>
        received.some((m) => m.type === 'scanReposResult' && m.requestId === 'rr-home'),
      )
    } finally {
      process.env.HOME = prevHome
    }

    const result = received.find(
      (m): m is Extract<DaemonMessage, { type: 'scanReposResult' }> =>
        m.type === 'scanReposResult' && m.requestId === 'rr-home',
    )
    expect(result?.repositories.map((r) => r.path)).toContain(repo)
  })

  it('scanReposRequest includes HOME discovery alongside explicit roots', async () => {
    const home = trackTmp('podium-home-plus-roots-')
    const homeRepo = join(home, 'src', 'home-app')
    const extraRoot = trackTmp('podium-extra-root-')
    const extraRepo = join(extraRoot, 'extra-app')
    for (const repo of [homeRepo, extraRepo]) {
      const gitDir = join(repo, '.git')
      await mkdir(join(gitDir, 'refs', 'heads'), { recursive: true })
      await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
      await writeFile(join(gitDir, 'refs', 'heads', 'main'), `${'3'.repeat(40)}\n`)
    }

    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      send({ type: 'scanReposRequest', requestId: 'rr-home-plus-root', roots: [extraRoot] })
      await waitFor(() =>
        received.some((m) => m.type === 'scanReposResult' && m.requestId === 'rr-home-plus-root'),
      )
    } finally {
      process.env.HOME = prevHome
    }

    const result = received.find(
      (m): m is Extract<DaemonMessage, { type: 'scanReposResult' }> =>
        m.type === 'scanReposResult' && m.requestId === 'rr-home-plus-root',
    )
    expect(result?.repositories.map((r) => r.path).sort()).toEqual([extraRepo, homeRepo].sort())
  })

  it('scanReposRequest isolates a bad root: good repo returned, diagnostic for the bad one', async () => {
    const root = trackTmp('podium-repos-ok-')
    const repo = join(root, 'app')
    const gitDir = join(repo, '.git')
    await mkdir(join(gitDir, 'refs', 'heads'), { recursive: true })
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(gitDir, 'refs', 'heads', 'main'), `${'1'.repeat(40)}\n`)
    const bad = join(root, 'does-not-exist')

    // includeHome:false keeps the scan scoped to these temp roots (this test is about
    // isolating a bad root, not about home inclusion) — fast and deterministic.
    send({ type: 'scanReposRequest', requestId: 'rr-2', roots: [bad, repo], includeHome: false })
    await waitFor(() =>
      received.some((m) => m.type === 'scanReposResult' && m.requestId === 'rr-2'),
    )

    const result = received.find(
      (m): m is Extract<DaemonMessage, { type: 'scanReposResult' }> =>
        m.type === 'scanReposResult' && m.requestId === 'rr-2',
    )
    expect(result?.repositories.map((r) => r.path)).toContain(repo)
    expect(result?.diagnostics.length ?? 0).toBeGreaterThan(0)
  })

  it('kill removes the per-session upload dir immediately', async () => {
    // Regression guard: kill already called removeSessionUploads. Uploads live under
    // stateDir() (PODIUM_STATE_DIR in hermetic tests, else ~/.podium) — not raw $HOME.
    const sessionId = 'upload-kill-s1'
    const uploadDir = join(stateDir(), 'uploads', sessionId)
    mkdirSync(uploadDir, { recursive: true })
    writeFileSync(join(uploadDir, 'test.png'), 'data')

    send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
    expect(existsSync(uploadDir)).toBe(true)
    send({ type: 'kill', sessionId })
    await waitFor(() => !existsSync(uploadDir))
  })

  it('natural agent exit (backend=none) removes the per-session upload dir', async () => {
    // Regression: removeSessionUploads was only called on `kill`, not on the natural
    // exit path inside wireBridge.onExit. A session that exits on its own left
    // stateDir()/uploads/<sessionId>/ until the 24h hourly sweep.
    const sessionId = 'upload-exit-s1'
    const uploadDir = join(stateDir(), 'uploads', sessionId)
    mkdirSync(uploadDir, { recursive: true })
    writeFileSync(join(uploadDir, 'test.png'), 'data')

    send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => fixtureFrame(sessionId) !== undefined)
    expect(existsSync(uploadDir)).toBe(true)
    // Send Ctrl-C to the fixture — it calls process.exit(0) on receiving \x03.
    // A person's keypress: automation bytes for a contracted session (claude-code
    // is one) are refused at the input adapter (POD-4279).
    send({ type: 'input', sessionId, data: btoa('\x03'), inputOrigin: 'human' })
    // With backend=none the master IS the process; when it exits the onExit fires
    // and (with the fix) removeSessionUploads is called before the exit is reported. A held
    // session's exit reaches the server as its durable end report (POD-7684).
    await waitFor(() =>
      received.some(
        (m) => m.type === 'sessionEnded' && m.sessionId === sessionId && m.end.kind === 'exited',
      ),
    )
    expect(existsSync(uploadDir)).toBe(false)
  })
})

type DefaultServerTransport = CodexTransport | GrokAcpTransport

function defaultServerTransport(kind: 'codex' | 'grok'): DefaultServerTransport {
  let handler: { line(line: string): void; closed(): void } | undefined
  const reply = (id: string | number, result: unknown): void => {
    const frame = kind === 'codex' ? { id, result } : { jsonrpc: '2.0', id, result }
    handler?.line(JSON.stringify(frame))
  }
  return {
    write(line) {
      const frame = JSON.parse(line) as { id?: string | number; method?: string }
      if (frame.id === undefined || frame.method === undefined) return
      if (kind === 'codex') {
        const result =
          frame.method === 'initialize'
            ? { userAgent: 'fixture', codexHome: '/fixture/.codex' }
            : frame.method === 'thread/start'
              ? { thread: { id: 'fixture-codex-thread', path: null } }
              : frame.method === 'config/read'
                ? { config: { model: null, model_reasoning_effort: null } }
                : frame.method === 'model/list'
                  ? {
                      data: [
                        { model: 'gpt-5-codex', defaultReasoningEffort: 'medium', isDefault: true },
                      ],
                    }
                  : frame.method === 'getAuthStatus'
                    ? { authMethod: 'chatgpt' }
                    : {}
        reply(frame.id, result)
        return
      }
      const result =
        frame.method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
          : frame.method === 'session/new'
            ? { sessionId: 'fixture-grok-session' }
            : {}
      reply(frame.id, result)
    },
    onLine(next) {
      handler = next
    },
    close() {
      handler?.closed()
    },
  }
}

/** The installation admission probes are primed for (POD-6546: verdicts are
 *  cached per installation). */
const TEST_INSTALLATION = { executable: '/opt/rig/bin/codex', version: '', generation: 0 }

function defaultCodexRuntime(sent: DaemonMessage[], sessions = testSessions()) {
  const entries = new Map<SessionId, Parameters<CodexRuntimeHost['bindings']['bound']>[0]>()
  const host: CodexRuntimeHost = {
    stageAttachment: async ({ source }) => ({
      id: 'test-attachment',
      path: '/tmp/test-' + source.filename,
      filename: source.filename,
      mediaType: source.mediaType,
      kind: source.mediaType.startsWith('image/') ? 'image' : 'file',
    }),
    bindings: {
      recorded: (id) => entries.get(id),
      bound: (entry) => void entries.set(entry.sessionId, entry),
      released: (id) => void entries.delete(id),
    },
    now: () => 1_786_700_000_000,
    mintSessionId: () => asSessionId('fixture-codex-session'),
    ...testEngineTerms(),
    harnessContextFor: async () => testHarnessContext({ kind: 'codex' }),
    readHistory: async () => ({ items: [], hasMore: false }),
    async launch(input) {
      const transport = defaultServerTransport('codex') as CodexTransport
      return {
        transport,
        clientAddress: `unix:///tmp/${input.sessionId}.sock`,
        process: { key: `podium-cx-${input.sessionId}` },
        stop: async () => transport.close(),
        kill: async () => transport.close(),
        resources: () => undefined,
      }
    },
  }
  return createCodexSessionRuntime({
    driverSlots: driverSlotsOver(sessions),
    facts: codexEngineFacts(manifestFor('codex')!),
    engine: host,
    send: (msg) => void sent.push(msg),
    emitBind: (bind) => void sent.push({ type: 'bind', ...bind }),
    sessionReady: () => {},
    traceRuntimeEvent: () => {},
    startMailContinuation: () => () => {},
  })
}

function defaultGrokRuntime(sent: DaemonMessage[]) {
  const entries = new Map<SessionId, Parameters<GrokAcpRuntimeHost['bindings']['bound']>[0]>()
  const host: GrokAcpRuntimeHost = {
    stageAttachment: createMemoryAttachmentStager(),
    bindings: {
      recorded: (id) => entries.get(id),
      bound: (entry) => void entries.set(entry.sessionId, entry),
      released: (id) => void entries.delete(id),
    },
    now: () => 1_786_700_000_000,
    mintSessionId: () => asSessionId('fixture-grok-session'),
    ...testEngineTerms(),
    harnessContextFor: async () => testHarnessContext({ kind: 'grok' }),
    readHistory: async () => ({ items: [], hasMore: false }),
    async launch(input) {
      const transport = defaultServerTransport('grok') as GrokAcpTransport
      let alive = true
      return {
        transport,
        process: { key: `podium-gk-${input.sessionId}` },
        stop: async () => {
          alive = false
          transport.close()
        },
        kill: async () => {
          alive = false
          transport.close()
        },
        resources: () => undefined,
        alive: () => alive,
      }
    },
  }
  return createGrokSessionRuntime({
    stageAttachment: createMemoryAttachmentStager(),
    driverSlots: driverSlotsOver(testSessions()),
    facts: grokEngineFacts(manifestFor('grok')!),
    engine: host,
    send: (msg) => void sent.push(msg),
    emitBind: (bind) => void sent.push({ type: 'bind', ...bind }),
    sessionReady: () => {},
    traceRuntimeEvent: () => {},
    startMailContinuation: () => () => {},
  })
}
function unavailableServerRuntime(id: string, harness: string) {
  return {
    driver: { id, harness, family: 'server', capabilities: () => ({ placement: 'dedicated' }) },
    handleFor: () => undefined,
    bindings: () => [],
    journalEntry: () => undefined,
    clearJournal: vi.fn(),
    describe: id,
    async launch() {
      throw new Error(`driver '${id}' is not wired`)
    },
    adoptFromJournal: async () => undefined,
    reportOomKill: vi.fn(),
    dispose: vi.fn(),
  }
}

function terminalRuntimeFixture() {
  return {
    driverFor(harness: string, profile: { driverId: string }) {
      return {
        id: profile.driverId,
        harness,
        family: 'terminal',
        capabilities: () => ({ placement: 'dedicated' }),
      }
    },
    handleFor: () => undefined,
    bindings: () => [],
    observe: vi.fn(),
    onHookPayload: vi.fn(),
    register: vi.fn(),
    clear: vi.fn(),
    dispose: vi.fn(),
  }
}

function defaultServerSpawnContext(
  sent: DaemonMessage[],
  runtimes: {
    codexRuntime?: ReturnType<typeof defaultCodexRuntime>
    grokRuntime?: ReturnType<typeof defaultGrokRuntime>
  },
): DaemonContext {
  return {
    send: (msg: DaemonMessage) => void sent.push(msg),
    machineId: 'default-server-machine',
    // Every bind reads the session's applied size from the registry
    // (`sendBind` → `sessionSize`), so a context without one throws on the
    // first bind a path sends itself, like the parked-resume arm.
    sessions: testSessions(),
    durableLabelFor: (id: SessionId) => `default-server-${id}`,
    sessionBinding: {
      transition: async () => ({ status: 'applied' }),
    },
    sessionCwdTracker: {
      setLaunchCwd: async () => {},
    },
    harnessLoginState: () => 'in',
    agentRuntime: createDaemonMachineRuntime({
      terminal: terminalRuntimeFixture(),
      servers: [
        unavailableServerRuntime('opencode-server', 'opencode'),
        unavailableServerRuntime('opencode2-server', 'opencode'),
        runtimes.codexRuntime ?? unavailableServerRuntime('codex-app-server', 'codex'),
        runtimes.grokRuntime ?? unavailableServerRuntime('grok-acp', 'grok'),
        // The Claude stream engine is a server family like the rest
        // (POD-4612). Unavailable here — these fixtures never select it.
        unavailableServerRuntime('claude-sdk', 'claude-code'),
      ],
      headless: {
        driverFor: () => undefined,
        handleFor: () => undefined,
        bindings: () => [],
      },
      inventory: async () => ({ os: 'linux', arch: 'x64', agents: [], tools: [] }),
    } as unknown as Parameters<typeof createDaemonMachineRuntime>[0]),
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
}

async function waitForDefaultServerBind(
  sent: DaemonMessage[],
  sessionId: string,
): Promise<Extract<DaemonMessage, { type: 'bind' }>> {
  await vi.waitFor(() =>
    expect(sent.some((msg) => msg.type === 'bind' && msg.sessionId === sessionId)).toBe(true),
  )
  const bind = sent.find(
    (msg): msg is Extract<DaemonMessage, { type: 'bind' }> =>
      msg.type === 'bind' && msg.sessionId === sessionId,
  )
  if (!bind) throw new Error(`missing bind for ${sessionId}`)
  return bind
}

describe('default server-driver spawn integration', () => {
  afterEach(() => {
    resetCodexAppServerVersionProbe()
    resetGrokAcpVersionProbe()
  })

  it('leaves a bare Codex spawn on its headed terminal driver without probing', async () => {
    // POD-4426: with no per-spawn request the manifest's terminal driver id is
    // the default — no probe, no degrade projection. (This test previously
    // expected the app-server default; that routing has been red since
    // 672bf9c6f "Keep implicit drivers headed" and the terminal default is what
    // POD-4426 specifies. Explicit requests still reach the server driver —
    // see the admission-control tests below. The full terminal bind for a bare
    // spawn is pinned by 'reads Codex login from the same home inventory
    // publishes', which runs a real daemon.)
    const sent: DaemonMessage[] = []
    const ctx = defaultServerSpawnContext(sent, {})
    const result = await launchServerDriverSession(
      ctx,
      withTestBindingInstruction({
        type: 'spawn',
        sessionId: 'default-codex',
        agentKind: 'codex',
        cwd: '/tmp',
        geometry: G,
      }) as never,
      async () => {
        throw new Error('an omitted request must not probe a server binary')
      },
    )
    expect(result).toEqual({ handled: false })
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'driverSelected',
        sessionId: 'default-codex',
        driverId: 'generic-pty',
      }),
    )
  })

  /**
   * POD-2291: the operator's first chat prompt into a fresh codex spawn
   * vanished. The daemon's half of the promise is honesty about the readiness
   * window — the app-server handle exists only after the child spawn, the
   * handshake and the thread mint, and a send arriving before that must come
   * back `refused` (so the server keeps the row visibly queued) rather than
   * being swallowed. Once the thread exists the same send must deliver.
   */
  it('answers refused inside the codex readiness window, then delivers once the thread is minted', async () => {
    resetCodexAppServerVersionProbe()
    expect(
      (
        await codexAppServerVersionProbe(TEST_INSTALLATION, {
          env: {},
          probe: () => ({ output: '0.147.0', ok: true }),
        })
      ).drivable,
    ).toBe(true)
    const sent: DaemonMessage[] = []
    const runtime = defaultCodexRuntime(sent)
    const ctx = defaultServerSpawnContext(sent, { codexRuntime: runtime })
    const sendResults = () =>
      sent.filter(
        (msg): msg is Extract<DaemonMessage, { type: 'runtimeSendResult' }> =>
          msg.type === 'runtimeSendResult',
      )
    sessionHandlers.spawn(
      ctx,
      withTestBindingInstruction({
        type: 'spawn',
        sessionId: 'readiness-codex',
        agentKind: 'codex',
        cwd: '/tmp',
        geometry: G,
        // Explicit: the readiness window is a server-driver property, and only
        // an explicit request routes there now.
        requestedDriverId: 'codex-app-server',
      }) as never,
    )
    try {
      // Inside the readiness window: the spawn is dispatched but the launch has
      // not registered a handle yet. The answer is a refusal the server can act
      // on — never silence, never a fake acceptance.
      runtimeHandlers.runtimeSendRequest(ctx, {
        type: 'runtimeSendRequest',
        requestId: 'req-early',
        turnId: 'turn-early',
        sessionId: 'readiness-codex',
        text: 'sent before the thread exists',
        origin: 'controller',
        delivery: 'when-ready',
      } as never)
      await vi.waitFor(() =>
        expect(sendResults().some((msg) => msg.requestId === 'req-early')).toBe(true),
      )
      expect(sendResults().find((msg) => msg.requestId === 'req-early')?.receipt).toMatchObject({
        outcome: 'refused',
        refusal: { reason: 'not_running' },
      })

      await waitForDefaultServerBind(sent, 'readiness-codex')
      runtimeHandlers.runtimeSendRequest(ctx, {
        type: 'runtimeSendRequest',
        requestId: 'req-after-bind',
        turnId: 'turn-after-bind',
        sessionId: 'readiness-codex',
        text: 'sent after the thread exists',
        origin: 'controller',
        delivery: 'when-ready',
      } as never)
      await vi.waitFor(() =>
        expect(sendResults().some((msg) => msg.requestId === 'req-after-bind')).toBe(true),
      )
      expect(
        sendResults().find((msg) => msg.requestId === 'req-after-bind')?.receipt,
      ).toMatchObject({
        outcome: 'accepted',
        provenBy: 'protocol-ack',
      })
    } finally {
      runtime.dispose()
    }
  })

  /**
   * ONE OWNER PER SESSION (POD-4610, layers §1b/§2, spec §4.6): a
   * server-family session's driver handle lives on its DaemonSession entry,
   * exactly as a terminal or headless one does. A healthy codex launch must
   * create the entry and bind the family's handle into it; the lookup every
   * relay verb goes through must answer with that same object; and the kill
   * choke point must take the entry — and with it the handle — away.
   */
  it('binds a server-family handle onto the session entry, and a kill removes the entry', async () => {
    resetCodexAppServerVersionProbe()
    expect(
      (
        await codexAppServerVersionProbe(TEST_INSTALLATION, {
          env: {},
          probe: () => ({ output: '0.147.0', ok: true }),
        })
      ).drivable,
    ).toBe(true)
    const sent: DaemonMessage[] = []
    const sessions = testSessions()
    const runtime = defaultCodexRuntime(sent, sessions)
    const ctx = {
      ...defaultServerSpawnContext(sent, { codexRuntime: runtime }),
      sessions,
      backend: 'none',
      settingsDir: '/nonexistent/podium-test-settings',
      observers: { clearSession: vi.fn() },
      outputScheduler: { remove: vi.fn() },
      portableStateFence: { runSync: (fn: () => void) => fn() },
      instanceUuid: undefined,
      access: new SessionAccessStore({ markers: memoryMarkers() }),
    } as unknown as DaemonContext
    const sessionId = asSessionId('entry-owned-codex')
    sessionHandlers.spawn(
      ctx,
      withTestBindingInstruction({
        type: 'spawn',
        sessionId,
        agentKind: 'codex',
        cwd: '/tmp',
        geometry: G,
        requestedDriverId: 'codex-app-server',
      }) as never,
    )
    try {
      await waitForDefaultServerBind(sent, sessionId)
      const handle = handleFor(ctx, sessionId)
      expect(handle?.binding.driver).toBe('codex-app-server')
      // The entry exists and holds THE handle — not a copy, not a second index.
      expect(sessions.get(sessionId)?.driver).toBe(handle)

      await stopSessionProcess(ctx, { sessionId }, { retire: true })
      expect(sessions.has(sessionId)).toBe(false)
      expect(handleFor(ctx, sessionId)).toBeUndefined()
      expect(runtime.bindings()).toEqual([])
    } finally {
      runtime.dispose()
    }
  })

  it('stages attachment bytes through the correlated runtime handler', async () => {
    const sent: DaemonMessage[] = []
    const runtime = defaultCodexRuntime(sent)
    const ctx = defaultServerSpawnContext(sent, { codexRuntime: runtime })
    sessionHandlers.spawn(
      ctx,
      withTestBindingInstruction({
        type: 'spawn',
        sessionId: 'staging-codex',
        agentKind: 'codex',
        cwd: '/tmp',
        geometry: G,
        // Explicit: attachment staging is exercised against the server handle.
        requestedDriverId: 'codex-app-server',
      }) as never,
    )
    try {
      await waitForDefaultServerBind(sent, 'staging-codex')
      runtimeHandlers.runtimeStageAttachmentRequest(ctx, {
        type: 'runtimeStageAttachmentRequest',
        requestId: 'stage-1',
        sessionId: 'staging-codex',
        source: {
          dataBase64: Buffer.from('image-bytes').toString('base64'),
          filename: 'diagram.png',
          mediaType: 'image/png',
        },
      } as never)
      await vi.waitFor(() =>
        expect(
          sent.some(
            (msg) => msg.type === 'runtimeStageAttachmentResult' && msg.requestId === 'stage-1',
          ),
        ).toBe(true),
      )
      const result = sent.find(
        (msg) => msg.type === 'runtimeStageAttachmentResult' && msg.requestId === 'stage-1',
      )
      expect(result).toMatchObject({
        result: { filename: 'diagram.png', mediaType: 'image/png', kind: 'image' },
      })
    } finally {
      runtime.dispose()
    }
  })

  it('reads Codex login from the same home inventory publishes', async () => {
    const inventoryHome = trackTmp('podium-codex-login-home-')
    const ambientHome = trackTmp('podium-codex-ambient-home-')
    const fakeBin = trackTmp('podium-codex-bin-')
    const probeMarker = join(trackTmp('podium-codex-probe-'), 'called')
    mkdirSync(join(inventoryHome, '.codex'))
    mkdirSync(join(ambientHome, '.codex'))
    writeFileSync(
      join(ambientHome, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'a', refresh_token: 'r' } }),
    )
    const fakeCodex = join(fakeBin, 'codex')
    writeFileSync(
      fakeCodex,
      '#!/bin/sh\nprintf probe >> "$PODIUM_TEST_CODEX_PROBE_MARKER"\nprintf "codex-cli 0.147.0\\n"\n',
    )
    chmodSync(fakeCodex, 0o755)
    vi.stubEnv('HOME', ambientHome)
    vi.stubEnv('CODEX_HOME', '')
    vi.stubEnv('PATH', fakeBin)
    vi.stubEnv('PODIUM_TEST_CODEX_PROBE_MARKER', probeMarker)

    const sent: DaemonMessage[] = []
    const productionSessionId = asSessionId('production-grace-home')
    const wss = new WebSocketServer({ port: 0 })
    let daemon: DaemonHandle | undefined
    let serverSocket: WS | undefined
    try {
      await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
      const port = (wss.address() as { port: number }).port
      const connected = new Promise<void>((resolve) => {
        wss.once('connection', (ws) => {
          serverSocket = ws
          void handshakeAndCollect(ws, sent).then(resolve)
        })
      })
      daemon = await startDaemon({
        serverUrl: `ws://localhost:${port}`,
        machineToken: 'test',
        identityDir: trackTmp('podium-codex-identity-'),
        hooks: { port: 0, settingsDir: trackTmp('podium-codex-hooks-') },
        agentRelay: { port: 0 },
        backend: 'none',
        durable: directPtyDurableForTests(),
        metrics: { background: false },
        discovery: {
          homeDir: inventoryHome,
          background: false,
          cachePath: ':memory:',
        },
        workerClient: fakeDeltaWorkerClient({ changed: [], removed: [], diagnostics: [] }),
        launch: (_kind, opts) =>
          shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      })
      await connected
      // The probe at connect sets the inventory, which arrives as a machine report (POD-8005).
      const inventoryOf = (): Inventory | undefined => {
        for (const message of sent) {
          if (message.type !== 'machineReports') continue
          const item = message.items.find((candidate) => candidate.kind === 'machineInventory')
          if (item) return item.body as Inventory
        }
        return undefined
      }
      await vi.waitFor(() => expect(inventoryOf()).toBeDefined(), { timeout: 5_000 })
      expect(inventoryOf()?.agents.find((agent) => agent.kind === 'codex')?.login.state).toBe(
        'unknown',
      )
      // Boot inventory legitimately version-probes installed CLIs. Admission
      // must add no SECOND Codex probe once that same home's grace fact has
      // already selected the interactive path.
      const probeCallsBeforeSpawn = existsSync(probeMarker) ? readFileSync(probeMarker, 'utf8') : ''
      serverSocket?.send(
        encode({
          type: 'spawn',
          sessionId: productionSessionId,
          agentKind: 'codex',
          cwd: '/tmp',
          geometry: G,
        }),
      )

      await vi.waitFor(() =>
        expect(
          sent.find(
            (message) =>
              message.type === 'driverSelected' && message.sessionId === productionSessionId,
          ),
        ).toMatchObject({ driverId: 'generic-pty' }),
      )
      await vi.waitFor(() =>
        expect(
          sent.some(
            (message) => message.type === 'bind' && message.sessionId === productionSessionId,
          ),
        ).toBe(true),
      )
      expect(existsSync(probeMarker) ? readFileSync(probeMarker, 'utf8') : '').toBe(
        probeCallsBeforeSpawn,
      )
    } finally {
      await daemon?.close({ reapSessions: true })
      for (const client of wss.clients) client.terminate()
      await Promise.race([
        new Promise<void>((resolve) => wss.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 100)),
      ])
      vi.unstubAllEnvs()
    }
  })

  it('leaves a bare Grok spawn on its headed terminal driver without probing', async () => {
    // Same terminal default as Codex above: omitted means headed, and the ACP
    // driver stays an explicit opt-in (see the admission-control tests).
    const sent: DaemonMessage[] = []
    const ctx = defaultServerSpawnContext(sent, {})
    const result = await launchServerDriverSession(
      ctx,
      withTestBindingInstruction({
        type: 'spawn',
        sessionId: 'default-grok',
        agentKind: 'grok',
        cwd: '/tmp',
        geometry: G,
      }) as never,
      async () => {
        throw new Error('an omitted request must not probe a server binary')
      },
    )
    expect(result).toEqual({ handled: false })
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'driverSelected',
        sessionId: 'default-grok',
        driverId: 'generic-pty',
      }),
    )
  })
})

describe('server-driver admission control path', () => {
  type Verdict =
    | { drivable: true }
    | {
        drivable: false
        reason: 'unsupported' | 'unprobeable'
        diagnostic: { title: string; body: string }
      }

  const cachedProbe = (
    run: () => { output: string; ok: boolean } | Promise<{ output: string; ok: boolean }>,
  ) => {
    const cache = createVersionProbeCache<Verdict>({
      evaluate: ({ output, ok }) =>
        ok
          ? { drivable: true }
          : {
              drivable: false,
              reason: 'unprobeable',
              diagnostic: { title: 'probe did not answer', body: output },
            },
    })
    return (_driverId: string, policy?: { retryInconclusive?: boolean }) => cache.probe(run, policy)
  }

  const spawn = (
    sessionId: string,
    requestedDriverId?: string,
    agentKind: 'codex' | 'opencode' = 'codex',
  ) =>
    withTestBindingInstruction({
      type: 'spawn',
      sessionId,
      agentKind,
      cwd: '/tmp',
      geometry: G,
      ...(requestedDriverId ? { requestedDriverId } : {}),
    }) as never

  it('starts no probe child for a logged-out default spawn', async () => {
    const sent: DaemonMessage[] = []
    const ctx = defaultServerSpawnContext(sent, {})
    ctx.harnessLoginState = () => 'out'
    let childProcesses = 0
    const result = await launchServerDriverSession(
      ctx,
      spawn('logged-out-opencode', undefined, 'opencode'),
      cachedProbe(() => {
        childProcesses += 1
        return { output: 'codex-cli 0.147.0', ok: true }
      }),
    )

    // POD-4426: an omitted request is the headed default — no probe, and no
    // degrade projection to carry. (Previously the manifest server default
    // degraded here with a requestedDriverId; that routing died with the env
    // source.)
    expect(result).toEqual({ handled: false })
    expect(childProcesses).toBe(0)
  })

  it('keeps an unsettled Codex default headed but refuses an explicit server request', async () => {
    const sent: DaemonMessage[] = []
    const ctx = defaultServerSpawnContext(sent, {})
    ctx.harnessLoginState = () => 'unknown'
    let probes = 0
    const probe = cachedProbe(() => {
      probes += 1
      return { output: 'codex-cli 0.147.0', ok: true }
    })

    await expect(launchServerDriverSession(ctx, spawn('grace-default'), probe)).resolves.toEqual({
      handled: false,
    })
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'driverSelected',
        sessionId: 'grace-default',
        driverId: 'generic-pty',
      }),
    )

    await expect(
      launchServerDriverSession(ctx, spawn('grace-explicit', 'codex-app-server'), probe),
    ).resolves.toEqual({ handled: true })
    expect(sent.at(-1)).toMatchObject({
      type: 'spawnError',
      sessionId: 'grace-explicit',
      message: expect.stringContaining("harness 'codex' login is not confirmed yet"),
    })
    expect(
      sent.some((msg) => msg.type === 'driverSelected' && msg.sessionId === 'grace-explicit'),
    ).toBe(false)
    expect(sent.some((msg) => msg.type === 'bind')).toBe(false)
    expect(probes).toBe(0)
  })

  it('coalesces concurrent spawns behind one probe and binds neither before it resolves', async () => {
    const sent: DaemonMessage[] = []
    const runtime = defaultCodexRuntime(sent)
    const ctx = defaultServerSpawnContext(sent, { codexRuntime: runtime })
    let childProcesses = 0
    let finish!: (result: { output: string; ok: boolean }) => void
    const probe = cachedProbe(() => {
      childProcesses += 1
      return new Promise((resolve) => {
        finish = resolve
      })
    })

    // Explicit requests: an omitted one never reaches the probe (see the
    // headed-default tests above), so coalescing is exercised opt-in.
    const first = launchServerDriverSession(ctx, spawn('coalesced-one', 'codex-app-server'), probe)
    const second = launchServerDriverSession(ctx, spawn('coalesced-two', 'codex-app-server'), probe)
    await Promise.resolve()
    expect(childProcesses).toBe(1)
    expect(sent.some((msg) => msg.type === 'bind')).toBe(false)

    finish({ output: 'codex-cli 0.147.0', ok: true })
    await expect(Promise.all([first, second])).resolves.toEqual([
      { handled: true },
      { handled: true },
    ])
    expect(sent.filter((msg) => msg.type === 'bind')).toHaveLength(2)
    runtime.dispose()
  })

  it('fresh-probes an explicit retry after a completed transient miss', async () => {
    const sent: DaemonMessage[] = []
    const runtime = defaultCodexRuntime(sent)
    const ctx = defaultServerSpawnContext(sent, { codexRuntime: runtime })
    let childProcesses = 0
    const probe = cachedProbe(() => {
      childProcesses += 1
      return childProcesses === 1
        ? { output: 'codex: ENOENT', ok: false }
        : { output: 'codex-cli 0.147.0', ok: true }
    })

    await expect(
      launchServerDriverSession(ctx, spawn('explicit-miss', 'codex-app-server'), probe),
    ).resolves.toEqual({ handled: true })
    expect(sent.at(-1)).toMatchObject({ type: 'spawnError', sessionId: 'explicit-miss' })

    await expect(
      launchServerDriverSession(ctx, spawn('explicit-recovered', 'codex-app-server'), probe),
    ).resolves.toEqual({ handled: true })
    expect(childProcesses).toBe(2)
    expect(sent.some((msg) => msg.type === 'bind' && msg.sessionId === 'explicit-recovered')).toBe(
      true,
    )
    runtime.dispose()
  })

  /**
   * POD-2775 — RESUMING A PARKED SERVER SESSION.
   *
   * `sessions.resume` arrives here as a `spawn` frame, and this path turned every
   * one of them into `runtime.create()`. `createWithId` REFUSES a session that
   * already holds a binding-journal entry (two children under one session id is
   * the POD-2249 double-spawn), and a parked server session holds exactly such an
   * entry on purpose — it is the address the conversation lives at. So every
   * resume of a hibernated codex session put the row on `exited` with `already
   * has a persisted server journal` and left it there, because the retry is the
   * same frame. Measured live before this test existed.
   *
   * The assertion that matters is `created === 0`: the create must not be
   * REACHED, not merely survived. A version that called it and then recovered
   * would still be starting a second child on any journal entry whose process is
   * genuinely alive.
   */
  it('resumes a PARKED server session by adopting its journal rather than reaching the create', async () => {
    const sent: DaemonMessage[] = []
    const ctx = defaultServerSpawnContext(sent, {})
    const adopted = {
      binding: { driver: 'codex-app-server', family: 'server' },
      state: async () => ({ phase: 'idle' as const }),
    }
    let created = 0
    ctx.agentRuntime = {
      ...ctx.agentRuntime,
      // Parked: the journal entry survived, the handle did not.
      serverHandleFor: () => undefined,
      handleFor: () => undefined,
      adoptJournalled: async () => ({
        found: true as const,
        what: 'codex app-server',
        workdir: '/parked-workdir',
        handle: adopted,
      }),
      create: async () => {
        created += 1
        throw new Error("session 'parked-codex' already has a persisted server journal")
      },
    } as never

    await expect(
      launchServerDriverSession(
        ctx,
        // Explicit server request: an omitted spawn never reaches the journal
        // adopt arm (headed default), so the parked resume carries the driver
        // the session was journalled under.
        spawn('parked-codex', 'codex-app-server'),
        cachedProbe(() => ({ output: 'codex-cli 0.147.0', ok: true })),
      ),
    ).resolves.toEqual({ handled: true })

    expect(created).toBe(0)
    expect(sent.some((msg) => msg.type === 'spawnError')).toBe(false)
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'bind',
        sessionId: 'parked-codex',
        // THE JOURNAL'S WORKDIR, not the frame's `/tmp`: the adopted child is
        // opened where the conversation actually lives.
        cwd: '/parked-workdir',
        driverId: 'codex-app-server',
      }),
    )
    // AND NO GEOMETRY (POD-3279). The frame is a spawn and carries one, but this
    // arm ADOPTED a journalled child — it started no terminal and put nothing at
    // a size, so it has nothing to report. The hardcoded 120-column fallback this
    // replaces was a size no part of the system had ever applied.
    expect(sent.find((msg) => msg.type === 'bind')).not.toHaveProperty('geometry')
  })

  /**
   * The other side of the same guard: a journal entry beside a LIVE handle is a
   * session this daemon is already running, and a redelivered frame for one must
   * not be turned into an adopt that starts a second child. That case keeps its
   * previous behaviour exactly — it falls through to the create, which refuses.
   */
  it('does NOT adopt when a live handle already holds the session — a redelivered frame still refuses', async () => {
    const sent: DaemonMessage[] = []
    const ctx = defaultServerSpawnContext(sent, {})
    let adoptions = 0
    let created = 0
    ctx.agentRuntime = {
      ...ctx.agentRuntime,
      serverHandleFor: () => ({ binding: { driver: 'codex-app-server', family: 'server' } }),
      handleFor: () => undefined,
      adoptJournalled: async () => {
        adoptions += 1
        return { found: false as const }
      },
      create: async () => {
        created += 1
        throw new Error("session 'live-codex' already has a persisted server journal")
      },
    } as never

    await expect(
      launchServerDriverSession(
        ctx,
        // Explicit, like the parked test above: only a server-routed spawn
        // reaches the create that refuses.
        spawn('live-codex', 'codex-app-server'),
        cachedProbe(() => ({ output: 'codex-cli 0.147.0', ok: true })),
      ),
    ).resolves.toEqual({ handled: true })

    expect(adoptions).toBe(0)
    expect(created).toBe(1)
    expect(sent.at(-1)).toMatchObject({
      type: 'spawnError',
      sessionId: 'live-codex',
      message: expect.stringContaining('already has a persisted server journal'),
    })
  })
})

describe('durable backend resolution', () => {
  const available = { host: true }
  const missing = { host: false }

  it('prefers podium-host, then none', () => {
    expect(resolveDurableBackend({}, available, {})).toBe('host')
    expect(resolveDurableBackend({}, missing, {})).toBe('none')
  })

  it('SPEC-6: PODIUM_DURABLE_BACKEND overrides the probe', () => {
    expect(resolveDurableBackend({}, available, { PODIUM_DURABLE_BACKEND: 'none' })).toBe('none')
    expect(resolveDurableBackend({}, missing, { PODIUM_DURABLE_BACKEND: 'host' })).toBe('host')
    // A misspelt value is ignored (and warned about), not silently taken as none.
    expect(resolveDurableBackend({}, available, { PODIUM_DURABLE_BACKEND: 'tmux' })).toBe('host')
    // `abduco` is no longer a backend (POD-4986): the environment naming it is
    // ignored like any other unknown value, and the probe decides.
    expect(resolveDurableBackend({}, available, { PODIUM_DURABLE_BACKEND: 'abduco' })).toBe('host')
    expect(resolveDurableBackend({}, missing, { PODIUM_DURABLE_BACKEND: 'abduco' })).toBe('none')
    // An explicit option outranks the environment.
    expect(
      resolveDurableBackend({ backend: 'none' }, available, { PODIUM_DURABLE_BACKEND: 'host' }),
    ).toBe('none')
  })

  it('parses --backend host|none, ignores a legacy abduco and refuses anything else', () => {
    expect(parseBackendArg(['--backend', 'host'])).toBe('host')
    expect(parseBackendArg(['--backend=none'])).toBe('none')
    expect(parseBackendArg(['--port', '1'])).toBeUndefined()
    // A unit an older install wrote may still pass `--backend abduco`: it must
    // not brick boot, so it is ignored and the daemon selects podium-host.
    expect(parseBackendArg(['--backend', 'abduco'])).toBeUndefined()
    expect(parseBackendArg(['--backend=abduco'])).toBeUndefined()
    expect(() => parseBackendArg(['--backend', 'screen'])).toThrow(/--backend/)
    expect(() => parseBackendArg(['--backend', 'tmux'])).toThrow(/--backend/)
  })

  it('an explicit backend wins (operator intent, even over availability probes)', () => {
    expect(resolveDurableBackend({ backend: 'none' }, available, {})).toBe('none')
    expect(resolveDurableBackend({ backend: 'host' }, missing, {})).toBe('host')
  })

  it('explains a none-backend per platform: podium-host absent on Windows, missing elsewhere', () => {
    expect(noDurableBackendWarning('win32')).toContain('podium-host')
    expect(noDurableBackendWarning('linux')).toContain('podium-host not found')
    expect(noDurableBackendWarning('linux')).not.toContain('abduco')
    // Both wordings must state the consequence the operator cares about (POD-4617).
    expect(noDurableBackendWarning('win32')).toContain('refuses to start sessions')
    expect(noDurableBackendWarning('linux')).toContain('refuses to start sessions')
  })
})

/**
 * SPEC-6 items 13–14: the survival suite runs against the durable host,
 * podium-host — the only one since POD-4986.
 */
describe.skipIf(!isHostAvailable())('daemon podium-host survival', () => {
  it('keeps the host session alive after the daemon closes, reattaches, and fails for a missing label', async () => {
    const sessionId = asSessionId(`ab-survive-${process.pid}`)
    const label = `podium-${sessionId}`
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port

    const received: ReceivedFrame[] = []
    let serverSocket!: WS
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverSocket = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })

    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'host',
      discovery: { background: false, cachePath: ':memory:' },
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    })
    await connected

    const waitFor = async (fn: () => boolean, timeout = 5000): Promise<void> => {
      const startedAt = Date.now()
      while (!fn()) {
        if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    const send = (msg: unknown): void => sendWatched(serverSocket, msg)
    let daemonClosed = false

    try {
      send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G })
      await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
      expect(await hostHasSession(label)).toBe(true)

      const output = (): string =>
        received
          .filter(
            (m): m is AgentFrameBatch => m.type === 'agentFrameBatch' && m.sessionId === sessionId,
          )
          .flatMap((m) => m.frames.map(decode))
          .join('')
      await waitFor(() => output().includes('PODIUM-FIXTURE'))

      // Simulate a backend restart re-binding: drop everything seen so far and re-attach.
      received.length = 0
      send({
        type: 'reattach',
        sessionId,
        durableLabel: label,
        agentKind: 'claude-code',
        cwd: '/tmp',
        lastKnownGeometry: G,
      })
      await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
      // SPEC-6 item 13: the bind after the re-bind carries the program's real
      // size (the stage 5 record). The fresh-daemon case below is where the
      // host's size-neutral reattach itself is pinned; this daemon still holds
      // the bridge. Rebinding it does not redraw an idle program (POD-4723).
      const bind = received.find((m) => m.type === 'bind' && m.sessionId === sessionId) as Extract<
        DaemonMessage,
        { type: 'bind' }
      >
      expect(bind.geometry).toEqual(G)
      // Drive new output after the bind: an idle survivor owes no unsolicited
      // frames, and the initial paint must not accidentally satisfy this proof.
      const input = 'after-reattach'
      const inputHex = Buffer.from(input).toString('hex')
      expect(output()).not.toContain(`last-input=${inputHex}`)
      send({
        type: 'input',
        sessionId,
        data: Buffer.from(input).toString('base64'),
        inputOrigin: 'human',
      })
      await waitFor(() => output().includes(`last-input=${inputHex}`))

      // A reattach for a label no backend knows → a failed recovery, reported durably (POD-7684).
      const goneId = `ab-gone-${process.pid}`
      send({
        type: 'reattach',
        sessionId: goneId,
        durableLabel: `podium-${goneId}-missing`,
        agentKind: 'claude-code',
        cwd: '/tmp',
        lastKnownGeometry: G,
      })
      await waitFor(() =>
        received.some(
          (m) =>
            m.type === 'sessionEnded' && m.sessionId === goneId && m.end.kind === 'recovery-failed',
        ),
      )

      // Closing the daemon only kills the attach client — the session survives.
      daemonClosed = true
      await daemon.close()
      expect(await hostHasSession(label)).toBe(true)
    } finally {
      if (!daemonClosed) await daemon.close()
      await killHostSession(label)
      await new Promise<void>((r) => wss.close(() => r()))
    }
  }, 20000)

  // POD-7684 (ADR 15 D2, D4): the daemon picks its sessions up by itself after a restart, with
  // the server out of reach; once the link returns the session takes input without any reattach.
  it('a daemon restarted while the server is unreachable recovers the agent, typable after the link returns', async () => {
    const sessionId = asSessionId(`ab-held-${process.pid}`)
    const label = `podium-${sessionId}`
    let wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const received: ReceivedFrame[] = []
    let serverSocket!: WS
    // Resolves once the handshake is answered: a frame sent before it would reach the daemon
    // as its handshake reply.
    const accept = (server: WebSocketServer) =>
      new Promise<void>((r) => {
        server.once('connection', (ws) => {
          serverSocket = ws
          void handshakeAndCollect(ws, received).then(() => r())
        })
      })
    let connected = accept(wss)
    const waitFor = async (fn: () => boolean, timeout = 8000): Promise<void> => {
      const startedAt = Date.now()
      while (!fn()) {
        if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    const send = (msg: unknown): void => sendWatched(serverSocket, msg)
    const output = (): string =>
      received
        .filter(
          (m): m is AgentFrameBatch => m.type === 'agentFrameBatch' && m.sessionId === sessionId,
        )
        .flatMap((m) => m.frames.map(decode))
        .join('')
    const options = {
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'host' as const,
      discovery: { background: false, cachePath: ':memory:' },
      launch: (_kind: unknown, opts: { cwd: string }) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    }
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
    try {
      daemon = await startDaemon(options as Parameters<typeof startDaemon>[0])
      await connected
      send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G })
      await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
      await waitFor(() => output().includes('PODIUM-FIXTURE'))
      await daemon.close()
      daemon = undefined
      expect(await hostHasSession(label)).toBe(true)

      // The server is out of reach while the daemon starts again.
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((r) => wss.close(() => r()))
      received.length = 0
      daemon = await startDaemon(options as Parameters<typeof startDaemon>[0])
      // Give the recovery its time with no link at all.
      await new Promise((r) => setTimeout(r, 1500))
      expect(await hostHasSession(label)).toBe(true)

      // The link returns. The server only asks what the daemon holds; it orders no reattach.
      wss = new WebSocketServer({ port })
      connected = accept(wss)
      await connected
      // A machine that connects is told `attached` for its sessions (POD-7760); a device
      // still has this one open.
      serverSocket.send(encode(watchFrame(sessionId)))
      send({ type: 'machineSessionsHeldRequest', requestId: 'held-1' })
      await waitFor(() => received.some((m) => m.type === 'machineSessionsHeld'), 20_000)
      const list = received.find((m) => m.type === 'machineSessionsHeld') as Extract<
        DaemonMessage,
        { type: 'machineSessionsHeld' }
      >
      expect(list.requestId).toBe('held-1')
      expect(list.sessions.find((entry) => entry.sessionId === sessionId)).toMatchObject({
        state: 'running',
        durableLabel: label,
      })
      expect(list.otherDurableLabels).not.toContain(label)
      const input = 'after-restart'
      send({
        type: 'input',
        sessionId,
        data: Buffer.from(input).toString('base64'),
        inputOrigin: 'human',
      })
      await waitFor(() => output().includes(`last-input=${Buffer.from(input).toString('hex')}`))
      expect(received.some((m) => m.type === 'sessionEnded' && m.sessionId === sessionId)).toBe(
        false,
      )
    } finally {
      await daemon?.close()
      await killHostSession(label)
      await new Promise<void>((r) => wss.close(() => r()))
    }
  }, 60_000)

  it('a FRESH daemon reattaching at a stale geometry leaves the running agent where it is', async () => {
    // A daemon that restarts comes back believing whatever the server last
    // recorded. That belief is not an observation of the agent, and the attach of
    // abduco (the durable host before POD-4986; its running sessions are still
    // adopted, size-neutrally) used to make it one: the client
    // announced its size on connect and the master signalled the program on every
    // packet, so a reconnect resized a running agent to a number nobody asked
    // for. The attach is
    // size-neutral now — it touches the agent in no way at all — and the resize
    // control, a viewer actually asking, both moves it and repaints it.
    //
    // The daemon MUST be a new one: a reattach while the old daemon still holds
    // the bridge returns early and never attaches at all.
    const sessionId = asSessionId(`ab-reattach-size-${process.pid}`)
    const label = `podium-${sessionId}`
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port

    const received: ReceivedFrame[] = []
    let serverSocket!: WS
    const nextConnection = (): Promise<void> =>
      new Promise<void>((r) => {
        wss.once('connection', (ws) => {
          serverSocket = ws
          handshakeAndCollect(ws, received)
          r()
        })
      })

    const daemonOpts = {
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      agentRelay: { port: 0 },
      backend: 'host' as const,
      discovery: { background: false, cachePath: ':memory:' },
      launch: (_kind: unknown, opts: { cwd: string }) =>
        shellCommand({
          cmd: process.execPath,
          args: [FIXTURE],
          cwd: opts.cwd,
        }),
    }

    const waitFor = async (fn: () => boolean, timeout = 8000): Promise<void> => {
      const startedAt = Date.now()
      while (!fn()) {
        if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    const send = (msg: unknown): void => sendWatched(serverSocket, msg)
    const painted = (): string =>
      received
        .filter(
          (m): m is Extract<DaemonMessage, { type: 'agentFrameBatch' }> =>
            m.type === 'agentFrameBatch' && m.sessionId === sessionId,
        )
        .flatMap((m) => m.frames.map((f) => decode(f)))
        .join('')

    // The SAME hooks settings dir for both daemons: a restart in production keeps
    // its state.
    const settingsDir = trackTmp('podium-hooks-')
    let connected = nextConnection()
    const first = await startDaemon({ ...daemonOpts, hooks: { port: 0, settingsDir } })
    await connected
    let second: Awaited<ReturnType<typeof startDaemon>> | undefined
    try {
      send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G })
      await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
      await waitFor(() => painted().includes(`cols=${G.cols} rows=${G.rows}`))
      // The program's last screen before the restart: the highest paint counter seen.
      const lastPaintBefore = Math.max(
        ...[...painted().matchAll(/paint=(\d+)/g)].map((m) => Number(m[1])),
      )

      // The daemon dies; the agent keeps running in its own durable host.
      await first.close()
      expect(await hostHasSession(label)).toBe(true)

      received.length = 0
      connected = nextConnection()
      second = await startDaemon({ ...daemonOpts, hooks: { port: 0, settingsDir } })
      await connected

      // A stale belief: nothing ever set this session to 120x45.
      send({
        type: 'reattach',
        sessionId,
        durableLabel: label,
        agentKind: 'claude-code',
        cwd: '/tmp',
        lastKnownGeometry: { cols: 120, rows: 45 },
      })
      await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
      await new Promise((r) => setTimeout(r, 800))
      // The agent is not touched by the reattach: not moved, not signalled, not
      // even sent a redraw key. Nothing has asked it for anything. What does
      // reach this pictureless server is the host's ring replay (POD-4290 seeds
      // the recovered screen from it): the program's LAST screen, at the paint
      // counter it already had. A new paint would mean the program was asked.
      const reattachPaints = [...painted().matchAll(/paint=(\d+)/g)].map((m) => Number(m[1]))
      expect(reattachPaints.every((paint) => paint <= lastPaintBefore)).toBe(true)
      expect(painted()).not.toContain('cols=120')
      // AND THE BIND SAYS SO (POD-3279). A real daemon, a real podium-host
      // survivor, a real size-neutral attach — and the frame that comes back
      // never echoes the stale belief. It used to echo the 120x45 above straight
      // back, which is how a stale server belief became a confirmed one across a
      // restart. The host READS the size the program is at and reports that: the
      // real size, never the stale belief (SPEC-6 item 13).
      const reattachBind = received.find(
        (m) => m.type === 'bind' && m.sessionId === sessionId,
      ) as Extract<DaemonMessage, { type: 'bind' }>
      expect(reattachBind.geometry).toEqual(G)

      // THE JOINT-RESTART HOLE (SPEC-6 REPLAY). The server's log is empty after
      // a deploy that restarted both halves, so it sends redraw{replayRequired}.
      // The host replays its ring: the daemon emits the program's LAST SCREEN
      // as it was before the restart — same paint counter, so the program was
      // not signalled into painting a new one — and nothing else.
      received.length = 0
      send({ type: 'redraw', sessionId, replayRequired: true })
      await waitFor(() => painted().includes(`paint=${lastPaintBefore} `))
      await new Promise((r) => setTimeout(r, 500))
      const paints = [...painted().matchAll(/paint=(\d+)/g)].map((m) => Number(m[1]))
      expect(Math.max(...paints)).toBe(lastPaintBefore)
      expect(painted()).toContain(`cols=${G.cols} rows=${G.rows}`)

      // The first viewport request is what moves it — and, because a real size
      // change signals the program, is also what repaints it.
      received.length = 0
      send({ type: 'resize', sessionId, cols: 120, rows: 45 })
      await waitFor(() => painted().includes('cols=120 rows=45'))
    } finally {
      await (second ?? first).close()
      await killHostSession(label)
      await new Promise<void>((r) => wss.close(() => r()))
    }
  }, 40000)

  it('a fresh daemon seeds idle when it reattaches a survivor (not flagged working)', async () => {
    // Regression: after a daemon restart the server reattaches survivor sessions
    // into a FRESH daemon process. The reattach handler re-armed the tracker at
    // phase 'unknown' but never seeded state. An idle agent fires no hook, so the
    // phase stayed 'unknown', and the home board's fallback (unknown + live →
    // working) showed an idle session as active. Reattach must seed idle the same
    // way a fresh spawn does. Two daemons are essential: a single daemon's spawn
    // boot-probe would leak onto the re-armed tracker and mask the bug.
    const sessionId = asSessionId(`ab-restart-seed-${process.pid}`)
    const label = `podium-${sessionId}`
    const settingsDir = trackTmp('podium-hooks-')
    const waitFor = async (fn: () => boolean, timeout = 5000): Promise<void> => {
      const startedAt = Date.now()
      while (!fn()) {
        if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    }

    // Each daemon connects to its own throwaway server; the host survives between
    // them, exactly like a redeploy.
    const startServer = async (): Promise<{
      wss: WebSocketServer
      received: ReceivedFrame[]
      send: (msg: unknown) => void
      ready: Promise<void>
    }> => {
      const wss = new WebSocketServer({ port: 0 })
      await new Promise<void>((r) => wss.once('listening', () => r()))
      const received: ReceivedFrame[] = []
      let socket!: WS
      const ready = new Promise<void>((r) => {
        wss.once('connection', (ws) => {
          socket = ws
          handshakeAndCollect(ws, received)
          r()
        })
      })
      return { wss, received, ready, send: (msg) => socket.send(encode(msg as never)) }
    }
    const launch = (_kind: unknown, opts: { cwd: string }) =>
      shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd })

    const a = await startServer()
    const daemonA = await startDaemon({
      serverUrl: `ws://localhost:${(a.wss.address() as { port: number }).port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir },
      agentRelay: { port: 0 },
      backend: 'host',
      discovery: { background: false, cachePath: ':memory:' },
      launch,
    })
    await a.ready
    try {
      a.send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G })
      await waitFor(() => a.received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
      expect(await hostHasSession(label)).toBe(true)
    } finally {
      // Detach (do NOT reap) — the host and its agent live on, idle.
      await daemonA.close()
      await new Promise<void>((r) => a.wss.close(() => r()))
    }
    expect(await hostHasSession(label)).toBe(true)

    // Fresh daemon process: no leftover spawn handler to seed the tracker.
    const b = await startServer()
    const daemonB = await startDaemon({
      serverUrl: `ws://localhost:${(b.wss.address() as { port: number }).port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir },
      agentRelay: { port: 0 },
      backend: 'host',
      discovery: { background: false, cachePath: ':memory:' },
      launch,
    })
    await b.ready
    const idleStates = () =>
      b.received.filter(
        (m): m is Extract<ReceivedFrame, { type: 'sessionAgentState' }> =>
          m.type === 'sessionAgentState' && m.sessionId === sessionId && m.state.phase === 'idle',
      )
    try {
      b.send({
        type: 'reattach',
        sessionId,
        durableLabel: label,
        agentKind: 'claude-code',
        cwd: '/tmp',
        lastKnownGeometry: G,
      })
      await waitFor(() => b.received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
      // The fix: the reattaching daemon seeds a fresh idle state for the survivor.
      await waitFor(() => idleStates().length > 0)
      expect(idleStates().at(-1)?.state.idle).toBeUndefined() // bare idle — no verdict invented
    } finally {
      await daemonB.close()
      await killHostSession(label)
      await new Promise<void>((r) => b.wss.close(() => r()))
    }
  }, 20000)

  it('a fresh daemon re-tails the resume transcript on reattach so chat history survives', async () => {
    // Regression: chat (structured transcript) showed empty for a survivor session
    // whose native PTY view was full of history. The reattach handler never
    // registered a transcript tail, and a fresh daemon's tails map is empty; an idle
    // agent fires no hook to lazily add one. Reattach must re-tail the live JSONL.
    const sessionId = asSessionId(`ab-retail-${process.pid}`)
    const label = `podium-${sessionId}`
    const settingsDir = trackTmp('podium-hooks-')
    const resumeValue = 'conv-history-xyz'
    const cwd = '/tmp'
    // Seed the live transcript Claude would be writing, under a temp HOME.
    const home = trackTmp('podium-home-')
    const projDir = join(home, '.claude', 'projects', claudeProjectSlug(cwd))
    await mkdir(projDir, { recursive: true })
    await writeFile(
      join(projDir, `${resumeValue}.jsonl`),
      `${[
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-06-14T00:00:00.000Z',
          message: { role: 'user', content: 'fix mobile ui issues' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-06-14T00:00:01.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] },
        }),
      ].join('\n')}\n`,
    )
    // Isolate Claude transcript lookup under the temp home.
    // Restore HOME even if spawn/assert fails early so later tests don't inherit it.
    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      const waitFor = async (fn: () => boolean, timeout = 5000): Promise<void> => {
        const startedAt = Date.now()
        while (!fn()) {
          if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
          await new Promise((r) => setTimeout(r, 20))
        }
      }
      const startServer = async (): Promise<{
        wss: WebSocketServer
        received: ReceivedFrame[]
        send: (msg: unknown) => void
        ready: Promise<void>
      }> => {
        const wss = new WebSocketServer({ port: 0 })
        await new Promise<void>((r) => wss.once('listening', () => r()))
        const received: ReceivedFrame[] = []
        let socket!: WS
        const ready = new Promise<void>((r) => {
          wss.once('connection', (ws) => {
            socket = ws
            handshakeAndCollect(ws, received)
            r()
          })
        })
        return { wss, received, ready, send: (msg) => socket.send(encode(msg as never)) }
      }
      const launch = (_kind: unknown, opts: { cwd: string }) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd })

      const a = await startServer()
      const daemonA = await startDaemon({
        serverUrl: `ws://localhost:${(a.wss.address() as { port: number }).port}`,
        machineToken: 'test',
        hooks: { port: 0, settingsDir },
        agentRelay: { port: 0 },
        backend: 'host',
        discovery: { background: false, cachePath: ':memory:', homeDir: home },
        launch,
      })
      await a.ready
      try {
        a.send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd, geometry: G })
        await waitFor(() => a.received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
        expect(await hostHasSession(label)).toBe(true)
      } finally {
        await daemonA.close()
        await new Promise<void>((r) => a.wss.close(() => r()))
      }

      const b = await startServer()
      const daemonB = await startDaemon({
        serverUrl: `ws://localhost:${(b.wss.address() as { port: number }).port}`,
        machineToken: 'test',
        hooks: { port: 0, settingsDir },
        agentRelay: { port: 0 },
        backend: 'host',
        discovery: { background: false, cachePath: ':memory:', homeDir: home },
        launch,
      })
      await b.ready
      const deltas = () =>
        b.received.filter(
          (m): m is Extract<DaemonMessage, { type: 'transcriptDelta' }> =>
            m.type === 'transcriptDelta' && m.sessionId === sessionId,
        )
      try {
        b.send({
          type: 'reattach',
          sessionId,
          durableLabel: label,
          agentKind: 'claude-code',
          cwd,
          lastKnownGeometry: G,
          resume: { kind: 'claude-session', value: resumeValue },
        })
        await waitFor(() => b.received.some((m) => m.type === 'bind' && m.sessionId === sessionId))
        // The fix: the reattaching daemon tails the seeded transcript and streams it
        // as a transcriptDelta (the unified cursor-based protocol).
        await waitFor(() => deltas().some((m) => m.items.length > 0))
        const items = deltas().flatMap((m) => m.items)
        expect(
          items.some((i) => i.role === 'user' && i.text.includes('fix mobile ui issues')),
        ).toBe(true)
        expect(items.some((i) => i.role === 'assistant')).toBe(true)
      } finally {
        await daemonB.close()
        await killHostSession(label)
        await new Promise<void>((r) => b.wss.close(() => r()))
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      await killHostSession(label)
    }
  }, 20000)

  it('close({ reapSessions: true }) kills the durable sessions instead of detaching', async () => {
    const sessionId = asSessionId(`ab-reap-${process.pid}`)
    const label = `podium-${sessionId}`
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port

    const received: ReceivedFrame[] = []
    let serverSocket!: WS
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverSocket = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })

    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'host',
      discovery: { background: false, cachePath: ':memory:' },
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    })
    await connected

    try {
      serverSocket.send(
        encode({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/tmp', geometry: G }),
      )
      const start = Date.now()
      while (!received.some((m) => m.type === 'bind' && m.sessionId === sessionId)) {
        if (Date.now() - start > 5000) throw new Error('bind timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(await hostHasSession(label)).toBe(true)

      await daemon.close({ reapSessions: true })
      await new Promise((r) => setTimeout(r, 300))
      expect(await hostHasSession(label)).toBe(false)
    } finally {
      await killHostSession(label)
      await new Promise<void>((r) => wss.close(() => r()))
    }
  }, 20000)
})

/**
 * RUNNING abduco SESSIONS ARE ADOPTED, NEVER CREATED (POD-4986).
 *
 * Every Podium release before POD-4986 ran its sessions on abduco, and a
 * customer who upgrades must keep every one of them. Nothing in the daemon can
 * create an abduco session any more, so each case here creates one the way an
 * older Podium did — the abduco binary itself, `abduco -n <label> <cmd>` — under
 * a private SHORT socket root, and then drives a daemon on the host backend
 * against it.
 */
describe.skipIf(!hasLegacyAbduco)('daemon adopts a running abduco session', () => {
  const legacyBinding = (sessionId: SessionId) => ({
    transitionId: `test:legacy-adopt:${sessionId}`,
    machineAccess: 'allowed' as const,
    sessionAccess: 'allowed' as const,
    principal: { kind: 'user' as const, userId: TEST_BINDING_USER },
    delegation: {
      actor: asAgentIdentityId(`legacy:${sessionId}`),
      onBehalfOf: TEST_BINDING_USER,
      grantedScope: { kind: 'none' as const },
      parentBindingId: null,
      revision: 1,
    },
    adopt: { ownerUserId: TEST_BINDING_USER },
  })
  const savedSocketDir = process.env.ABDUCO_SOCKET_DIR
  let socketRoot = ''
  const envKeys = [
    'HOME',
    'PATH',
    'PODIUM_HOST_SOCKET_DIR',
    'PODIUM_STATE_DIR',
    'PODIUM_NO_SCOPE',
  ] as const
  const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  beforeAll(() => {
    // Short and private: abduco composes `<root>/abduco/<user>/<label>@<host>`
    // into a sun_path, and a session here must never land in a live root.
    socketRoot = mkdtempSync('/tmp/pdab-')
    process.env.ABDUCO_SOCKET_DIR = socketRoot
    process.env.HOME = join(socketRoot, 'home')
    process.env.PODIUM_HOST_SOCKET_DIR = join(socketRoot, 'host')
    process.env.PODIUM_STATE_DIR = join(socketRoot, 'state')
    process.env.PODIUM_NO_SCOPE = '1'
    // The fixture is invoked by absolute path; neither daemon generation can
    // resolve an abduco executable, or any tool, from PATH.
    process.env.PATH = join(socketRoot, 'empty-path')
    mkdirSync(process.env.PATH, { recursive: true })
  })
  afterAll(async () => {
    await reapAbducoTestSessions([/^podium-ab-(?:mixed|noexit)-(\d+)$/])
    if (savedSocketDir === undefined) delete process.env.ABDUCO_SOCKET_DIR
    else process.env.ABDUCO_SOCKET_DIR = savedSocketDir
    for (const key of envKeys) {
      const value = savedEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (socketRoot) rmSync(socketRoot, { recursive: true, force: true })
  })

  /** What an older Podium's spawn left running: a detached abduco master. */
  async function startAbducoSessionLikeAnOlderPodium(label: string): Promise<void> {
    const bin = legacyAbducoBin
    if (!bin) throw new Error('no abduco binary')
    execFileSync(bin, ['-n', label, process.execPath, FIXTURE], {
      env: process.env,
      stdio: 'ignore',
    })
    await waitForAbducoSocket(label, process.env, { timeoutMs: 5000 })
  }

  it('re-adopts a running session after a daemon restart with no abduco binary on PATH', async () => {
    const sessionId = asSessionId(`ab-mixed-${process.pid}`)
    const label = `podium-${sessionId}`
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const received: ReceivedFrame[] = []
    let serverSocket!: WS
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverSocket = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })
    const waitFor = async (fn: () => boolean, timeout = 8000): Promise<void> => {
      const startedAt = Date.now()
      while (!fn()) {
        if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    const send = (msg: unknown): void => sendWatched(serverSocket, msg)
    const painted = (): string =>
      received
        .filter(
          (m): m is Extract<DaemonMessage, { type: 'agentFrameBatch' }> =>
            m.type === 'agentFrameBatch' && m.sessionId === sessionId,
        )
        .flatMap((m) => m.frames.map((f) => decode(f)))
        .join('')

    await startAbducoSessionLikeAnOlderPodium(label)
    expect(await abducoHasSession(label)).toBe(true)
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
    try {
      // The machine upgraded while the session was alive under abduco.
      daemon = await startDaemon({
        serverUrl: `ws://localhost:${port}`,
        machineToken: 'test',
        agentRelay: { port: 0 },
        discovery: { background: false, cachePath: ':memory:' },
        hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
        backend: 'host',
        launch: (_kind, opts) =>
          shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      })
      await connected
      send({
        type: 'reattach',
        sessionId,
        durableLabel: label,
        agentKind: 'claude-code',
        cwd: '/tmp',
        lastKnownGeometry: G,
        binding: legacyBinding(sessionId),
      })
      await waitFor(() =>
        received.some(
          (m) => (m.type === 'bind' || m.type === 'reattachFailed') && m.sessionId === sessionId,
        ),
      )
      expect(received.find((m) => m.type === 'reattachFailed')).toBeUndefined()
      expect(received.some((m) => m.type === 'reattachFailed')).toBe(false)
      // It came back through the abduco adoption adapter — and behaves as an
      // abduco session: an attach client that cannot read the size back.
      const bind = received.find((m) => m.type === 'bind' && m.sessionId === sessionId) as Extract<
        DaemonMessage,
        { type: 'bind' }
      >
      expect(bind.cmd).toContain('abduco -a')
      expect(bind).not.toHaveProperty('geometry')
      received.length = 0
      send({ type: 'resize', sessionId, cols: 120, rows: 45 })
      await waitFor(() => painted().includes('cols=120 rows=45'))
      await daemon.close()
      expect(await abducoHasSession(label)).toBe(true)
      expect(received.some((m) => m.type === 'agentExit' && m.sessionId === sessionId)).toBe(false)
      received.length = 0
      const reconnected = new Promise<void>((resolve) => {
        wss.once('connection', (ws) => {
          serverSocket = ws
          handshakeAndCollect(ws, received)
          resolve()
        })
      })
      daemon = await startDaemon({
        serverUrl: `ws://localhost:${port}`,
        machineToken: 'test',
        agentRelay: { port: 0 },
        discovery: { background: false, cachePath: ':memory:' },
        hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
        backend: 'host',
      })
      await reconnected
      send({
        type: 'reattach',
        sessionId,
        durableLabel: label,
        agentKind: 'claude-code',
        cwd: '/tmp',
        lastKnownGeometry: { cols: 90, rows: 20 },
        binding: legacyBinding(sessionId),
      })
      await waitFor(() =>
        received.some(
          (m) => (m.type === 'bind' || m.type === 'reattachFailed') && m.sessionId === sessionId,
        ),
      )
      expect(received.find((m) => m.type === 'reattachFailed')).toBeUndefined()
      expect(received.some((m) => m.type === 'reattachFailed')).toBe(false)
      send({
        type: 'input',
        sessionId,
        inputOrigin: 'human',
        data: Buffer.from('restart\r').toString('base64'),
      })
      await waitFor(() => painted().includes('last-input=726573746172740d'))
    } finally {
      await daemon?.close()
      await killAbducoSession(label)
      await new Promise<void>((r) => wss.close(() => r()))
    }
  }, 40000)

  it('does NOT report agentExit when the daemon detaches but the master survives', async () => {
    // Regression: a backend restart (disposeAll), a user detach, or a client crash
    // all close an adopted session's native attachment. The master + agent live
    // on, so the daemon must stay silent — a stray agentExit makes the relay
    // persist a LIVE session as 'exited' and orphan the still-running agent (boot
    // never reattaches an 'exited' row). Only a vanished master is a real exit. We
    // shut down the daemon while its control channel remains observable and
    // require the surviving master to remain live without an agentExit.
    const sessionId = asSessionId(`ab-noexit-${process.pid}`)
    const label = `podium-${sessionId}`
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port

    const received: ReceivedFrame[] = []
    let serverSocket!: WS
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverSocket = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })

    await startAbducoSessionLikeAnOlderPodium(label)
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'host',
      discovery: { background: false, cachePath: ':memory:' },
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    })
    await connected

    const send = (msg: unknown): void => sendWatched(serverSocket, msg)
    const waitFor = async (fn: () => boolean, timeout = 5000): Promise<void> => {
      const startedAt = Date.now()
      while (!fn()) {
        if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    }

    try {
      send({
        type: 'reattach',
        sessionId,
        durableLabel: label,
        agentKind: 'claude-code',
        cwd: '/tmp',
        lastKnownGeometry: G,
        binding: legacyBinding(sessionId),
      })
      await waitFor(() =>
        received.some(
          (m) => (m.type === 'bind' || m.type === 'reattachFailed') && m.sessionId === sessionId,
        ),
      )
      expect(received.find((m) => m.type === 'reattachFailed')).toBeUndefined()
      expect(await abducoHasSession(label)).toBe(true)
      received.length = 0

      // There is no attach subprocess now. Closing the daemon detaches its
      // socket while the legacy master and child survive for the next daemon.
      await daemon.close()

      // Give a generous window for a (wrongful) agentExit to arrive over the open
      // channel, then assert the master is still alive and the daemon stayed silent.
      await new Promise((r) => setTimeout(r, 1000))
      expect(await abducoHasSession(label)).toBe(true)
      expect(received.some((m) => m.type === 'agentExit' && m.sessionId === sessionId)).toBe(false)
    } finally {
      await killAbducoSession(label)
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
  }, 20000)
})

describe('daemon conversation discovery', () => {
  it('background quick scan pushes the worker delta as conversationsChanged', async () => {
    // The periodic scan runs on the worker and emits a delta; conversationsChanged
    // now carries `conversations`=changed + `removed`. A fake worker client supplies
    // the delta (Node vitest can't spawn the real `.ts` worker that owns discovery.db).
    const changed: ConversationSummaryWire[] = [
      {
        id: 'sess-bg',
        agentKind: 'claude-code',
        providerId: 'claude-code-jsonl',
        title: 'Cached session',
      },
    ]
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const received: ReceivedFrame[] = []
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        handshakeAndCollect(ws, received)
        r()
      })
    })

    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      workerClient: fakeDeltaWorkerClient({ changed, removed: ['sess-old'], diagnostics: [] }),
      discovery: { cachePath: ':memory:', scanIntervalMs: 20 },
    })
    await connected

    try {
      const start = Date.now()
      while (
        !received.some(
          (m) =>
            m.type === 'conversationsChanged' &&
            m.conversations.some((conversation) => conversation.id === 'sess-bg'),
        )
      ) {
        if (Date.now() - start > 5000) throw new Error('conversationsChanged timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
      const delta = received.find(
        (m): m is Extract<DaemonMessage, { type: 'conversationsChanged' }> =>
          m.type === 'conversationsChanged',
      )
      // The broadcast carries the delta — changed in `conversations`, pruned ids in `removed`.
      expect(delta?.removed).toEqual(['sess-old'])
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
  })

  it('an all-empty worker delta produces NO conversationsChanged broadcast', async () => {
    // The common case every 15s: nothing moved. An empty delta must not fan a
    // pointless conversationsChanged frame out to every client.
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const received: ReceivedFrame[] = []
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        handshakeAndCollect(ws, received)
        r()
      })
    })

    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      metrics: { background: false },
      workerClient: fakeDeltaWorkerClient({ changed: [], removed: [], diagnostics: [] }),
      discovery: { cachePath: ':memory:', scanIntervalMs: 20 },
    })
    await connected

    try {
      // Let several scan ticks fire (interval 20ms); each returns an empty delta.
      await new Promise((r) => setTimeout(r, 200))
      expect(received.some((m) => m.type === 'conversationsChanged')).toBe(false)
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
  })

  it('connect-time kickoff requests a FULL snapshot; periodic ticks request a delta', async () => {
    // Regression guard for the cold-server-index bug: the connect-time scan MUST
    // request a full snapshot (full: true) so a fresh/reset server index gets
    // repopulated even off a warm discovery cache. The periodic loop must keep
    // requesting deltas (full falsy) so it doesn't re-broadcast the whole list every
    // tick. We record the `full` flag of each indexRefresh job to prove both.
    const changed: ConversationSummaryWire[] = [
      {
        id: 'sess-full',
        agentKind: 'claude-code',
        providerId: 'claude-code-jsonl',
        title: 'Snapshot session',
      },
    ]
    const { client, fullFlags } = recordingDeltaWorkerClient({
      changed,
      removed: [],
      diagnostics: [],
    })
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const received: ReceivedFrame[] = []
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        handshakeAndCollect(ws, received)
        r()
      })
    })

    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      metrics: { background: false },
      workerClient: client,
      discovery: { cachePath: ':memory:', scanIntervalMs: 20 },
    })
    await connected

    try {
      // Wait for the connect-time scan to land its full-list conversationsChanged.
      const start = Date.now()
      while (
        !received.some(
          (m) =>
            m.type === 'conversationsChanged' && m.conversations.some((c) => c.id === 'sess-full'),
        )
      ) {
        if (Date.now() - start > 5000) throw new Error('connect-time snapshot timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
      // Let several periodic ticks fire after the connect-time kickoff.
      await new Promise((r) => setTimeout(r, 120))
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }

    // The very first indexRefresh (connect-time) requested a full snapshot.
    expect(fullFlags[0]).toBe(true)
    // Periodic ticks that followed requested deltas (full falsy), never another full.
    expect(fullFlags.length).toBeGreaterThan(1)
    expect(fullFlags.slice(1).every((f) => !f)).toBe(true)
  })

  it('on-demand scanRequest requests a FULL snapshot (cold-index recovery)', async () => {
    // A user-triggered rescan must be able to recover a cold/reset server index, so
    // the on-demand path also requests full: true (not just whatever moved).
    const changed: ConversationSummaryWire[] = [
      {
        id: 'sess-ondemand',
        agentKind: 'claude-code',
        providerId: 'claude-code-jsonl',
        title: 'On-demand session',
      },
    ]
    const { client, fullFlags } = recordingDeltaWorkerClient({
      changed,
      removed: [],
      diagnostics: [],
    })
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const received: ReceivedFrame[] = []
    let serverWs: WS | undefined
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverWs = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })

    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      metrics: { background: false },
      // No background loop, so the ONLY indexRefresh job is the on-demand scan.
      discovery: { background: false, cachePath: ':memory:' },
      workerClient: client,
    })
    await connected

    try {
      serverWs?.send(encode({ type: 'scanRequest', requestId: 'req-full' } as never))
      const start = Date.now()
      while (!received.some((m) => m.type === 'scanResult')) {
        if (Date.now() - start > 5000) throw new Error('scanResult timed out')
        await new Promise((r) => setTimeout(r, 20))
      }
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }

    expect(fullFlags).toEqual([true])
  })
})

describe('daemon host metrics', () => {
  it('pushes hostMetrics immediately on connect and again on the interval', async () => {
    const received: ReceivedFrame[] = []
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    wss.on('connection', (ws) => {
      handshakeAndCollect(ws, received)
    })
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      metrics: { intervalMs: 25 },
    })
    try {
      const metrics = () =>
        received.filter((m): m is Extract<DaemonMessage, { type: 'hostMetrics' }> => {
          return m.type === 'hostMetrics'
        })
      const start = Date.now()
      while (metrics().length < 2) {
        if (Date.now() - start > 5000) throw new Error('timed out waiting for hostMetrics')
        await new Promise((r) => setTimeout(r, 10))
      }
      const m = metrics()[0]
      expect(m?.hostname.length).toBeGreaterThan(0)
      expect(m?.memory.totalBytes).toBeGreaterThan(0)
      expect(m?.memory.availableBytes).toBeLessThanOrEqual(m?.memory.totalBytes ?? 0)
      expect(Number.isNaN(Date.parse(m?.sampledAt ?? ''))).toBe(false)
      expect(m?.disk?.totalBytes).toBeGreaterThan(0)
      expect(m?.disk?.path).toBeTruthy()
      expect(metrics()[1]?.disk).toEqual(m?.disk)
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
  })

  it('on a topics.v1 link samples only while the server demands machine.metrics', async () => {
    const received: ReceivedFrame[] = []
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    let server: WS | undefined
    wss.on('connection', (ws) => {
      server = ws
      let authed = false
      ws.on('message', (raw) => {
        if (!authed) {
          authed = true
          const ok: PeerHelloReply = {
            type: 'peerHelloOk',
            v: DAEMON_WIRE_VERSION,
            caps: [CAP_TOPICS_V1],
            name: 'test',
          }
          ws.send(JSON.stringify(ok))
          return
        }
        received.push(parseDaemonMessage(raw.toString()))
      })
    })
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      metrics: { intervalMs: 25 },
    })
    const published = () => received.filter((m) => m.type === 'topicPublish')
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
    try {
      // The connect report (and any readiness change) goes out once, as topicPublish …
      const start = Date.now()
      while (published().length < 1) {
        if (Date.now() - start > 5000) throw new Error('timed out waiting for the connect report')
        await wait(10)
      }
      await wait(100)
      // … and then nothing for many sampling intervals: nobody demands it.
      const settled = published().length
      await wait(200)
      expect(published().length).toBe(settled)
      expect(received.filter((m) => m.type === 'hostMetrics')).toEqual([])
      // The daemon names its own key; demand exactly that one.
      const key = (published()[0] as Extract<DaemonMessage, { type: 'topicPublish' }>).key
      expect(key.startsWith('machine.metrics:')).toBe(true)
      server?.send(JSON.stringify({ type: 'topicWatch', key, on: true }))
      await wait(200)
      const demanded = published().length
      expect(demanded).toBeGreaterThan(settled + 3)
      server?.send(JSON.stringify({ type: 'topicWatch', key, on: false }))
      await wait(50)
      const stopped = published().length
      await wait(200)
      expect(published().length).toBe(stopped)
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
  })

  it('stops every topic producer when the server link drops; one left during the outage stays stopped (D22)', async () => {
    // The REAL registry the host runtime builds: caught as it registers its producers.
    const register = vi.spyOn(TopicWatchRegistry.prototype, 'register')
    const received: ReceivedFrame[] = []
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const servers: WS[] = []
    // The second link's handshake is held: the outage lasts until the test lets it end.
    let endOutage!: () => void
    const outageOver = new Promise<void>((resolve) => {
      endOutage = resolve
    })
    wss.on('connection', (ws) => {
      const index = servers.push(ws) - 1
      let authed = false
      ws.on('message', (raw) => {
        if (!authed) {
          authed = true
          const ok: PeerHelloReply = {
            type: 'peerHelloOk',
            v: DAEMON_WIRE_VERSION,
            caps: [CAP_TOPICS_V1, CAP_CHECKOUT_CHANGED_V1, CAP_MACHINE_PROCESSES_V1],
            name: 'test',
          }
          if (index === 0) ws.send(JSON.stringify(ok))
          else void outageOver.then(() => ws.send(JSON.stringify(ok)))
          return
        }
        received.push(parseDaemonMessage(raw.toString()))
      })
    })
    const repo = trackTmp('podium-topic-checkout-')
    execFileSync('git', ['init', '-q', repo])
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      metrics: { intervalMs: 25 },
    })
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const waitFor = async (what: string, fn: () => boolean): Promise<void> => {
      const start = Date.now()
      while (!fn()) {
        if (Date.now() - start > 5000) throw new Error(`timed out waiting for ${what}`)
        await wait(10)
      }
    }
    const published = (key: string) =>
      received.filter((m) => m.type === 'topicPublish' && m.key === key).length
    try {
      const watches = register.mock.contexts[0] as TopicWatchRegistry
      expect(watches).toBeInstanceOf(TopicWatchRegistry)
      // The connect report names this machine's own metrics key.
      await waitFor('the connect report', () => received.some((m) => m.type === 'topicPublish'))
      const metricsKey = (
        received.find((m) => m.type === 'topicPublish') as Extract<
          DaemonMessage,
          { type: 'topicPublish' }
        >
      ).key
      const machineId = asMachineId(parseTopicKey(metricsKey)?.id ?? '')
      const keys = {
        metrics: metricsKey,
        processes: topicKey('machine.processes', machineId),
        checkout: topicKey('checkout.changed', checkoutTopicId(machineId, repo)),
      }
      const demand = (ws: WS | undefined, key: string, on: boolean) =>
        ws?.send(
          JSON.stringify({
            type: 'topicWatch',
            key,
            on,
            ...(key === keys.processes ? { input: { roots: [] } } : {}),
          }),
        )
      for (const key of Object.values(keys)) demand(servers[0], key, true)
      await waitFor('all three producers', () =>
        Object.values(keys).every((key) => watches.isRunning(key)),
      )
      await waitFor('metrics samples', () => published(keys.metrics) > 3)

      // THE SERVER LINK DROPS. Every producer stops with it, before any reconnect.
      servers[0]?.terminate()
      await waitFor('the redial', () => servers.length === 2)
      for (const key of Object.values(keys)) expect(watches.isRunning(key)).toBe(false)
      // Still inside the outage (the handshake is held): nothing restarts.
      await wait(150)
      for (const key of Object.values(keys)) expect(watches.isRunning(key)).toBe(false)

      // The viewer of the checkout and the processes left during the outage, so
      // the new link re-demands only metrics (D21). The others stay stopped.
      const before = received.length
      endOutage()
      await waitFor('the second link', () => daemon.connected)
      demand(servers[1], keys.metrics, true)
      await waitFor('metrics on the new link', () =>
        received.slice(before).some((m) => m.type === 'topicPublish' && m.key === keys.metrics),
      )
      await wait(200)
      expect(watches.isRunning(keys.metrics)).toBe(true)
      expect(watches.isRunning(keys.processes)).toBe(false)
      expect(watches.isRunning(keys.checkout)).toBe(false)
      const afterLink = received.slice(before)
      expect(afterLink.filter((m) => m.type === 'topicPublish' && m.key !== keys.metrics)).toEqual(
        [],
      )
      // A re-demand starts a producer afresh.
      demand(servers[1], keys.checkout, true)
      await waitFor('the checkout producer', () => watches.isRunning(keys.checkout))
    } finally {
      register.mockRestore()
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
  })

  it('stays silent when metrics.background is false', async () => {
    const received: ReceivedFrame[] = []
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    wss.on('connection', (ws) => {
      handshakeAndCollect(ws, received)
    })
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      metrics: { background: false, intervalMs: 10 },
    })
    try {
      // The connect and readiness reports are change reports, not the sampler,
      // and go out regardless (they already did before topics: this test used
      // to assert none and failed on its base). What `background: false` turns
      // off is the periodic sample, so the count must stop growing.
      const metrics = () => received.filter((m) => m.type === 'hostMetrics').length
      await new Promise((r) => setTimeout(r, 150))
      const settled = metrics()
      await new Promise((r) => setTimeout(r, 150))
      expect(metrics()).toBe(settled)
    } finally {
      await daemon.close()
      await new Promise<void>((r) => wss.close(() => r()))
    }
  })
})

describe('daemon memory breakdown', () => {
  it.runIf(process.platform === 'linux')(
    'attributes a live session by its process tree and answers the request',
    async () => {
      const received: ReceivedFrame[] = []
      const wss = new WebSocketServer({ port: 0 })
      await new Promise<void>((r) => wss.once('listening', () => r()))
      const port = (wss.address() as { port: number }).port
      let serverWs: WS | undefined
      wss.on('connection', (ws) => {
        serverWs = ws
        handshakeAndCollect(ws, received)
      })
      const daemon = await startDaemon({
        serverUrl: `ws://localhost:${port}`,
        machineToken: 'test',
        hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
        agentRelay: { port: 0 },
        backend: 'none',
        durable: directPtyDurableForTests(),
        discovery: { background: false, cachePath: ':memory:' },
        metrics: { background: false },
        workerClient: inlineWorkerClient(),
        launch: (_kind, opts) =>
          shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      })
      try {
        const waitFor = async (fn: () => boolean): Promise<void> => {
          const start = Date.now()
          while (!fn()) {
            if (Date.now() - start > 5000) throw new Error('waitFor timed out')
            await new Promise((r) => setTimeout(r, 20))
          }
        }
        serverWs?.send(
          encode({
            type: 'spawn',
            sessionId: asSessionId('sb1'),
            agentKind: 'claude-code',
            cwd: '/tmp',
            geometry: G,
          }),
        )
        await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sb1'))
        serverWs?.send(encode({ type: 'memoryBreakdownRequest', requestId: 'mb1', roots: [] }))
        await waitFor(() => received.some((m) => m.type === 'memoryBreakdownResult'))
        const result = received.find(
          (m): m is Extract<DaemonMessage, { type: 'memoryBreakdownResult' }> =>
            m.type === 'memoryBreakdownResult',
        )
        expect(result?.requestId).toBe('mb1')
        expect(result?.supported).toBe(true)
        const agent = result?.agents.find((a) => a.sessionId === 'sb1')
        expect(agent?.bytes).toBeGreaterThan(0)
        expect(agent?.processCount).toBeGreaterThan(0)
        expect(result?.otherBytes).toBeGreaterThan(0)
      } finally {
        await daemon.close()
        await new Promise<void>((r) => wss.close(() => r()))
      }
    },
  )
})

describe('Codex identity receipt recovery', () => {
  it.skipIf(process.platform === 'win32')(
    'replays after authentication and removes only the server-acknowledged binding',
    async () => {
      const machineId = asMachineId('receipt-machine')
      const settingsDir = trackTmp('podium-hooks-')
      const receiptDir = join(settingsDir, 'codex-identity-receipts')
      const receiptPath = join(receiptDir, 'pane-a.json')
      await mkdir(receiptDir, { recursive: true })
      await writeFile(receiptPath, JSON.stringify({ session_id: 'thread-a' }))

      const wss = new WebSocketServer({ port: 0 })
      await new Promise<void>((resolve) => wss.once('listening', resolve))
      const received: ReceivedFrame[] = []
      let serverSocket!: WS
      const connected = new Promise<void>((resolve) => {
        wss.once('connection', (ws) => {
          serverSocket = ws
          handshakeAndCollect(ws, received, {
            'pane-a': {
              owner: A_MEMBER,
              machineId,
              closed: false,
              delegation: {
                actor: asAgentIdentityId('receipt-agent'),
                onBehalfOf: A_MEMBER,
                grantedScope: { kind: 'none' },
                parentBindingId: null,
                revision: 1,
              },
            },
          })
          resolve()
        })
      })
      const daemon = await startDaemon({
        serverUrl: `ws://localhost:${(wss.address() as { port: number }).port}`,
        machineToken: 'test',
        machineId,
        backend: 'none',
        durable: directPtyDurableForTests(),
        discovery: { background: false, cachePath: ':memory:' },
        metrics: { background: false },
        hooks: { port: 0, settingsDir },
        agentRelay: { port: 0 },
        launch: (_kind, opts) =>
          shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
      })
      await connected
      const waitFor = async (predicate: () => boolean): Promise<void> => {
        const deadline = Date.now() + 5_000
        while (!predicate()) {
          if (Date.now() > deadline) throw new Error('waitFor timed out')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      try {
        await waitFor(() =>
          received.some(
            (msg) =>
              msg.type === 'sessionResumeRef' &&
              msg.sessionId === 'pane-a' &&
              msg.resume.value === 'thread-a' &&
              msg.ackRequested === true,
          ),
        )
        expect(existsSync(receiptPath)).toBe(false)
        const bindingPath = join(
          settingsDir,
          'session-bindings',
          'bindings',
          `${Buffer.from('pane-a').toString('base64url')}.json`,
        )
        expect(await readFile(bindingPath, 'utf8')).toContain('pendingServerAck')

        const replay = received.find(
          (msg): msg is Extract<DaemonMessage, { type: 'sessionResumeRef' }> =>
            msg.type === 'sessionResumeRef' && msg.sessionId === 'pane-a',
        )
        expect(replay?.receipt).toMatchObject({ ownerId: A_MEMBER, machineId })
        serverSocket.send(
          encode({
            type: 'sessionResumeRefAck',
            sessionId: asSessionId('pane-a'),
            resume: { kind: 'codex-thread', value: 'thread-a' },
            ownerId: A_MEMBER,
            receipt: replay?.receipt,
          }),
        )
        await waitFor(() => !readFileSync(bindingPath, 'utf8').includes('pendingServerAck'))
      } finally {
        await daemon.close()
        await new Promise<void>((resolve) => wss.close(() => resolve()))
      }
    },
  )
})

describe('agent state instrumentation', () => {
  let wss: WebSocketServer
  let serverSocket: WS
  let received: ReceivedFrame[]
  let daemon: DaemonHandle
  let settingsDir: string

  beforeEach(async () => {
    received = []
    settingsDir = trackTmp('podium-hooks-')
    wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const port = (wss.address() as { port: number }).port
    const connected = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        serverSocket = ws
        handshakeAndCollect(ws, received)
        r()
      })
    })
    daemon = await startDaemon({
      serverUrl: `ws://localhost:${port}`,
      machineToken: 'test',
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:' },
      metrics: { background: false },
      hooks: { port: 0, settingsDir },
      agentRelay: { port: 0 },
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    })
    await connected
  })

  afterEach(async () => {
    await daemon.close()
    await new Promise<void>((r) => wss.close(() => r()))
  })

  const send = (msg: unknown): void => sendWatched(serverSocket, msg)
  async function waitFor(fn: () => boolean, timeout = 5000): Promise<void> {
    const start = Date.now()
    while (!fn()) {
      if (Date.now() - start > timeout) throw new Error('waitFor timed out')
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const states = () =>
    received.filter(
      (m): m is Extract<ReceivedFrame, { type: 'sessionAgentState' }> =>
        m.type === 'sessionAgentState',
    )

  it('writes the hook settings file and appends --settings for claude-code spawns', async () => {
    send({ type: 'spawn', sessionId: 'sA', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sA'))
    const settingsPath = join(sessionRuntimeDir(settingsDir, 'sA'), 'sA.json')
    const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      hooks: Record<string, { hooks: { type: string; url: string }[] }[]>
    }
    const url = settings.hooks.Stop?.[0]?.hooks[0]?.url ?? ''
    expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${daemon.hookPort}/hooks/sA$`))
  })

  it('seedCliTheme rides the spawn into the settings file: absent/true seed theme:auto, false leaves the user theme alone', async () => {
    const themeOf = async (sessionId: SessionId): Promise<string | undefined> => {
      const raw = await readFile(
        join(sessionRuntimeDir(settingsDir, sessionId), `${sessionId}.json`),
        'utf8',
      )
      return (JSON.parse(raw) as { theme?: string }).theme
    }
    send({ type: 'spawn', sessionId: 'sT1', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sT1'))
    expect(await themeOf(asSessionId('sT1'))).toBe('auto') // absent = the default (on)
    send({
      type: 'spawn',
      sessionId: 'sT2',
      agentKind: 'claude-code',
      cwd: '/tmp',
      geometry: G,
      seedCliTheme: false,
    })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sT2'))
    expect(await themeOf(asSessionId('sT2'))).toBeUndefined() // opt-out: no theme key at all
    send({
      type: 'spawn',
      sessionId: 'sT3',
      agentKind: 'claude-code',
      cwd: '/tmp',
      geometry: G,
      seedCliTheme: true,
    })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sT3'))
    expect(await themeOf(asSessionId('sT3'))).toBe('auto')
  })

  it('does not instrument shell sessions', async () => {
    send({ type: 'spawn', sessionId: 'sh1', agentKind: 'shell', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sh1'))
    await expect(
      readFile(join(sessionRuntimeDir(settingsDir, 'sh1'), 'sh1.json'), 'utf8'),
    ).rejects.toThrow()
  })

  it('hook POSTs flow through translate+reduce and out as sessionAgentState reports', async () => {
    send({ type: 'spawn', sessionId: 'sB', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sB'))
    const post = (payload: unknown) =>
      fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/sB`, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
    await post({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
    await waitFor(() => states().some((s) => s.sessionId === 'sB' && s.state.phase === 'working'))
    await post({ hook_event_name: 'StopFailure', error_type: 'rate_limit' })
    await waitFor(() => states().some((s) => s.state.phase === 'errored'))
    const errored = states().find((s) => s.state.phase === 'errored')
    expect(errored?.state.error).toEqual({ class: 'rate_limit', retryable: true })
    // True no-ops are deduped by reducer reference identity: working → working
    // emits nothing. (Re-entries like a repeated StopFailure DO re-broadcast,
    // because they stamp a new `since` — that's intended.)
    await post({ hook_event_name: 'PostToolUse', tool_name: 'Bash' }) // errored → working
    await waitFor(() => states().at(-1)?.state.phase === 'working')
    const count = states().length
    await post({ hook_event_name: 'PostToolUse', tool_name: 'Bash' }) // working → working: no-op
    await new Promise((r) => setTimeout(r, 50))
    expect(states().length).toBe(count)
  })

  it('native Grok hook POSTs drive normalized live state', async () => {
    send({
      type: 'spawn',
      sessionId: 'gHook',
      agentKind: 'grok',
      cwd: '/tmp',
      geometry: G,
      requestedDriverId: 'generic-pty',
    })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'gHook'))
    const post = (payload: unknown) =>
      fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/gHook`, {
        method: 'POST',
        body: JSON.stringify(payload),
      })

    await post({ hookEventName: 'UserPromptSubmit', prompt: 'go' })
    await waitFor(() =>
      states().some((state) => state.sessionId === 'gHook' && state.state.phase === 'working'),
    )
    await post({
      hookEventName: 'PreToolUse',
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Choose a model?' }] },
    })
    await waitFor(() =>
      states().some((state) => state.sessionId === 'gHook' && state.state.phase === 'needs_user'),
    )
    const waiting = states()
      .filter((state) => state.sessionId === 'gHook')
      .at(-1)
    expect(waiting?.state.need).toEqual({ kind: 'question', summary: 'Choose a model?' })
  })
  it('boot: a spawned claude-code session reports idle once frames flow, with no hook POST', async () => {
    send({ type: 'spawn', sessionId: 'sBoot', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => states().some((m) => m.sessionId === 'sBoot' && m.state.phase === 'idle'))
    const idle = states().find((m) => m.sessionId === 'sBoot')
    expect(idle?.state.idle).toBeUndefined() // bare boot idle — no verdict invented
  })

  it('boot events never override state already set by a real hook', async () => {
    send({ type: 'spawn', sessionId: 'sFast', agentKind: 'claude-code', cwd: '/tmp', geometry: G })
    await waitFor(() => received.some((m) => m.type === 'bind' && m.sessionId === 'sFast'))
    // A real hook lands before the boot probe applies (fast typist / quick harness)
    await fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/sFast`, {
      method: 'POST',
      body: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'go' }),
    })
    await waitFor(() =>
      states().some((m) => m.sessionId === 'sFast' && m.state.phase === 'working'),
    )
    await new Promise((r) => setTimeout(r, 150)) // give the boot path time to (not) fire
    const last = states()
      .filter((m) => m.sessionId === 'sFast')
      .at(-1)
    expect(last?.state.phase).toBe('working')
  })

  it('hook POSTs for unknown sessions are ignored', async () => {
    const res = await fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/nope`, {
      method: 'POST',
      body: JSON.stringify({ hook_event_name: 'Stop' }),
    })
    expect(res.status).toBe(200)
    await new Promise((r) => setTimeout(r, 50))
    expect(states().filter((s) => s.sessionId === 'nope')).toEqual([])
  })
})

describe('createLimiter (reattach spawn gate)', () => {
  it('never runs more than `max` tasks at once and still completes them all', async () => {
    const limit = createLimiter(3)
    let active = 0
    let peak = 0
    const done: number[] = []
    const task = (i: number) =>
      limit(async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 5))
        active--
        done.push(i)
      })
    await Promise.all(Array.from({ length: 12 }, (_, i) => task(i)))
    expect(peak).toBeLessThanOrEqual(3)
    expect(done.length).toBe(12)
    expect(active).toBe(0)
  })

  it('propagates a thunk rejection without wedging the queue', async () => {
    const limit = createLimiter(2)
    await expect(limit(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    // A failure must release its slot so later work still runs.
    await expect(limit(() => Promise.resolve('ok'))).resolves.toBe('ok')
  })
})

describe('createReattachGates (POD-612 typable-first split)', () => {
  it('holds tail seeds until the whole reattach burst is wired, then paces them', async () => {
    const gates = createReattachGates({ reattachMax: 2, tailSeedMax: 1 })
    const log: string[] = []
    // A burst of 5 reattaches; each schedules its tail seed mid-wire, exactly like
    // handleReattach → initSessionObservers → tailFile does.
    const wireReleases: Array<() => void> = []
    const wires = Array.from({ length: 5 }, (_, i) =>
      gates.reattachGate(async () => {
        void gates.tailSeedGate(async () => {
          log.push(`seed-${i}`)
        })
        await new Promise<void>((r) => wireReleases.push(r))
        log.push(`wire-${i}`)
      }),
    )
    // Release wires one by one; no seed may run before the LAST wire completes —
    // the settle barrier counts queued reattaches, not just running ones.
    while (wireReleases.length < 2) await new Promise((r) => setTimeout(r, 1))
    for (let released = 0; released < 5; released++) {
      expect(log.filter((e) => e.startsWith('seed-'))).toEqual([])
      wireReleases.shift()?.()
      await new Promise((r) => setTimeout(r, 5))
    }
    await Promise.all(wires)
    await new Promise((r) => setTimeout(r, 10))
    expect(log.slice(0, 5)).toEqual(['wire-0', 'wire-1', 'wire-2', 'wire-3', 'wire-4'])
    expect(log.slice(5).sort()).toEqual(['seed-0', 'seed-1', 'seed-2', 'seed-3', 'seed-4'])
  })

  it('runs a seed immediately when no reattach is pending (steady state)', async () => {
    const gates = createReattachGates()
    let ran = false
    await gates.tailSeedGate(async () => {
      ran = true
    })
    expect(ran).toBe(true)
  })

  it('keeps at most tailSeedMax seeds in flight', async () => {
    const gates = createReattachGates({ tailSeedMax: 2 })
    let active = 0
    let peak = 0
    await Promise.all(
      Array.from({ length: 8 }, () =>
        gates.tailSeedGate(async () => {
          active++
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 5))
          active--
        }),
      ),
    )
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('queues 100 held-bridge reseeds without loss and promotes focused work ahead of background', async () => {
    const gates = createReattachGates({ tailSeedMax: 2 })
    let active = 0
    let peak = 0
    const completed: string[] = []
    const reseed = (id: string, priority: number) =>
      gates.tailSeedGate(async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 1))
        completed.push(id)
        active--
      }, priority)

    const background = Array.from({ length: 100 }, (_, i) => reseed('background-' + i, 3))
    const focused = reseed('focused', 0)
    await Promise.all([...background, focused])

    expect(peak).toBeLessThanOrEqual(2)
    expect(completed).toHaveLength(101)
    expect(new Set(completed).size).toBe(101)
    expect(completed.indexOf('focused')).toBeLessThanOrEqual(2)
  })

  it('yields timers while pacing a 110-session startup seed storm', async () => {
    const gates = createReattachGates({ tailSeedMax: 2 })
    let timerTicks = 0
    const timer = setInterval(() => timerTicks++, 5)
    const seeds = Array.from({ length: 110 }, () =>
      gates.tailSeedGate(async () => {
        const until = performance.now() + 2
        while (performance.now() < until) {
          // Model the synchronous JSONL classification after an async rollout read.
        }
      }),
    )
    await Promise.all(seeds)
    clearInterval(timer)
    expect(timerTicks).toBeGreaterThan(0)
  })

  it('paces bootEvents classification on reattach through the startup seed gate', async () => {
    const home = trackTmp('podium-home-')
    const cwd = '/tmp'
    const resumeValue = 'conv-seedgate-boot'
    const projDir = join(home, '.claude', 'projects', claudeProjectSlug(cwd))
    await mkdir(projDir, { recursive: true })
    await writeFile(
      join(projDir, `${resumeValue}.jsonl`),
      `${JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-06-14T00:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      })}\n`,
    )
    const prevHome = process.env.HOME
    process.env.HOME = home // claudeBootEvents locates via $HOME (no homeDir opt)
    // The seeded state reaches the session's driver (POD-7682), which hands it to the owner.
    const seeded: string[] = []
    try {
      const releaseSeeds: Array<() => void> = []
      const observers = createSessionObservers({
        send: () => {},
        onState: (state) => seeded.push(state.sessionId),
        homeDir: home,
        onTranscriptDirty: () => {},
        cwdTracker: { onHookCwd: async () => {} },
        tailSeedGate: (fn) =>
          new Promise<void>((resolve) => {
            releaseSeeds.push(() => void fn().then(resolve))
          }),
      })
      const msg: ReattachControl = {
        type: 'reattach',
        sessionId: asSessionId('seedgate-1'),
        durableLabel: 'podium-seedgate-1',
        agentKind: 'claude-code',
        cwd,
        lastKnownGeometry: G,
        resume: { kind: 'claude-session', value: resumeValue },
      }
      observers.initSessionObservers(
        msg,
        // Session handle is unused on the reattach path (seedOnFrame: false).
        { onFrame: () => () => {} } as never,
        agentStateProviderFor('claude-code'),
        { seedOnFrame: false },
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(seeded).not.toContain('seedgate-1')
      for (const release of releaseSeeds) release()
      const startedAt = Date.now()
      while (!seeded.includes('seedgate-1')) {
        if (Date.now() - startedAt > 5000) throw new Error('agent state seed timed out')
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(seeded).toContain('seedgate-1')
      observers.clearSession(asSessionId('seedgate-1'))
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })
})

describe('controlFrameByteLength', () => {
  it('measures a Buffer frame', () => {
    expect(controlFrameByteLength(Buffer.from('hello'))).toBe(5)
  })

  it('sums a fragmented (Buffer[]) frame', () => {
    expect(controlFrameByteLength([Buffer.from('ab'), Buffer.from('cde')])).toBe(5)
  })

  it('measures an ArrayBuffer frame', () => {
    expect(controlFrameByteLength(new ArrayBuffer(7))).toBe(7)
  })
})

describe('normalizeAgentKind', () => {
  it('maps each resume.kind to its true harness', () => {
    expect(normalizeAgentKind('shell', 'opencode-session')).toBe('opencode')
    expect(normalizeAgentKind('shell', 'grok-session')).toBe('grok')
    expect(normalizeAgentKind('shell', 'codex-thread')).toBe('codex')
    expect(normalizeAgentKind('shell', 'cursor-chat')).toBe('cursor')
    // Registry-backed (#249): claude-session maps too — a mis-stamped
    // agentKind can no longer hide a claude conversation from reads.
    expect(normalizeAgentKind('shell', 'claude-session')).toBe('claude-code')
  })

  it('falls back to agentKind when the resume kind is absent or unknown', () => {
    expect(normalizeAgentKind('claude-code')).toBe('claude-code')
    expect(normalizeAgentKind('claude-code', 'claude-session')).toBe('claude-code')
    expect(normalizeAgentKind('codex', 'something-else')).toBe('codex')
  })
})

// ---------------------------------------------------------------------------
// Task D: unified cursor-based transcript reads + live deltas. A throwaway
// server + daemon with an isolated discovery.homeDir so the read source resolves
// seeded fixtures (no real ~/.claude / ~/.local opencode store).
// ---------------------------------------------------------------------------
describe('daemon transcript read + delta (cursor protocol)', () => {
  type TestServer = {
    wss: WebSocketServer
    received: ReceivedFrame[]
    send: (msg: unknown) => void
    ready: Promise<void>
  }
  const servers: TestServer[] = []
  const daemons: DaemonHandle[] = []

  const startServer = async (): Promise<TestServer> => {
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    const received: ReceivedFrame[] = []
    let socket!: WS
    const ready = new Promise<void>((r) => {
      wss.once('connection', (ws) => {
        socket = ws
        // The daemon authenticates first (hello → helloOk) before any control frames;
        // reply to the handshake, then collect every subsequent DaemonMessage.
        handshakeAndCollect(ws, received)
        r()
      })
    })
    const srv: TestServer = {
      wss,
      received,
      ready,
      send: (msg) => socket.send(encode(msg as never)),
    }
    servers.push(srv)
    return srv
  }

  const startTestDaemon = async (server: TestServer, homeDir: string): Promise<DaemonHandle> => {
    const d = await startDaemon({
      serverUrl: `ws://localhost:${(server.wss.address() as { port: number }).port}`,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: trackTmp('podium-hooks-') },
      agentRelay: { port: 0 },
      backend: 'none',
      durable: directPtyDurableForTests(),
      discovery: { background: false, cachePath: ':memory:', homeDir },
      launch: (_kind, opts) =>
        shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
    })
    daemons.push(d)
    return d
  }

  const waitFor = async (fn: () => boolean, timeout = 5000): Promise<void> => {
    const startedAt = Date.now()
    while (!fn()) {
      if (Date.now() - startedAt > timeout) throw new Error('waitFor timed out')
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  // Seed a claude cwd-bucket transcript under `home` and return its resume value.
  const seedClaudeTranscript = async (
    home: string,
    cwd: string,
    resumeValue: string,
    texts: string[],
  ): Promise<void> => {
    const projDir = join(home, '.claude', 'projects', claudeProjectSlug(cwd))
    await mkdir(projDir, { recursive: true })
    const lines = texts.map((text, i) =>
      JSON.stringify({
        type: 'user',
        uuid: `u${i}`,
        timestamp: `2026-06-14T00:00:0${i}.000Z`,
        message: { role: 'user', content: text },
      }),
    )
    await writeFile(join(projDir, `${resumeValue}.jsonl`), `${lines.join('\n')}\n`)
  }

  afterEach(async () => {
    for (const d of daemons.splice(0)) await d.close()
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.wss.close(() => r()))
  })

  it('serves a claude transcriptRead: newest window (no anchor), cursor-stamped, then pages older', async () => {
    const home = trackTmp('podium-trx-home-')
    const cwd = '/work/repo'
    const resumeValue = 'conv-read-1'
    await seedClaudeTranscript(home, cwd, resumeValue, ['m0', 'm1', 'm2', 'm3', 'm4'])

    const srv = await startServer()
    await startTestDaemon(srv, home)
    await srv.ready

    const results = () =>
      srv.received.filter(
        (m): m is Extract<DaemonMessage, { type: 'transcriptReadResult' }> =>
          m.type === 'transcriptReadResult',
      )

    // No anchor + before → newest window of 3.
    srv.send({
      type: 'transcriptRead',
      requestId: 'r-newest',
      sessionId: 's-read',
      agentKind: 'claude-code',
      cwd,
      resume: { kind: 'claude-session', value: resumeValue },
      direction: 'before',
      limit: 3,
    })
    await waitFor(() => results().some((m) => m.requestId === 'r-newest'))
    const newest = results().find((m) => m.requestId === 'r-newest')
    expect(newest?.items.map((i) => i.text)).toEqual(['m2', 'm3', 'm4'])
    expect(newest?.hasMore).toBe(true)
    // Every served item carries a cursor (interoperates with live deltas).
    expect(newest?.items.every((i) => typeof i.cursor === 'string' && i.cursor.length > 0)).toBe(
      true,
    )
    expect(newest?.head).toBe(newest?.items[0]?.cursor)
    expect(newest?.tail).toBe(newest?.items.at(-1)?.cursor)

    // Page older: anchor on the head of the newest window, before → m0,m1 (head reached).
    srv.send({
      type: 'transcriptRead',
      requestId: 'r-older',
      sessionId: 's-read',
      agentKind: 'claude-code',
      cwd,
      resume: { kind: 'claude-session', value: resumeValue },
      anchor: newest?.head,
      direction: 'before',
      limit: 3,
    })
    await waitFor(() => results().some((m) => m.requestId === 'r-older'))
    const older = results().find((m) => m.requestId === 'r-older')
    expect(older?.items.map((i) => i.text)).toEqual(['m0', 'm1'])
    expect(older?.hasMore).toBe(false)
  })

  it('serves and pages an opencode transcriptRead from the SQLite store', async () => {
    const home = trackTmp('podium-trx-oc-home-')
    const sid = 'oc-ses-read'
    seedOpencodeDb(home, asSessionId(sid), ['o0', 'o1', 'o2'])

    const srv = await startServer()
    await startTestDaemon(srv, home)
    await srv.ready

    srv.send({
      type: 'transcriptRead',
      requestId: 'r-oc',
      sessionId: 's-oc',
      agentKind: 'opencode',
      cwd: '/repo/oc',
      resume: { kind: 'opencode-session', value: sid },
      direction: 'before',
      limit: 2,
    })
    await waitFor(() =>
      srv.received.some((m) => m.type === 'transcriptReadResult' && m.requestId === 'r-oc'),
    )
    const res = srv.received.find(
      (m): m is Extract<DaemonMessage, { type: 'transcriptReadResult' }> =>
        m.type === 'transcriptReadResult' && m.requestId === 'r-oc',
    )
    expect(res?.items.map((i) => i.text)).toEqual(['o1', 'o2'])
    expect(res?.hasMore).toBe(true)
    expect(res?.items.every((i) => i.cursor?.startsWith('') ?? false)).toBe(true)

    srv.send({
      type: 'transcriptRead',
      requestId: 'r-oc-older',
      sessionId: 's-oc',
      agentKind: 'opencode',
      cwd: '/repo/oc',
      resume: { kind: 'opencode-session', value: sid },
      anchor: res?.head,
      direction: 'before',
      limit: 2,
    })
    await waitFor(() =>
      srv.received.some((m) => m.type === 'transcriptReadResult' && m.requestId === 'r-oc-older'),
    )
    const older = srv.received.find(
      (m): m is Extract<DaemonMessage, { type: 'transcriptReadResult' }> =>
        m.type === 'transcriptReadResult' && m.requestId === 'r-oc-older',
    )
    expect(older?.items.map((i) => i.text)).toEqual(['o0'])
    expect(older?.hasMore).toBe(false)
  })

  it('a live claude file tail emits transcriptDelta (with a tail cursor), not transcriptAppend', async () => {
    const home = trackTmp('podium-trx-tail-home-')
    const cwd = home // real cwd so the spawn stays alive while the tail polls
    const resumeValue = 'conv-tail-1'
    await seedClaudeTranscript(home, cwd, resumeValue, ['hello tail'])

    const srv = await startServer()
    await startTestDaemon(srv, home)
    await srv.ready

    const deltas = () =>
      srv.received.filter(
        (m): m is Extract<DaemonMessage, { type: 'transcriptDelta' }> =>
          m.type === 'transcriptDelta' && m.sessionId === 's-tail',
      )

    srv.send({
      type: 'spawn',
      sessionId: 's-tail',
      agentKind: 'claude-code',
      cwd,
      resume: { kind: 'claude-session', value: resumeValue },
      geometry: G,
    })
    await waitFor(() => deltas().some((m) => m.items.length > 0))
    const d = deltas().find((m) => m.items.length > 0)
    expect(d?.items.some((i) => i.text.includes('hello tail'))).toBe(true)
    // The first emission is a reset seed, and it carries the tail cursor.
    expect(deltas().some((m) => m.reset === true)).toBe(true)
    expect(d?.tail).toBe(d?.items.at(-1)?.cursor)
    // No retired transcriptAppend is ever emitted.
    expect(srv.received.some((m) => (m as { type: string }).type === 'transcriptAppend')).toBe(
      false,
    )
  })

  it('re-seeds the transcript on an already-held-bridge reattach (transcriptDelta reset)', async () => {
    // A reattach for a session whose bridge the daemon already holds (server
    // restarted, daemon survived). The early branch must re-seed chat from disk so
    // the freshly-restarted server's empty buffer repopulates.
    const home = trackTmp('podium-trx-reseed-home-')
    // A REAL cwd so the spawned bridge actually starts and stays held in memory.
    const cwd = home
    const resumeValue = 'conv-reseed-1'
    const sessionId = 's-reseed'

    const srv = await startServer()
    await startTestDaemon(srv, home)
    await srv.ready

    // Spawn WITHOUT a resume so the live claude tail does a one-shot bucket scan
    // (empty now) and starts NO polling tail — the only path that can re-seed the
    // file we add next is the already-held-bridge reattach branch under test.
    srv.send({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd, geometry: G })
    await waitFor(() => srv.received.some((m) => m.type === 'bind' && m.sessionId === sessionId))

    // Now the transcript exists on disk; a reattach must re-seed it.
    await seedClaudeTranscript(home, cwd, resumeValue, ['re-seeded line a', 're-seeded line b'])

    srv.send({
      type: 'reattach',
      sessionId,
      durableLabel: `podium-${sessionId}`,
      agentKind: 'claude-code',
      cwd,
      lastKnownGeometry: G,
      resume: { kind: 'claude-session', value: resumeValue },
    })

    const resetDeltas = () =>
      srv.received.filter(
        (m): m is Extract<DaemonMessage, { type: 'transcriptDelta' }> =>
          m.type === 'transcriptDelta' &&
          m.sessionId === sessionId &&
          m.reset === true &&
          m.items.some((i) => i.text.includes('re-seeded line')),
      )
    await waitFor(() => resetDeltas().length > 0)
    const seed = resetDeltas().at(-1)
    expect(seed?.items.map((i) => i.text)).toEqual(['re-seeded line a', 're-seeded line b'])
    expect(seed?.tail).toBe(seed?.items.at(-1)?.cursor)
  })

  it('does NOT tail a sibling bucket file for a claude spawn with no resume (waits for the hook)', async () => {
    const home = trackTmp('podium-trx-noresume-home-')
    const cwd = home // real cwd so the spawn stays alive
    // A DIFFERENT conversation exists in the same cwd bucket. A no-resume spawn must
    // NOT pick it up — guessing the newest sibling file merged unrelated conversations
    // (the regression). The tail must wait for the hook's authoritative transcript_path.
    await seedClaudeTranscript(home, cwd, 'sibling-conv', ['a DIFFERENT conversation'])

    const srv = await startServer()
    await startTestDaemon(srv, home)
    await srv.ready

    const deltas = () =>
      srv.received.filter(
        (m): m is Extract<DaemonMessage, { type: 'transcriptDelta' }> =>
          m.type === 'transcriptDelta' && m.sessionId === 's-noresume',
      )

    srv.send({
      type: 'spawn',
      sessionId: 's-noresume',
      agentKind: 'claude-code',
      cwd,
      geometry: G,
    })
    // Wait well past the tail poll interval so a (wrong) sibling tail would have fired.
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(
      deltas()
        .flatMap((m) => m.items)
        .some((i) => i.text.includes('a DIFFERENT conversation')),
    ).toBe(false)
  })
})

/** Seed a temp opencode store under `home` with one session + N text parts. */
function seedOpencodeDb(home: string, sessionId: SessionId, texts: string[]): void {
  const root = join(home, '.local', 'share', 'opencode')
  mkdirSync(root, { recursive: true })
  const db = openDatabase(join(root, 'opencode.db'))
  db.exec(
    `CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'proj',
      parent_id TEXT, slug TEXT NOT NULL DEFAULT 'slug', directory TEXT NOT NULL,
      title TEXT NOT NULL, version TEXT NOT NULL DEFAULT '1', share_url TEXT,
      summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER,
      summary_diffs TEXT, revert TEXT, permission TEXT, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, time_compacting INTEGER, time_archived INTEGER,
      workspace_id TEXT, path TEXT, agent TEXT, model TEXT, cost REAL NOT NULL DEFAULT 0,
      tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0, metadata TEXT)`,
  )
  db.exec(
    `CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`,
  )
  db.exec(
    `CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`,
  )
  db.prepare(
    `INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionId, '/repo/oc', 't', 1, 2)
  const insMsg = db.prepare(
    `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`,
  )
  const insPart = db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  texts.forEach((text, i) => {
    const t = 100 + i
    insMsg.run(`msg-${i}`, sessionId, t, t, JSON.stringify({ role: 'user' }))
    insPart.run(`prt-${i}`, `msg-${i}`, sessionId, t, t, JSON.stringify({ type: 'text', text }))
  })
  db.close()
}
