import { cleanup, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PlanAndLimits } from './PlanAndLimits'

const api = vi.hoisted(() => ({ limits: vi.fn() }))
vi.mock('expo-router', () => ({ useFocusEffect: (read: () => void) => useEffect(read, [read]) }))
vi.mock('../client/hooks', () => {
  const trpc = { workspace: { limits: { query: api.limits } } }
  return { useTrpc: () => trpc }
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('phone workspace limits', () => {
  it('shows members, machines and GB to a member without an upgrade action', async () => {
    api.limits.mockResolvedValue({
      limits: {
        members: 3,
        machines: 2,
        storedBytes: 5_000_000_000,
        upgradeUrl: 'https://plans.example/upgrade',
      },
      current: { members: 3, machines: 2, storedBytes: 4_250_000_000 },
      canUpgrade: false,
    })
    render(<PlanAndLimits />)
    await screen.findByText('Members 3 of 3')
    expect(screen.getByText('Machines 2 of 2')).toBeTruthy()
    expect(screen.getByText('Storage 4.25 of 5 GB')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Upgrade' })).toBeNull()
  })
})
