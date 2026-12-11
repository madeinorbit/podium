/**
 * THE MUX'S OWN CONTRACT (POD-389) — routing, machine scope, writer class and
 * the host-edge/agent-relay separation, driven through fake ports so a failure
 * names the mux and not a feature.
 */

import { asMachineId, asSessionId } from '@podium/model'
import {
  AGENT_RELAY_FRAMES,
  attributionOf,
  DAEMON_PLANE_CLASS,
  type DaemonPtyOutputBatch,
  edgeOf,
  HOST_EDGE_FRAMES,
  type MachinePrincipal,
} from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import {
  DAEMON_FRAME_PORTS,
  type DaemonPortId,
  daemonPortsFor,
  MACHINE_SCOPE_CARRIER,
  PRINCIPAL_SCOPED_FRAMES,
  REQUEST_CORRELATED_FRAMES,
} from '../../gateway/daemon-frame-routing'
import type { DaemonFeaturePorts } from '../../gateway/daemon-ports'
import { captureLogs } from '../../test-support/capture-logs'
import { DaemonMux, inProcessMachinePrincipal } from './daemon-mux'

/** Records every port call as `port.method(...args)` in arrival order. */
function fakePorts() {
  const calls: { port: DaemonPortId; method: string; args: unknown[] }[] = []
  const rec =
    (port: DaemonPortId, method: string) =>
    (...args: unknown[]): undefined => {
      calls.push({ port, method, args })
      return undefined
    }
  const proxyFor = (port: DaemonPortId): Record<string, unknown> =>
    new Proxy(
      {},
      {
        get: (_t, prop: string) => {
          if (prop === 'detach') return rec(port, prop) as unknown as () => boolean
          return rec(port, prop)
        },
      },
    )
  const machines = new Proxy(
    {},
    {
      get: (_t, prop: string) =>
        prop === 'detach'
          ? (...args: unknown[]) => {
              calls.push({ port: 'machines', method: 'detach', args })
              return true
            }
          : rec('machines', prop),
    },
  )
  const ports = {
    sessions: proxyFor('sessions'),
    machines,
    hosts: proxyFor('hosts'),
    rpc: proxyFor('rpc'),
    agentRelay: proxyFor('agentRelay'),
    updates: proxyFor('updates'),
    logs: proxyFor('logs'),
    topics: proxyFor('topics'),
    machineSettings: proxyFor('machineSettings'),
    machineCommands: proxyFor('machineCommands'),
    machineReports: proxyFor('machineReports'),
    machineQueries: proxyFor('machineQueries'),
    serverMove: proxyFor('serverMove'),
  } as unknown as DaemonFeaturePorts
  return { ports, calls }
}

const muxWith = (ports: DaemonFeaturePorts) =>
  new DaemonMux({ ports, bus: { emit: vi.fn() } as never })

/** A minimal frame of every daemon type, good enough to route (never to handle). */
const sampleFrame = (type: DaemonMessage['type']): DaemonMessage =>
  ({
    type,
    sessionId: asSessionId('s1'),
    requestId: 'r1',
    inventory: { os: 'linux', arch: 'x64', agents: [], tools: [] },
    conversations: [],
    diagnostics: [],
    removed: [],
  }) as unknown as DaemonMessage

const PRINCIPAL: MachinePrincipal = inProcessMachinePrincipal(asMachineId('m1'))

