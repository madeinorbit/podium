import type { BlobStore } from '@podium/blob-store'
import type { CommandPrincipal } from '../../command-principal'
import { attachTestClient } from '../../test-support/client-transport'
import { relayFeed } from '../../test-support/relay-feed'
import { requestPartsOf, selfHostedRolloutOf } from '../../test-support/request-parts'
import { followerCaughtUp } from '../../test-support/session-name'
import { clientSessionViews } from '../../test-support/session-views'
/**
 * SessionService ORACLE support (POD-392, the decomposition oracle for
 * POD-393/POD-394/POD-395; originally established by POD-379).
 *
 * The oracle suite pins TODAY's observable behaviour of every session write, so
 * the 3.2 migration onto command contracts (POD-380 presence class, POD-381
 * command plane, POD-642 handoff, POD-382 the cutover that deletes the
 * hand-written router mutations) can be proven behaviour-preserving instead of
 * merely compiling.
 *
 * ## The two tags, and why the split exists
 *
 * A green oracle must never be used as evidence that a DELIBERATE replacement is
 * a regression (docs/multi-user-readiness.md §3.1/§3.3). So every
 * characterization declares which kind of statement it is:
 *
 *  - {@link MUST_NOT_CHANGE} — behaviour the migration must preserve verbatim.
 *    A red test here is a regression.
 *  - {@link willChange} — behaviour a NAMED later issue deliberately replaces. A
 *    red test here means "read the superseding issue, then update this
 *    characterization" — never "restore the old behaviour".
 *  - {@link provisional} — current-head behaviour touching an OPEN readiness
 *    decision or a required multi-user property that has not reached this
 *    service yet. It is evidence, not a preservation demand.
 *
 * The tag is part of the test NAME so it shows up in the failure line, and
 * oracle-tags.test.ts enforces that every oracle test carries one.
 *
 * ## What the assertions are allowed to look at
 *
 * Only wire messages, persisted rows, control messages and returned values —
 * never UI copy, and never a bare substring of a longer string (POD-743: a
 * substring assertion that happens to match unrelated prose passes
 * unconditionally). Error messages are pinned with EXACT equality, because
 * docs/multi-user-readiness.md §3.1.4 M5 and §3.1.5 both need the literal shape
 * as a later comparison baseline.
 */

