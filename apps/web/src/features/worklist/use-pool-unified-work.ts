import { beginSwitch } from '@podium/client-core/perf'
import { useClientRuntime } from '@podium/client-core/react'
import type { SessionView } from '@podium/client-core/session-values'
import { allTabIds, rememberedTab, taskOpenSeat, workspaceKeyFor } from '@podium/client-core/values'
import type { MobxPool } from '@podium/client-graph'
import { LOADING } from '@podium/client-graph/loading'
import { omitGone } from '@podium/client-graph/lookup'
import { missions } from '@podium/client-graph/mission'
import { missionView, readMissionActionInputs } from '@podium/client-graph/mission-view'
import { sessionRow } from '@podium/client-graph/session-row'
import type { SliceIssue } from '@podium/client-graph/shared/slice-types'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { allowImperativeRead } from '@podium/mobx-helpers'
import {
  asIssueId,
  asSessionId,
  type IssueId,
  issueReturnedFromDefer,
  type SessionId,
} from '@podium/model/browser'
import { runInAction } from 'mobx'
import { useMemo, useRef } from 'react'
import { useOperatorFocus } from '@/app/operator-focus'
import { readIssueMenuOrigins } from '@/features/issues/issue-menu-readers'
import { queuedTitleEdit } from '@/features/issues/issue-text-save'
import type { UnifiedIssueRowMenuData } from './UnifiedIssueRow'
import type { OpenedOn } from './use-inline-rename'

/** Addressed mission target seam shared with the dock's task panel. It reads the raw
 * parent relation so an archived ancestor stops the walk, as in navigation. */
export function poolMissionRoot(
  pool: MobxPool,
  id: string | null,
): SliceIssue | typeof LOADING | undefined {
  if (!id) return undefined
  let current = omitGone(pool.row('issue', id)) as SliceIssue | typeof LOADING | undefined
  const seen = new Set<string>()
  while (
    current !== undefined &&
    current !== LOADING &&
    current.parentId &&
    !seen.has(current.id)
  ) {
    seen.add(current.id)
    const parentId = pool.graph.one('issue', current.id, 'treeParent')
    if (!parentId) break
    const summary = omitGone(pool.row('issue', parentId)) as SliceIssue | typeof LOADING | undefined
    if (summary === LOADING) return LOADING
    if (summary?.archived || summary?.deletedAt) break
    const parent = omitGone(pool.row('issue', parentId)) as SliceIssue | typeof LOADING | undefined
    if (parent === LOADING) return LOADING
    if (parent === undefined || parent.archived || parent.deletedAt) break
    current = parent
  }
  return current
}

/** Resolve one focus through formal parents and sender provenance. The sender
 * may be headless (outside R2) or cold; its declared owner summary still names
 * the issue, without a second membership index or an enumeration. */
export function poolMissionContains(
  pool: MobxPool,
  rootId: string,
  id: string,
): boolean | typeof LOADING {
  const seen = new Set<string>()
  const visit = (member: string): boolean | typeof LOADING => {
    if (member === rootId) return true
    if (seen.has(member)) return false
    seen.add(member)
    const issue = omitGone(pool.row('issue', member)) as SliceIssue | typeof LOADING | undefined
    if (issue === LOADING) return LOADING
    if (!issue) return false
    // Formal closure is rooted at the original mission only. A child of a
    // provenance member does not join unless it has its own sender route.
    const parents = new Set<string>([member])
    let parent = pool.graph.one('issue', member, 'parent')
    while (parent && !parents.has(parent)) {
      if (parent === rootId) return true
      parents.add(parent)
      const ancestor = omitGone(pool.row('issue', parent))
      if (ancestor === LOADING) return LOADING
      if (!ancestor) break
      parent = pool.graph.one('issue', parent, 'parent')
    }
    if (
      issue.stage !== 'proposed' &&
      issue.stage !== 'backlog' &&
      issue.deps?.some((dep) => dep.type === 'discovered-from')
    )
      return false
    // The sender by the id the issue names, looked up: a sender the device
    // does not hold answers LOADING and loads, never "no sender" (POD-7581).
    const starter = issue.startedBySession
    if (!starter) return false
    const sender = omitGone(pool.row('session', starter))
    if (sender === LOADING) return LOADING
    const owner = (sender as { issueId?: string } | undefined)?.issueId
    return owner ? visit(owner) : false
  }
  return visit(id)
}

