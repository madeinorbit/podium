import { asRepoId, asUserId, firstAdminMemberId, sessionUserStateRowId } from '@podium/model'
import { asCapabilityRef, asDeviceId, type Principal } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import type * as DerivedFamily from './modules/derived-family'
import { disposeOracles, makeOracle } from './modules/sessions/oracle-support'
import { SESSION_QUERIES } from './modules/sessions/queries'
import { SessionRepository } from './modules/sessions/repository'
import { privateResourceAccess } from './private-resources'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { memberFacts } from './store/fixtures/test-support'
import { worldSnapshot } from './test-support/bootstrap-snapshot'
import { reportInventoryToServer } from './test-support/daemon-inventory'
import { feedDelta } from './test-support/feed-delta'
import { grantMachineUse } from './test-support/host-daemon'
import { sessionColumns } from './test-support/session-columns'
import { runStarted } from './test-support/session-run'

const NOW = Date.parse('2026-10-02T12:00:00.000Z')
const B = asUserId('user:b')
const C = asUserId('user:c')
afterEach(async () => {
  await disposeOracles()
  vi.restoreAllMocks()
})
const wirePrincipal = (user: ReturnType<typeof asUserId>): Principal => ({
  kind: 'user',
  user,
  device: asDeviceId(`device:${user}`),
  capability: asCapabilityRef(`cap:${user}`),
})

async function fixture() {
  const o = await makeOracle({ now: () => NOW })
  const A = await firstAdminMemberId(o.store)
  for (const user of [B, C])
    await memberFacts(o.store).create(
      {
        id: user,
        displayName: user,
        role: 'member',
        createdAt: '2026-01-01T00:00:00.000Z',
        disabledAt: null,
      },
      'fixture-hash',
    )
  const sessions = o.reg.live.sessions
  await grantMachineUse(o.store, o.machineId, B, A)
  // Sessions are private (POD-6283): B's session and A's session, each seen by
  // its owner only, so every per-user row below is its owner's.
  const { sessionId } = await sessions.createSession({
    agentKind: 'shell',
    cwd: '/p',
    ownerUserId: B,
  })
  // A start names its owner: with three members an ownerless start is refused
  // (POD-6285, design §2.3), never handed to the first admin.
  const { sessionId: aSessionId } = await sessions.createSession({
    agentKind: 'shell',
    cwd: '/a',
    ownerUserId: A,
  })
  // Start-material reads build projections too; finish them before installing any spies.
  await runStarted(o.reg, sessionId)
  await runStarted(o.reg, aSessionId)
  const a = await sessions.view.principalForTrustedUser(A)
  const b = await sessions.view.principalForTrustedUser(B)
  const stateRows = async (user: typeof A) => {
    const snapshot = await worldSnapshot(o.reg, wirePrincipal(user), ['sessionUserState'])
    if (snapshot.kind !== 'snapshot') throw new Error('expected snapshot')
    return snapshot.sessionUserStates ?? []
  }
  return { ...o, sessions, sessionId, aSessionId, A, a, b, stateRows }
}

