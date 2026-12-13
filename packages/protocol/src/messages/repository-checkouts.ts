/** Registered repositories watched by the machine, and their changed checkout values. */
import {
  boundedArray,
  GitRepositoryWire,
  GitWorktreeWire,
  WIRE_FRAME_LIST_MAX,
} from '@podium/model'
import { z } from 'zod'

export const REGISTERED_REPOSITORIES_SETTING_KEY = 'registered-repositories' as const

export const RegisteredRepositoriesSetting = z.object({ roots: z.array(z.string().min(1)) })
export type RegisteredRepositoriesSetting = z.infer<typeof RegisteredRepositoriesSetting>

/** Commits move too often to be a checkout change. Neither root nor worktrees carry a SHA. */
export const RepositoryCheckoutsReport = z.union([
  GitRepositoryWire.omit({ headSha: true, machineId: true, repoId: true }).extend({
    worktrees: boundedArray(GitWorktreeWire.omit({ headSha: true }), WIRE_FRAME_LIST_MAX),
  }),
  z.object({ path: z.string().min(1), missing: z.literal(true) }),
])
export type RepositoryCheckoutsReport = z.infer<typeof RepositoryCheckoutsReport>

/** Room for hundreds of checkouts, including long paths and branch names. */
export const REPOSITORY_CHECKOUTS_REPORT_MAX_BYTES = 256 * 1024
