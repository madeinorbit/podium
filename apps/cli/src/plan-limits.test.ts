import { describe, expect, it, vi } from 'vitest'
import { cliPlanLimitMessage } from './plan-limits'

const refusal = {
  code: 'plan_limit_reached',
  limit: 'storedBytes',
  allowed: 5_000_000_000,
  current: 4_250_000_000,
  upgradeUrl: 'https://plans.example/upgrade',
}

describe('CLI plan refusals', () => {
  it('formats tRPC storage bytes and an admin upgrade URL', async () => {
    expect(await cliPlanLimitMessage({ data: { planLimit: refusal } }, async () => true)).toBe(
      "This workspace's plan allows 5 GB of storage. It has 4.25.\nUpgrade: https://plans.example/upgrade",
    )
  })
  it('uses the role resolved by the relay, without making another request', async () => {
    const readAdmin = vi.fn(async () => true)
    expect(
      await cliPlanLimitMessage({ planLimit: refusal, canUpgrade: false }, readAdmin),
    ).toContain('Ask a workspace admin to upgrade.')
    expect(readAdmin).not.toHaveBeenCalled()
  })
  it('leaves other failures unchanged and performs no role lookup', async () => {
    const readAdmin = vi.fn(async () => true)
    expect(await cliPlanLimitMessage(new Error('offline'), readAdmin)).toBeUndefined()
    expect(readAdmin).not.toHaveBeenCalled()
  })
})
