import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CURRENT_CONFIG_VERSION, loadConfig, saveConfig } from '@podium/runtime/config'
import { encodeJoin } from '@podium/runtime/join'
import { readOrCreateLocalMachineId, updateMachineState } from '@podium/runtime/local-machine'
import { ensureMachinePublicKey } from '@podium/runtime/setup-enrollment'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyJoinToken, readJoinToken } from './cli-join'

const priorStateDir = process.env.PODIUM_STATE_DIR!

async function* stdin(text: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(text)
}

describe('applyJoinToken', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-join-'))
    process.env.PODIUM_STATE_DIR = dir
  })
  afterEach(() => {
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  /** The join now asks the server where its UI is (PDM-34). Every case below is a
   *  server that does not answer, which is the self-hosted shape and must be
   *  indistinguishable from the behaviour before that call existed. */
  const serverIsUnreachable = () =>
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))

  it('writes a daemon config from a valid token', async () => {
    serverIsUnreachable()
    const token = encodeJoin({ v: 1, serverUrl: 'wss://h', pairCode: 'P1', name: 'vps' })
    await expect(applyJoinToken(token)).resolves.toEqual({ name: 'vps' })
    expect(loadConfig()).toEqual({
      configVersion: CURRENT_CONFIG_VERSION,
      mode: 'daemon',
      serverUrl: 'wss://h',
      pairCode: 'P1',
      persistence: 'systemd',
    })
  })
  it('preserves the update channel across a join (#20 — install.sh --channel edge --join)', async () => {
    serverIsUnreachable()
    saveConfig({ updateChannel: 'edge' })
    const token = encodeJoin({ v: 1, serverUrl: 'wss://h', pairCode: 'P1' })
    await applyJoinToken(token)
    expect(loadConfig().updateChannel).toBe('edge')
    expect(loadConfig().mode).toBe('daemon')
  })
  it('falls back to "this machine" when the token has no name', async () => {
    serverIsUnreachable()
    const token = encodeJoin({ v: 1, serverUrl: 'wss://h', pairCode: 'P1' })
    expect((await applyJoinToken(token)).name).toBe('this machine')
  })
  it('takes the id a cloud machine was given, and refuses it once paired under another', async () => {
    serverIsUnreachable()
    // The key comes first (`podium machine-key`), and stays the same key after the join.
    const key = ensureMachinePublicKey(dir)
    expect(key).toMatch(/^ed25519:[A-Za-z0-9_-]{43}$/)
    const cloud = (machineId: string) =>
      encodeJoin({ v: 1, serverUrl: 'wss://h', pairCode: `P-${machineId}`, machineId })

    // A daemon that ran before the join made an id nothing knows: it gives way.
    expect(readOrCreateLocalMachineId(dir)).not.toBe('cloud-1')
    await applyJoinToken(await readJoinToken('-', stdin(`${cloud('cloud-1')}\n`)))
    expect(readOrCreateLocalMachineId(dir)).toBe('cloud-1')
    expect(ensureMachinePublicKey(dir)).toBe(key)
    expect(loadConfig().pairCode).toBe('P-cloud-1')

    updateMachineState(dir, (machine) => {
      machine.supervisor = { machineId: machine.machineId, enrolledPublicKey: key }
    })
    await expect(applyJoinToken(cloud('cloud-2'))).rejects.toThrow('already paired')
    expect(readOrCreateLocalMachineId(dir)).toBe('cloud-1')
    expect(loadConfig().pairCode).toBe('P-cloud-1')
  })
  it('reads the token from stdin for a lone dash only, and refuses an empty one', async () => {
    await expect(readJoinToken('TOKEN', stdin('other'))).resolves.toBe('TOKEN')
    await expect(readJoinToken('-', stdin(' \n'))).rejects.toThrow('no token on stdin')
  })
  it('rejects a malformed token', async () => {
    await expect(applyJoinToken('garbage!')).rejects.toThrow()
  })

  /** PDM-34: a machine joined from the terminal must land in the same state as one
   *  joined from the setup screen — including knowing where the UI lives. */
  it('records the UI origin the joined server advertises', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ appUrl: 'https://app.meetpodium.com' }),
    } as Response)
    const token = encodeJoin({ v: 1, serverUrl: 'wss://api.meetpodium.com', pairCode: 'P1' })
    await applyJoinToken(token)
    expect(loadConfig().uiUrl).toBe('https://app.meetpodium.com')
  })

  /** POD-4533: the same join learns the installation identity, so the locator
   *  rescue is armed from the moment the box first points at its server. */
  it('records the installation identity the joined server advertises', async () => {
    const id = `pdm_${'a'.repeat(43)}`
    const key = `ed25519:${'B'.repeat(43)}`
    const body = { installationId: id, installationPublicKey: key }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      headers: new Headers(),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response)
    const token = encodeJoin({ v: 1, serverUrl: 'wss://api.example.com', pairCode: 'P1' })
    await applyJoinToken(token)
    expect(loadConfig()).toMatchObject({ installationId: id, installationPublicKey: key })
  })
})
