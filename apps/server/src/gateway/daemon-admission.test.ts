/**
 * THE READ-ONLY CHECK OF A DAEMON'S FIRST FRAME (POD-8102 acceptance 4, design point 5). It reads
 * rows only, and refuses with the handshake's own refusal frame, before any live load.
 */
import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { admitDaemonFrame, type DaemonAdmissionStore } from './daemon-admission'
import {
  MAX_PENDING_DAEMONS_PER_ADDRESS,
  MAX_PENDING_DAEMONS_PER_WORKSPACE,
  PendingDaemonAdmissions,
} from './pending-daemon-admissions'

function storeWith(rows: {
  codes?: readonly string[]
  machines?: Record<string, { revokedAt?: number | null; token?: string }>
}): DaemonAdmissionStore & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    machinePairingCodes: {
      peek: (async (code: string) => {
        reads.push(`code:${code}`)
        return rows.codes?.includes(code) ? { code } : undefined
      }) as never,
    },
    machines: {
      getMachine: (async (id: string) => {
        reads.push(`machine:${id}`)
        const row = rows.machines?.[id]
        return row ? { id, revokedAt: row.revokedAt ?? null } : undefined
      }) as never,
      getMachineByToken: (async (id: string, token: string) => {
        reads.push(`token:${id}`)
        return rows.machines?.[id]?.token === token ? { id } : undefined
      }) as never,
    },
  }
}

const hello = (credential: unknown) => JSON.stringify({ type: 'peerHello', credential })

describe('admitDaemonFrame', () => {
  it('admits a pairing code that exists, and refuses an unknown one with auth-failed', async () => {
    const store = storeWith({ codes: ['good'] })
    expect(await admitDaemonFrame(store, hello({ kind: 'pairCode', code: 'good' }))).toEqual({
      admitted: true,
    })
    expect(await admitDaemonFrame(store, hello({ kind: 'pairCode', code: 'bad' }))).toMatchObject({
      admitted: false,
      reply: { type: 'peerHelloRejected', reason: 'auth-failed' },
    })
    expect(store.reads).toEqual(['code:good', 'code:bad'])
  })

  it('admits an enrolled machine key and refuses an unknown or revoked machine', async () => {
    const store = storeWith({ machines: { m1: {}, m2: { revokedAt: 1 } } })
    const key = (machineHint: string) => hello({ kind: 'machineKey', machineHint })
    expect(await admitDaemonFrame(store, key('m1'))).toEqual({ admitted: true })
    for (const id of ['m2', 'm3']) {
      expect(await admitDaemonFrame(store, key(id))).toMatchObject({
        admitted: false,
        reply: { reason: 'auth-failed' },
      })
    }
  })

  it('checks a machine token against its machine', async () => {
    const store = storeWith({ machines: { m1: { token: 't1' } } })
    const token = (value: string) =>
      hello({ kind: 'machineToken', token: value, machineHint: 'm1' })
    expect(await admitDaemonFrame(store, token('t1'))).toEqual({ admitted: true })
    expect(await admitDaemonFrame(store, token('t2'))).toMatchObject({
      admitted: false,
      reply: { reason: 'auth-failed' },
    })
  })

  it('refuses unsupported credential kinds and tokens with no machine hint without reading', async () => {
    const store = storeWith({ machines: { m1: { token: 't1' } } })
    for (const credential of [
      { kind: 'unknown' },
      { kind: 'operatorChannel' },
      { kind: 'delegation' },
      { kind: 'machineToken', token: 't1' },
      { kind: 'machineToken', token: 't1', machineHint: null },
    ]) {
      expect(await admitDaemonFrame(store, hello(credential))).toMatchObject({
        admitted: false,
        reply: { type: 'peerHelloRejected', reason: 'auth-failed' },
      })
    }
    expect(store.reads).toEqual([])
  })

  it('tells a legacy pair or hello to update, in its own dialect, and reads nothing for it', async () => {
    const store = storeWith({ codes: ['good'], machines: { m1: { token: 't1' } } })
    const legacyHello = JSON.stringify({
      type: 'hello',
      machineId: 'm1',
      token: 't1',
      hostname: 'h',
    })
    const legacyPair = JSON.stringify({ type: 'pair', code: 'good', hostname: 'h' })
    expect(await admitDaemonFrame(store, legacyHello)).toEqual({
      admitted: false,
      reply: { type: 'helloRejected', reason: 'peer wire version too old' },
    })
    expect(await admitDaemonFrame(store, legacyPair)).toEqual({
      admitted: false,
      reply: { type: 'pairRejected', reason: 'peer wire version too old' },
    })
    expect(store.reads).toEqual([])
  })

  it('refuses a frame that is not a handshake, and reads nothing for it', async () => {
    const store = storeWith({})
    expect(await admitDaemonFrame(store, 'not json')).toMatchObject({
      reply: { reason: 'malformed-hello' },
    })
    expect(await admitDaemonFrame(store, JSON.stringify({ type: 'peerHello' }))).toMatchObject({
      reply: { reason: 'malformed-hello' },
    })
    expect(await admitDaemonFrame(store, Buffer.from('{}'))).toMatchObject({
      reply: { reason: 'unexpected-frame' },
    })
    expect(store.reads).toEqual([])
  })
})

describe('pending daemon reservations', () => {
  it('bounds one workspace across caller addresses and releases a reservation only once', () => {
    const pending = new PendingDaemonAdmissions()
    const workspace = asWorkspaceId('ws_pending')
    const reservations = []
    for (let i = 0; i < MAX_PENDING_DAEMONS_PER_WORKSPACE; i++)
      reservations.push(pending.take(workspace, `192.0.2.${i}`)!)
    expect(pending.take(workspace, '198.51.100.1')).toBeUndefined()
    reservations[0]!()
    reservations[0]!()
    expect(pending.take(workspace, '198.51.100.1')).toBeTypeOf('function')
    expect(pending.take(workspace, '198.51.100.2')).toBeUndefined()
    expect(pending.take(asWorkspaceId('ws_other'), '198.51.100.2')).toBeTypeOf('function')
  })

  it('bounds one caller across workspaces without consuming another caller’s budget', () => {
    const pending = new PendingDaemonAdmissions()
    const reservations = []
    for (let i = 0; i < MAX_PENDING_DAEMONS_PER_ADDRESS; i++)
      reservations.push(pending.take(asWorkspaceId(`ws_${i}`), '192.0.2.1')!)
    const other = asWorkspaceId('ws_other')
    expect(pending.take(other, '192.0.2.1')).toBeUndefined()
    expect(pending.take(other, '192.0.2.2')).toBeTypeOf('function')
    for (const release of reservations) release()
    expect(pending.take(other, '192.0.2.1')).toBeTypeOf('function')
  })
})
