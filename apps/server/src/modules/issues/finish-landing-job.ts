/**
 * A MERGED ISSUE IS CLOSED BY A JOB (POD-8067).
 *
 * An `issue.merge` command that succeeded stamps the issue (`landedAt`, `landedSha`) and
 * schedules this job, keyed by the issue, in the ONE transaction that ended the command
 * (`issue-git-commands.ts`). The stamp and the job row commit together, so a server that stops
 * right after the merge's result was applied still closes the issue: the job is the close and
 * its repair at once. The close is not done in the ending transaction: it writes session rows
 * (the closer's sessions are parked) and announces `issue.closed`, which an end handler may not.
 *
 * The run finishes the landing (`finishLanding`: the merged git state, then the close, with its
 * parks and the archive deadline the close schedules) and then the job's row. SAFE TO REPEAT: an
 * issue already closed, gone, or never stamped changes nothing. A request for a merge of a
 * stamped, still open issue schedules it again (`issue-git-commands.ts`).
 *
 * The close runs in the process that holds the workspace's composition (`needsMachineLink`),
 * as the other issue lifecycle jobs do until the close is written from rows (POD-7301).
 */
import { asIssueId, isIssueClosed } from '@podium/model'
import type { IssueRow, SessionStore } from '../../store'
import { type JobKindRef, type JobKinds, jobKinds, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

/** One row per issue (key: the issue id): a second schedule joins the first. */
export const ISSUE_FINISH_LANDING: JobKindRef<undefined> = Object.freeze({
  kind: 'issues.finish-landing',
  lane: 'machine-link',
  payload: NO_PAYLOAD,
})

/** Schedule the close of a stamped issue, due now, in the caller's transaction. */
export async function scheduleFinishLanding(store: SessionStore, issueId: string): Promise<void> {
  await scheduleJob(store.database, ISSUE_FINISH_LANDING, {
    workspaceId: store.workspaceId,
    key: issueId,
    payload: undefined,
  })
}

/** Whether a stamped issue still waits for its close. */
export const awaitsLandingClose = (row: IssueRow): boolean =>
  !row.deletedAt && !!row.landedAt && !isIssueClosed(row)

/** Declare the kind with `registry`; tests pass their own. */
export function defineFinishLandingJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...ISSUE_FINISH_LANDING,
    maxItems: 1,
    needsMachineLink: { removedBy: 'POD-7301' },
    retry: { limit: 10, baseMs: 5_000, maxMs: 10 * 60_000 },
    run: async (ctx) => {
      const store = ctx.store
      const machine = ctx.machine
      if (store === undefined || machine === undefined) {
        throw new Error(`${ctx.kind} needs its workspace's composition`)
      }
      const row = await store.issues.getIssue(asIssueId(ctx.key))
      if (row && awaitsLandingClose(row)) {
        // Idempotent: a row already stamped keeps its stamp; one already closed is not closed again.
        await machine.services.issues.gitWorkflow.finishLanding(row.id, row.landedSha ?? undefined)
      }
      return await ctx.commit(async () => undefined, 'done')
    },
  })
}

export const FINISH_LANDING_JOB = defineFinishLandingJob()
