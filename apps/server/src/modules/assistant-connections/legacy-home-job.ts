// LEGACY(remove-after: 2027-03): connections made before POD-9313 filed their tasks under a home issue; removing it needs every home retired, and a contract step for the two home columns.
/**
 * THE TASKS UNDER AN OLD HOME ISSUE ARE LIFTED, ONCE (POD-9313).
 *
 * A connection used to have a home issue in the workspace's first repository: its tasks were
 * sub-issues of it, whatever project they were in, and closing it paused the assistant. So a task
 * was not where its person looked for it. This job puts every task directly under such a home at
 * the top level of its own project, closes the empty home, and turns a home that was closed,
 * archived or deleted into the connection's own pause. The assistant still reaches its tasks: it
 * created them.
 *
 * WHEN. The migration that adds the columns schedules it a quarter of an hour later, when the
 * build before, which still files tasks under homes and reads the pause from them, no longer
 * runs. Until a home is lifted it pauses its connection as it did ({@link legacyHomePauses}),
 * also for a connection the old build made meanwhile. An import that brings such a connection
 * schedules it too (`store/workspace-package.ts`).
 *
 * ONE RUN, ONE CONNECTION, ONE TRANSACTION, with the mark that says it is done, so a second run
 * finds nothing to do. Ended connections are lifted too: their tasks sat in the same wrong place.
 */
import { composedLedgerOf } from '../../composed-ledger'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { LIFT_HOME_TASKS, legacyHomePauses } from './legacy-home'
import { scheduleReplyRecheck } from './recheck-refs'

export function defineLiftHomeTasksJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...LIFT_HOME_TASKS,
    maxItems: 1,
    run: async (ctx) => {
      const { store } = ctx
      const services = await ctx.services?.()
      if (store === undefined || services === undefined) {
        throw new Error(`${ctx.kind} runs where a workspace's api services are`)
      }
      const ledger = composedLedgerOf(store)
      if (!ledger) throw new Error(`${ctx.kind} requires the workspace ledger`)
      const writer = ledger.writes.system('issues.server')
      return await ctx.commit(
        async () => {
          const connection = await store.assistantConnections.withLegacyHome()
          if (!connection?.legacyHome) return false
          const { id, legacyHome: home } = connection
          const now = new Date().toISOString()
          const paused = await legacyHomePauses(store, connection)
          for (const task of await store.issues.liveChildrenOf([home]))
            await services.issues.hierarchy.reparent(writer, task.id, null)
          // A home somebody worked on is a task of its own by now, and stays open.
          const used =
            (await store.issues.getIssue(home))?.worktreePath != null ||
            (await store.sessions.findSessionsByIssueIds([home])).length > 0
          if (!paused && !used) await services.issues.crud.close(writer, home, 'cancelled')
          const pausedAt = connection.pausedAt ?? (paused ? now : null)
          await store.assistantConnections.retireHome(id, now, pausedAt)
          if (paused && connection.revokedAt === null) await scheduleReplyRecheck(store, id)
          return true
        },
        (lifted) => (lifted ? 'more' : 'done'),
      )
    },
  })
}

export const LIFT_HOME_TASKS_JOB = defineLiftHomeTasksJob()
