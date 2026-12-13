import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { workspaceLimitsOf, workspacePlanUsage } from './plan-limits'
import { appRouter } from './router'
import type { Context } from './trpc'

const WS = asWorkspaceId('ws_plan_report')

describe('workspace.limits', () => {
  it('returns null without a limiting plugin and never asks for counts', async () => {
    const unused = async (): Promise<never> => {
      throw new Error('must not read counts')
    }
    const call = appRouter.createCaller({
      workspace: {
        id: WS,
        planUsage: () =>
          workspacePlanUsage({
            limits: workspaceLimitsOf(undefined, WS),
            memberships: { list: unused },
            usage: unused,
          }),
      },
      capability: { role: 'member' },
    } as unknown as Context)
    expect(await call.workspace.limits()).toBeNull()
  })
  for (const role of ['admin', 'member'] as const)
    it(`lets a workspace ${role} read usage`, async () => {
      const usage = {
        limits: { members: 5, machines: 2, storedBytes: 5_000_000_000 },
        current: { members: 3, machines: 2, storedBytes: 4_250_000_000 },
      }
      const call = appRouter.createCaller({
        workspace: { id: WS, planUsage: async () => usage },
        capability: { role },
      } as unknown as Context)
      expect(await call.workspace.limits()).toEqual({ ...usage, canUpgrade: role === 'admin' })
    })
})