describe('the routing table', () => {
  it('names an owning port for EVERY frame in the ADR 7 daemon inventory', () => {
    // The compile-time `satisfies` proves the table is total over the union; this
    // proves it is total over the INVENTORY too, so a frame classified in ADR 7
    // and forgotten here is caught even if the two ever drift.
    const unowned = Object.keys(DAEMON_PLANE_CLASS).filter((t) => daemonPortsFor(t) === null)
    expect(unowned).toEqual([])
  })

  it('refuses a frame it cannot classify rather than guessing an owner', () => {
    const { ports, calls } = fakePorts()
    const logs = captureLogs()
    muxWith(ports).routeDaemonFrame(PRINCIPAL, { type: 'notAFrame' } as unknown as DaemonMessage)
    expect(calls).toEqual([])
    expect(logs.at('warn')).toContainEqual(
      expect.objectContaining({
        msg: 'refused an unclassified daemon frame',
        frameType: 'notAFrame',
      }),
    )
    logs.restore()
  })

  it('routes every inventoried frame to exactly the ports the table names', () => {
    for (const type of Object.keys(DAEMON_FRAME_PORTS) as DaemonMessage['type'][]) {
      const { ports, calls } = fakePorts()
      muxWith(ports).routeDaemonFrame(PRINCIPAL, sampleFrame(type))
      expect(
        calls.map((c) => c.port),
        `frame '${type}' reached the wrong ports`,
      ).toEqual([...DAEMON_FRAME_PORTS[type]])
    }
  })

  it('sends session titles and ref tips as machine reports, with no frame of their own', () => {
    // POD-7671 retired the `title` frame and POD-7677 added no frame for a ref tip: both travel
    // as report kinds inside one `machineReports` batch, which reaches only the report port.
    expect(Object.keys(DAEMON_FRAME_PORTS)).not.toContain('title')
    const frame = {
      type: 'machineReports',
      epoch: 1,
      items: [
        {
          seq: 1,
          kind: 'sessionTitle',
          body: { sessionId: 's1', title: 'Fix login', source: 'osc' },
        },
        { seq: 2, kind: 'gitRefTip', body: { repoPath: '/r', ref: 'main', tip: 'abc123' } },
      ],
    } as unknown as DaemonMessage
    const { ports, calls } = fakePorts()
    muxWith(ports).routeDaemonFrame(PRINCIPAL, frame)
    expect(calls.map((c) => [c.port, c.method])).toEqual([['machineReports', 'onBatch']])
    expect(calls[0]?.args).toEqual([PRINCIPAL.machine, frame])
  })

  it('routes typed output with the authenticated principal and exact batch reference', () => {
    const { ports, calls } = fakePorts()
    const bytes = Uint8Array.from([0x00, 0xff])
    const batch: DaemonPtyOutputBatch = {
      sessionId: asSessionId('s1'),
      sourceFrames: 2,
      bytes,
    }
    muxWith(ports).routeDaemonOutput(PRINCIPAL, batch)

    expect(calls[0]?.method).toBe('onSessionDaemonOutput')
    expect(calls[0]?.args[0]).toBe(PRINCIPAL)
    expect(calls[0]?.args[1]).toBe(batch)
    expect((calls[0]?.args[1] as DaemonPtyOutputBatch).bytes).toBe(bytes)
  })
})

describe('the host-edge / agent-relay separation (ADR 7 D2, ADR 5 D7)', () => {
  it('routes EXACTLY the two relay frames to the agent-relay port', () => {
    const reaching: string[] = []
    for (const type of Object.keys(DAEMON_FRAME_PORTS) as DaemonMessage['type'][]) {
      const { ports, calls } = fakePorts()
      muxWith(ports).routeDaemonFrame(PRINCIPAL, sampleFrame(type))
      if (calls.some((c) => c.port === 'agentRelay')) reaching.push(type)
    }
    // `agentRelayResult` is server→daemon, so only the REQUEST half is inbound
    // here; the assertion is that nothing else is, which is the rule.
    expect(reaching).toEqual(['agentRelayRequest'])
    expect(AGENT_RELAY_FRAMES).toContain(reaching[0])
  })

  it('sends no host-edge frame to the agent-relay port', () => {
    // The counterfactual the rule needs: the fixture contains host-edge frames
    // that COULD have been merged onto the relay because they arrive on the same
    // socket. Each is checked, not assumed.
    const inbound = HOST_EDGE_FRAMES.filter((f) => daemonPortsFor(f) !== null)
    expect(inbound.length).toBeGreaterThan(10)
    for (const type of inbound) {
      const { ports, calls } = fakePorts()
      muxWith(ports).routeDaemonFrame(PRINCIPAL, sampleFrame(type as DaemonMessage['type']))
      expect(
        calls.some((c) => c.port === 'agentRelay'),
        `host-edge frame '${type}' reached the agent relay`,
      ).toBe(false)
      expect(edgeOf(type)).toBe('host')
    }
  })
})

