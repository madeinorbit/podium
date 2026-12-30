import { reaction } from 'mobx'
import type { AnswerSignal } from './answer-refresh'
import { focusRefresh } from './answer-refresh'
import { here } from './lookup'
import type { MobxPool } from './pool'

/** Costs change at turn end and issue-stage transitions. Consume addressed pool
 * changes, so no reaction walks the task's historical sessions or the corpus. */
export function costRefresh(pool: MobxPool | null, root: string | null): AnswerSignal {
  return (changed) => {
    const related = (id: string | undefined | null): boolean => {
      if (root === null) return true
      const seen = new Set<string>()
      while (id && !seen.has(id)) {
        if (id === root) return true
        seen.add(id)
        id = pool ? here(pool.row('issue', id))?.parentId : undefined
      }
      return false
    }
    const stop = pool
      ? reaction(
          () => [pool.sessionAgentChanges, pool.issueStageChanges] as const,
          ([agents, stages], previous) => {
            if (stages !== previous[1] && stages.some((id) => related(id))) {
              changed()
              return
            }
            if (
              agents !== previous[0] &&
              agents.some((change) => {
                if (change.previous?.state !== 'working' || change.current?.state === 'working')
                  return false
                const issue = here(pool.row('session', change.sessionId))?.issueId
                return related(issue)
              })
            )
              changed()
          },
        )
      : () => {}
    const unfocus = focusRefresh(changed)
    return () => {
      stop()
      unfocus()
    }
  }
}
