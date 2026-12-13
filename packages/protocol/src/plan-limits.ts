import { z } from 'zod'

/** A plan refusal on HTTP, tRPC and the agent relay. Storage values are bytes. */
export const PlanLimitBody = z.object({
  code: z.literal('plan_limit_reached'),
  limit: z.enum(['members', 'machines', 'storedBytes']),
  allowed: z.number().nonnegative(),
  current: z.number().nonnegative(),
  upgradeUrl: z.string().optional(),
})
export type PlanLimitBody = z.infer<typeof PlanLimitBody>
