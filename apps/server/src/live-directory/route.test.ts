/**
 * `GET /live/where` (POD-9106; design POD-9105 sections 3 and 4): who may ask, and what each
 * edition answers.
 */
import { asUserId } from '@podium/model'
import {
  DAEMON_WIRE_VERSION,
  LiveWhereAnswer,
  LiveWhereUpdateRequired,
  liveWhereTranscript,
  MACHINE_PROOF_HEADER,
  machineKeyProofHeader,
  machinePairProofHeader,
  machineTokenProofHeader,
  type UpdateGrantMessage,
} from '@podium/protocol'
import {
  machinePublicKeyWire,
  signWithMachine,
  verifyWithMachineKey,
} from '@podium/runtime/machine-credential'
import { mintSigningKeyPair } from '@podium/runtime/signing'
import { describe, expect, it, vi } from 'vitest'
import { readConnectToken } from './connect-token'
import type { DirectoryPorts } from './directory'
import { answerLiveWhere, type DirectoryComposition } from './route'
import { liveSlots } from './slots'

const KEYS = { current: 'c'.repeat(40) }
const NOW = 1_800_000_000_000
const WS = 'ws_000000000000000000000000001'
const MACHINE = 'machine-1'
const key = mintSigningKeyPair()
const publicKey = machinePublicKeyWire(key)

function composition(
  over: { member?: boolean; holder?: string; address?: string; removed?: boolean } = {},
): DirectoryComposition & { proveCredential: ReturnType<typeof vi.fn> } {
  // The machine row accepts exactly the signature `key` makes and the token `secret`.
  const proveCredential = vi.fn(
    async (
      machineId: string,
      proof: { token: string } | { transcript: string; signature: string },
    ) => {
      const proven =
        machineId === MACHINE &&
        ('token' in proof
          ? proof.token === 'secret'
          : verifyWithMachineKey(publicKey, proof.transcript, proof.signature))
      return proven ? (over.removed ? 'removed' : 'proven') : 'refused'
    },
  )
  return {
    id: WS as never,
    memberOfRequest: (async () =>
      over.member
        ? { kind: 'member', memberId: asUserId('mem_1') }
        : { kind: 'unauthenticated' }) as never,
    store: {
      liveHolder: {
        read: async () => ({
          holder: over.holder ?? null,
          address: over.address ?? null,
          epoch: 1,
        }),
      },
      machines: { proveCredential } as never,
      updateRecovery: {} as never,
      settings: {} as never,
      machinePairingCodes: {
        peek: async (code: string) => (code === 'open-code' ? '{}' : undefined),
      } as never,
      workspaceId: WS as never,
      database: { countedLimits: { count: async () => [{ count: 1 }] } as never },
    },
    proveCredential,
  }
}

const UPDATE_GRANT: UpdateGrantMessage = {
  type: 'updateGrant',
  grantId: 'g1',
  issuedAt: 1000,
  target: {
    version: '0.4.1',
    critical: true,
    trust: 'instance',
    artifacts: { headless: { delivery: 'feed', platforms: {} } },
  },
}

const request = (query: string, headers: Record<string, string> = {}) =>
  new Request(`https://podium.example/live/where?workspace=${WS}${query}`, { headers })

const SLOTS = liveSlots([
  { slot: 'm1', address: 'http://10.0.0.1:18790', base: 'https://podium.example/live/m1' },
  { slot: 'm2', address: 'http://10.0.0.2:18790', base: 'https://podium.example/live/m2' },
])
const directory: DirectoryPorts = {
  slots: SLOTS,
  liveLimit: 10,
  heldPerAddress: async () => new Map([['http://10.0.0.1:18790', 3]]),
  ready: async () => true,
  holds: async () => true,
}
const hosted = { mode: 'hosted' as const, keys: KEYS, directory, now: () => NOW }