/** Navigation includes the formal mission at every depth and tasks filed by
 * its explicitly attached sessions. Display nesting is narrower than this:
 * hidden descendants and unstarted spin-offs can still supply a pane. */
function sessionMembership(
  pool: MobxPool,
  issueIds?: ReadonlySet<string>,
): Map<string, SessionView[]> {
  const byIssue = new Map<string, SessionView[]>()
  // Navigation already has the mission. R2 supplies its retained, non-headless
  // candidates without reading or grouping every other session's row. It
  // reads what the policy holds (POD-7581): the pane a click opens is an
  // unarchived session of an open issue, a live or asking one, or one active
  // in the last N days; an older or archived one never becomes the pane.
  const retained = issueIds ? new Set<string>() : undefined
  if (issueIds && retained)
    for (const id of issueIds) {
      for (const sessionId of pool.graph.many('issue', id, 'sessions')) retained.add(sessionId)
    }
  // A scoped question orders only its related resident slots. The unscoped
  // compatibility menu caller is retired by the separate menu-demand fix.
  const candidates = retained
    ? [...retained]
        .filter((id) => pool.tables.session.has(id))
        .sort(
          (a, b) =>
            (pool.queries.residentInsertionOrder('session', a) ?? Infinity) -
            (pool.queries.residentInsertionOrder('session', b) ?? Infinity),
        )
    : pool.tables.session.keys()
  for (const id of candidates) {
    // The fallback pane is ordered by live activity for a running member.
    const session = sessionRow(pool, id)
    if (session === undefined || session === LOADING || !session.issueId) continue
    const members = byIssue.get(session.issueId)
    if (members) members.push(session)
    else byIssue.set(session.issueId, [session])
  }
  return byIssue
}

export type ArchiveIssueTree = { rootId: string; ids: readonly string[]; queued: boolean }

/** What the archive cascade reads of an issue: its stub on a device, its row in a fixture. */
function archiveFacts(
  pool: MobxPool,
  id: string,
): Pick<SliceIssue, 'archived' | 'deletedAt'> | typeof LOADING | undefined {
  if (pool.collections.available) {
    // The resident row first, so an archive the server has not confirmed yet
    // stops the walk and Undo does not restore it (POD-7581).
    const stub = omitGone(pool.stub(id))
    if (stub === undefined || stub === LOADING) return stub
    return { archived: stub.archived, deletedAt: stub.deletedAt ?? null }
  }
  return omitGone(pool.row('issue', id)) as SliceIssue | typeof LOADING | undefined
}

function poolArchiveBatch(
  pool: MobxPool,
  rootIds: readonly string[],
): ArchiveIssueTree[] | typeof LOADING {
  const trees: ArchiveIssueTree[] = []
  const seen = new Set<string>()
  for (const rootId of rootIds) {
    const ids: string[] = []
    const stack = [rootId]
    while (stack.length) {
      const id = stack.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      // The stubs answer every child over all history (POD-7581): the
      // server's cascade archives a child the device holds no row of, so
      // Undo must name it too. No child row is held or loaded.
      const row = archiveFacts(pool, id)
      if (row === LOADING) return LOADING
      if (!row) throw new Error('Could not load all tasks to archive')
      // The server stops its cascade at an archived or deleted child too.
      if (row.archived || row.deletedAt) continue
      ids.push(id)
      const children = pool.collections.available
        ? pool.collections.childIds(id)
        : pool.graph.many('issue', id, 'treeChildren')
      if (children === LOADING) return LOADING
      stack.push(...children)
    }
    if (ids.length) trees.push({ rootId, ids, queued: false })
  }
  return trees
}