import {
  type AgentProbeError,
  BUILTIN_HARNESS_KINDS,
  DEFAULT_HARNESS_AGENT,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { CAP_SESSION_ACCESS, CLIENT_WIRE_VERSION, type ServerMessage } from '@podium/protocol'
import { CAP_MACHINE_COMMANDS_V1, type ControlMessage } from '@podium/protocol/daemon'

import { IN_PROCESS_DAEMON_LINK } from '../../gateway/daemon-link-kind'
import { SessionRegistry } from '../../live/relay'
import { appRouter } from '../../router'
import type { SessionStore, StoreWakeUpOptions } from '../../store'
import { OPERATOR } from '../../test-support/capabilities'
import { reportInventoryToServer } from '../../test-support/daemon-inventory'
import { holdInProcessLink } from '../../test-support/host-daemon'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { openTestStore } from '../../test-support/open-test-store'
import {
  followIssueStart,
  followingStarts,
  followStart,
  receivedAccessFrame,
  runningSessionRuns,
} from '../../test-support/session-run'
import type { PortableStateFence } from '../server-transfer/portable-fence'
import type { ChannelTargets } from '../updates/channel-targets'

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

/** This behaviour must survive the POD-312 migration byte-for-byte. */
export const MUST_NOT_CHANGE = 'must-not-change'

/** Issues that deliberately supersede a characterized behaviour. */
export const SUPERSEDING_ISSUES = [
  // Real user identity + per-user principal (one shared password today).
  'POD-1075',
  // Authorization over human-vs-human (agent-capability only today).
  'POD-1073',
  // Machines as owned compute: see / use / manage (ambient placement today).
  'POD-1079',
  // POD-1076 HAS LANDED and is deliberately NOT listed any more. It superseded one
  // characterization — session `readAt` as a single instance-wide value — by
  // re-keying the marker onto `(userId, sessionId)`. `oracle-session-state.test.ts` now
  // pins the RESIDUAL as must-not-change: the storage is per user, and the still-
  // unscoped feed serves one viewer to every DEVICE of that person (POD-1077 scopes
  // the feed; the row already has an owner, so nothing about it changes then).
  //
  // POD-642 HAS LANDED and is deliberately NOT listed any more. It superseded one
  // characterization — concurrent duplicate handoff dispatch running two complete
  // orchestrations — and `oracle-handoff.test.ts` now pins the single-flighted
  // behaviour as must-not-change instead. Keeping a superseding issue in this list
  // after its supersession would leave the ratchet asserting that a pending change
  // is still pending, which is how a stale will-change tag survives forever.
] as const

export type SupersedingIssue = (typeof SUPERSEDING_ISSUES)[number]

/**
 * Tag a characterization of behaviour a later issue REPLACES. `issue` must be
 * one of {@link SUPERSEDING_ISSUES}; `why` names the replacement in one clause.
 */
export function willChange(issue: SupersedingIssue, why: string): string {
  return `will-change ${issue} (${why})`
}

/** Open decisions and documented current-head gaps the split must not freeze. */
export const PROVISIONAL_REFERENCES = [
  'readiness-3.1.1',
  'readiness-3.1.2',
  'readiness-3.1.3-A4',
  'readiness-3.3',
  'readiness-4',
  'POD-393',
  'POD-1070',
  // The handoff surface's wording for "this daemon has attached but has not
  // reported an inventory yet". POD-2631 introduced the state and gave the
  // machines service its own phrasing for it; the two surfaces have not been
  // reconciled, so the handoff pin is evidence rather than a demand.
  'POD-2631',
] as const

export type ProvisionalReference = (typeof PROVISIONAL_REFERENCES)[number]

/**
 * Mark an observation as evidence only. The named reference is the authority
 * that may deliberately replace it during the split.
 */
export function provisional(reference: ProvisionalReference, why: string): string {
  return `provisional ${reference} (${why})`
}

// ---------------------------------------------------------------------------
// One-machine oracle fixture
// ---------------------------------------------------------------------------

export interface Oracle {
  reg: SessionRegistry
  store: SessionStore
  machineId: MachineId
  /** Every ServerMessage broadcast to the (single) attached client. */
  client: ServerMessage[]
  /** Every ControlMessage the server sent to the attached daemon. */
  daemon: ControlMessage[]
  /** The authenticated principal captured by the tRPC caller. */
  principal: CommandPrincipal
  /**
   * tRPC caller with the OPERATOR capability — the human seam. Its `sessions.create` and
   * `sessions.resume` follow their start to its end (`followingStarts`, POD-8365).
   */
  call: ReturnType<typeof appRouter.createCaller>
  /** The same caller as a client app sends: a start answers at once with its pending record. */
  callAtOnce: ReturnType<typeof appRouter.createCaller>
  /** Session facts joined with the actual feed homes, as the client sees them. */
  meta(sessionId: SessionId): Promise<Awaited<ReturnType<typeof clientSessionViews>>[number]>
  /**
   * Invoke a write the way a RELAYED AGENT does — through the capability seam,
   * with the capability minted from the calling session's cwd. This is the ONLY
   * authorization boundary the product has today: the tRPC surface above is
   * unconditionally OPERATOR (one shared password ⇒ admin/all).
   */
  relay(req: RelayRequest): Promise<RelayReply>
  dispose(): Promise<void>
}

export type RelayReply = Extract<ControlMessage, { type: 'agentRelayResult' }>

/** An issue's starts, which answer at once with their record (POD-8365). */
const ISSUE_STARTS = new Set(['start', 'addSession', 'addShell', 'create'])

export interface RelayRequest {
  requestId: string
  /** The CALLING session — the relay context the capability is minted from. */
  sessionId: SessionId
  router: string
  proc: string
  input?: unknown
  outsideScope?: boolean
}

const registries: SessionRegistry[] = []

/** A machine row that exists but has NO daemon attached — i.e. offline. */
export interface OfflineMachine {
  id: MachineId
  name: string
  /** Harnesses the machine reported before it went away. */
  agents?: {
    kind: string
    installed: boolean | null
    probeError?: AgentProbeError
    login: { state: 'in' | 'out' }
  }[]
  /** Paired, and its daemon has never reported an inventory (POD-8005). */
  neverReported?: true
}

/**
 * Build a fixture with one paired machine, one attached client, one daemon.
 *
 * `offlineMachines` rows are written BEFORE the registry is constructed: the
 * machines service caches its records, so a row inserted afterwards reads as an
 * unknown machine rather than an offline one.
 */
export async function makeOracle(
  opts: {
    machineId?: MachineId
    offlineMachines?: OfflineMachine[]
    portableStateFence?: PortableStateFence
    /** A workspace file store supplied by focused file-flow tests. */
    files?: BlobStore
    /** Process targets supplied by an update fixture instead of a release-feed resolver. */
    channelTargets?: ChannelTargets
    /**
     * The registry's clock, when a test needs to age something rather than wait
     * for it (POD-2836). The composer-readiness window is measured from the
     * BIND, so a fixture that wants a send to behave like one into a session
     * bound minutes ago moves this rather than sleeping — the drain still polls
     * on real timers, it just asks this for the elapsed time. Absent means
     * `Date.now`, which is every other caller.
     */
    now?: () => number
    /**
     * The mail gate's bounded-wait seam, threaded to
     * {@link SessionRegistryOptions.mailAwait}. A fixture whose send rides the
     * confirming path pairs it with `now` so the delivery budget is spent on a
     * virtual clock rather than in real seconds — the budget itself is
     * production policy and is never shortened.
     */
    mailAwait?: { pollMs?: number; sleep?(ms: number): Promise<void> }
    /**
     * False: the fixture daemon has not stated its machine-command mark yet, so nothing is
     * handed to it until the test states one (`stateMachineCommandMark`).
     */
    machineCommandMark?: false
    /**
     * The daemon runs every `session.run` command it is handed (POD-7680): its process start
     * reaches the recorded frames as `spawn`. `false`: the test plays each run itself
     * (`test-support/session-run.ts`).
     */
    runSessionRuns?: false
    /**
     * False: the registry is built without the installation's services (POD-8148), as on a
     * server without its own machine: no server move, no update reconciler, no `update` or
     * `server-move` operation kind.
     */
    installation?: false
    /** Store wake-up options; tests that count a long local-refresh window disable the poll. */
    wakeUp?: StoreWakeUpOptions
  } = {},
): Promise<Oracle> {
  const machineId = opts.machineId ?? TEST_MACHINE_ID
  const store = await openTestStore(
    ':memory:',
    TEST_MACHINE_ID,
    opts.wakeUp === undefined ? undefined : { wakeUp: opts.wakeUp },
  )
  for (const machine of opts.offlineMachines ?? []) {
    await store.machines.upsertMachine({
      id: machine.id,
      name: machine.name,
      hostname: machine.id,
      tokenHash: `hash-${machine.id}`,
      // The oracle's fixture fleet belongs to the instance's one account: these
      // rows stand in for machines the operator paired (POD-1079).
      ownerUserId: firstAdminMemberId(),
      // Paired to run agents: an unassigned row reads "runs no Podium daemon"
      // rather than offline since 34aa06cf2.
      assignment: { server: false, agentExecution: true },
    })
    if (machine.neverReported) continue
    await store.machines.setMachineInventory(
      machine.id,
      JSON.stringify({
        os: 'linux',
        arch: 'x64',
        agents: machine.agents ?? [
          { kind: DEFAULT_HARNESS_AGENT, installed: true, login: { state: 'in' } },
        ],
        tools: [],
      }),
    )
  }
  // Enroll the fixture's machine explicitly, independently of server placement.
  await store.machines.upsertMachine({
    id: machineId,
    name: 'Fixture machine',
    hostname: 'fixture-machine',
    tokenHash: 'fixture-token',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    ...(opts.files ? { files: opts.files } : {}),
    ...(opts.channelTargets ? { channelTargets: opts.channelTargets } : {}),
    ...(opts.portableStateFence ? { portableStateFence: opts.portableStateFence } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.mailAwait ? { mailAwait: opts.mailAwait } : {}),
    ...(opts.installation === false ? { installation: null } : {}),
  })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  const client: ServerMessage[] = []
  /** Extra sinks the relay helper installs; the daemon send fn is single-slot. */
  const relayWaiters: ((msg: ControlMessage) => void)[] = []
  // A daemon of this build on a link that never leaves the computer, as
  // `attachHostDaemon` attaches one: the socket accept path records the link
  // before the attach, and the daemon takes a session's credential
  // (`CAP_SESSION_ACCESS`). Without both, a launch on a member's own
  // credential is refused as if the machine were offline.
  const record = (msg: ControlMessage): void => {
    const received = receivedAccessFrame(msg)
    daemon.push(received)
    for (const waiter of relayWaiters) waiter(received)
  }
  const peer = opts.runSessionRuns === false ? record : runningSessionRuns(reg, machineId, record)
  reg.daemonLinks.connected(machineId, IN_PROCESS_DAEMON_LINK, peer)
  await reg.gateway.attachDaemon(machineId, peer, [CAP_SESSION_ACCESS, CAP_MACHINE_COMMANDS_V1])
  await holdInProcessLink(reg, machineId)
  // It runs machine commands (POD-7688): it states its mark, so the server hands them over.
  if (opts.machineCommandMark !== false) stateMachineCommandMark(reg, machineId, 0)
  // The machine's inventory report (POD-8005): every harness installed and signed in, so a
  // harness-gated command exercises the behavior its oracle case names.
  await reportInventoryToServer(reg, machineId, {
    os: 'linux',
    arch: 'x64',
    homePath: '/home/u',
    agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
      kind,
      installed: true,
      login: { state: 'in' as const },
    })),
    tools: [],
  })
  const clientId = attachTestClient(reg.clientGateway, (msg) => client.push(msg))
  reg.clientGateway.routeClientFrame(clientId, {
    type: 'hello',
    // Admission refuses a hello without the HTTP sync capability (6b22a3650).
    caps: ['sync.http.v1'],
    wireVersion: CLIENT_WIRE_VERSION,
    clientId: '',
    viewport: { cols: 80, rows: 24, dpr: 1 },
  })
  // The same app's `/feed` socket: saved data reaches `client` there (POD-7769).
  relayFeed(reg).attach((msg) => client.push(msg))
  const repos = reg.services.repos

  // The oracle's own teardown is `reg.dispose()`; adoption is what makes that
  // stop the turn reaper too (POD-2772).
  const principal = await reg.live.sessions.principalFor(OPERATOR)
  const callAtOnce = appRouter.createCaller({
    ...requestPartsOf(reg),
    // The oracle stands for the self-hosted server: one process with every role (POD-8190).
    ...selfHostedRolloutOf(reg),
    repos,
    capability: OPERATOR,
    principal,
  })
  const call = followingStarts(callAtOnce, reg)
  return {
    reg,
    store,
    machineId,
    client,
    daemon,
    principal,
    call,
    callAtOnce,
    meta: async (sessionId) => {
      // A request's write is a row statement (POD-8186): the resident copy a view reads has it
      // once the follower read the change, as a client app has it from the feed.
      await followerCaughtUp(reg, sessionId)
      const found = (await clientSessionViews(reg)).find((row) => row.sessionId === sessionId)
      if (!found) throw new Error(`no session meta for ${sessionId}`)
      return found
    },
    relay: async (req) => {
      const reply = await new Promise<RelayReply>((resolve) => {
        relayWaiters.push((msg) => {
          if (msg.type === 'agentRelayResult' && msg.requestId === req.requestId) resolve(msg)
        })
        reg.gateway.routeDaemonFrame(machineId, {
          type: 'agentRelayRequest',
          requestId: req.requestId,
          sessionId: req.sessionId,
          router: req.router,
          proc: req.proc,
          input: req.input,
          ...(req.outsideScope ? { outsideScope: true } : {}),
        })
      })
      // An agent's spawn answers before its start runs (POD-8365): follow it, as `call` does.
      if (req.router === 'messages' && req.proc === 'spawnAgent' && reply.ok) {
        await followStart(reg, reply.result as { sessionId: string; effectId?: string })
      }
      // An issue's start over the relay is followed as `podium issue start` follows it.
      if (req.router === 'issues' && ISSUE_STARTS.has(req.proc) && reply.ok) {
        try {
          return { ...reply, result: await followIssueStart(reg, reply.result as object) }
        } catch (error) {
          return { ...reply, ok: false, result: undefined, error: (error as Error).message }
        }
      }
      return reply
    },
    dispose: () => reg.dispose(),
  }
}

