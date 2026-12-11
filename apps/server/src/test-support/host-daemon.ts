/**
 * ATTACHING THE HOST'S FAKE DAEMON AS A MACHINE THAT MAY RUN AGENTS (POD-4631).
 *
 * Since 2b803efb5 ("Refuse implicit server machine placement") the server never
 * invents a target: `MachinesService.defaultMachine` picks only a machine whose
 * row is assigned `agentExecution` AND has a daemon attached, and otherwise
 * refuses with "no assigned and available daemon". A test store has no machine
 * row at all, so a fixture that only calls `gateway.attachDaemon(hostMachineId)`
 * has a socket but no assigned machine, and every `createSession` in it dies in
 * setup. In production the row comes from setup enrollment; this is that row.
 *
 * An existing row is left alone: a test that wrote its own machine row (a name,
 * an inventory, a deliberately unassigned machine) keeps exactly what it wrote.
 *
 * The same commit resolves an issue's repo only through a machine that REPORTED
 * it ("no reporting machine for repo path"), so `repos` are registered on the
 * host the way its daemon's repo scan would register them.
 *
 * Since 722704624 a park, stop, kill or handoff waits for the daemon to confirm
 * the process is retired (`runtimeLifecycleRequest` → `runtimeLifecycleResult`
 * with `retirement: 'confirmed'`). A real daemon always answers; a transport
 * that only records frames never does, and every such teardown then fails with
 * "process retirement was not confirmed". So this daemon answers the way a real
 * one does. A test ABOUT an unconfirmed retirement passes
 * `confirmRetirement: false` and answers (or does not) itself.
 */

import { firstAdminMemberId, type MachineId, type SessionId, type UserId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, CAP_REPO_ROOT_CHECK, CAP_SESSION_ACCESS } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
} from '@podium/protocol/daemon'
import { vi } from 'vitest'
import { type DaemonLink, IN_PROCESS_DAEMON_LINK } from '../gateway/daemon-link-kind'
import type { ControlSend, DaemonControlPeer } from '../gateway/daemon-ports'
import type { SessionRegistry } from '../relay'
import type { SessionStore } from '../store'
import { TEST_DAEMON_DATABASE_ID } from './machine-reports'
import { runningSessionRuns } from './session-run'

/** Give the store's host machine the row setup enrollment would: owned, server + agent execution. */
export async function assignHostMachine(store: SessionStore): Promise<void> {
  if (await store.machines.getMachine(store.hostMachine!.id)) return
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'Host',
    hostname: 'test',
    tokenHash: 'test',
    ownerUserId: await firstAdminMemberId(store),
    assignment: { server: true, agentExecution: true },
  })
}

/** Attach a fake daemon for the host machine, registering the machine (and any `repos` it reports) first. */
/** The holder of an in-process registry's link rows: a test registry has no pipe. */
const IN_PROCESS_HOLDER = 'in-process'
const releasesRows = new WeakSet<SessionRegistry>()

/**
 * THE `machine_links` ROW OF AN IN-PROCESS DAEMON LINK (POD-8162). A server writes the row when a
 * daemon attaches and deletes it when the link ends (`LinkRows`), but only while its pipe
 * listens, and a test registry has no pipe. Request code reads who is connected from that row
 * alone, so a test that links a daemon in process writes it here, and the end of the link
 * deletes it as the server's would.
 */
export async function holdInProcessLink(
  registry: SessionRegistry,
  machineId: MachineId,
): Promise<void> {
  const links = registry.sessionStore.machineLinks
  const machines = registry.modules.machines
  if (!releasesRows.has(registry)) {
    releasesRows.add(registry)
    machines.onLinkEnded((id) => {
      if (machines.linkedHere(id)) return
      void links.release(id, IN_PROCESS_HOLDER).catch(() => undefined)
    })
  }
  await links.hold(machineId, IN_PROCESS_HOLDER, IN_PROCESS_HOLDER, Date.now())
}

/** Delete the rows of every in-process link, as a clean stop of their server would. */
export async function releaseInProcessLinks(store: SessionStore): Promise<void> {
  await store.machineLinks.releaseAll(IN_PROCESS_HOLDER)
}

