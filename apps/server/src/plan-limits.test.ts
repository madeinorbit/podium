/**
 * The plan limits a workspace's plugins answer (POD-8439): how several answers merge, how a
 * failing plugin refuses, and the one refusal every transport gives.
 */
import { asWorkspaceId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { describe, expect, it } from 'vitest'
import { brandedRefusalInPlaceOfFault } from './client-error-diagnostics'
import {
  LimitsUnavailable,
  PlanLimitReached,
  planLimitAnswer,
  resolvePlanLimits,
  workspacePlanUsage,
} from './plan-limits'
import type { PodiumPlugin, WorkspaceLimits } from './plugins'
import { errorShapeWithCause } from './trpc'

const WS = asWorkspaceId('ws_plan_limits')

const plugin = (
  name: string,
  answer: (id: string) => Promise<WorkspaceLimits | null>,
): PodiumPlugin => ({ name, register: () => undefined, workspaceLimits: answer })

describe('plan limits from the plugins', () => {
  it('does not read usage or memberships without limits', async () => {
    const unused = async (): Promise<never> => {
      throw new Error('must not read')
    }
    expect(
      await workspacePlanUsage({
        limits: async () => null,
        memberships: { list: unused },
        usage: unused,
      }),
    ).toBeNull()
  })

  it('counts active and invited memberships through identity, and reads saved storage usage', async () => {
    const limits = { members: 5, machines: 2, storedBytes: 1_000_000_000 }
    expect(
      await workspacePlanUsage({
        limits: async () => limits,
        memberships: {
          list: async () =>
            ['active', 'invited', 'disabled', 'removed'].map((status) => ({ status })),
        },
        usage: async () => ({ machines: 2, storedBytes: 750_000_000 }),
      }),
    ).toEqual({ limits, current: { members: 2, machines: 2, storedBytes: 750_000_000 } })
  })
  it('no plugin, or none that limits, is no limit', async () => {
    expect(await resolvePlanLimits(undefined, WS)).toBeNull()
    expect(await resolvePlanLimits([{ name: 'plain', register: () => undefined }], WS)).toBeNull()
    expect(await resolvePlanLimits([plugin('open', async () => null)], WS)).toBeNull()
  })

  it('asks for the named workspace; the smallest value of each field wins', async () => {
    const asked: string[] = []
    const limits = await resolvePlanLimits(
      [
        plugin('a', async (id) => {
          asked.push(id)
          return { members: 5, machines: 2, upgradeUrl: 'https://plans.example/a' }
        }),
        plugin('b', async () => null),
        plugin('c', async () => ({ members: 3, storedBytes: 1000 })),
      ],
      WS,
    )
    expect(asked).toEqual([WS])
    expect(limits).toEqual({
      members: 3,
      machines: 2,
      storedBytes: 1000,
      upgradeUrl: 'https://plans.example/a',
    })
  })

  it('a plugin that throws, or answers a limit that is not a count, refuses', async () => {
    await expect(
      resolvePlanLimits(
        [
          plugin('down', async () => {
            throw new Error('catalog down')
          }),
        ],
        WS,
      ),
    ).rejects.toBeInstanceOf(LimitsUnavailable)
    for (const machines of [-1, 1.5, Number.NaN])
      await expect(
        resolvePlanLimits([plugin('odd', async () => ({ machines }))], WS),
      ).rejects.toBeInstanceOf(LimitsUnavailable)
  })
})

describe('the refusal of a reached limit', () => {
  const reached = new PlanLimitReached('members', 3, 3, 'https://plans.example/up')

  it('names the limit in plain words', () => {
    expect(reached.message).toBe("This workspace's plan allows 3 members.")
    expect(new PlanLimitReached('machines', 1, 1).message).toBe(
      "This workspace's plan allows 1 machine.",
    )
  })

  it('answers HTTP 403 with the body, and 503 when the limits are unavailable', () => {
    expect(planLimitAnswer(reached)).toEqual({
      status: 403,
      body: {
        error: "This workspace's plan allows 3 members.",
        code: 'plan_limit_reached',
        limit: 'members',
        allowed: 3,
        current: 3,
        upgradeUrl: 'https://plans.example/up',
      },
    })
    expect(planLimitAnswer(new LimitsUnavailable())).toMatchObject({
      status: 503,
      body: { code: 'limits_unavailable' },
    })
    expect(planLimitAnswer(new Error('other'))).toBeUndefined()
  })

  it('answers tRPC FORBIDDEN with the same body in data.planLimit', () => {
    // A plain throw inside a procedure: tRPC wraps it as a fault, the brand restores the code.
    const answered = brandedRefusalInPlaceOfFault(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: reached }),
    )
    expect(answered?.code).toBe('FORBIDDEN')
    expect(answered?.message).toBe(reached.message)
    const data: Record<string, unknown> = { code: 'FORBIDDEN', httpStatus: 403 }
    const shape = errorShapeWithCause({ message: reached.message, data }, answered ?? {}, false)
    expect(shape.data.planLimit).toEqual(reached.body())
    const unavailable = brandedRefusalInPlaceOfFault(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: new LimitsUnavailable() }),
    )
    expect(unavailable?.code).toBe('SERVICE_UNAVAILABLE')
    expect(
      errorShapeWithCause(
        { message: '', data: {} as Record<string, unknown> },
        unavailable ?? {},
        false,
      ).data.planLimit,
    ).toEqual({ code: 'limits_unavailable' })
  })
})
