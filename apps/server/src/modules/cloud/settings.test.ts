import { asUserId } from '@podium/model'
import { expect, it, vi } from 'vitest'
import type { CloudCapabilities } from '../../cloud-runtime'
import { cloudSettings, providerSummary } from './settings'

it('explains unavailable providers without passing diagnostics to clients', () => {
  const offer = { id: 'a', name: 'First', available: false, sizes: [] }
  expect(providerSummary({ ...offer, reason: 'image failed: diagnostic' })).toMatchObject({
    state: 'unavailable',
    reason: 'Sandbox image unavailable',
  })
  expect(providerSummary({ ...offer, reason: 'internal diagnostic' }).reason).toBe('Unavailable')
})

it('reads ordered provider states and plan limits only for a current human admin', async () => {
  const capabilities = vi.fn(
    async (): Promise<CloudCapabilities> => ({
      enabled: true,
      sizes: ['medium'],
      image: { harnesses: ['codex'] },
      providers: [
        { id: 'b', name: 'Second', available: false, sizes: [], reason: 'not configured' },
        { id: 'a', name: 'First', available: true, sizes: ['medium'] },
        { id: 'c', name: 'Third', available: false, sizes: ['medium'], reason: 'no capacity' },
      ],
    }),
  )
  const limits = {
    perMember: 5,
    awakePerMember: 2,
    awakePerWorkspace: 8,
    sizes: ['medium'],
  } as const
  const deps = {
    cloud: { configured: true, capabilities },
    githubApp: true,
    workspaceLimits: vi.fn(async () => ({ cloudMachines: limits })),
    isAdmin: vi.fn(async () => false),
  }
  const user = asUserId('person')
  const common = { githubApp: true, canSetSleepAfter: true }
  expect(await cloudSettings(deps, user)).toEqual(common)
  deps.isAdmin.mockResolvedValue(true)
  expect(await cloudSettings(deps, undefined)).toEqual(common)
  expect(capabilities).not.toHaveBeenCalled()
  expect(deps.workspaceLimits).not.toHaveBeenCalled()
  expect(await cloudSettings(deps, user)).toEqual({
    ...common,
    admin: {
      limits,
      providers: [
        { id: 'b', name: 'Second', sizes: [], state: 'not-configured' },
        { id: 'a', name: 'First', sizes: ['medium'], state: 'connected' },
        { id: 'c', name: 'Third', sizes: ['medium'], state: 'at-capacity' },
      ],
    },
  })
  capabilities.mockRejectedValueOnce(new Error('provider is offline'))
  expect(await cloudSettings(deps, user)).toEqual({
    ...common,
    admin: { limits, providers: null },
  })
})