/** Dispose every registry built by {@link makeOracle} (call from afterEach). */
/** The fixture daemon's database id, as it states its machine-command mark. */
export const ORACLE_DAEMON_DATABASE_ID = 'oracle-daemon-db'

/** The fixture daemon states its machine-command mark (POD-7688), as a real one does. */
export function stateMachineCommandMark(
  reg: SessionRegistry,
  machineId: MachineId,
  mark: number,
): void {
  reg.gateway.routeDaemonFrame(machineId, {
    type: 'machineCommandsReceived',
    databaseId: ORACLE_DAEMON_DATABASE_ID,
    epoch: 0,
    mark,
  })
}

export async function disposeOracles(): Promise<void> {
  for (const reg of registries.splice(0)) await reg.dispose()
}

// ---------------------------------------------------------------------------
// Predicate waiting (never a fixed sleep — POD-757)
// ---------------------------------------------------------------------------

/** Resolve once `predicate()` holds, polling the macrotask queue. Throws on timeout. */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

/**
 * Reproduce the short paint-and-settle sequence a terminal TUI emits after
 * binding. A fresh bind is not itself proof that Claude's composer is mounted,
 * so oracle sends that are about a later property (such as attribution) use
 * this to cross the readiness boundary without sleeping for its fallback
 * ceiling.
 *
 * Spread the frames over time: the inbox records its output baseline on the
 * first drain poll, and a synchronous burst before that poll is correctly not
 * evidence of output after the baseline.
 */
