import { autorun } from 'mobx'
import { headerView } from './header-views'
import type { MobxPool } from './pool'
import { worklistView } from './worklist/view-model'

/** Temporary observers over the existing models, released when the completed
 * tree commits. No row or computed answer is saved outside its model. */
export function prepareStartup(
  pool: MobxPool,
  yieldToHost: () => Promise<void>,
  options: { readonly header?: boolean; readonly issueIds: readonly string[] },
): { ready: Promise<void>; release(): Promise<void>; dispose(): void } {
  const stops: (() => void)[] = []
  let disposed = false
  let releasing: Promise<void> | undefined
  const dispose = () => {
    disposed = true
    while (stops.length) stops.pop()?.()
  }
  const release = (): Promise<void> => {
    if (releasing) return releasing
    disposed = true
    releasing = Promise.resolve()
      .then(async () => {
        while (stops.length) {
          for (let at = 0; at < 32 && stops.length; at++) stops.pop()?.()
          if (stops.length) await yieldToHost()
        }
      })
      .catch((error) => {
        dispose()
        throw error
      })
    return releasing
  }
  const retain = (stop: () => void) => {
    if (disposed) stop()
    else stops.push(stop)
  }
  const ready = Promise.resolve()
    .then(async () => {
      const model = worklistView(pool)
      const viewport = new Set(options.issueIds)
      const presentation = new Set(options.issueIds)
      const descendants = [...options.issueIds]
      while (descendants.length) {
        const id = descendants.pop()!
        for (const child of pool.worklist.children(id)) {
          if (presentation.has(child)) continue
          presentation.add(child)
          descendants.push(child)
        }
      }
      // Prime children before their ancestors so a single root does not hide a
      // whole-tree roll-up inside one batch. These are maintained visible edges.
      const seen = new Set<string>()
      const stack: { id: string; expanded: boolean }[] = []
      let batch = 0
      for (const root of pool.worklist.ids()) {
        stack.push({ id: root, expanded: false })
        while (stack.length) {
          if (disposed) return
          const next = stack.pop()!
          if (!next.expanded) {
            if (seen.has(next.id)) continue
            seen.add(next.id)
            stack.push({ id: next.id, expanded: true })
            for (const id of pool.worklist.children(next.id)) stack.push({ id, expanded: false })
            continue
          }
          const row = model.knownRow(next.id)
          if (!row) continue
          retain(
            autorun(() => {
              void row.sortActivityAt
              if (row.ready !== 'ready') return
              if (!presentation.has(next.id)) return
              void row.progress
              void row.timing
              void row.visibleWorking
              void row.visibleAsking
              void row.hasChildProgress
              void row.showsChildProgress
              void row.visibleUnread
              void row.errorClass
              void row.canTuck
              void row.canBringBack
              void row.visibleFleet
              void row.visibleSessionIds
              if (!viewport.has(next.id)) return
              void row.title
              void row.origin
              void row.decision
              void row.mergeCommits
              void row.returnedFromDefer
              void row.sessionOnlyDraft
              void row.firstSessionId
              void row.continuation
              void row.awaitingFirstPrompt
            }),
          )
          if (++batch === 8) {
            batch = 0
            await yieldToHost()
          }
        }
      }
      if (!disposed && options.header)
        await headerView(pool).prepareStartup(yieldToHost, retain, () => disposed)
    })
    .catch((error) => {
      dispose()
      throw error
    })
  return { ready, release, dispose }
}