describe('S1 session companion records', () => {
  it.each([
    'read',
    'unread',
    'snooze',
    'clear',
  ] as const)('publishes the %s mutation as an explicit acting-user row', async (verb) => {
    const f = await fixture()
    if (verb === 'unread')
      await f.sessions.userState.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    if (verb === 'clear')
      await f.sessions.userState.setSnooze(f.sessions.serverWriter, f.b, f.sessionId, null)
    const cursor = await f.reg.changeLedger.cursor()
    if (verb === 'read')
      await f.sessions.userState.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    if (verb === 'unread')
      await f.sessions.userState.markUnread(f.sessions.serverWriter, f.b, f.sessionId)
    if (verb === 'snooze')
      await f.sessions.userState.setSnooze(f.sessions.serverWriter, f.b, f.sessionId, null)
    if (verb === 'clear')
      await f.sessions.userState.clearSnooze(f.sessions.serverWriter, f.b, f.sessionId)
    const result = await feedDelta(f.reg, cursor, wirePrincipal(B))
    if (result.kind !== 'delta') throw new Error('expected delta')
    expect(result.changes.filter((change) => change.entity === 'sessionUserState')).toEqual([
      expect.objectContaining({
        id: sessionUserStateRowId(B, f.sessionId),
        op: 'upsert',
        value: {
          userId: B,
          sessionId: f.sessionId,
          readAt: verb === 'read' ? new Date(NOW).toISOString() : null,
          ...(verb === 'snooze' ? { snoozedUntil: null } : {}),
        },
      }),
    ])
  })

  it('publishes acting-user read and snooze rows to only that principal in snapshot and delta', async () => {
    const f = await fixture()
    const { sessions, sessionId, aSessionId, A, a, b } = f
    const cursor = await f.reg.changeLedger.cursor()
    await sessions.userState.markRead(sessions.serverWriter, a, aSessionId)
    await sessions.userState.setSnooze(sessions.serverWriter, a, aSessionId, null)
    await sessions.userState.setSnooze(
      sessions.serverWriter,
      b,
      sessionId,
      '2026-10-03T00:00:00.000Z',
    )
    // Neither reaches the other's session: both writes are refused.
    expect(await sessions.userState.markRead(sessions.serverWriter, a, sessionId)).toBe(false)
    expect(await sessions.userState.markRead(sessions.serverWriter, b, aSessionId)).toBe(false)
    const rows = await f.stateRows(A)
    expect(rows).toEqual([
      { userId: A, sessionId: aSessionId, readAt: new Date(NOW).toISOString(), snoozedUntil: null },
    ])
    expect(await f.stateRows(B)).toEqual([
      { userId: B, sessionId, readAt: null, snoozedUntil: '2026-10-03T00:00:00.000Z' },
    ])
    expect(await f.stateRows(C)).toEqual([])
    for (const user of [A, B]) {
      const result = await feedDelta(f.reg, cursor, wirePrincipal(user))
      if (result.kind !== 'delta') throw new Error('expected delta')
      const markers = result.changes.filter((change) => change.entity === 'sessionUserState')
      expect(markers.length).toBeGreaterThan(0)
      const own = user === A ? aSessionId : sessionId
      expect(markers.every((change) => change.id === sessionUserStateRowId(user, own))).toBe(true)
    }
    // Shared sessions are principal-independent; only the personal kind carries markers.
    const shared = await worldSnapshot(f.reg, wirePrincipal(B), ['session'])
    if (shared.kind !== 'snapshot') throw new Error('expected snapshot')
    const row = shared.sessions.find((row) => row.sessionId === sessionId)
    expect(row).toBeDefined()
    for (const key of [
      'readAt',
      'unread',
      'snoozedUntil',
      'displayRef',
      'machineName',
      'condition',
      'handoffTarget',
    ])
      expect(row).not.toHaveProperty(key)
    await sessions.userState.markRead(sessions.serverWriter, b, sessionId)
    expect((await f.stateRows(B))[0]?.readAt).toBe(new Date(NOW).toISOString())
    await sessions.userState.markUnread(sessions.serverWriter, b, sessionId)
    await sessions.userState.clearSnooze(sessions.serverWriter, b, sessionId)
    // A cleared row is absent from a start-up load, which is built from the
    // tables: the client reads absence as cleared (POD-6770).
    expect(await f.stateRows(B)).toEqual([])
    expect(await f.stateRows(A)).toEqual(rows)
  })

  it('activity snooze clear and terminal unread re-arm update the affected session only', async () => {
    const f = await fixture()
    const { sessions, sessionId, aSessionId, A, a, b } = f
    for (const [principal, id] of [
      [a, aSessionId],
      [b, sessionId],
    ] as const) {
      await sessions.userState.markRead(sessions.serverWriter, principal, id)
      await sessions.userState.setSnooze(sessions.serverWriter, principal, id, null)
    }
    await sessions.userState.clearAllSnoozes(sessions.serverWriter, sessionId)
    expect((await f.stateRows(B)).find((row) => row.sessionId === sessionId)).toEqual({
      userId: B,
      sessionId,
      readAt: new Date(NOW).toISOString(),
    })
    expect(await sessions.userState.isSnoozed(A, aSessionId)).toBe(true)
    await sessions.userState.rearmUnreadForAll(sessions.serverWriter, sessionId)
    // Unread again: no row, so no record in a start-up load (POD-6770).
    expect((await f.stateRows(B)).find((row) => row.sessionId === sessionId)).toBeUndefined()
    expect((await f.stateRows(A)).find((row) => row.sessionId === aSessionId)).toEqual({
      userId: A,
      sessionId: aSessionId,
      readAt: new Date(NOW).toISOString(),
      snoozedUntil: null,
    })
  })

  it('a failed append rolls back the sources and personal authority row', async () => {
    const f = await fixture()
    await f.sessions.userState.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    const before = await f.stateRows(B)
    const cursor = await f.reg.changeLedger.cursor()
    const append = vi
      .spyOn(f.store.sync, 'appendChanges')
      .mockRejectedValueOnce(new Error('planted append failure'))
    await expect(
      f.sessions.userState.setSnooze(f.sessions.serverWriter, f.b, f.sessionId, null),
    ).rejects.toThrow('planted append failure')
    append.mockRestore()
    expect(await f.stateRows(B)).toEqual(before)
    expect(await f.store.sessions.sessionUserStateFor(B, f.sessionId, NOW)).toEqual(before[0])
    expect(await f.reg.changeLedger.cursor()).toBe(cursor)
  })

  it('boot reconciliation carries the personal rows; a cleared row is absent', async () => {
    const f = await fixture()
    await f.sessions.userState.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    await f.sessions.userState.markUnread(f.sessions.serverWriter, f.b, f.sessionId)
    await f.sessions.userState.setSnooze(f.sessions.serverWriter, f.a, f.aSessionId, null)
    await f.sessions.loadFromStore()
    // Read, then unread: no row is left, and the boot keeps no marker for it.
    expect(await f.stateRows(B)).toEqual([])
    expect(await f.stateRows(f.A)).toEqual([
      { userId: f.A, sessionId: f.aSessionId, readAt: null, snoozedUntil: null },
    ])
  })

  it('the boot load lets timers run between slow session reads', async () => {
    const f = await fixture()
    const order: string[] = []
    const read = SessionRepository.prototype.sessionFromStoredRow
    vi.spyOn(SessionRepository.prototype, 'sessionFromStoredRow').mockImplementation(
      async function (this: SessionRepository, ...args) {
        order.push('read')
        setTimeout(() => order.push('timer'), 0)
        // A cold disk: the read holds the event loop.
        const until = performance.now() + 60
        while (performance.now() < until) {}
        return await read.apply(this, args)
      },
    )
    await f.sessions.loadFromStore()
    // The process's sign of life is a timer: starved for 30 s, its supervisor kills it.
    expect(order.slice(0, 3)).toEqual(['read', 'timer', 'read'])
  })

  it('sessions.list checks caller visibility and keeps personal markers off shared rows', async () => {
    const f = await fixture()
    // A's markers on A's own session: they are A's alone.
    await f.sessions.userState.markRead(f.sessions.serverWriter, f.a, f.aSessionId)
    await f.sessions.userState.setSnooze(f.sessions.serverWriter, f.a, f.aSessionId, null)
    const asCaller = (userId: typeof f.A, sessionState: typeof f.a) =>
      ({
        caller: { userId, sessionState },
        services: f.reg.services,
        live: f.reg.live,
        privateAccess: privateResourceAccess(
          {
            sessionOwnerUserId: async (id) => (await f.store.sessions.getSession(id))?.ownerUserId,
            machines: f.reg.live.machines,
          },
          userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, userId, 'member'),
        ),
      }) as unknown as DerivedFamily.FamilyState
    // The owner lists it, and the row carries nobody's per-user markers.
    const result = await SESSION_QUERIES.list.run(asCaller(B, f.b), {})
    expect(result.find((row) => row.sessionId === f.sessionId)).toBeDefined()
    // A's session is A's alone (POD-6283).
    expect(result.find((row) => row.sessionId === f.aSessionId)).toBeUndefined()
    expect(result.find((row) => row.sessionId === f.sessionId)).not.toHaveProperty('readAt')
    expect(result.find((row) => row.sessionId === f.sessionId)).not.toHaveProperty('unread')
    expect(result.find((row) => row.sessionId === f.sessionId)).not.toHaveProperty('snoozedUntil')
    // Nothing private opens to another member (POD-6284, design §2.3).
    expect(
      (await SESSION_QUERIES.list.run(asCaller(f.A, f.a), {})).find(
        (row) => row.sessionId === f.sessionId,
      ),
    ).toBeUndefined()
  })

  it.each([
    'rename',
    'enroll',
    'revoke',
    'inventory',
  ] as const)('compares machine records without rebuilding live session projections on %s', async (verb) => {
    const f = await fixture()
    const id = f.store.hostMachine!.id
    await f.sessions.flushBroadcasts()
    const before = await f.reg.changeLedger.cursor()
    const dirty = vi.spyOn(f.sessions.repository, 'markVolatileSessionDirty')
    const project = vi.spyOn(f.sessions.view, 'buildProjectionPass')
    if (verb === 'inventory')
      await reportInventoryToServer(f.reg, id, {
        os: 'linux',
        arch: 'x64',
        agents: [],
        tools: [],
      })
    if (verb === 'rename') await f.reg.live.machines.renameMachine(id, 'Renamed')
    if (verb === 'enroll') await f.reg.live.machines.ensureHostMachine('Enrolled')
    if (verb === 'revoke') await f.reg.live.machines.revokeMachine(id)
    await f.sessions.flushBroadcasts()
    expect(dirty).not.toHaveBeenCalled()
    expect(project).not.toHaveBeenCalled()
    const changes = (await f.reg.changeLedger.changesSince(before)) ?? []
    const sessionChanges = changes.filter((change) => change.entity === 'session')
    if (verb === 'revoke') {
      // Revoke ends starts that the removed machine never bound (POD-7688).
      // These are durable row changes, without a volatile projection rebuild.
      expect(sessionChanges.map((change) => change.id).sort()).toEqual(
        [f.sessionId, f.aSessionId].sort(),
      )
      for (const change of sessionChanges) {
        expect(change.op).toBe('upsert')
        expect(change.value).toMatchObject({
          status: 'exited',
          neverBound: true,
          lifecycleFailure: {
            reason: 'The machine was removed from the workspace before it reported back.',
          },
        })
      }
    } else expect(sessionChanges).toEqual([])
    const machines = changes.filter((change) => change.entity === 'machine')
    if (verb === 'rename' || verb === 'enroll') {
      expect(machines).toMatchObject([
        {
          entity: 'machine',
          id,
          op: 'upsert',
          value: { id, name: verb === 'rename' ? 'Renamed' : 'Enrolled', custodian: f.A },
        },
      ])
    } else {
      expect(machines).toEqual([])
      expect(
        (await f.store.sync.changesSince(before)).some(
          (change) => change.entity === 'machineAccess',
        ),
      ).toBe(true)
    }
  })

  it('machine records publish once, remain member-visible, and channel changes do not dirty sessions', async () => {
    const f = await fixture()
    const machine = f.store.hostMachine!.id
    const cursor = await f.reg.changeLedger.cursor()
    await f.reg.live.machines.renameMachine(machine, 'Renamed')
    const changes = await f.reg.changeLedger.changesSince(cursor)
    expect(changes?.filter((change) => change.entity === 'machine')).toHaveLength(1)
    const snapshot = await worldSnapshot(f.reg, wirePrincipal(C), ['machine'])
    if (snapshot.kind !== 'snapshot') throw new Error('expected snapshot')
    expect(snapshot.machines).toContainEqual(
      expect.objectContaining({
        id: machine,
        name: 'Renamed',
        loggedOutHarnesses: [],
        custodian: f.A,
      }),
    )
    const dirty = vi.spyOn(f.sessions.repository, 'markVolatileSessionDirty')
    dirty.mockClear()
    await f.reg.live.machines.setUpdateChannel(machine, 'dev')
    expect(dirty).not.toHaveBeenCalled()
    await f.reg.live.machines.ensureHostMachine('Enrolled')
    expect(await f.reg.changeLedger.authority.snapshot('machine')).toContainEqual(
      expect.objectContaining({
        id: machine,
        name: 'Enrolled',
        loggedOutHarnesses: [],
        custodian: f.A,
      }),
    )
    await f.reg.live.machines.revokeMachine(machine)
    expect(await f.reg.changeLedger.authority.snapshot('machine')).toContainEqual(
      expect.objectContaining({
        id: machine,
        name: 'Enrolled',
        loggedOutHarnesses: [],
        custodian: f.A,
      }),
    )
  })

  it('machine inventory records carry logged-out harnesses without copying inventory', async () => {
    const f = await fixture()
    await reportInventoryToServer(f.reg, f.store.hostMachine!.id, {
      os: 'linux',
      arch: 'x64',
      agents: [{ kind: 'codex', installed: true, login: { state: 'out' } }],
      tools: [],
    })
    const rows = await f.reg.changeLedger.authority.snapshot('machine')
    expect(rows).toContainEqual(
      expect.objectContaining({
        id: f.store.hostMachine!.id,
        name: 'Fixture machine',
        loggedOutHarnesses: ['codex'],
        custodian: f.A,
      }),
    )
    await reportInventoryToServer(f.reg, f.store.hostMachine!.id, {
      os: 'linux',
      arch: 'x64',
      agents: [{ kind: 'codex', installed: true, login: { state: 'in' } }],
      tools: [],
    })
    expect(await f.reg.changeLedger.authority.snapshot('machine')).toContainEqual(
      expect.objectContaining({
        id: f.store.hostMachine!.id,
        name: 'Fixture machine',
        loggedOutHarnesses: [],
        custodian: f.A,
      }),
    )
  })

  it('requires login for signed-out OpenCode only after an empty model listing', async () => {
    const f = await fixture()
    const machineId = f.store.hostMachine!.id
    await reportInventoryToServer(f.reg, machineId, {
      os: 'linux',
      arch: 'x64',
      agents: [{ kind: 'opencode', installed: true, login: { state: 'out' } }],
      tools: [],
    })
    for (const models of [undefined, [{ value: 'opencode/big-pickle', label: 'Big Pickle' }], []]) {
      if (models)
        await f.store.settings.setModelCatalog({
          machineId,
          fetchedAt: Date.now(),
          byAgent: { opencode: models },
        })
      expect(await f.reg.changeLedger.authority.snapshot('machine')).toContainEqual(
        expect.objectContaining({
          id: machineId,
          loggedOutHarnesses: models?.length === 0 ? ['opencode'] : [],
        }),
      )
    }
  })

  it('reference inputs describe drafts and birth issues even after a reattachment', async () => {
    const f = await fixture()
    await f.store.repos.addRepo('/repo', f.store.hostMachine!.id)
    const repoId = await f.store.repos.resolveRepoIdForPath('/repo', f.store.hostMachine!.id)
    await f.store.repos.ensurePrefixForRepoId(repoId, 'REF')
    // A start names its owner: with three members an ownerless start is refused
    // (POD-6285, design §2.3).
    const { sessionId: draft } = await f.sessions.createSession({
      agentKind: 'shell',
      cwd: '/repo',
      ownerUserId: f.A,
    })
    expect(await f.sessions.sessionById(draft)).toMatchObject({ refRepoId: repoId, refDraft: 1 })
    const birth = await f.reg.issues.crud.create(f.reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Birth',
      startNow: false,
    })
    await sessionColumns(f.reg).setSessionIssueId(f.sessions.serverWriter, f.sessionId, birth.id)
    const before = await f.sessions.sessionById(f.sessionId)
    expect(before).toMatchObject({ refRepoId: repoId, refSeq: birth.seq, refLetter: 'A' })
    const next = await f.reg.issues.crud.create(f.reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Next',
      startNow: false,
    })
    await sessionColumns(f.reg).setSessionIssueId(f.sessions.serverWriter, f.sessionId, next.id)
    expect(await f.sessions.sessionById(f.sessionId)).toMatchObject({
      refRepoId: repoId,
      refSeq: birth.seq,
      refIssueId: birth.id,
    })
    const newRepo = asRepoId('repo:upgraded')
    const cursor = await f.reg.changeLedger.cursor()
    await f.store.issues.assignRepoIdToIssuesUnder(newRepo, '/repo')
    const changes = await f.reg.changeLedger.changesSince(cursor)
    expect(
      changes?.filter((change) => change.entity === 'session').map((change) => change.id),
    ).toEqual([f.sessionId])
    const published = (await f.reg.changeLedger.authority.snapshot('session')) as {
      sessionId: string
      refRepoId?: string
    }[]
    expect(published.find((row) => row.sessionId === f.sessionId)?.refRepoId).toBe(newRepo)
  })
})