describe('GET /live/where', () => {
  it('a member gets the holder slot, its base and a token bound to slot, workspace and use', async () => {
    const response = await answerLiveWhere(
      request('&use=desktop-stream'),
      composition({ member: true, holder: 'h1', address: 'http://10.0.0.1:18790' }),
      hosted,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const answer = LiveWhereAnswer.parse(await response.json())
    expect(answer).toMatchObject({
      workspaceId: WS,
      slot: 'm1',
      base: 'https://podium.example/live/m1',
      expiresInMs: 60_000,
    })
    expect(readConnectToken(KEYS, answer.token, NOW)).toEqual({
      workspaceId: WS,
      slot: 'm1',
      principal: { kind: 'member', id: 'mem_1' },
      use: 'desktop-stream',
      expiresAtMs: NOW + 60_000,
    })
  })

  it('no holder: placed on the slot holding the fewest', async () => {
    const answer = await (
      await answerLiveWhere(request(''), composition({ member: true }), hosted)
    ).json()
    expect(answer.slot).toBe('m2')
  })

  it('a daemon proves its machine key over the selector it sent, within the skew', async () => {
    const signed = (issuedAtMs: number, selector = WS) =>
      machineKeyProofHeader({
        machineId: MACHINE,
        issuedAtMs,
        signature: signWithMachine(
          key,
          liveWhereTranscript({ machineId: MACHINE, selector, issuedAtMs }),
        ),
      })
    const ok = await answerLiveWhere(
      request('&use=daemon', { [MACHINE_PROOF_HEADER]: signed(NOW - 5_000) }),
      composition({ holder: 'h2', address: 'http://10.0.0.2:18790' }),
      hosted,
    )
    expect(ok.status).toBe(200)
    const token = readConnectToken(KEYS, (await ok.json()).token, NOW)
    expect(token).toMatchObject({ principal: { kind: 'machine', id: MACHINE }, use: 'daemon' })
    for (const header of [
      signed(NOW - 200_000), // outside the skew
      signed(NOW, 'ws_000000000000000000000000002'), // signed for another selector
      'key machine-1 nonsense',
      machineTokenProofHeader(MACHINE, 'wrong'),
    ]) {
      const refused = await answerLiveWhere(
        request('&use=daemon', { [MACHINE_PROOF_HEADER]: header }),
        composition({ holder: 'h2', address: 'http://10.0.0.2:18790' }),
        hosted,
      )
      expect(refused.status).toBe(404)
      expect(await refused.json()).toEqual({ error: 'workspace_not_found' })
    }
    const bearer = await answerLiveWhere(
      request('&use=machine', {
        [MACHINE_PROOF_HEADER]: machineTokenProofHeader(MACHINE, 'secret'),
      }),
      composition(),
      hosted,
    )
    expect(bearer.status).toBe(200)
  })

  it('tells a removed machine so only when it proves the credential it had', async () => {
    const signed = (signer: typeof key, issuedAtMs: number) =>
      machineKeyProofHeader({
        machineId: MACHINE,
        issuedAtMs,
        signature: signWithMachine(
          signer,
          liveWhereTranscript({ machineId: MACHINE, selector: WS, issuedAtMs }),
        ),
      })
    const ask = async (header: string) => {
      const response = await answerLiveWhere(
        request('&use=machine', { [MACHINE_PROOF_HEADER]: header }),
        composition({ removed: true }),
        hosted,
      )
      return { status: response.status, body: await response.json() }
    }
    // Still the unknown workspace's status and error, which every released machine reads.
    const removed = { status: 404, body: { error: 'workspace_not_found', machine: 'removed' } }
    expect(await ask(signed(key, NOW))).toEqual(removed)
    expect(await ask(machineTokenProofHeader(MACHINE, 'secret'))).toEqual(removed)
    for (const header of [
      signed(mintSigningKeyPair(), NOW), // the id without its key
      signed(key, NOW - 200_000), // outside the skew
      machineTokenProofHeader(MACHINE, 'wrong'),
      machinePairProofHeader(MACHINE, 'closed-code'),
    ])
      expect(await ask(header)).toEqual({ status: 404, body: { error: 'workspace_not_found' } })
  })

  it('a pairing machine with an open pair code gets a token for /machine only', async () => {
    const pair = (code: string, use: string) =>
      answerLiveWhere(
        request(`&use=${use}`, { [MACHINE_PROOF_HEADER]: machinePairProofHeader(MACHINE, code) }),
        composition(),
        hosted,
      )
    const ok = await pair('open-code', 'machine')
    expect(ok.status).toBe(200)
    expect(readConnectToken(KEYS, (await ok.json()).token, NOW)).toMatchObject({
      principal: { kind: 'pairing', id: MACHINE },
      use: 'machine',
    })
    expect((await pair('open-code', 'daemon')).status).toBe(404)
    expect((await pair('closed-code', 'machine')).status).toBe(404)
  })

  it('a machine below the wire window gets 426 with its update grant; above it, none', async () => {
    const grant = UPDATE_GRANT
    const updateGrant = vi.fn(async () => grant)
    const dial = (query: string) =>
      answerLiveWhere(
        request(`&use=daemon${query}`, {
          [MACHINE_PROOF_HEADER]: machineTokenProofHeader(MACHINE, 'secret'),
        }),
        composition(),
        { ...hosted, updateGrant },
      )
    const below = await dial(`&v=${DAEMON_WIRE_VERSION - 1}&vmin=1`)
    expect(below.status).toBe(426)
    expect(LiveWhereUpdateRequired.parse(await below.json())).toMatchObject({
      error: 'daemon_update_required',
      updateGrant: { grantId: 'g1' },
    })
    expect(updateGrant).toHaveBeenCalledWith(expect.anything(), MACHINE)
    const above = await dial(`&v=${DAEMON_WIRE_VERSION + 5}&vmin=${DAEMON_WIRE_VERSION + 5}`)
    expect(above.status).toBe(426)
    expect(await above.json()).not.toHaveProperty('updateGrant')
    expect((await dial(`&v=${DAEMON_WIRE_VERSION}`)).status).toBe(200)
    expect((await dial('')).status).toBe(200)
    expect(updateGrant).toHaveBeenCalledTimes(1)
    // A member's client app is judged by its own socket, not here.
    const member = await answerLiveWhere(
      request(`&v=${DAEMON_WIRE_VERSION - 1}`),
      composition({ member: true }),
      { ...hosted, updateGrant },
    )
    expect(member.status).toBe(200)
  })

  it('a caller that proves nothing gets what an unknown workspace answers', async () => {
    const response = await answerLiveWhere(request(''), composition(), hosted)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'workspace_not_found' })
  })

  it('refuses a repeated or unknown use and a malformed avoid', async () => {
    for (const query of ['&use=client&use=daemon', '&use=feed', '&avoid=M%201'])
      expect(
        (await answerLiveWhere(request(query), composition({ member: true }), hosted)).status,
      ).toBe(400)
  })

  it('no slot takes it: 503 server_at_capacity', async () => {
    const response = await answerLiveWhere(request(''), composition({ member: true }), {
      ...hosted,
      directory: { ...directory, ready: async () => false },
    })
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(await response.json()).toMatchObject({ error: 'server_at_capacity' })
  })

  it('a hosted process without keys or a slot list says so', async () => {
    for (const deps of [
      { mode: 'hosted' as const, keys: undefined, directory },
      { mode: 'hosted' as const, keys: KEYS },
    ]) {
      const response = await answerLiveWhere(request(''), composition({ member: true }), deps)
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ error: 'live_directory_unconfigured' })
    }
  })

  it('self-hosted answers its own origin and the one slot, with a token', async () => {
    const response = await answerLiveWhere(
      new Request('http://podium.local:18787/live/where', {
        headers: { 'x-forwarded-proto': 'https' },
      }),
      { ...composition({ member: true }), id: 'local' as never },
      { mode: 'self-hosted', keys: KEYS, trustedProxyHops: 1, now: () => NOW },
    )
    const answer = LiveWhereAnswer.parse(await response.json())
    expect(answer).toMatchObject({
      workspaceId: 'local',
      slot: 'local',
      base: 'https://podium.local:18787',
    })
    expect(readConnectToken(KEYS, answer.token, NOW)).toMatchObject({
      slot: 'local',
      use: 'client',
    })
  })
})
