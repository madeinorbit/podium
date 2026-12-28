/**
 * THE CHECK OF A DAEMON'S FIRST FRAME (POD-8102 acceptance 4, design point 5). It leaves
 * credentials unchanged and refuses with the handshake's own refusal frame before any live
 * load. Pairing-code checks count in the shared database budget (POD-8731).
 */
import { asMachineId, asWorkspaceId, firstAdminMemberId } from '@podium/model'
import {
  DAEMON_WIRE_VERSION,
  type MachineChallenge,
  machineHelloTranscript,
} from '@podium/protocol'
import {
  machinePublicKeyWire,
  signWithMachine,
  verifyWithMachineKey,
} from '@podium/runtime/machine-credential'
import { mintSigningKeyPair } from '@podium/runtime/signing'
import { describe, expect, it, vi } from 'vitest'
import { PairingManager } from '../hub/pairing'
import { openTestStore } from '../test-support/open-test-store'
import {
  countStatements,
  expectArmed,
  expectConstantStatements,
  type StatementPin,
} from '../test-support/statement-count'
import {
  admitDaemonFrame,
  createDaemonAdmissionProof,
  type DaemonAdmissionStore,
} from './daemon-admission'
import {
  MAX_PENDING_DAEMONS_PER_ADDRESS,
  MAX_PENDING_DAEMONS_PER_WORKSPACE,
  PendingDaemonAdmissions,
} from './pending-daemon-admissions'

function storeWith(rows: {
  codes?: readonly string[]
  machines?: Record<
    string,
    { revokedAt?: number | null; supersededBy?: string; token?: string; publicKey?: string }
  >
}): DaemonAdmissionStore & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    workspaceId: asWorkspaceId('ws_admission'),
    database: {
      countedLimits: {
        count: async (attempts) =>
          attempts.map(({ scope, key }) => ({ scope, key, count: 1, lockedUntil: 0, due: null })),
      },
    },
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
        return row
          ? { id, revokedAt: row.revokedAt ?? null, supersededBy: row.supersededBy }
          : undefined
      }) as never,
      getMachineByToken: (async (id: string, token: string) => {
        reads.push(`token:${id}`)
        return rows.machines?.[id]?.token === token ? { id } : undefined
      }) as never,
      verifyMachineSignature: async (id, transcript, signature) => {
        reads.push(`signature:${id}`)
        const row = rows.machines?.[id]
        return (
          !!row?.publicKey &&
          !row.revokedAt &&
          verifyWithMachineKey(row.publicKey, transcript, signature)
        )
      },
    },
  }
}