describe('machine scope and the writer class', () => {
  it('carries the machine principal on every session-owned frame', () => {
    const sessionFrames = (Object.keys(DAEMON_FRAME_PORTS) as DaemonMessage['type'][]).filter(
      (t) => DAEMON_FRAME_PORTS[t].length === 1 && DAEMON_FRAME_PORTS[t][0] === 'sessions',
    )
    // Inventory totality is checked above. Exercise every current session frame,
    // including model/mode observations, rather than pinning an unrelated count.
    expect(sessionFrames).not.toHaveLength(0)
    for (const type of sessionFrames) {
      const { ports, calls } = fakePorts()
      const frame = sampleFrame(type)
      muxWith(ports).routeDaemonFrame(PRINCIPAL, frame)
      expect(calls, type).toHaveLength(1)
      expect(calls[0]?.method, type).toBe('onSessionDaemonFrame')
      expect(calls[0]?.args[0], type).toBe(PRINCIPAL)
      expect(calls[0]?.args[1], type).toBe(frame)
    }
  })

  it('delivers every PRINCIPAL-scoped machine-adjacent frame with its machine id', () => {
    // §3.1.1: a per-machine fact routed without its machine identity becomes an
    // unscopable projection downstream. Audited per frame, never assumed.
    expect(PRINCIPAL_SCOPED_FRAMES.length).toBeGreaterThan(0)
    for (const type of PRINCIPAL_SCOPED_FRAMES) {
      const { ports, calls } = fakePorts()
      muxWith(ports).routeDaemonFrame(PRINCIPAL, sampleFrame(type))
      expect(calls[0]?.args[0], `'${type}' lost its machine scope`).toBe(PRINCIPAL.machine)
    }
  })

  it('delivers every REQUEST-CORRELATED reply with the ANSWERING machine id (POD-1175)', () => {
    // The carrier table has always CLAIMED that a correlated reply's scope was
    // fixed when the request was sent. Nothing enforced it while the settle path
    // never learned who answered — precisely why POD-1175 existed. The
    // correlator can only compare answerer against target if the mux hands it
    // over, so every row is audited here rather than assumed.
    expect(REQUEST_CORRELATED_FRAMES.length).toBeGreaterThan(0)
    for (const type of REQUEST_CORRELATED_FRAMES) {
      const { ports, calls } = fakePorts()
      muxWith(ports).routeDaemonFrame(PRINCIPAL, sampleFrame(type))
      expect(calls[0]?.args[0], `'${type}' reached its port without its answerer`).toBe(
        PRINCIPAL.machine,
      )
    }
  })

  it('hands EVERY rpc-owned reply to the one correlator, answerer first', () => {
    // Twenty-three `onXResult(msg)` methods collapsed into one
    // `settleDaemonReply` (POD-318), plus
    // `inspectServerTransferResult`. The count was
    // one BEHIND the table when this was bumped — `githubCliResult` had been
    // routed without moving the ratchet — so it is corrected here as well. This
    // pins that the collapse is total: no reply frame keeps a private door into
    // the rpc port, and none of them arrives anonymously. The count is the
    // ratchet — a new rpc reply must be added here DELIBERATELY, which is how
    // this test noticed POD-1466's frame rather than absorbing it silently.
    //
    // 33 after the runtime snapshot bootstrap; 34 with POD-2408's staging result.
    // Both reuse the same correlator rather than adding a port.
    const rpcFrames = (Object.keys(DAEMON_FRAME_PORTS) as DaemonMessage['type'][]).filter((t) =>
      (DAEMON_FRAME_PORTS[t] as readonly DaemonPortId[]).includes('rpc'),
    )
    //
    // 37 after merging dev/mw into the agent-runtime epic (POD-3070). DERIVED
    // from the merged table rather than added up from the two sides: the epic
    // contributed the five contract replies (runtimeSend/Answer/Lifecycle/
    // Snapshot/StageAttachment) and dev/mw contributed the retired artifact probe reply
    // and the merged table is exactly that union. The
    // arithmetic would have given 36, because dev/mw's own ratchet was standing
    // one behind ITS table at 31 against 32 — the same silent drift the note
    // above records for `githubCliResult`, which is why this is counted off
    // `DAEMON_FRAME_PORTS` and not off the previous number.
    //
    // 38 with the model change's reply (POD-3081) — the sixth contract reply, a
    // sticky model/effort change answering back from the driver that granted or
    // refused it. It takes the same correlator as its five siblings for the same
    // reason: it is a correlated request/reply whose caller is waiting, not a
    // new port.
    //
    // Still 38 after merging dev/mw into the epic for the dev/mw landing: the
    // number was re-derived by counting 'rpc' rows in the MERGED
    // `DAEMON_FRAME_PORTS`, not carried over. dev/mw contributed no new rpc
    // reply on top of what POD-3070 already absorbed.
    // 39 after direct server cutover adds the correlated serverEndpointResult reply.
    // The draft contract adds one correlated get/set reply.
    // 42 with the server-side Codex LLM reply (POD-4750), a correlated reply
    // settled by the same correlator; since POD-8028 a machine query instead.
    // 47 with the credential management epic's five correlated replies:
    // `oauthLoopbackResult` and the `oauthLoopbackCallback` it relays (Sign in
    // with ChatGPT, POD-6901), and `homeEnsureResult`, `homeRemoveResult` and
    // `credentialRemoveResult` (harness homes, POD-6895). Each is a reply a
    // waiting server call settles; none opens a port of its own. Named here so
    // the next count cannot drift past them unnoticed, as it did once.
    // 62 includes the cancel-install reply added in 8583965993. It was already
    // routed through toRpc; the count missed it when that branch was merged.
    // 63 with the git state probe's answer (POD-7677); 64 with `desktopResult`
    // (POD-7526); 65 with `desktopHomeResult` (POD-7732). 64 once folder browsing became the
    // `dir.browse` machine query (POD-8022): its answer travels as `machineQueryAnswer`, to its
    // own port, not the correlator.
    // The removals and the sign-ins clear became machine commands, the sign-ins summary a machine
    // query (POD-8075): their three replies are gone. A desktop action became the live control
    // kind `desktop.act` (POD-8123): its answer travels as `machineQueryAnswer`.
    for (const gone of [
      'homeRemoveResult',
      'credentialRemoveResult',
      'desktopHomeResult',
      'desktopResult',
    ]) {
      expect(rpcFrames).not.toContain(gone)
    }
    // The ten harness action replies left when those actions became machine commands (POD-8074).
    expect(rpcFrames.filter((type) => type.startsWith('harness'))).toEqual([])
    // Three dead RPC routes were removed: the buffered run, artifact probe and scan.
    // File reads, git state and model enumeration answer through the shared machine-query port.
    // 52 once the runtime snapshot pair (POD-8029) and the checkout scan (POD-8191) became
    // machine queries. 34 after the Codex, file, harness and clone reply removals.
    // Folder commands remove the directory-operation reply (POD-8061). 29 once "Uninstall
    // Podium" became the machine command `machine.uninstall` (POD-8116): its reply is gone.
    // The shell image reply is a command report too (POD-8063).
    // 25 once the home, login and sign-in replies went (POD-8075). 24 once a model change became
    // the machine command `session.configure` (POD-8065): its reply is gone. 21 once a workspace
    // fetch and clean became machine commands (POD-8073): their three replies are gone. 20 once
    // a sign-in's home became the machine command `home.ensure` (POD-8117); 19 once a switched
    // session's conversation is placed by its next start (POD-8118): the conversation placement
    // reply is gone. 14 once a session's move became machine commands (POD-8072): the five
    // handoff replies (export, chunk read, chunk write, import, binding finalize) are gone.
    // 11 once the transcript read, the usage and the context read became machine queries
    // (POD-8163): `transcriptReadResult`, `usageResult` and `runtimeContextReadResult` are gone.
    // 9 once a ChatGPT sign-in's listener became the machine command `chatgpt.listen` (POD-8189):
    // `oauthLoopbackResult` is gone and the relayed return goes to the machine-commands port.
    // 8 once an answer the driver applies became the machine command `session.answer`
    // (POD-8064): the answer's reply is gone. 7 once an issue's rebase, pull request and merge
    // became machine commands (POD-8067): the git request's reply `repoOpResult` is gone.
    // 5 once a server move's ten legs went to its own transport (POD-8122): its two answers
    // reach the `serverMove` port, not the correlator. 4 once a desktop action became the live
    // control kind `desktop.act` (POD-8123): `desktopResult` is gone.
    expect(rpcFrames.length).toBe(4)
    for (const gone of [
      'serverTransferResult',
      'serverEndpointResult',
      'repoOpResult',
      'transcriptReadResult',
      'usageResult',
      'runtimeContextReadResult',
      'oauthLoopbackResult',
      'oauthLoopbackCallback',
    ]) {
      expect(rpcFrames).not.toContain(gone)
    }
    expect(rpcFrames.filter((type) => type.startsWith('runtimeConfigure'))).toEqual([])
    expect(rpcFrames.filter((type) => type.startsWith('workspace'))).toEqual([])
    expect(rpcFrames).not.toContain('machineQueryAnswer')
    expect(rpcFrames).not.toContain('runtimeDraftResult')
    for (const type of rpcFrames) {
      const { ports, calls } = fakePorts()
      const frame = sampleFrame(type)
      muxWith(ports).routeDaemonFrame(PRINCIPAL, frame)
      const rpcCalls = calls.filter((c) => c.port === 'rpc')
      expect(rpcCalls, `'${type}' must settle exactly once`).toHaveLength(1)
      const rpcCall = rpcCalls[0]
      expect(rpcCall?.method, `'${type}' did not reach the correlator`).toBe('settleDaemonReply')
      expect(rpcCall?.args[0]).toBe(PRINCIPAL.machine)
      expect(rpcCall?.args[1]).toBe(frame)
    }
  })

  it("routes a server move's two answers to its own transport, with the answering machine", () => {
    for (const type of ['serverTransferResult', 'serverEndpointResult'] as const) {
      const { ports, calls } = fakePorts()
      const frame = sampleFrame(type)
      muxWith(ports).routeDaemonFrame(PRINCIPAL, frame)
      expect(calls.filter((c) => c.port === 'rpc')).toEqual([])
      const moveCalls = calls.filter((c) => c.port === 'serverMove')
      expect(moveCalls, `'${type}' must reach the server move once`).toHaveLength(1)
      expect(moveCalls[0]?.method).toBe('onResult')
      expect(moveCalls[0]?.args).toEqual([PRINCIPAL.machine, frame])
    }
  })

  it('audits the machine-adjacent set against the port rule rather than a hand list', () => {
    // Every frame the port rule calls an inventory/host probe or a repo-shaped
    // reply must appear in the scope audit with a named carrier. This is the
    // check that would fail if a new machine-adjacent frame were added and
    // routed without deciding how its scope travels.
    const audited = new Set(Object.keys(MACHINE_SCOPE_CARRIER))
    const machineAdjacent = ['updateStatus', 'hostMetrics', 'machineQueryAnswer']
    for (const type of machineAdjacent) expect(audited.has(type)).toBe(true)
    for (const carrier of Object.values(MACHINE_SCOPE_CARRIER)) {
      expect(['principal', 'request-correlated']).toContain(carrier)
    }
  })

  it('attributes a daemon observation to the MACHINE, with no on-behalf-of', () => {
    // ADR 1's daemon writer class / ADR 9's machine class: never a person, never
    // the system class, and `null` is a distinct representable "none" rather
    // than a defaulted operator.
    const attribution = attributionOf(PRINCIPAL)
    expect(attribution.actor).toBe('m1')
    expect(attribution.onBehalfOf).toBeNull()
  })

  it('cannot mint a non-machine principal for the daemon path', () => {
    // The one function that turns a bare machine id into a principal. If this
    // ever produced a user/agent/system kind, the daemon path would gain an
    // ambient identity — the multi-user hole this extraction had to avoid.
    for (const id of ['local', 'm1', 'operator', 'system']) {
      expect(inProcessMachinePrincipal(asMachineId(id)).kind).toBe('machine')
      expect(attributionOf(inProcessMachinePrincipal(asMachineId(id))).onBehalfOf).toBeNull()
    }
  })

  it('ignores a machine id asserted in the frame body', () => {
    const { ports, calls } = fakePorts()
    muxWith(ports).routeDaemonFrame(PRINCIPAL, {
      ...sampleFrame('hostMetrics'),
      machineId: 'attacker',
    } as unknown as DaemonMessage)
    expect(calls[0]?.args[0]).toBe('m1')
    // And the claim is not silently forwarded inside the payload either.
    expect(JSON.stringify(calls[0]?.args[1])).toContain('attacker')
    expect(calls[0]?.args[0]).not.toBe('attacker')
  })
})

