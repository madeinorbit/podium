import { describe, expect, it } from 'vitest'
import {
  formatPlanLimit,
  PlanLimitError,
  type PlanLimitReached,
  readPlanLimit,
} from './plan-limits'

describe('plan limit copy', () => {
  for (const [limit, allowed, current, expected] of [
    ['members', 3, 3, "This workspace's plan allows 3 members. It has 3."],
    ['machines', 2, 4, "This workspace's plan allows 2 machines. It has 4."],
    [
      'storedBytes',
      5_000_000_000,
      4_250_000_000,
      "This workspace's plan allows 5 GB of storage. It has 4.25.",
    ],
  ] as const) {
    for (const admin of [true, false])
      for (const withUrl of [true, false]) {
        it(`${limit}, ${admin ? 'admin' : 'member'}, ${withUrl ? 'with' : 'without'} upgrade URL`, () => {
          const body: PlanLimitReached = {
            code: 'plan_limit_reached',
            limit,
            allowed,
            current,
            ...(withUrl ? { upgradeUrl: 'https://plans.example/upgrade' } : {}),
          }
          const copy = formatPlanLimit({ data: { planLimit: body } }, admin)
          expect(copy?.message).toBe(
            admin ? expected : `${expected} Ask a workspace admin to upgrade.`,
          )
          expect(copy?.upgradeUrl).toBe(
            admin && withUrl ? 'https://plans.example/upgrade' : undefined,
          )
          expect(readPlanLimit(new PlanLimitError(body))).toEqual(body)
        })
      }
  }

  it('leaves suspension and ordinary failures alone, and refuses malformed counts and unsafe links', () => {
    expect(formatPlanLimit({ code: 'workspace_suspended' }, true)).toBeUndefined()
    expect(formatPlanLimit(new Error('offline'), false)).toBeUndefined()
    expect(
      readPlanLimit({ code: 'plan_limit_reached', limit: 'members', allowed: -1, current: 0 }),
    ).toBeUndefined()
    expect(
      formatPlanLimit(
        {
          code: 'plan_limit_reached',
          limit: 'members',
          allowed: 0,
          current: 1,
          upgradeUrl: 'javascript:alert(1)',
        },
        true,
      )?.upgradeUrl,
    ).toBeUndefined()
  })
})
