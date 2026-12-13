/**
 * A MEMBER'S LOGIN IN A HARNESS'S OWN DIRECTORY (POD-6300, POD-6360), AS A ROW (POD-8117).
 *
 * The store has its ledger composed and nothing else (what an api process builds): the start
 * writes the attempt row and the login terminal's rows (its session and its first `session.run`)
 * in one transaction, and the exit and the machine's report move the row on where they arrive.
 */
import { asMachineId, asUserId, type Inventory, type SessionId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger, type LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import {
  currentReadScope,
  inExplicitReadScope,
  readScopeSlot,
} from '../../store/executor/read-scope'
import { memberFacts } from '../../store/fixtures/test-support'
import { openTestStore } from '../../test-support/open-test-store'
import { runCommandId } from '../sessions/run-command'
import {
  NATIVE_LOGIN_REPORT_NUDGE,
  NativeLoginService,
  nativeLoginInventoryReported,
  nativeLoginTerminalExited,
} from './native-login'

const MACHINE = asMachineId('machine-a')
const OTHER_MACHINE = asMachineId('machine-b')
const OWNER = asUserId('user:operator')
const OTHER = asUserId('user:other-member')

const inventory = (login: 'in' | 'out'): Inventory =>
  ({
    os: 'linux',
    arch: 'x64',
    tools: [],
    agents: [
      { kind: 'codex', installed: true, login: { state: login } },
      { kind: 'claude-code', installed: true, login: { state: login } },
    ],
  }) as Inventory

let store: SessionStore
let now: number
let ledger: LedgerComposition

beforeEach(async () => {
  store = await openTestStore(':memory:')
  for (const id of [OWNER, OTHER]) {
    await memberFacts(store).create(
      {
        id,
        displayName: id,
        role: 'member',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      'not-a-real-hash',
    )
  }
  for (const [id, owner, name] of [
    [MACHINE, OWNER, 'Alpha'],
    [OTHER_MACHINE, OTHER, 'Beta'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: `${id}.invalid`,
      tokenHash: `hash-${id}`,
      ownerUserId: owner,
    })
  }
  await store.attachChangeLog()
  ledger = composeWorkspaceLedger(store, { now: () => now }).ledger
  now = Date.now()
})

afterEach(async () => {
  await store.close()
})

function service(opts?: {
  otherMemberMachine?: boolean
  authorizerFor?: () => (machineId: typeof MACHINE) => string | undefined
}) {
  const machine = (id: typeof MACHINE, name: string) => ({
    id,
    name,
    online: true,
    inventory: inventory('out'),
  })
  return new NativeLoginService({
    store,
    ledger,
    machines: {
      listMachines: async () => [
        machine(MACHINE, 'Alpha'),
        ...(opts?.otherMemberMachine ? [machine(OTHER_MACHINE, 'Beta')] : []),
      ],
    } as never,
    // SETUP ONLY (POD-3257 / spec rule 18): `authorize` became `authorizerFor`,
    // which resolves the owner once and returns the per-machine check.
    authorizerFor: opts?.authorizerFor ?? (() => () => undefined),
    cwdForMachine: () => '/repo',
    custodianOf: async (id) => (id === OTHER_MACHINE ? OTHER : OWNER),
    now: () => now,
  })
}

const exited = async (sessionId: SessionId, code: number) =>
  await nativeLoginTerminalExited(store, sessionId, code, now)
const reported = async (login: 'in' | 'out') =>
  await store.transact(
    async () => await nativeLoginInventoryReported(store, MACHINE, inventory(login), now),
  )

describe('NativeLoginService', () => {
  it('holds one grant snapshot for a login pass and re-reads on the next pass', async () => {
    let granted = true
    const grantSnapshot = readScopeSlot(() => granted)
    const s = service({
      authorizerFor: () => () => {
        const allowed = inExplicitReadScope() ? currentReadScope().slot(grantSnapshot) : granted
        granted = false
        return allowed ? undefined : 'fresh grant snapshot taken mid-pass'
      },
    })
    await expect(s.start({ harness: 'codex', ownerUserId: OWNER })).resolves.toMatchObject({
      status: 'running',
    })
    await expect(
      s.start({ harness: 'claude-code', machineId: MACHINE, ownerUserId: OWNER }),
    ).rejects.toThrow('fresh grant snapshot taken mid-pass')
    expect(await store.nativeLogins.attemptOf(OWNER, 'claude-code')).toBeUndefined()
  })

  it('starts one purpose-labelled shell from rows: the attempt, the session and its run', async () => {
    const attempt = await service().start({
      harness: 'codex',
      machineId: MACHINE,
      ownerUserId: OWNER,
    })
    expect(attempt).toMatchObject({ machineId: MACHINE, machineName: 'Alpha', status: 'running' })
    expect(await store.sessions.getSession(attempt.sessionId)).toMatchObject({
      agentKind: 'shell',
      cwd: '/repo',
      title: 'codex login',
      machineId: MACHINE,
      ownerUserId: OWNER,
    })
    const run = await store.machineCommands.get(runCommandId.forFirstStart(attempt.sessionId))
    expect(JSON.parse(run?.bodyJson ?? 'null').wish.firstStart.loginHarness).toBe('codex')
    expect(await store.nativeLogins.attemptOf(OWNER, 'codex')).toMatchObject({
      sessionId: attempt.sessionId,
      state: 'running',
    })
  })

  it('exit 0 waits for the inventory and asks for it; the report with a login succeeds it', async () => {
    const s = service()
    const attempt = await s.start({ harness: 'codex', ownerUserId: OWNER })
    await exited(attempt.sessionId, 0)
    expect((await s.attempt(OWNER, 'codex'))?.status).toBe('refreshing')
    expect(
      (await store.machineNudges.ofMachines([MACHINE])).some(
        (n) => n.topic === NATIVE_LOGIN_REPORT_NUDGE,
      ),
    ).toBe(true)
    await reported('in')
    expect((await s.attempt(OWNER, 'codex'))?.status).toBe('succeeded')
    // A repeated exit or report changes nothing.
    await exited(attempt.sessionId, 1)
    await reported('out')
    expect((await s.attempt(OWNER, 'codex'))?.status).toBe('succeeded')
  })

  it('exit 0 and a report still logged out fails it; exit not 0 fails it with the code', async () => {
    const s = service()
    const first = await s.start({ harness: 'codex', ownerUserId: OWNER })
    await exited(first.sessionId, 0)
    await reported('out')
    expect(await s.attempt(OWNER, 'codex')).toMatchObject({
      status: 'failed',
      error: 'login command finished but the refreshed inventory is still logged out',
    })
    // A failed login is replaced by the next start.
    const second = await s.start({ harness: 'codex', ownerUserId: OWNER })
    expect(second.sessionId).not.toBe(first.sessionId)
    await exited(second.sessionId, 2)
    expect(await s.attempt(OWNER, 'codex')).toMatchObject({
      status: 'failed',
      error: 'login command exited 2',
    })
  })

  it("never hands one user's running attempt to another user (POD-6360)", async () => {
    const s = service({ otherMemberMachine: true })
    const mine = await s.start({ harness: 'codex', ownerUserId: OWNER })
    // The same user asking again joins their own running attempt.
    await expect(s.start({ harness: 'codex', ownerUserId: OWNER })).resolves.toEqual(mine)
    // Another user gets a terminal of their own, spawned as them, on their own machine.
    const theirs = await s.start({ harness: 'codex', ownerUserId: OTHER })
    expect(theirs.sessionId).not.toBe(mine.sessionId)
    expect((await store.sessions.getSession(theirs.sessionId))?.ownerUserId).toBe(OTHER)
    expect((await s.attempt(OTHER, 'codex'))?.sessionId).toBe(theirs.sessionId)
    expect((await s.attempt(OWNER, 'codex'))?.sessionId).toBe(mine.sessionId)
    // Each exit settles only its own attempt.
    await exited(theirs.sessionId, 1)
    expect((await s.attempt(OTHER, 'codex'))?.status).toBe('failed')
    expect((await s.attempt(OWNER, 'codex'))?.status).toBe('running')
  })
})
