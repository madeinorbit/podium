/**
 * THE LIVE DIRECTORY'S PROCESS PARTS (POD-9106): the settings, the bare-path answer (acceptance
 * 9, server side) and the operator take (design POD-9105 section 7).
 */
import type { WorkspaceId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { HostRefusal } from '../workspace-host'
import { bareLiveDialAnswer } from './bare-path'
import { FRONT_CONTRACT } from './front-contract'
import { liveDirectoryParts, operatorTake } from './process'

const SLOTS = JSON.stringify([
  { slot: 'm1', address: 'http://10.0.0.1:18790', base: 'https://podium.example/live/m1' },
  { slot: 'm2', address: 'http://10.0.0.2:18790', base: 'https://podium.example/live/m2/' },
])
const KEY = 'k'.repeat(40)
const WS = 'ws_000000000000000000000000001' as WorkspaceId

describe('liveDirectoryParts', () => {
  it('a hosted machine process finds its own slot by its advertised pipe address', () => {
    const parts = liveDirectoryParts({
      mode: 'hosted',
      runsMachine: true,
      env: {
        PODIUM_LIVE_SLOTS: SLOTS,
        PODIUM_LIVE_CONNECT_KEY: KEY,
        PODIUM_INTERNAL_URL: 'http://10.0.0.2:18790/',
      },
    })
    expect(parts.ownSlot).toBe('m2')
    expect(parts.ownBasePath).toBe('/live/m2')
    expect(parts.gate).toBeDefined()
    expect(parts.childEnv).toEqual({})
  })

  it('a hosted machine process not in the list fails its start', () => {
    expect(() =>
      liveDirectoryParts({
        mode: 'hosted',
        runsMachine: true,
        env: {
          PODIUM_LIVE_SLOTS: SLOTS,
          PODIUM_LIVE_CONNECT_KEY: KEY,
          PODIUM_INTERNAL_URL: 'http://10.0.0.9:18790',
        },
      }),
    ).toThrow(/PODIUM_LIVE_SLOTS/)
  })

  it('self-hosted makes a key for this start and hands it to its machine child', () => {
    const parent = liveDirectoryParts({ mode: 'self-hosted', runsMachine: false, env: {} })
    expect(parent.keys?.current.length).toBeGreaterThanOrEqual(32)
    const child = liveDirectoryParts({
      mode: 'self-hosted',
      runsMachine: true,
      env: parent.childEnv,
    })
    expect(child.keys).toEqual(parent.keys)
    expect(child.ownSlot).toBe('local')
    expect(child.gate).toBeDefined()
  })
})

describe('a live dial at the bare origin of a hosted deployment (acceptance 9, server side)', () => {
  it.each(['/daemon', '/machine'])('%s is told to update, with where from', async (path) => {
    const response = bareLiveDialAnswer(path, 'https://podium.example/install.sh')
    expect(response?.status).toBe(426)
    expect(response?.headers.get('link')).toBe('<https://podium.example/install.sh>; rel="update"')
    expect(await response?.text()).toMatch(
      /^Update required: .*\nUpgrade Required: this server speaks wire \d+ to \d+$/,
    )
  })

  it('/client is told to reload; other paths are not answered here', async () => {
    const response = bareLiveDialAnswer('/client', undefined)
    expect(response?.status).toBe(426)
    expect(await response?.json()).toMatchObject({ error: 'client_update_required' })
    expect(bareLiveDialAnswer('/trpc/x', undefined)).toBeUndefined()
    expect(bareLiveDialAnswer('/daemon', undefined)?.status).toBe(426)
  })
})

describe('operatorTake', () => {
  const hold = () => ({ release: vi.fn() })

  it('asks the holder to let go, then holds the workspace live here', async () => {
    const release = vi.fn(async () => ({ holder: 'h1', released: true }))
    const holds = [hold(), hold()]
    const holdLive = vi.fn(async () => holds)
    const answer = await operatorTake(
      {
        holderId: 'h2',
        pipe: { release },
        readLease: async () => ({ holder: 'h1', address: 'http://10.0.0.1:18790', epoch: 4 }),
        holdLive,
      },
      WS,
    )
    expect(answer).toEqual({ took: true, from: 'h1' })
    expect(release).toHaveBeenCalledWith(
      'http://10.0.0.1:18790',
      { workspaceId: WS, holder: 'h1' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(
      holdLive.mock.invocationCallOrder[0] as number,
    )
    // Released lingering, so the workspace stays loaded while its sockets redial here.
    for (const held of holds) expect(held.release).toHaveBeenCalledWith()
  })

  it('reports a lost race with the host refusal', async () => {
    const answer = await operatorTake(
      {
        holderId: 'h2',
        pipe: { release: async () => ({ holder: 'h1', released: false }) },
        readLease: async () => ({ holder: 'h1', address: 'http://10.0.0.1:18790', epoch: 4 }),
        holdLive: async () => {
          throw new HostRefusal('workspace_held_elsewhere', WS)
        },
      },
      WS,
    )
    expect(answer).toEqual({ took: false, from: 'h1', reason: 'workspace_held_elsewhere' })
  })

  it('a workspace this process holds already is taken', async () => {
    const holdLive = vi.fn()
    expect(
      await operatorTake(
        {
          holderId: 'h2',
          pipe: {},
          readLease: async () => ({ holder: 'h2', address: 'x', epoch: 1 }),
          holdLive,
        },
        WS,
      ),
    ).toEqual({ took: true, from: 'h2' })
    expect(holdLive).not.toHaveBeenCalled()
  })
})

describe('FRONT_CONTRACT', () => {
  it('names the live paths, the part and upload limits and the frame limit the front must pass', () => {
    expect(FRONT_CONTRACT.liveSocketPaths).toEqual(['/client', '/daemon', '/machine'])
    const limit = (prefix: string) =>
      FRONT_CONTRACT.body.byPrefix.find((entry) => entry.prefix === prefix)?.maxBytes
    expect(limit('/import/v1/parts/')).toBe(16 * 1024 * 1024)
    expect(limit('/import/v1/transcripts/')).toBe(16 * 1024 * 1024)
    expect(limit('/import/v1/transcript-inventory')).toBe(128 * 1024 * 1024)
    expect(FRONT_CONTRACT.body.machineUploadMaxBytes).toBe(4 * 1024 * 1024)
    expect(FRONT_CONTRACT.frames.daemonMaxBytes).toBeGreaterThanOrEqual(16 * 1024 * 1024)
    expect(FRONT_CONTRACT.refusedPaths).toContain('/operator')
  })
})