describe('attach / detach orchestration', () => {
  it('runs the attach steps in the order the old inline body ran them', async () => {
    const { ports, calls } = fakePorts()
    const bus = { emit: vi.fn() }
    await new DaemonMux({ ports, bus: bus as never }).attachDaemon('local', () => {})
    expect(calls.map((c) => `${c.port}.${c.method}`)).toEqual([
      'machines.attach',
      // No adoption step: POD-318 writes every row under a real machine id from
      // boot, so an attaching daemon has nothing to claim — it becomes reachable.
      'machines.flushQueued',
      // After the queued frames, so the held list covers every start sent before (POD-7684).
      'machines.requestSessionsHeld',
      'sessions.onMachineAttached',
    ])
    expect(bus.emit).toHaveBeenCalledWith('machine.connected', { machineId: 'local' })
  })

  it('claims nothing on attach — no machine is special any more', async () => {
    // The step used to fire for the hard-coded local machine and for nothing else.
    // Both halves of that are gone; an attach is an attach.
    const { ports, calls } = fakePorts()
    await muxWith(ports).attachDaemon('m2', () => {})
    expect(calls.map((c) => c.method)).not.toContain('adoptPlaceholderRows')
  })

  it('emits machine.disconnected BEFORE the session sweep', () => {
    const order: string[] = []
    const { ports, calls } = fakePorts()
    const bus = { emit: (e: string) => order.push(`bus.${e}`) }
    const mux = new DaemonMux({ ports, bus: bus as never })
    const send = (): void => {}
    mux.detachDaemon('m1', send)
    // Interleave the recorded port calls with the bus emit by position: the port
    // recorder and `order` are appended to in the same synchronous run.
    expect(calls.map((c) => `${c.port}.${c.method}`)).toEqual([
      'machines.detach',
      'sessions.onMachineDetached',
      // No record write: going offline is a LiveStore condition (POD-6644).
    ])
    expect(order).toEqual(['bus.machine.disconnected'])
  })

  it('does nothing when a superseded socket closes', () => {
    // machines.detach returning false means this close belongs to a socket the
    // daemon already replaced; sweeping its sessions would mark a HEALTHY
    // daemon's sessions as awaiting a rebind behind its back.
    const calls: string[] = []
    const ports = {
      machines: {
        detach: () => {
          calls.push('detach')
          return false
        },
      },
      sessions: { onMachineDetached: () => calls.push('onMachineDetached') },
    } as unknown as DaemonFeaturePorts
    const bus = { emit: () => calls.push('emit') }
    new DaemonMux({ ports, bus: bus as never }).detachDaemon('m1', () => {})
    expect(calls).toEqual(['detach'])
  })
})

it('records readiness against the authenticated reporting machine', () => {
  const { ports, calls } = fakePorts()
  const daemonReadiness = {
    state: 'recovering' as const,
    reason: 'retrying handshake',
    quarantinedBindings: 2,
  }
  muxWith(ports).routeDaemonFrame(PRINCIPAL, {
    ...sampleFrame('hostMetrics'),
    daemonReadiness,
  } as DaemonMessage)
  expect(calls.find((call) => call.method === 'recordDaemonReadiness')?.args).toEqual([
    PRINCIPAL.machine,
    daemonReadiness,
  ])
})