export async function attachHostDaemon(
  registry: SessionRegistry,
  transport: DaemonControlPeer = () => {},
  opts: {
    repos?: readonly string[]
    confirmRetirement?: boolean
    /** What this daemon negotiated. Default: a daemon of this build, which
     *  takes a session's credential (`CAP_SESSION_ACCESS`), checks a root
     *  against its repository (`CAP_REPO_ROOT_CHECK`) and lists the sessions it
     *  holds (`CAP_MACHINE_SESSIONS_HELD_V1`). `[]`: an older one. */
    caps?: readonly string[]
    /** How the server judged its connection. Default: never leaves the computer. */
    link?: DaemonLink
    /**
     * The daemon runs every `session.run` command it is handed (POD-7680), its process start
     * reaching `transport` as `spawn`. `false`: the test plays each run itself.
     */
    runSessionRuns?: false
    /**
     * Another machine than the store's host, owned by `owner`: a hosted workspace has no host
     * machine (POD-8103's idle measurement links one daemon to a hosted workspace).
     */
    machine?: { readonly id: MachineId; readonly owner: UserId }
  } = {},
): Promise<void> {
  const store = registry.sessionStore
  const machineId = opts.machine?.id ?? store.hostMachine!.id
  if (opts.machine === undefined) await assignHostMachine(store)
  else if (!(await store.machines.getMachine(machineId)))
    await store.machines.upsertMachine({
      id: machineId,
      name: 'Linked',
      hostname: 'test',
      tokenHash: 'test',
      ownerUserId: opts.machine.owner,
      assignment: { server: false, agentExecution: true },
    })
  for (const path of opts.repos ?? []) await store.repos.addRepo(path, machineId)
  const caps = opts.caps ?? [
    CAP_SESSION_ACCESS,
    CAP_REPO_ROOT_CHECK,
    CAP_MACHINE_SESSIONS_HELD_V1,
    CAP_MACHINE_REPORTS_V1,
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_QUERIES_V1,
  ]
  const runs = caps.includes(CAP_MACHINE_COMMANDS_V1) && opts.runSessionRuns !== false
  const running = runs ? withSessionRuns(registry, machineId, transport) : transport
  const peer =
    opts.confirmRetirement === false ? running : confirmingRetirement(registry, machineId, running)
  // The socket accept path records the link before the attach; so does this.
  registry.daemonLinks.connected(machineId, opts.link ?? IN_PROCESS_DAEMON_LINK, peer)
  await registry.gateway.attachDaemon(machineId, peer, caps)
  await holdInProcessLink(registry, machineId)
  // A daemon that runs machine commands states its mark, so the server hands them over.
  if (caps.includes(CAP_MACHINE_COMMANDS_V1)) {
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'machineCommandsReceived',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch: 0,
      mark: 0,
    })
  }
}

/**
 * GIVE `member` `use` OF `machineId`, as the machine's owner would. A session's first start is
 * re-checked against its owner's use of the machine when it is handed over (POD-7758), so a
 * fixture that starts a session for a member on someone else's machine gives the member that.
 */
export async function grantMachineUse(
  store: SessionStore,
  machineId: MachineId | string,
  member: UserId,
  owner: UserId = firstAdminMemberId(),
): Promise<void> {
  await store.grants.upsert({
    resourceKind: 'machine',
    resourceId: machineId,
    grantee: member,
    verb: 'use',
    owner,
    visibility: 'owned-compute',
    createdAt: new Date(0).toISOString(),
    actorKind: 'user',
    actorId: owner,
    onBehalfOf: owner,
  })
}

/**
 * ATTACH A DAEMON THAT RUNS MACHINE COMMANDS on `machineId` (POD-7758: a session's first start is
 * one): `transport` behind the fixture runner, the capability negotiated (with `caps` beside it)
 * and the mark stated, so the server hands commands over. For a test that attaches a machine by
 * hand rather than through `attachHostDaemon`. Returns the transport attached, the one to detach.
 */
