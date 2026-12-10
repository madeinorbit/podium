/**
 * THE READ-ONLY CHECK OF A DAEMON'S FIRST FRAME (POD-8102 acceptance 4, design point 5). It reads
 * rows only, and refuses with the handshake's own refusal frame, before any live load.
 */
import { describe, expect, it } from 'vitest'
import { admitDaemonFrame, type DaemonAdmissionStore } from './daemon-admission'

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

  it('reads a legacy pair or hello as the handshake does, and refuses it in its own dialect', async () => {
    const store = storeWith({ codes: ['good'], machines: { m1: { token: 't1' } } })
    const legacyHello = (token: string) =>
      JSON.stringify({ type: 'hello', machineId: 'm1', token, hostname: 'h' })
    const legacyPair = (code: string) => JSON.stringify({ type: 'pair', code, hostname: 'h' })
    expect(await admitDaemonFrame(store, legacyHello('t1'))).toEqual({ admitted: true })
    expect(await admitDaemonFrame(store, legacyHello('t2'))).toMatchObject({
      admitted: false,
      reply: { type: 'helloRejected' },
    })
    expect(await admitDaemonFrame(store, legacyPair('good'))).toEqual({ admitted: true })
    expect(await admitDaemonFrame(store, legacyPair('bad'))).toMatchObject({
      admitted: false,
      reply: { type: 'pairRejected', reason: 'invalid or expired code' },
    })
    expect(store.reads).toEqual(['token:m1', 'token:m1', 'code:good', 'code:bad'])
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
