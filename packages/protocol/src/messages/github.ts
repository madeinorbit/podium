import { z } from 'zod'

/** Public GitHub CLI readiness. Authentication material never crosses this boundary. */
export const GitHubCliStatusWire = z.discriminatedUnion('state', [
  z.object({ state: z.literal('missing') }),
  z.object({ state: z.literal('logged-out') }),
  z.object({ state: z.literal('ready'), login: z.string().min(1).optional() }),
])
export type GitHubCliStatusWire = z.infer<typeof GitHubCliStatusWire>

/** A repository the current `gh` account may clone. */
export const GitHubRepositoryWire = z.object({
  nameWithOwner: z.string().min(3),
  description: z.string().nullable(),
  isPrivate: z.boolean(),
  url: z.string().url(),
  pushedAt: z.string().datetime().nullable(),
})
export type GitHubRepositoryWire = z.infer<typeof GitHubRepositoryWire>
