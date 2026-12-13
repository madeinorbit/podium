/**
 * ONE STEWARD POLL AS THE BACKGROUND WORKER RUNS IT: the `housekeeping.steward-poll` job, whose
 * finish advances the steward's cursor (POD-8659; `StewardService.tick`). A test that wants the
 * steward to read on runs this, not `ApiServices.runStewardTick`, which leaves the advance to the
 * job.
 */
import type { ApiServices } from '../api-services'
import { HOUSEKEEPING_JOBS } from '../modules/housekeeping/jobs'
import { housekeepingJob } from '../modules/housekeeping/schedule'
import { jobKinds } from '../modules/jobs/kinds'
import type { JobRunResult } from '../modules/jobs/runner'
import type { SessionStore } from '../store'
import { runJobNow } from './jobs'

void HOUSEKEEPING_JOBS

/** Run the workspace's steward poll once; `undefined` when another runner holds it. */
export async function runStewardPoll(
  store: SessionStore,
  services: ApiServices,
): Promise<JobRunResult | undefined> {
  return await runJobNow(store.database, jobKinds, {
    kind: housekeepingJob('steward-poll').kind,
    workspace: store.workspaceId,
    services: async () => services,
  })
}
