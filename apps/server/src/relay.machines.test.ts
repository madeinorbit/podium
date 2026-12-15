import {
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  mintDeviceId,
} from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { SessionRegistry } from './live/relay'
import { HandoffRefusalError } from './modules/sessions/handoff/refusal'
import { handoffThroughEffect } from './modules/sessions/session-handoff-effect'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { withReadScope } from './store/executor/read-scope'
import { captureLogs } from './test-support/capture-logs'
import { attachTestClient } from './test-support/client-transport'
import {
  attachDaemonWithInventory,
  fixtureInventory,
  reportInventoryToServer,
} from './test-support/daemon-inventory'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { requestPartsOf } from './test-support/request-parts'
import { runEnded, runStarted, started } from './test-support/session-run'
import { clientSessionViews } from './test-support/session-views'

const TEST_PRINCIPAL = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
const TEST_CAPABILITY = TEST_PRINCIPAL.capability

async function regWithTwoDaemons() {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: 'm1',
    name: 'one',
    hostname: 'one',
    tokenHash: 'x',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.upsertMachine({
    id: 'm2',
    name: 'two',
    hostname: 'two',
    tokenHash: 'y',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  const inventory = fixtureInventory({
    agents: [{ kind: 'codex', installed: true, login: { state: 'in' } }],
  })
  await store.machines.setMachineInventory('m1', JSON.stringify(inventory))
  await store.machines.setMachineInventory('m2', JSON.stringify(inventory))
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const m1: ControlMessage[] = []
  const m2: ControlMessage[] = []
  await attachDaemonWithInventory(reg, 'm1', (msg) => m1.push(msg), inventory)
  await attachDaemonWithInventory(reg, 'm2', (msg) => m2.push(msg), inventory)
  return { reg, m1, m2 }
}

const SHARED_MACHINE = asMachineId('shared-auth-machine')
const COLLEAGUE = asUserId('user:colleague')

async function regWithRevocableMachineGrant() {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: SHARED_MACHINE,
    name: 'shared',
    hostname: 'shared',
    tokenHash: 'shared-token',
    ownerUserId: COLLEAGUE,
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.setMachineInventory(
    SHARED_MACHINE,
    JSON.stringify({
      os: 'linux',
      arch: 'x64',
      agents: [
        { kind: 'codex', installed: true, login: { state: 'out' } },
        { kind: 'claude-code', installed: true, login: { state: 'out' } },
      ],
      tools: [],
    }),
  )
  await store.grants.upsert({
    resourceKind: 'machine',
    resourceId: SHARED_MACHINE,
    grantee: firstAdminMemberId(),
    verb: 'use',
    owner: COLLEAGUE,
    visibility: 'owned-compute',
    createdAt: '2026-09-05T00:00:00.000Z',
    actorKind: 'user',
    actorId: COLLEAGUE,
    onBehalfOf: COLLEAGUE,
  })
  await store.grants.upsert({
    resourceKind: 'machine',
    resourceId: SHARED_MACHINE,
    grantee: firstAdminMemberId(),
    verb: 'see',
    owner: COLLEAGUE,
    visibility: 'owned-compute',
    createdAt: '2026-09-05T00:00:00.001Z',
    actorKind: 'user',
    actorId: COLLEAGUE,
    onBehalfOf: COLLEAGUE,
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await attachHostDaemon(reg, () => {}, {
    machine: { id: SHARED_MACHINE, owner: COLLEAGUE },
  })
  await reportInventoryToServer(reg, SHARED_MACHINE, {
    os: 'linux',
    arch: 'x64',
    agents: [
      { kind: 'codex', installed: true, login: { state: 'out' } },
      { kind: 'claude-code', installed: true, login: { state: 'out' } },
    ],
    tools: [],
  })

  let grantReads = 0
  // Mail policy is composed from API row services, separately from the live link holder.
  const machines = reg.services.machines
  const storedGrants = machines.grantsForMachine.bind(machines)
  const fleetGrants = machines.grantsForMachines.bind(machines)
  // One read of this machine's edges, by either the single or the fleet read;
  // the first one is followed by a revocation.
  const counted = async () => {
    grantReads += 1
    if (grantReads === 1) {
      await store.grants.remove('machine', SHARED_MACHINE, firstAdminMemberId(), 'use')
    }
  }
  const revokeAfterFirstGrantRead = () => {
    vi.spyOn(machines, 'grantsForMachine').mockImplementation(async (machineId) => {
      const snapshot = await storedGrants(machineId)
      // The ownership snapshot also reads the host machine; count this resource only.
      if (machineId === SHARED_MACHINE) await counted()
      return snapshot
    })
    vi.spyOn(machines, 'grantsForMachines').mockImplementation(async (machineIds) => {
      const snapshot = await fleetGrants(machineIds)
      if (machineIds.includes(SHARED_MACHINE)) await counted()
      return snapshot
    })
  }

  return { reg, store, grantReads: () => grantReads, revokeAfterFirstGrantRead }
}

describe('rule 46 grant snapshots at relay composition', () => {
  it('holds the mail machine grant for one pass and re-reads it for the next pass', async () => {
    const { reg, grantReads, revokeAfterFirstGrantRead } = await regWithRevocableMachineGrant()
    // The revocation also rewrites the machine's access records (POD-6644),
    // which read the grants on their own account; only the login's reads count.
    revokeAfterFirstGrantRead()
    const gate = reg.services.messageGate as unknown as {
      policyFor?: (principal: typeof TEST_PRINCIPAL) => Promise<{
        machines: { mayUse(machineId: typeof SHARED_MACHINE): boolean }
      }>
    }
    const policyFor = gate.policyFor
    expect(policyFor).toBeTypeOf('function')
    if (!policyFor) throw new Error('dynamic relay policy is not wired')

    await withReadScope(async () => {
      const access = (await policyFor(TEST_PRINCIPAL)).machines
      expect(access.mayUse(SHARED_MACHINE)).toBe(true)
      expect(access.mayUse(SHARED_MACHINE)).toBe(true)
    })
    expect(grantReads()).toBe(1)

    await withReadScope(async () => {
      expect((await policyFor(TEST_PRINCIPAL)).machines.mayUse(SHARED_MACHINE)).toBe(false)
    })
    expect(grantReads()).toBe(2)
  })

  it('holds the native-login grant through selection and re-reads it for the next login', async () => {
    const { reg, grantReads, revokeAfterFirstGrantRead } = await regWithRevocableMachineGrant()
    revokeAfterFirstGrantRead()

    // A member logs in only on a machine in their own custody (design §2.4,
    // §2.5; POD-6300 26568b8f5f): a `use` grant on the colleague's machine
    // never selects it, since logging in there would replace the colleague's
    // login. The pass still reads the grants once.
    await expect(
      reg.services.nativeLogin.start({
        harness: 'codex',
        ownerUserId: firstAdminMemberId(),
      }),
    ).rejects.toThrow('no online machine of yours can run codex login')
    expect(grantReads()).toBe(1)

    await expect(
      reg.services.nativeLogin.start({
        harness: 'claude-code',
        machineId: SHARED_MACHINE,
        ownerUserId: firstAdminMemberId(),
      }),
    ).rejects.toThrow('you do not have access to start login on this machine')
    expect(grantReads()).toBe(2)
  })
})

describe('multi-daemon routing', () => {
  it('routes a spawn to the chosen machine only', async () => {
    const { reg, m1, m2 } = await regWithTwoDaemons()
    await started(
      reg,
      reg.live.sessions.createSession({
        agentKind: 'shell',
        cwd: '/x',
        machineId: asMachineId('m2'),
      }),
    )
    expect(m1.filter((m) => m.type === 'spawn')).toHaveLength(0)
    expect(m2.filter((m) => m.type === 'spawn')).toHaveLength(1)
  })

  it('a session carries its machineId in meta', async () => {
    const { reg } = await regWithTwoDaemons()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/x',
      machineId: asMachineId('m2'),
    })
    await runStarted(reg, sessionId)
    const meta = (await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)
    expect(meta).toBeDefined()
    expect(meta?.machineId).toBe('m2')
    expect(meta?.machineName).toBe('two')
  })

  it.each([
    ['/repo', '/repo'],
    [String.raw`c:\repo`, 'C:/REPO'],
  ])('machine paths: remote worktree adoption under %s', async (root, reportedRoot) => {
    const { reg } = await regWithTwoDaemons()
    try {
      await reg.sessionStore.repos.addRepo(root, asMachineId('m2'))
      const issue = await reg.services.issues.crud.create(
        reg.services.issues.reports.store.serverWriter,
        {
          repoPath: root,
          title: 'Remote adoption',
          startNow: false,
        },
      )
      const { sessionId } = await reg.live.sessions.createSession({
        agentKind: 'codex',
        cwd: root,
        issueId: issue.id,
        machineId: asMachineId('m2'),
      })
      await runStarted(reg, sessionId)

      await reportToServer(reg, 'm2', 'sessionCwd', {
        sessionId,
        cwd: reportedRoot + '/.worktrees/remote-adoption',
        kind: 'worktree',
        branch: 'issue/remote-adoption',
        repoRoot: reportedRoot,
      })

      expect(await reg.services.issues.reports.get(issue.id)).toMatchObject({
        worktreePath: reportedRoot + '/.worktrees/remote-adoption',
        branch: 'issue/remote-adoption',
        machineId: 'm2',
      })
    } finally {
      await reg.dispose()
    }
  })

  it('acknowledges an exact native binding back to its owner after storing it', async () => {
    const { reg, m1, m2 } = await regWithTwoDaemons()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'codex',
      cwd: '/x',
      machineId: asMachineId('m1'),
    })
    await runStarted(reg, sessionId)
    m1.length = 0

    await reg.gateway.routeDaemonFrame('m1', {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: 'thread-a' },
      confidence: 'exact',
      ackRequested: true,
    })

    expect(
      (await clientSessionViews(reg)).find((session) => session.sessionId === sessionId)?.resume,
    ).toEqual({ kind: 'codex-thread', value: 'thread-a' })
    expect(m1).toContainEqual({
      type: 'sessionResumeRefAck',
      sessionId,
      resume: { kind: 'codex-thread', value: 'thread-a' },
      ownerId: firstAdminMemberId(),
    })
    expect(m2).not.toContainEqual(expect.objectContaining({ type: 'sessionResumeRefAck' }))
  })

  it('rejects a native binding and acknowledgement from a non-owner daemon', async () => {
    const { reg, m1, m2 } = await regWithTwoDaemons()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'codex',
      cwd: '/x',
      machineId: asMachineId('m1'),
    })
    await runStarted(reg, sessionId)
    m1.length = 0
    m2.length = 0

    await reg.gateway.routeDaemonFrame('m2', {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'codex-thread', value: 'foreign-thread' },
      confidence: 'exact',
      ackRequested: true,
    })

    expect(
      (await clientSessionViews(reg)).find((session) => session.sessionId === sessionId)?.resume,
    ).toBeUndefined()
    expect(m1).not.toContainEqual(expect.objectContaining({ type: 'sessionResumeRefAck' }))
    expect(m2).not.toContainEqual(expect.objectContaining({ type: 'sessionResumeRefAck' }))
  })

  it('refuses a machine query answer from a machine the query was never sent to (POD-1175)', async () => {
    // An answer settles only the query sent to the machine that answers. Here m2 quotes the id
    // of the folder listing asked of m1: the listing of m2's disk must neither reach the caller
    // nor end the query. The whole path is exercised: real gateway, real mux principal, the
    // machine query service.
    const { reg, m1, m2 } = await regWithTwoDaemons()
    const logs = captureLogs()

    const browse = reg.live.machineQueries.ask(MACHINE_QUERY_KINDS.dirBrowse, asMachineId('m1'), {
      path: '/home/one',
    })
    await expect.poll(() => m1.some((msg) => msg.type === 'machineQuery')).toBe(true)
    const request = m1.find((msg) => msg.type === 'machineQuery')
    expect(request, 'the query must have been sent to m1').toBeDefined()
    expect(m2.filter((msg) => msg.type === 'machineQuery')).toHaveLength(0)
    const id = (request as { id: string }).id

    // m2 answers a query it was never sent, quoting m1's id.
    await reg.gateway.routeDaemonFrame('m2', {
      type: 'machineQueryAnswer',
      id,
      ok: true,
      answer: {
        path: '/home/two',
        homePath: '/home/two',
        parentPath: null,
        entries: [{ name: 'secrets', path: '/home/two/secrets' }],
      },
    })
    expect(logs.at('warn')).toContainEqual(
      expect.objectContaining({ answeredBy: 'm2', machineId: 'm1' }),
    )

    // …and the caller is still waiting: m1's own answer is what settles it.
    await reg.gateway.routeDaemonFrame('m1', {
      type: 'machineQueryAnswer',
      id,
      ok: true,
      answer: {
        path: '/home/one',
        homePath: '/home/one',
        parentPath: null,
        entries: [{ name: 'src', path: '/home/one/src' }],
      },
    })
    await expect(browse).resolves.toEqual({
      path: '/home/one',
      homePath: '/home/one',
      parentPath: null,
      entries: [{ name: 'src', path: '/home/one/src' }],
    })
    logs.restore()
  })

  it('detaching m1 only marks m1 sessions reconnecting', async () => {
    const { reg } = await regWithTwoDaemons()
    const a = (
      await started(
        reg,
        reg.live.sessions.createSession({
          agentKind: 'shell',
          cwd: '/a',
          machineId: asMachineId('m1'),
        }),
      )
    ).sessionId
    await runStarted(reg, a)
    const b = (
      await started(
        reg,
        reg.live.sessions.createSession({
          agentKind: 'shell',
          cwd: '/b',
          machineId: asMachineId('m2'),
        }),
      )
    ).sessionId
    await runStarted(reg, b)
    // mark both live as a bind would
    await reg.gateway.routeDaemonFrame('m1', {
      type: 'bind',
      sessionId: a,
      cmd: 'x',
      cwd: '/a',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    await reg.gateway.routeDaemonFrame('m2', {
      type: 'bind',
      sessionId: b,
      cmd: 'x',
      cwd: '/b',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    reg.gateway.detachDaemon('m1')
    const meta = async (id: string) =>
      (await clientSessionViews(reg)).find((s) => s.sessionId === id)
    // Neither row changes: m1's session reads as reconnecting from m1's link
    // (ADR 12 D1), which the server now reports as down.
    expect((await meta(a))?.status).toBe('live')
    expect((await meta(b))?.status).toBe('live')
    expect(reg.live.machines.linkedHere('m1' as never)).toBe(false)
    expect(reg.live.machines.linkedHere('m2' as never)).toBe(true)
  })

  it('lists machines with their online status from the registry', async () => {
    vi.useFakeTimers()
    try {
      const { reg } = await regWithTwoDaemons()
      const machines = await reg.live.machines.listMachines()
      expect(machines.find((m) => m.id === 'm1')?.online).toBe(true)
      expect(machines.find((m) => m.id === 'm2')?.online).toBe(true)
      reg.gateway.detachDaemon('m1')
      expect((await reg.live.machines.listMachines()).find((m) => m.id === 'm1')?.online).toBe(true)

      await vi.advanceTimersByTimeAsync(30_001)
      const after = await reg.live.machines.listMachines()
      expect(after.find((m) => m.id === 'm1')?.online).toBe(false)
      expect(after.find((m) => m.id === 'm2')?.online).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('routes an unresolved spawn (no machineId, unregistered cwd) to an online machine, not __local__', async () => {
    const { reg, m1, m2 } = await regWithTwoDaemons()
    // No machineId provided, cwd matches no registered repo — must NOT dead-queue under __local__.
    await started(
      reg,
      reg.live.sessions.createSession({ agentKind: 'shell', cwd: '/no/repo/here' }),
    )
    const spawns = [...m1, ...m2].filter((m) => m.type === 'spawn')
    // The spawn must have reached one of the online daemons, not vanished into __local__.
    expect(spawns).toHaveLength(1)
    // Confirm the session's machineId is one of the two online machines.
    const sessions = await clientSessionViews(reg)
    expect(sessions).toHaveLength(1)
    expect(['m1', 'm2']).toContain(sessions[0]?.machineId)
  })

  it('host metrics are scoped per machine', async () => {
    const { reg } = await regWithTwoDaemons()
    const sent: import('@podium/protocol').ServerMessage[] = []
    attachTestClient(reg.clientGateway, (m) => sent.push(m))
    await reg.gateway.routeDaemonFrame('m1', {
      type: 'hostMetrics',
      hostname: 'one',
      sampledAt: '2026-06-11T00:00:00.000Z',
      memory: { totalBytes: 32, availableBytes: 16, swapTotalBytes: 0, swapFreeBytes: 0 },
    })
    await reg.gateway.routeDaemonFrame('m2', {
      type: 'hostMetrics',
      hostname: 'two',
      sampledAt: '2026-06-11T00:00:00.000Z',
      memory: { totalBytes: 32, availableBytes: 8, swapTotalBytes: 0, swapFreeBytes: 0 },
    })
    const last = sent
      .filter(
        (
          m,
        ): m is Extract<import('@podium/protocol').ServerMessage, { type: 'hostMetricsChanged' }> =>
          m.type === 'hostMetricsChanged',
      )
      .at(-1)
    const ids = last?.hosts.map((h) => h.machineId).sort()
    expect(ids).toEqual(['m1', 'm2'])
    // detaching m1 drops only its sample
    reg.gateway.detachDaemon('m1')
    const afterDetach = sent
      .filter(
        (
          m,
        ): m is Extract<import('@podium/protocol').ServerMessage, { type: 'hostMetricsChanged' }> =>
          m.type === 'hostMetricsChanged',
      )
      .at(-1)
    expect(afterDetach?.hosts.map((h) => h.machineId)).toEqual(['m2'])
  })
})

/** Two machines with the repo, and a worktree session live on m1. The daemons only
 *  record what they are sent: a move is machine commands (POD-8072), which the
 *  move's own tests drive; these cover the route and its record. */
async function handoffRegistry() {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: 'm1',
    name: 'source',
    hostname: 'source',
    tokenHash: 'x',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.upsertMachine({
    id: 'm2',
    name: 'target',
    hostname: 'target',
    tokenHash: 'y',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  const inventory = fixtureInventory({
    agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }],
  })
  await store.machines.setMachineInventory('m1', JSON.stringify(inventory))
  await store.machines.setMachineInventory('m2', JSON.stringify(inventory))
  await store.repos.addRepo('/source/repo', asMachineId('m1'), 'git@github.com:example/repo.git')
  await store.repos.addRepo('/target/repo', asMachineId('m2'), 'git@github.com:example/repo.git')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const source: ControlMessage[] = []
  const target: ControlMessage[] = []
  await attachDaemonWithInventory(reg, 'm1', (msg) => void source.push(msg))
  await attachDaemonWithInventory(reg, 'm2', (msg) => void target.push(msg))
  const { sessionId } = await reg.live.issueSessionLifecycle.resumeSession({
    agentKind: 'claude-code',
    cwd: '/source/repo/.worktrees/x',
    resume: { kind: 'claude-session', value: 'native-id' },
    conversationId: 'native-id',
    machineId: asMachineId('m1'),
    ownerUserId: firstAdminMemberId(),
  })
  await runStarted(reg, sessionId)
  // The session runs on m1 (POD-7758: its first start is a run command, which ends once bound).
  await reg.gateway.routeDaemonFrame('m1', {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/source/repo/.worktrees/x',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await runEnded(reg, sessionId)
  return { reg, source, target, sessionId, store }
}

// POD-6422: the route creates a `session.handoff` effect record and waits for it.
// POD-8072: its run opens a move, and the move's end settles the record.
describe('session handoff as an effect record (POD-6422)', () => {
  /** Every `effects.create` the entry point applied, with who sent it. */
  const effectCreates = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map(([envelope, principal, transport]) => ({
        envelope: envelope as { command: string; input: { id: string; kind: string } },
        principal: principal as { kind: string },
        transport,
      }))
      .filter((call) => call.envelope.command === 'effects.create')

  const callerFor = async (reg: SessionRegistry) => {
    const repos = reg.services.repos

    return appRouter.createCaller({
      ...requestPartsOf(reg),
      repos,
      capability: TEST_CAPABILITY,
      principal: TEST_PRINCIPAL,
    })
  }

  it('the record opens the move and stays running; a cancel through it ends the move', async () => {
    const { reg, sessionId, store } = await handoffRegistry()
    const id = mintDeviceId('eff_')
    const created = await reg.services.syncWrite.submitDetailed(
      {
        mutationId: asMutationId(`mut_${id}`),
        command: 'effects.create',
        version: 1,
        input: {
          id,
          kind: 'session.handoff',
          target: { kind: 'session', id: sessionId },
          input: { machineId: 'm2' },
        },
      },
      TEST_PRINCIPAL,
      'trpc',
    )
    expect(created.reply.outcome).toBe('applied')
    await vi.waitFor(async () =>
      expect(await store.effects.get(id)).toMatchObject({
        status: 'running',
        result: { moveId: expect.any(String) },
      }),
    )
    expect(await store.sessions.getSession(asSessionId(sessionId))).toMatchObject({
      machineId: 'm1',
      handoffTargetMachineId: 'm2',
    })

    const cancelled = await reg.services.syncWrite.submitDetailed(
      {
        mutationId: asMutationId(`mut_cancel_${id}`),
        command: 'effects.cancel',
        version: 1,
        input: { id },
      },
      TEST_PRINCIPAL,
      'trpc',
    )
    expect(cancelled.reply.outcome).toBe('applied')
    // The move ends `cancelled`; the record it settles is failed with the reason's sentence.
    await vi.waitFor(async () => expect((await store.effects.get(id))?.status).toBe('failed'))
    const moveId = ((await store.effects.get(id))?.result as { moveId: string }).moveId
    expect(await store.machineMoves.get(moveId)).toMatchObject({ outcome: 'cancelled' })
    expect(await store.sessions.getSession(asSessionId(sessionId))).toMatchObject({
      machineId: 'm1',
      handoffTargetMachineId: null,
    })
  })

  it('a refusal is the record’s failure, and the route rethrows it unchanged', async () => {
    const { reg, sessionId } = await handoffRegistry()
    const submit = vi.spyOn(reg.services.syncWrite, 'submitDetailed')
    const call = await callerFor(reg)

    // A plain refusal keeps its words.
    await expect(
      call.sessions.handoff({ sessionId, machineId: asMachineId('m1') }),
    ).rejects.toThrow('session is already on that machine')
    // A classified one keeps its class: an unknown machine fails as one.
    const unknown = await handoffThroughEffect(reg.services, TEST_PRINCIPAL, {
      sessionId,
      machineId: asMachineId('no-such-machine'),
    }).catch((error: unknown) => error)
    expect(unknown).toBeInstanceOf(HandoffRefusalError)
    expect((unknown as HandoffRefusalError).refusal).toBe('unknown-target')

    const rows = await Promise.all(
      effectCreates(submit).map((c) => reg.sessionStore.effects.get(c.envelope.input.id)),
    )
    expect(rows.map((r) => [r?.status, r?.error?.code])).toEqual([
      ['failed', 'refused'],
      ['failed', 'unknown-target'],
    ])
    expect(rows[0]?.error?.message).toBe('session is already on that machine')
    expect(await meta(reg, sessionId)).toMatchObject({ machineId: 'm1' })
  })

  it('an unknown session is the route’s pinned throw, and no record is made', async () => {
    const { reg } = await handoffRegistry()
    const submit = vi.spyOn(reg.services.syncWrite, 'submitDetailed')
    await expect(
      handoffThroughEffect(reg.services, TEST_PRINCIPAL, {
        sessionId: asSessionId('00000000-0000-4000-8000-000000000000'),
        machineId: asMachineId('m2'),
      }),
    ).rejects.toThrow(/^unknown session$/)
    const [created] = effectCreates(submit)
    expect(created).toBeDefined()
    expect(await reg.sessionStore.effects.get(created?.envelope.input.id ?? '')).toBeUndefined()
  })

  it('an agent’s relay handoff is a record written as that agent', async () => {
    const { reg, sessionId } = await handoffRegistry()
    const submit = vi.spyOn(reg.services.syncWrite, 'submitDetailed')
    const reply = new Promise<Extract<ControlMessage, { type: 'agentRelayResult' }>>((resolve) => {
      void attachDaemonWithInventory(
        reg,
        'm1',
        (msg) => {
          if (msg.type === 'agentRelayResult') resolve(msg)
        },
        fixtureInventory({
          agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }],
        }),
      )
    })
    await reg.gateway.routeDaemonFrame('m1', {
      type: 'agentRelayRequest',
      requestId: 'agent-handoff',
      sessionId,
      router: 'sessions',
      proc: 'handoff',
      // Itself, onto a machine that does not exist: refused by the run, as the agent.
      input: { sessionId, machineId: 'no-such-machine' },
    })
    const answer = await reply
    expect(answer.ok).toBe(false)
    const [created] = effectCreates(submit)
    expect(created?.principal).toMatchObject({ kind: 'agent', agentSessionId: sessionId })
    expect(created?.transport).toBe('relay')
    const row = await reg.sessionStore.effects.get(created?.envelope.input.id ?? '')
    expect(row).toMatchObject({
      kind: 'session.handoff',
      actor: `session:${sessionId}`,
      status: 'failed',
    })
    // The relay answers the refusal in its own words (POD-7617): it is written
    // for the caller, and a class name is the server's vocabulary.
    expect(answer.error).toBe(row?.error?.message)
  })

  it('recovers from the session row: arrived, untouched on the source, or unknown', async () => {
    const { reg, sessionId } = await handoffRegistry()
    const executor = reg.live.effects?.executors.get('session.handoff')
    if (executor?.recover === undefined) throw new Error('no session.handoff executor')
    const recoverWith = async (row: Record<string, unknown> | undefined) => {
      vi.spyOn(reg.live.sessions, 'sessionById').mockResolvedValueOnce(row as never)
      return await executor.recover?.({
        record: { target: { kind: 'session', id: sessionId } } as never,
        input: { machineId: asMachineId('m2') },
        stage: async () => {},
        cancelRequested: async () => false,
        signal: new AbortController().signal,
        stopped: new AbortController().signal,
      })
    }
    expect(await recoverWith({ machineId: 'm2', cwd: '/t/x', status: 'starting' })).toEqual({
      status: 'succeeded',
      result: { ok: true, newCwd: '/t/x' },
    })
    expect(await recoverWith({ machineId: 'm1', cwd: '/s/x', status: 'live' })).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
    })
    expect(
      await recoverWith({
        machineId: 'm1',
        cwd: '/s/x',
        status: 'hibernated',
        handoffTargetMachineId: 'm2',
      }),
    ).toMatchObject({ status: 'unknown' })
  })
})

async function meta(reg: SessionRegistry, sessionId: string) {
  return await reg.live.sessions.sessionById(asSessionId(sessionId))
}
