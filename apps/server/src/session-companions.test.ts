import {
  asRepoId,
  asThreadId,
  asUserId,
  firstAdminMemberId,
  sessionUserStateRowId,
} from '@podium/model'
import { asCapabilityRef, asDeviceId, type Principal } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import type { FamilyState } from './modules/derived-family'
import { disposeOracles, makeOracle } from './modules/sessions/oracle-support'
import { SESSION_QUERIES } from './modules/sessions/queries'
import { buildSuperagentTools } from './modules/superagent/tools'
import { privateResourceAccess } from './private-resources'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { memberFacts } from './store/fixtures/test-support'
import { worldSnapshot } from './test-support/bootstrap-snapshot'
import { feedDelta } from './test-support/feed-delta'
import { grantMachineUse } from './test-support/host-daemon'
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
  const sessions = o.reg.modules.sessions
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
      await f.sessions.state.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    if (verb === 'clear')
      await f.sessions.state.setSnooze(f.sessions.serverWriter, f.b, f.sessionId, null)
    const cursor = await f.reg.changeLedger.cursor()
    if (verb === 'read') await f.sessions.state.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    if (verb === 'unread')
      await f.sessions.state.markUnread(f.sessions.serverWriter, f.b, f.sessionId)
    if (verb === 'snooze')
      await f.sessions.state.setSnooze(f.sessions.serverWriter, f.b, f.sessionId, null)
    if (verb === 'clear')
      await f.sessions.state.clearSnooze(f.sessions.serverWriter, f.b, f.sessionId)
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
    await sessions.state.markRead(sessions.serverWriter, a, aSessionId)
    await sessions.state.setSnooze(sessions.serverWriter, a, aSessionId, null)
    await sessions.state.setSnooze(sessions.serverWriter, b, sessionId, '2026-10-03T00:00:00.000Z')
    // Neither reaches the other's session: both writes are refused.
    expect(await sessions.state.markRead(sessions.serverWriter, a, sessionId)).toBe(false)
    expect(await sessions.state.markRead(sessions.serverWriter, b, aSessionId)).toBe(false)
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
    await sessions.state.markRead(sessions.serverWriter, b, sessionId)
    expect((await f.stateRows(B))[0]?.readAt).toBe(new Date(NOW).toISOString())
    await sessions.state.markUnread(sessions.serverWriter, b, sessionId)
    await sessions.state.clearSnooze(sessions.serverWriter, b, sessionId)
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
      await sessions.state.markRead(sessions.serverWriter, principal, id)
      await sessions.state.setSnooze(sessions.serverWriter, principal, id, null)
    }
    await sessions.state.clearAllSnoozes(sessions.serverWriter, sessionId)
    expect((await f.stateRows(B)).find((row) => row.sessionId === sessionId)).toEqual({
      userId: B,
      sessionId,
      readAt: new Date(NOW).toISOString(),
    })
    expect(await sessions.state.isSnoozed(A, aSessionId)).toBe(true)
    await sessions.state.rearmUnreadForAll(sessions.serverWriter, sessionId)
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
    await f.sessions.state.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    const before = await f.stateRows(B)
    const cursor = await f.reg.changeLedger.cursor()
    const append = vi
      .spyOn(f.store.sync, 'appendChanges')
      .mockRejectedValueOnce(new Error('planted append failure'))
    await expect(
      f.sessions.state.setSnooze(f.sessions.serverWriter, f.b, f.sessionId, null),
    ).rejects.toThrow('planted append failure')
    append.mockRestore()
    expect(await f.stateRows(B)).toEqual(before)
    expect(await f.store.sessions.sessionUserStateFor(B, f.sessionId, NOW)).toEqual(before[0])
    expect(await f.reg.changeLedger.cursor()).toBe(cursor)
  })

  it('boot reconciliation carries the personal rows; a cleared row is absent', async () => {
    const f = await fixture()
    await f.sessions.state.markRead(f.sessions.serverWriter, f.b, f.sessionId)
    await f.sessions.state.markUnread(f.sessions.serverWriter, f.b, f.sessionId)
    await f.sessions.state.setSnooze(f.sessions.serverWriter, f.a, f.aSessionId, null)
    await f.sessions.loadFromStore()
    // Read, then unread: no row is left, and the boot keeps no marker for it.
    expect(await f.stateRows(B)).toEqual([])
    expect(await f.stateRows(f.A)).toEqual([
      { userId: f.A, sessionId: f.aSessionId, readAt: null, snoozedUntil: null },
    ])
  })

  it('sessions.list checks caller visibility and superagent snoozes use the caller source', async () => {
    const f = await fixture()
    // A's markers on A's own session: they are A's alone.
    await f.sessions.state.markRead(f.sessions.serverWriter, f.a, f.aSessionId)
    await f.sessions.state.setSnooze(f.sessions.serverWriter, f.a, f.aSessionId, null)
    const asCaller = (userId: typeof f.A, sessionState: typeof f.a) =>
      ({
        caller: { userId, sessionState },
        modules: f.reg.modules,
        privateAccess: privateResourceAccess(
          {
            sessionOwnerUserId: async (id) => (await f.store.sessions.getSession(id))?.ownerUserId,
            machines: f.reg.modules.machines,
          },
          userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, userId, 'member'),
        ),
      }) as unknown as FamilyState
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
    await f.store.superagent.upsertSuperagentThread({
      id: 'thread:b',
      ownerUserId: B,
      kind: 'global',
    })
    const tools = await buildSuperagentTools(
      { modules: f.reg.modules, repos: { list: async () => [] }, store: f.store, waitPollMs: 1 },
      '',
      asThreadId('thread:b'),
    )
    const tool = tools.find((entry) => entry.spec.name === 'list_sessions')!
    const listed = JSON.parse(await tool.run({})) as {
      sessionId: string
      snoozedUntil?: string | null
    }[]
    // A's snooze is not B's, and B has none yet.
    expect(listed.find((row) => row.sessionId === f.sessionId)).not.toHaveProperty('snoozedUntil')
    // Far in the future: the store drops a snooze whose time has passed by the
    // wall clock, and this read is not on the oracle's frozen clock.
    await f.sessions.state.setSnooze(
      f.sessions.serverWriter,
      f.b,
      f.sessionId,
      '2099-10-03T00:00:00.000Z',
    )
    expect(
      (JSON.parse(await tool.run({})) as typeof listed).find((row) => row.sessionId === f.sessionId)
        ?.snoozedUntil,
    ).toBe('2099-10-03T00:00:00.000Z')
    const anonymous = await buildSuperagentTools(
      { modules: f.reg.modules, repos: { list: async () => [] }, store: f.store, waitPollMs: 1 },
      '',
    )
    expect(await anonymous.find((entry) => entry.spec.name === 'list_sessions')!.run({})).toBe('[]')
  })

  it.each([
    'rename',
    'enroll',
    'revoke',
    'inventory',
  ] as const)('compares machine records and never recaptures sessions on %s', async (verb) => {
    const f = await fixture()
    const id = f.store.hostMachine!.id
    await f.sessions.flushBroadcasts()
    const before = await f.reg.changeLedger.cursor()
    const dirty = vi.spyOn(f.sessions.repository, 'markVolatileSessionDirty')
    const project = vi.spyOn(f.sessions.view, 'buildProjectionPass')
    if (verb === 'inventory')
      await f.reg.modules.machines.recordInventory(id, {
        os: 'linux',
        arch: 'x64',
        agents: [],
        tools: [],
      })
    if (verb === 'rename') await f.reg.modules.machines.renameMachine(id, 'Renamed')
    if (verb === 'enroll') await f.reg.modules.machines.ensureHostMachine('Enrolled')
    if (verb === 'revoke') await f.reg.modules.machines.revokeMachine(id)
    await f.sessions.flushBroadcasts()
    expect(dirty).not.toHaveBeenCalled()
    expect(project).not.toHaveBeenCalled()
    const changes = (await f.reg.changeLedger.changesSince(before)) ?? []
    expect(changes.filter((change) => change.entity === 'session')).toEqual([])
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
    await f.reg.modules.machines.renameMachine(machine, 'Renamed')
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
    await f.reg.modules.machines.setUpdateChannel(machine, 'dev')
    expect(dirty).not.toHaveBeenCalled()
    await f.reg.modules.machines.ensureHostMachine('Enrolled')
    expect(await f.reg.changeLedger.authority.snapshot('machine')).toContainEqual(
      expect.objectContaining({
        id: machine,
        name: 'Enrolled',
        loggedOutHarnesses: [],
        custodian: f.A,
      }),
    )
    await f.reg.modules.machines.revokeMachine(machine)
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
    await f.reg.modules.machines.recordInventory(f.store.hostMachine!.id, {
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
    await f.reg.modules.machines.recordInventory(f.store.hostMachine!.id, {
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
    await f.sessions.setSessionIssueId(f.sessions.serverWriter, f.sessionId, birth.id)
    const before = await f.sessions.sessionById(f.sessionId)
    expect(before).toMatchObject({ refRepoId: repoId, refSeq: birth.seq, refLetter: 'A' })
    const next = await f.reg.issues.crud.create(f.reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Next',
      startNow: false,
    })
    await f.sessions.setSessionIssueId(f.sessions.serverWriter, f.sessionId, next.id)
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