export function paintOracleTui(o: Oracle, sessionId: SessionId): void {
  let seq = 0
  const painter = setInterval(() => {
    o.reg.gateway.routeDaemonFrame(o.machineId, {
      type: 'agentFrame',
      sessionId,
      seq: seq++,
      data: 'eA==',
    })
    if (seq >= 5) clearInterval(painter)
  }, 100)
  painter.unref?.()
}

// ---------------------------------------------------------------------------
// PTY frames
// ---------------------------------------------------------------------------

/** Bracketed-paste wrapper the substrate types pasted text inside. */
export const PASTE_START = '\u001b[200~'
export const PASTE_END = '\u001b[201~'

/**
 * Every PTY input frame the server sent, decoded. Assertions compare the WHOLE
 * sequence with exact equality — never a substring of a joined blob, which can
 * match unrelated bytes and hide an added wrapper or a second frame (POD-743).
 */
export function ptyFrames(
  daemon: ControlMessage[],
): { inputOrigin: string | undefined; data: string }[] {
  return daemon
    .filter((m): m is Extract<ControlMessage, { type: 'input' }> => m.type === 'input')
    .map((m) => ({ inputOrigin: m.inputOrigin, data: Buffer.from(m.data, 'base64').toString() }))
}

/** The message a thrown/rejected write carries, with no substring matching. */
export async function messageOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    // Characterize the public message, not the logger's diagnostic rendering.
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected the write to fail, but it resolved')
}