export async function attachCommandDaemon(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: DaemonControlPeer,
  caps: readonly string[] = [CAP_SESSION_ACCESS],
): Promise<DaemonControlPeer> {
  const attached = withSessionRuns(registry, machineId, transport)
  await registry.gateway.attachDaemon(machineId, attached, [...caps, CAP_MACHINE_COMMANDS_V1])
  await holdInProcessLink(registry, machineId as MachineId)
  // A daemon that connects again holds what it was handed before: it states that mark, so
  // nothing it already holds is handed to it twice.
  const heads = await registry.sessionStore.machineCommands.heads(
    machineId as MachineId,
    Date.now(),
  )
  await registry.gateway.routeDaemonFrame(machineId, {
    type: 'machineCommandsReceived',
    databaseId: heads.databaseId ?? TEST_DAEMON_DATABASE_ID,
    epoch: heads.epoch,
    mark: heads.offered,
  })
  return attached
}

/** `transport` behind the fixture daemon's own `session.run` runner. */
export function withSessionRuns(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: DaemonControlPeer,
): DaemonControlPeer {
  if (typeof transport === 'function') return runningSessionRuns(registry, machineId, transport)
  const send = runningSessionRuns(registry, machineId, transport.send.bind(transport))
  return { send, sendInput: (input) => transport.sendInput(input) }
}

/**
 * Wrap a fake daemon's transport so it answers `runtimeLifecycleRequest` the way
 * a real daemon does: the process is retired, confirmed. Every frame still
 * reaches `transport` first, so a test's recorded frames are unchanged.
 */
export function confirmingRetirement(
  registry: SessionRegistry,
  machineId: MachineId | string,
  transport: DaemonControlPeer,
): DaemonControlPeer {
  const send = typeof transport === 'function' ? transport : transport.send.bind(transport)
  const answering: ControlSend = (message) => {
    send(message)
    if (message.type === 'runtimeLifecycleRequest') {
      void registry.gateway.routeDaemonFrame(machineId, {
        type: 'runtimeLifecycleResult',
        requestId: message.requestId,
        sessionId: message.sessionId,
        result: { ok: true, retirement: 'confirmed' },
      })
    }
  }
  return typeof transport === 'function'
    ? answering
    : { send: answering, sendInput: (input) => transport.sendInput(input) }
}

/**
 * ANSWER THE SERVER'S HELD-SESSIONS REQUEST (POD-7684) as a daemon that keeps no record of what
 * it runs: it holds no session, and the labels of `survivors` are alive on the machine. The
 * server then orders each of those that is running picked up again (its credential first, then
 * a `reattach`), and ends any other running row as lost. `frames` are what the fake daemon
 * received since it attached; the last held-sessions request among them is answered.
 */
export async function answerHeldAsSurvivors(
  registry: SessionRegistry,
  frames: readonly ControlMessage[],
  survivors: readonly SessionId[],
): Promise<void> {
  const request = frames.findLast((frame) => frame.type === 'machineSessionsHeldRequest')
  if (request?.type !== 'machineSessionsHeldRequest') throw new Error('no held-sessions request')
  const labels: string[] = []
  for (const sessionId of survivors) {
    const row = await registry.sessionStore.sessions.loadSession(sessionId)
    if (!row) throw new Error(`no session row for ${sessionId}`)
    labels.push(row.durableLabel)
  }
  await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
    type: 'machineSessionsHeld',
    requestId: request.requestId,
    sessions: [],
    otherDurableLabels: labels,
  })
}

/**
 * ROUTE A FRAME FROM THE HOST'S DAEMON UNDER FAKE TIMERS. The runtime gateway gives the event loop
 * a turn with a zero-delay timer once a slice of runtime events has run 32 items or 8 ms of real
 * time (94f2c9fc09), and a fake timer fires only when the test moves the clock: a frame awaited
 * without that waits for good. This awaits the frame while running the timers that are due.
 */
export async function routeUnderFakeTimers(
  registry: SessionRegistry,
  frame: Parameters<SessionRegistry['gateway']['routeDaemonFrame']>[1],
): Promise<void> {
  let done = false
  const routed = registry.gateway
    .routeDaemonFrame(registry.sessionStore.hostMachine!.id, frame)
    .finally(() => {
      done = true
    })
  // With real timers the yield runs by itself.
  while (!done && vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
  await routed
}
