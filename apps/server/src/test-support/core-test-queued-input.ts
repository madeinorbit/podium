/**
 * THE QUEUED INPUT RETRY INSIDE A CORE (POD-7916): queue text for a session through this
 * process's inbox, run or read the `sessions.queued-input` job, stop this process's local
 * refresh (as `quietBackgroundWork` does) or make it lose track of the change log (`all`).
 */
import { asMutationId, asSessionId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import { jobKinds } from '../modules/jobs/kinds'
import { localRefreshOf } from '../modules/local-refresh'
import { SYSTEM_INBOX_PRINCIPAL } from '../modules/sessions/inbox'
// This fixture can explicitly run the worker job in a process with no worker
// role, whose production boot deliberately does not load worker handlers.
import '../modules/sessions/queued-input-job'
import { QUEUED_INPUT_JOB, scheduleQueuedInputRetry } from '../modules/sessions/queued-input-retry'
import { runJobNow } from './jobs'

export type CoreQueuedInputOp =
  /** Queue `text` for the session under queue id `id`, as a system send does. */
  | { action: 'queue'; sessionId: string; text: string; id: string }
  /** Run the job once in this process, as the background worker would. */
  | { action: 'runJob' }
  /** The job row, or null. */
  | { action: 'job' }
  /** Remove the job row, as a finished run does. */
  | { action: 'clearJob' }
  /** Stop this process's local refresh until a listener registers again. */
  | { action: 'stopLocalRefresh' }
  /** This process's local refresh tells every listener that it lost track (`all`). */
  | { action: 'loseTrack' }

export function coreTestQueuedInput(registry: SessionRegistry) {
  const store = registry.sessionStore
  const workspace = store.workspaceId
  return async (op: CoreQueuedInputOp): Promise<unknown> => {
    if (op.action === 'queue') {
      const composition = composedLedgerOf(store)
      if (!composition) throw new Error('the queued input fixture needs the writing composition')
      const sessions = registry.live.sessions
      const sessionId = asSessionId(op.sessionId)
      // Entered as a send enters it: resident here for the call, held by its own machine's
      // process or not.
      return await sessions.residency.withSession(sessionId, 'test.queuedInput', async () =>
        sessions.inbox.queueText({
          writer: composition.writes.system('messages.delivery'),
          sessionId,
          text: op.text,
          mutationId: asMutationId(op.id),
          principal: SYSTEM_INBOX_PRINCIPAL,
          inputOrigin: 'system',
        }),
      )
    }
    if (op.action === 'runJob') {
      const result = await runJobNow(store.database, jobKinds, {
        kind: QUEUED_INPUT_JOB.kind,
        workspace,
      })
      return result ? { outcome: result.outcome, error: result.error ?? null } : null
    }
    if (op.action === 'job') {
      const row = await store.database.jobs.get(workspace, QUEUED_INPUT_JOB.kind, '')
      return row ? { ...row, now: Date.now() } : null
    }
    if (op.action === 'clearJob') {
      // Take the row and finish it as a run that found nothing does: the row leaves.
      await scheduleQueuedInputRetry(store, 0)
      const holder = 'core-test-clear'
      const claimed = await store.database.jobs.claim({
        workspace,
        kind: QUEUED_INPUT_JOB.kind,
        key: '',
        lane: 'worker',
        holder,
        holdMs: 10_000,
      })
      if (!claimed) throw new Error('the queued input job is held by a runner')
      await store.database.jobs.finish({ ...claimed, holder }, { kind: 'done' })
      return null
    }
    if (op.action === 'stopLocalRefresh') {
      await localRefreshOf(store).stopReading()
      return null
    }
    // The feed's own reaction to a log it can no longer read after its position.
    await (localRefreshOf(store) as unknown as { tellAll(): Promise<void> }).tellAll()
    return null
  }
}