const hello = (credential: unknown) => JSON.stringify({ type: 'peerHello', credential })
const keyHello = (machineHint: string, proof?: unknown) =>
  JSON.stringify({
    type: 'peerHello',
    v: DAEMON_WIRE_VERSION,
    peerRole: 'machine',
    caps: [],
    claims: { machineId: machineHint, hostname: 'box' },
    credential: { kind: 'machineKey', machineHint, ...(proof === undefined ? {} : { proof }) },
  })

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

  it('refuses the 121st pre-admission pairing peek in a minute without consuming the code', async () => {
    const store = await openTestStore(':memory:')
    try {
      const pairing = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
      const code = await pairing.mint({}, 1_000)
      const raw = hello({ kind: 'pairCode', code })
      const first = await countStatements(store, () => admitDaemonFrame(store, raw, 1_001))
      expect(first.result).toEqual({ admitted: true })
      expect(first.statements).toBe(3)
      for (let i = 1; i < 120; i++)
        expect(await admitDaemonFrame(store, raw, 1_001)).toEqual({ admitted: true })
      const refused = await countStatements(store, () => admitDaemonFrame(store, raw, 1_001))
      expect(refused.result).toMatchObject({
        admitted: false,
        reply: {
          type: 'peerHelloRejected',
          reason: 'auth-failed',
          message: 'invalid or expired code',
        },
      })
      expect(refused.statements).toBe(1)
      expect(await pairing.redeem(code, 1_001)).toBeUndefined()
      expect(await pairing.redeem(code, 61_001)).toEqual({})
    } finally {
      await store.close()
    }
  })

  it('charges unknown pre-admission codes to the same budget as manager peeks and redeems', async () => {
    const store = await openTestStore(':memory:')
    try {
      const pairing = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
      const code = await pairing.mint({}, 1_000)
      for (let i = 0; i < 119; i++)
        expect(
          await admitDaemonFrame(store, hello({ kind: 'pairCode', code: `wrong-${i}` }), 1_001),
        ).toMatchObject({ admitted: false, reply: { reason: 'auth-failed' } })
      expect(await new PairingManager({ store }).peek(code, 1_001)).toEqual({})
      expect(await admitDaemonFrame(store, hello({ kind: 'pairCode', code }), 1_001)).toMatchObject(
        {
          admitted: false,
          reply: { reason: 'auth-failed', message: 'invalid or expired code' },
        },
      )
      expect(await new PairingManager({ store }).redeem(code, 1_001)).toBeUndefined()
      expect(await pairing.redeem(code, 61_001)).toEqual({})
    } finally {
      await store.close()
    }
  })

  it.each([
    'valid',
    'wrong key',
    'unknown',
    'revoked',
    'superseded',
  ])('requires a nonce-bound key proof before admitting: %s', async (kind) => {
    const key = mintSigningKeyPair()
    const store = storeWith({
      machines:
        kind === 'unknown'
          ? {}
          : {
              m1: {
                publicKey: machinePublicKeyWire(key),
                ...(kind === 'revoked' ? { revokedAt: 1 } : {}),
                ...(kind === 'superseded' ? { supersededBy: 'm2' } : {}),
              },
            },
    })
    const proof = createDaemonAdmissionProof(store, {
      installationId: 'install',
      connectionId: 'connection',
    })
    const initial = await admitDaemonFrame(store, keyHello('m1'), Date.now(), proof)
    expect(initial).toMatchObject({ admitted: false, reply: { type: 'machineChallenge' } })
    expect(store.reads).toEqual([])
    const challenge = (initial as { reply: MachineChallenge }).reply
    const result = await admitDaemonFrame(
      store,
      keyHello('m1', {
        nonce: challenge.nonce,
        installationId: challenge.installationId,
        connectionId: challenge.connectionId,
        signature: signWithMachine(
          kind === 'wrong key' ? mintSigningKeyPair() : key,
          machineHelloTranscript(challenge),
        ),
      }),
      Date.now(),
      proof,
    )
    expect(result).toMatchObject(
      kind === 'valid'
        ? { admitted: true, challenge }
        : { admitted: false, reply: { reason: 'auth-failed' } },
    )
    expect(store.reads).toEqual(
      kind === 'valid' || kind === 'wrong key' ? ['machine:m1', 'signature:m1'] : ['machine:m1'],
    )
  })

  it('never admits a bare machine id without socket proof state', async () => {
    const store = storeWith({ machines: { m1: {} } })
    expect(await admitDaemonFrame(store, keyHello('m1'))).toMatchObject({
      admitted: false,
      reply: { reason: 'auth-failed' },
    })
    expect(store.reads).toEqual([])
  })

  it('pins a proven key to two reads and no writes beside 5 or 200 machines', async () => {
    const key = mintSigningKeyPair()
    const setup = async (size: number) => {
      const store = await openTestStore(':memory:')
      try {
        await store.transact(async () => {
          for (let i = 0; i < size; i++)
            await store.machines.enrollMachine({
              id: asMachineId(`m${i}`),
              name: 'box',
              hostname: 'box',
              credentialKind: 'ed25519',
              tokenHash: '',
              publicKey: machinePublicKeyWire(key),
              ownerUserId: firstAdminMemberId(),
              podiumManaged: true,
              assignment: { server: false, agentExecution: true },
              assignmentEvidence: { version: 1, source: 'test', requestId: 'admission-count' },
            })
        })
        const proof = createDaemonAdmissionProof(store, {
          installationId: 'install',
          connectionId: 'connection',
        })
        const initial = await admitDaemonFrame(store, keyHello('m1'), Date.now(), proof)
        if (initial.admitted || initial.reply.type !== 'machineChallenge')
          throw new Error('no challenge')
        const challenge = initial.reply
        const raw = keyHello('m1', {
          nonce: challenge.nonce,
          installationId: challenge.installationId,
          connectionId: challenge.connectionId,
          signature: signWithMachine(key, machineHelloTranscript(challenge)),
        })
        return { store, proof, raw }
      } catch (error) {
        await store.close()
        throw error
      }
    }
    const pin: StatementPin<Awaited<ReturnType<typeof setup>>> = {
      name: 'read-only daemon key admission',
      setup,
      target: ({ store }) => store,
      run: ({ store, proof, raw }) => admitDaemonFrame(store, raw, Date.now(), proof),
      check: (result) => {
        expect(result).toMatchObject({ admitted: true })
      },
      teardown: ({ store }) => store.close(),
    }
    const counts = await expectConstantStatements(pin, 2)
    for (const count of [counts.small, counts.large])
      for (const query of count.byQuery.keys()) expect(query).toMatch(/^select\b/i)
    await expectArmed(pin, 2, ({ store }, size) => {
      const verify = store.machines.verifyMachineSignature.bind(store.machines)
      const spy = vi
        .spyOn(store.machines, 'verifyMachineSignature')
        .mockImplementation(async (...args) => {
          for (let i = 0; i < size; i++) await store.machines.getMachine(`m${i}`)
          return verify(...args)
        })
      return () => spy.mockRestore()
    })
  })

  it('does not switch to a different credential after issuing a key challenge', async () => {
    const store = storeWith({ codes: ['good'], machines: { m1: { token: 't1' } } })
    const proof = createDaemonAdmissionProof(store, {
      installationId: 'install',
      connectionId: 'connection',
    })
    await admitDaemonFrame(store, keyHello('m1'), Date.now(), proof)
    for (const credential of [
      { kind: 'pairCode', code: 'good' },
      { kind: 'machineToken', machineHint: 'm1', token: 't1' },
    ])
      expect(await admitDaemonFrame(store, hello(credential), Date.now(), proof)).toMatchObject({
        admitted: false,
        reply: { reason: 'auth-failed' },
      })
    expect(store.reads).toEqual([])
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

  it('bounds one IPv6 /64 across its addresses, and a mapped IPv4 address with its IPv4', () => {
    const pending = new PendingDaemonAdmissions()
    const releases = []
    for (let i = 0; i < MAX_PENDING_DAEMONS_PER_ADDRESS; i++) {
      releases.push(pending.take(asWorkspaceId(`ws_${i}`), `2001:db8:1:2::${i}`)!)
      pending.take(asWorkspaceId(`ws_v4_${i}`), '192.0.2.1')
    }
    const other = asWorkspaceId('ws_other')
    expect(pending.take(other, '2001:db8:1:2:ffff::1')).toBeUndefined()
    expect(pending.take(other, '2001:db8:1:3::1')).toBeTypeOf('function')
    expect(pending.take(other, '::ffff:192.0.2.1')).toBeUndefined()
    for (const release of releases) release()
    expect(pending.take(other, '2001:db8:1:2:ffff::1')).toBeTypeOf('function')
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
