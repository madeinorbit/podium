import { asMachineId, asSessionId, asUserId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  currentReadScope,
  inExplicitReadScope,
  readScopeSlot,
} from '../../store/executor/read-scope'
import { EventBus } from '../bus'
import { NativeLoginService } from './native-login'

const SESSION = asSessionId('login-session')
const MACHINE = asMachineId('machine-a')
const OTHER_MACHINE = asMachineId('machine-b')
const OWNER = asUserId('user:operator')
const OTHER = asUserId('user:other-member')

function fixture(opts?: {
  otherMemberMachine?: boolean
  authorizerFor?: () => (machineId: typeof MACHINE) => string | undefined
}) {
  const bus = new EventBus()
  let login: 'in' | 'out' = 'out'
  const machine = () => ({
    id: MACHINE,
    name: 'Alpha',
    online: true,
    inventory: {
      os: 'linux',
      arch: 'x64',
      tools: [],
      agents: [
        { kind: 'codex', installed: true, login: { state: login } },
        { kind: 'claude-code', installed: true, login: { state: login } },
      ],
    },
  })
  const requestRefresh = vi.fn(async () => {})
  let spawned = 0
  const createSession = vi.fn(async () => ({
    sessionId: spawned++ === 0 ? SESSION : asSessionId(`login-session-${spawned}`),
    agentId: SESSION,
    harness: 'shell',
    model: null,
    effort: null,
    machine: 'Alpha',
    machineId: 'machine-a',
    accountId: null,
  }))
  const service = new NativeLoginService({
    bus,
    requestRefresh,
    machines: {
      listMachines: async () => [
        machine(),
        ...(opts?.otherMemberMachine ? [{ ...machine(), id: OTHER_MACHINE, name: 'Beta' }] : []),
      ],
    } as never,
    sessions: { createSession } as never,
    // SETUP ONLY (POD-3257 / spec rule 18): `authorize` became `authorizerFor`,
    // which resolves the owner once and returns the per-machine check.
    authorizerFor: opts?.authorizerFor ?? (() => () => undefined),
    cwdForMachine: () => '/repo',
    custodianOf: async (id) => (id === OTHER_MACHINE ? OTHER : OWNER),
  })
  return {
    bus,
    service,
    createSession,
    requestRefresh,
    setLogin: (state: 'in' | 'out') => (login = state),
  }
}

describe('NativeLoginService', () => {
  it('holds one grant snapshot for a login pass and re-reads on the next pass', async () => {
    let granted = true
    const grantSnapshot = readScopeSlot(() => granted)
    const f = fixture({
      authorizerFor: () => () => {
        const allowed = inExplicitReadScope() ? currentReadScope().slot(grantSnapshot) : granted
        granted = false
        return allowed ? undefined : 'fresh grant snapshot taken mid-pass'
      },
    })

    await expect(
      f.service.start({
        harness: 'codex',
        ownerUserId: OWNER,
      }),
    ).resolves.toMatchObject({ sessionId: SESSION, status: 'running' })
    await expect(
      f.service.start({
        harness: 'claude-code',
        machineId: MACHINE,
        ownerUserId: OWNER,
      }),
    ).rejects.toThrow('fresh grant snapshot taken mid-pass')
    expect(f.createSession).toHaveBeenCalledTimes(1)
  })

  it('starts one purpose-labelled shell PTY from the harness manifest lane', async () => {
    const f = fixture()
    const attempt = await f.service.start({
      harness: 'codex',
      machineId: MACHINE,
      ownerUserId: OWNER,
    })

    expect(attempt).toMatchObject({ sessionId: SESSION, machineName: 'Alpha', status: 'running' })
    expect(f.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'shell',
        loginHarness: 'codex',
        cwd: '/repo',
        title: 'codex login',
        machineId: 'machine-a',
      }),
    )
  })

  it('waits for the inventory report when the query answer arrives first', async () => {
    const f = fixture()
    await f.service.start({ harness: 'codex', ownerUserId: OWNER })
    f.bus.emit('session.exited', { sessionId: SESSION, code: 0 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.service.attempt(OWNER, 'codex')?.status).toBe('refreshing')
    f.setLogin('in')
    f.bus.emit('machine.metadataChanged', { machineId: MACHINE, inventory: true })
    await vi.waitFor(() => expect(f.service.attempt(OWNER, 'codex')?.status).toBe('succeeded'))
  })

  it('refreshes inventory on exit and reports the observed login result', async () => {
    const f = fixture()
    await f.service.start({ harness: 'codex', ownerUserId: OWNER })

    f.bus.emit('session.exited', { sessionId: SESSION, code: 0 })
    // The follow-up asks the inventory query for the member.
    expect(f.requestRefresh).toHaveBeenCalledWith('machine-a', OWNER)
    expect(f.service.attempt(OWNER, 'codex')?.status).toBe('refreshing')

    f.bus.emit('machine.metadataChanged', { machineId: asMachineId('machine-a') })
    expect(f.service.attempt(OWNER, 'codex')?.status).toBe('refreshing')

    f.setLogin('in')
    f.bus.emit('machine.metadataChanged', { machineId: asMachineId('machine-a'), inventory: true })
    await Promise.resolve()
    expect(f.service.attempt(OWNER, 'codex')?.status).toBe('succeeded')
  })

  it("never hands one user's running attempt to another user (POD-6360)", async () => {
    const f = fixture({ otherMemberMachine: true })
    const mine = await f.service.start({ harness: 'codex', ownerUserId: OWNER })
    // The same user asking again joins their own running attempt.
    await expect(f.service.start({ harness: 'codex', ownerUserId: OWNER })).resolves.toEqual(mine)
    expect(f.createSession).toHaveBeenCalledTimes(1)

    // Another user gets a terminal of their own, spawned as them.
    const theirs = await f.service.start({ harness: 'codex', ownerUserId: OTHER })
    expect(theirs.sessionId).not.toBe(mine.sessionId)
    expect(f.createSession).toHaveBeenCalledTimes(2)
    expect(f.createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerUserId: OTHER }),
    )
    expect(f.service.attempt(OTHER, 'codex')?.sessionId).toBe(theirs.sessionId)
    expect(f.service.attempt(OWNER, 'codex')?.sessionId).toBe(mine.sessionId)

    // Each exit settles only its own attempt.
    f.bus.emit('session.exited', { sessionId: theirs.sessionId, code: 1 })
    expect(f.service.attempt(OTHER, 'codex')?.status).toBe('failed')
    expect(f.service.attempt(OWNER, 'codex')?.status).toBe('running')
  })
})