/** Pool reads are gesture-local. Writes and batching remain the app's actions. */
export function createPoolWorkActions(
  pool: MobxPool,
  runtime: Pick<ReturnType<typeof useClientRuntime>, 'commands' | 'services' | 'ui'>,
  focus: (id: string) => void,
) {
  let lastIssueNavigation: string | null = null
  const batch = (fn: () => void) => runInAction(fn)
  const commands = runtime.commands
  const outbox = runtime.services.outbox.queue
  const trace = (target: SessionId | null, issueId: IssueId | null) => {
    if (target && target !== runtime.ui.paneA && !target.startsWith('file:'))
      beginSwitch({ sessionId: asSessionId(target), issueId })
  }
  const selectIssue = (id: string, paneSession?: SessionId): boolean => {
    // Navigation needs identity, membership and a saved layout. Presentation
    // rollups can still be loading while those addressed records are ready.
    const clicked = omitGone(pool.row('issue', id)) as SliceIssue | typeof LOADING | undefined
    if (clicked === undefined || clicked === LOADING || pool.issueObject(id).excluded) return false
    const mission = missions(pool)
    const rootId = mission.rootFor(id)
    if (rootId === undefined || rootId === LOADING) return false
    const issueIds = mission.members(rootId)
    if (issueIds === LOADING) return false
    const members = new Map<string, SessionView>()
    // R2 already applies resume collapse. Headless provenance remains raw;
    // it never participates in collapse or supplies a workspace pane.
    const sessions = sessionMembership(pool, issueIds)
    const orderedMembers = [...issueIds]
      .filter((member) => pool.tables.issue.has(member))
      .sort(
        (a, b) =>
          (pool.queries.residentInsertionOrder('issue', a) ?? Infinity) -
          (pool.queries.residentInsertionOrder('issue', b) ?? Infinity),
      )
    for (const member of orderedMembers) {
      // The app's issue membership summary comes from session.issueId and
      // excludes dock shells. Cwd-only seats can draw a row but do not become
      // workspace pane candidates for an issue.
      for (const session of sessions.get(member) ?? []) {
        if (!session.archived && session.agentKind !== 'shell')
          members.set(session.sessionId, session)
      }
    }
    const layout = runtime.ui.workspaces?.[workspaceKeyFor({ missionRootId: rootId })]
    const restoreLayout = layout !== undefined && allTabIds(layout).length > 0
    // POD-2034: with no remembered pane, the clicked task's coordinator wins,
    // then the mission root's, before falling back to the most recent agent.
    const coordinatorOf = (issueId: string) => {
      const issue = omitGone(pool.row('issue', issueId)) as SliceIssue | typeof LOADING | undefined
      return issue === undefined || issue === LOADING ? null : issue.coordinatorSessionId
    }
    // The order is `taskOpenSeat`, shared with the phone (POD-2432); a saved
    // layout is its first step, restored whole rather than as one tab.
    const target =
      paneSession ??
      (restoreLayout
        ? null
        : taskOpenSeat({
            members: [...members.values()],
            remembered: null,
            taskCoordinatorSessionId: coordinatorOf(id),
            rootCoordinatorSessionId: coordinatorOf(rootId),
          }))
    // A task click restores its whole layout. Opening a fallback session here
    // would replace its saved artifact selection or move focus between panes.
    const remembered = rememberedTab(layout)
    trace(target ?? (remembered ? asSessionId(remembered) : null), asIssueId(id))
    batch(() => {
      const worklist = worklistView(pool)
      const wasFolded = worklist.wasFoldedBeforeSelection(rootId)
      const changed = runtime.ui.navigateWorkspace({
        selectedIssueId: asIssueId(rootId),
        ...(clicked.worktreePath ? { selectedWorktree: clicked.worktreePath } : {}),
        tabId: target,
        firstPane: true,
      })
      worklist.setFolded(wasFolded)
      const commandKey = JSON.stringify([id, paneSession, clicked.updatedAt])
      if (!changed && lastIssueNavigation === commandKey) return
      lastIssueNavigation = commandKey
      void commands.issues.markRead(id)
      if (issueReturnedFromDefer(clicked, pool.clock.peekNow()))
        void commands.issues.defer(id, null)
      if (paneSession) void commands.sessions.markRead(paneSession)
    })
    focus(id)
    return true
  }
  return {
    selectIssue: (id: string, paneSession?: SessionId) =>
      allowImperativeRead(() => selectIssue(id, paneSession)),
    selectPanelForIssue: (id: string, sessionId: SessionId) =>
      allowImperativeRead(() => selectIssue(id, sessionId)),
    openIssuePage: (id: IssueId) => {
      runtime.ui.setOpenIssueId(id)
      runtime.ui.setView('issues')
    },
    // The rename names the revision it was cut from (POD-7556).
    renameIssue: (id: string, title: string, opened?: OpenedOn) => {
      const row = allowImperativeRead(() => omitGone(pool.row('issue', id)))
      void commands.issues.update(
        id,
        { title },
        queuedTitleEdit(opened, row === LOADING ? undefined : (row ?? undefined)),
      )
    },
    archiveIssue: (id: string) => commands.issues.archive(id),
    captureArchiveBatch: (rootIds: readonly string[]) =>
      allowImperativeRead(() => poolArchiveBatch(pool, rootIds)),
    subscribeArchiveChanges: (notify: () => void) => outbox.subscribe(notify),
    archiveBatchPending: (trees: readonly ArchiveIssueTree[]) =>
      trees.length > 0 &&
      (trees.some((tree) => !tree.queued) ||
        outbox.pending().some(
          // An archive is a plain-field edit of the issue record (POD-6405).
          (entry) =>
            entry.kind === 'recordEdit' &&
            (entry.input as { kind?: unknown }).kind === 'issueProjection' &&
            (entry.input as { patch?: { archived?: unknown } }).patch?.archived === true &&
            trees.some((tree) => tree.rootId === (entry.input as { id: string }).id),
        )),
    unarchiveBatch: (trees: readonly ArchiveIssueTree[]) =>
      Promise.all(
        trees.flatMap((tree) =>
          tree.ids.map((id) => commands.issues.update(id, { archived: false })),
        ),
      ),
    deleteIssue: (id: string) => commands.issues.delete(id),
    // A drag across the Pinned edge also pins or unpins: my pin record
    // (POD-6692), beside the issue's own order key.
    applySortPatches: (patches: { id: string; sortKey: string; pinned?: boolean }[]) =>
      Promise.all(
        patches.flatMap(({ id, sortKey, pinned }) => [
          commands.issues.update(id, { sortKey }),
          ...(pinned === undefined ? [] : [commands.preferences.setPinned('issue', id, pinned)]),
        ]),
      ),
    undeferIssue: (id: string) => commands.issues.undefer(id),
    setIssueTucked: (id: string, tucked: boolean) => commands.issues.setTucked(id, tucked),
    resolveMenuData: (id: string): UnifiedIssueRowMenuData =>
      allowImperativeRead(() => {
        const inputs = readMissionActionInputs(missionView(pool), [id])
        if (inputs === LOADING) return { single: [], all: [], poolInputs: LOADING }
        // The menu displays child/cascade totals and one handoff sender, never
        // the sidebar's hidden attachment roster or its child IDs.
        const single = inputs.issues
        // Placement needs only the direct origin's label. Catalog choices are
        // requested by the menu after their submenu becomes visible.
        const all = readIssueMenuOrigins(pool, single)
        return { single, all, poolInputs: inputs }
      }),
  }
}

export type PoolWorkActions = ReturnType<typeof createPoolWorkActions>

export function usePoolUnifiedWork(pool: MobxPool): PoolWorkActions {
  const runtime = useClientRuntime()
  const { setFocusedIssueId } = useOperatorFocus()
  const focus = useRef(setFocusedIssueId)
  focus.current = setFocusedIssueId
  return useMemo(
    () => createPoolWorkActions(pool, runtime, (id) => focus.current(id)),
    [pool, runtime],
  )
}
