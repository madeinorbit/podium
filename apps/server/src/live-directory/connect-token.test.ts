/**
 * THE CONNECT TOKEN (POD-9106; design POD-9105 section 4).
 */
import { FIRST_DIRECTORY_DAEMON_WIRE_VERSION } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import {
  connectKeysFromEnv,
  createConnectGate,
  dialWorkspace,
  helloPredatesDirectory,
  mintConnectToken,
  readConnectToken,
  useOfLivePath,
} from './connect-token'

const KEYS = { current: 'a'.repeat(40) }
const CLAIMS = {
  workspaceId: 'ws_000000000000000000000000001',
  slot: 'm1',
  principal: { kind: 'member' as const, id: 'mem_1' },
  use: 'client' as const,
}

describe('mint and read', () => {
  it('reads back what it signed, within its life', () => {
    const { token, expiresInMs } = mintConnectToken(KEYS, CLAIMS, 1_000)
    expect(expiresInMs).toBe(60_000)
    expect(readConnectToken(KEYS, token, 1_000)).toEqual({ ...CLAIMS, expiresAtMs: 61_000 })
    expect(readConnectToken(KEYS, token, 61_000)).toBe('expired')
  })

  it('refuses another key, a changed payload and junk; accepts the previous key in a rotation', () => {
    const { token } = mintConnectToken(KEYS, CLAIMS, 0)
    expect(readConnectToken({ current: 'b'.repeat(40) }, token, 0)).toBe('signature')
    expect(readConnectToken({ current: 'b'.repeat(40), previous: KEYS.current }, token, 0)).toEqual(
      expect.objectContaining({ slot: 'm1' }),
    )
    const [v, payload, mac] = token.split('.')
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload as string, 'base64url').toString()),
        s: 'm2',
      }),
    ).toString('base64url')
    expect(readConnectToken(KEYS, `${v}.${forged}.${mac}`, 0)).toBe('signature')
    expect(readConnectToken(KEYS, 'nonsense', 0)).toBe('malformed')
  })

  it('keys: at least 32 characters, a previous one only beside a current one', () => {
    expect(connectKeysFromEnv({})).toBeUndefined()
    expect(() => connectKeysFromEnv({ PODIUM_LIVE_CONNECT_KEY: 'short' })).toThrow()
    expect(() => connectKeysFromEnv({ PODIUM_LIVE_CONNECT_KEY_PREVIOUS: 'x'.repeat(40) })).toThrow()
    expect(connectKeysFromEnv({ PODIUM_LIVE_CONNECT_KEY: 'x'.repeat(40) })).toEqual({
      current: 'x'.repeat(40),
    })
  })
})

describe('a pairing token', () => {
  it('opens /machine only', () => {
    const gate = createConnectGate({ keys: KEYS, slot: 'm1', edition: 'hosted' })
    const dial = (path: string, use: 'machine' | 'daemon') => {
      const { token } = mintConnectToken(
        KEYS,
        { ...CLAIMS, principal: { kind: 'pairing', id: 'machine-1' }, use },
        Date.now(),
      )
      return gate.check(
        new Request(`https://podium.example${path}?workspace=${CLAIMS.workspaceId}&t=${token}`),
        path,
      )
    }
    expect(dial('/machine', 'machine')).toBeUndefined()
    expect(dial('/daemon', 'daemon')?.status).toBe(401)
  })
})

describe('a self-hosted daemon from before the directory (LEGACY, design section 9)', () => {
  it('dials /daemon and /machine without a token, marked for its hello check; nothing else does', () => {
    const gate = (edition: 'self-hosted' | 'hosted') =>
      createConnectGate({ keys: KEYS, slot: 'local', edition })
    const at = (path: string) => new Request(`https://podium.example${path}`)
    for (const path of ['/daemon', '/machine']) {
      expect(gate('self-hosted').check(at(path), path)).toBeUndefined()
      expect(gate('self-hosted').legacyDial(at(path), path)).toBe(true)
      expect(gate('hosted').check(at(path), path)?.status).toBe(401)
    }
    expect(gate('self-hosted').check(at('/client'), '/client')?.status).toBe(426)
    expect(gate('self-hosted').legacyDial(at('/client'), '/client')).toBe(false)
    const { token } = mintConnectToken(
      KEYS,
      { ...CLAIMS, slot: 'local', use: 'daemon' },
      Date.now(),
    )
    expect(gate('self-hosted').legacyDial(at(`/daemon?t=${token}`), '/daemon')).toBe(false)
  })

  it('its hello must offer a wire version from before the directory', () => {
    const old = FIRST_DIRECTORY_DAEMON_WIRE_VERSION - 1
    expect(helloPredatesDirectory(JSON.stringify({ type: 'peerHello', v: old }))).toBe(true)
    expect(
      helloPredatesDirectory(
        Buffer.from(JSON.stringify({ type: 'peerHello', v: FIRST_DIRECTORY_DAEMON_WIRE_VERSION })),
      ),
    ).toBe(false)
    // Not an envelope hello: left to the daemon admission, which refuses or answers it.
    expect(helloPredatesDirectory('{"type":"hello"}')).toBe(true)
    expect(helloPredatesDirectory('nonsense')).toBe(true)
  })
})

describe('the live paths', () => {
  it('names the use of each path; a desktop view needs no token', () => {
    expect(useOfLivePath('/client')).toBe('client')
    expect(useOfLivePath('/daemon')).toBe('daemon')
    expect(useOfLivePath('/machine')).toBe('machine')
    expect(useOfLivePath('/desktop-stream/attach')).toBe('desktop-stream')
    expect(useOfLivePath('/desktop-stream/view/abc/session/s/')).toBeUndefined()
    expect(useOfLivePath('/trpc/x')).toBeUndefined()
  })

  it('the workspace a dial selects: one id on hosted, the one workspace on self-hosted', () => {
    const at = (url: string, headers: Record<string, string> = {}) =>
      new Request(`https://podium.example${url}`, { headers })
    expect(dialWorkspace(at('/client?workspace=ws_a'), 'hosted')).toBe('ws_a')
    expect(
      dialWorkspace(at('/client?workspace=ws_a', { 'Podium-Workspace-Id': 'ws_b' }), 'hosted'),
    ).toBeUndefined()
    expect(
      dialWorkspace(at('/client', { 'Podium-Workspace': 'my-slug' }), 'hosted'),
    ).toBeUndefined()
    expect(dialWorkspace(at('/client'), 'self-hosted')).toBe('local')
  })

  it('the gate passes every path that is not live', () => {
    const gate = createConnectGate({ keys: KEYS, slot: 'm1', edition: 'hosted' })
    expect(gate.check(new Request('https://podium.example/trpc/x'), '/trpc/x')).toBeUndefined()
    expect(gate.check(new Request('https://podium.example/client'), '/client')?.status).toBe(426)
    expect(gate.check(new Request('https://podium.example/daemon'), '/daemon')?.status).toBe(401)
  })
})
