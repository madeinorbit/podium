/**
 * The hosted import job's reference (POD-9040; `job.ts` defines it): routes and the platform's
 * hook schedule it without loading the job's module.
 */
import { z } from 'zod'

export const WORKSPACE_IMPORT = {
  kind: 'workspace-import.run',
  lane: 'worker',
  payload: z.object({ workspaceId: z.string().min(1), grantId: z.string().min(1) }).strict(),
} as const
