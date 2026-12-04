/** Projector health is sampled at its old cadence, never on a runtime event write. */
import { createLogger } from '@podium/logger'
import { asUserId, type UserId } from '@podium/model'
import {
  PROJECTOR_LAG_CHECK_EVERY_MS,
  PROJECTOR_LAG_MAX_MS,
  PROJECTOR_LAG_MAX_ROWS,
  type ProjectorLagObservation,
} from '@podium/protocol'
import { asSystemWrite } from '../../plain-command-scope'
import type { JobRunContext } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { type EmitNoticeInput, NoticeService } from '../notices/emit'
import { PROJECTOR_LAG_JOB, type ProjectorLagState, ProjectorLagWatch } from './projector-lag'

const log = createLogger('server:housekeeping:projector-lag')
export const projectorLagNoticeKey = (projector: string): string => `projector-lagging:${projector}`
const HOUR_MS = 60 * 60_000
function roughDuration(ms: number): string {
  if (ms >= 2 * 24 * HOUR_MS) return `${Math.floor(ms / (24 * HOUR_MS))} days`
  if (ms >= 2 * HOUR_MS) return `${Math.floor(ms / HOUR_MS)} hours`
  return `${Math.max(1, Math.floor(ms / 60_000))} minutes`
}
export function projectorLagNotice(
  observed: ProjectorLagObservation,
  recipientUserId: UserId,
  nowMs: number,
): EmitNoticeInput {
  const since = Date.parse(observed.pendingSince ?? observed.cursorUpdatedAt)
  const waiting =
    observed.unprojectedRows > PROJECTOR_LAG_MAX_ROWS
      ? `more than ${PROJECTOR_LAG_MAX_ROWS.toLocaleString('en-US')}`
      : observed.unprojectedRows.toLocaleString('en-US')
  return {
    recipientUserId,
    kind: 'projector-lagging',
    subject: { kind: 'server', id: observed.projector },
    title: `The server's ${observed.projector} projection has stopped keeping up`,
    body:
      `Its oldest waiting event (${observed.pendingEventId ?? 'unknown'}) has waited ` +
      `${roughDuration(nowMs - since)}, and ${waiting} events wait behind it. ` +
      'Event retention waits for it, so the event log keeps growing and the server slows. ' +
      'The server log names the event it is stuck on.',
    dedupeKey: projectorLagNoticeKey(observed.projector),
  }
}

export async function runProjectorLag(
  ctx: JobRunContext<ProjectorLagState>,
  nowMs: number,
): Promise<undefined> {
  const store = ctx.store
  if (!store) throw new Error('projector lag requires a workspace')
  const watch = new ProjectorLagWatch(log, () => nowMs, ctx.payload)
  const next = nowMs + PROJECTOR_LAG_CHECK_EVERY_MS
  if (!watch.due(nowMs))
    return await ctx.commit(async () => {}, {
      again: { at: (ctx.payload.lastCheckAt ?? nowMs) + PROJECTOR_LAG_CHECK_EVERY_MS },
    })
  return await ctx.commit(async () => {
    // The sample, inbox rows, and next sample commit together. Losing this hold
    // rolls all of them back; a failed notice never consumes the verdict.
    const observed = watch.check(await store.housekeeping.projectorLagFacts(ctx.maxItems))
    const notices = new NoticeService({
      notices: store.notices,
      now: () => new Date(nowMs).toISOString(),
    })
    for (const observation of observed) {
      if (observation.state === 'caught-up') {
        await asSystemWrite(
          async () => await notices.resolveNotices(projectorLagNoticeKey(observation.projector)),
        )
      } else {
        const cursor = await store.events.runtimeEventProjectionCursor(observation.projector)
        if (observation.pendingEventId === null || cursor !== observation.lastEventId) continue
        const waitedMs = nowMs - Date.parse(observation.pendingSince ?? '')
        if (
          !(waitedMs >= PROJECTOR_LAG_MAX_MS) &&
          observation.unprojectedRows < PROJECTOR_LAG_MAX_ROWS
        )
          continue
        for (const admin of await store.users.activeAdminIds())
          await asSystemWrite(
            async () =>
              await notices.emitNotice(projectorLagNotice(observation, asUserId(admin), nowMs)),
          )
      }
      watch.applied(observation)
    }
    await scheduleJob(ctx.database, PROJECTOR_LAG_JOB, {
      workspaceId: store.workspaceId,
      key: ctx.key,
      payload: watch.serialize(),
      due: { at: next },
    })
  }, 'done')
}
