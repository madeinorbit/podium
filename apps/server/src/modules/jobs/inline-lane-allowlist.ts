/**
 * THE INLINE LANE ALLOWLIST (POD-7947; POD-6954 design 4.7).
 *
 * A background worker runs whole jobs, and a serving process is never asked to. A lane that a
 * serving process runs on its own loop anyway is a named, temporary exception: one line here,
 * lane → why and the task that ends it. A process starts such a lane only through this list
 * (`identity/identity-changes.ts`). An empty map is the goal, and the map is empty: lane
 * `identity` left it (POD-7954): a hosted root composes its seam into its background worker.
 */
import type { JobLane } from '../../store/jobs'

export interface InlineLaneException {
  readonly removedBy: string
  readonly reason: string
}

export const INLINE_LANE_ALLOWLIST: ReadonlyMap<JobLane, InlineLaneException> = new Map<
  JobLane,
  InlineLaneException
>()
