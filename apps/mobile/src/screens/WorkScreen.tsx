import { useCommands } from '@podium/client-core/react'
import type { IssueNavigationModel } from '@podium/client-core/values'
import { discoveredPlacement } from '@podium/client-core/values'
import { myPreferences, pinnedIds } from '@podium/client-graph/per-user-records'
import type { MobxPool } from '@podium/client-graph/pool'
import { observer, useWorklistModel, WorklistProvider } from '@podium/client-graph/react'
import { PhoneWorkFilters } from '@podium/client-graph/worklist/phone'
import type { SidebarState } from '@podium/client-graph/worklist/sidebar'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { parseIssueStatusValue, type SessionId } from '@podium/model'
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Platform } from 'react-native'
import { useMobileMemberRoster } from '../client/member-roster'
import { useMobilePool, useMobilePoolProjection } from '../client/mobile-pool'
import type { MobileTrpc } from '../client/trpc'
import { useIssueCloseGuard } from '../client/use-issue-close'
import { ListControlsSkeleton, WorkSkeleton } from '../components/LaunchPlaceholders'
import { RefreshOffer } from '../components/RefreshOffer'
import { Screen } from '../components/Screen'
import { StorageNoticeAlert } from '../components/StorageNoticeAlert'
import { WorkIssueMenu, type WorkMenuSheet } from '../components/WorkIssueMenu'
import { WorkspaceContinuityNotice } from '../components/WorkspaceContinuityNotice'
import { useCollapsedSet } from '../hooks/useCollapsedSet'
import { useContentBottomInset } from '../hooks/useContentBottomInset'
import { useRefreshableTab } from '../hooks/useRefreshableTab'
import { type PoolWorkMenuData, resolvePoolWorkMenu } from '../lib/pool-work-menu'
import { sessionHref } from '../lib/session-route'
import { startupTiming } from '../lib/startup-timing'
import type { WorkMenuActionId } from '../lib/work-menu'
import { WorkSurface } from './WorkSurface'
import {
  readWorkNavigation,
  type WorkRouteParams,
  workFilterParams,
  workTaskHref,
} from './work-navigation'
import { saveWorkNavigation } from './work-restoration'

const EMPTY_LAYOUT: SidebarState = Object.freeze({
  projectOrder: [],
  pinnedRepos: [],
  pinnedWorktrees: [],
})
/** My project order and pins, from my synced records (POD-6673). */
const readLayout = (pool: MobxPool): SidebarState => ({
  projectOrder: myPreferences(pool)?.repoOrder ?? EMPTY_LAYOUT.projectOrder,
  pinnedRepos: pinnedIds(pool, 'repo'),
  pinnedWorktrees: pinnedIds(pool, 'worktree'),
})
const foldKey = (key: string) =>
  key === 'pinned' ? 'podium:sidebar:pinned-fold' : `podium:sidebar:project-fold:${key}`

/** Both phone presentations borrow desktop membership and the same per-task companions. */
export function WorkScreen() {
  startupTiming.mark('work.render')
  const pool = useMobilePool()
  if (pool) startupTiming.mark('work.pool-ready')
  return (
    <WorklistProvider model={pool ? worklistView(pool) : null}>
      <PoolWorkScreen />
    </WorklistProvider>
  )
}

const PoolWorkScreen = observer(function PoolWorkScreen() {
  const router = useRouter()
  const params = useLocalSearchParams<WorkRouteParams>()
  const position = readWorkNavigation(params)
  const scrollOffset = useRef(position.offset)
  const pool = useMobilePool()
  const model = useWorklistModel()
  const store = useCommands<MobileTrpc>()
  // Work owns this readiness: a cold incomplete sidebar loads, while cached
  // and valid empty worlds display without the deferred session reader.
  const booting = model?.desktop.loading ?? true
  const refresh = useRefreshableTab('work')
  const bottomInset = useContentBottomInset()
  const hasCloseBlockers = useIssueCloseGuard()
  const layout = useMobilePoolProjection(readLayout, EMPTY_LAYOUT)
  // Work is the phone's sidebar, and it is personal on a shared instance
  // (POD-6294, POD-6297): the roster it loads is what turns that rule on.
  useMobileMemberRoster()
  useEffect(() => {
    model?.setLayout(layout)
  }, [model, layout])
  const [filters] = useState(
    () =>
      new PhoneWorkFilters(position, (snapshot) => router.setParams(workFilterParams(snapshot))),
  )
  useLayoutEffect(() => {
    filters.restore({ lane: position.lane, query: position.query })
  }, [filters, position.lane, position.query])
  // Initialize each newly attached presentation before its list renders. Only
  // the screen's UI state crosses that boundary; records stay with their pool.
  const phone = useMemo(() => {
    model?.phone.setFilters(filters)
    return model?.phone
  }, [model, filters])
  // A retained Work screen lends the shared worklist its own route filters
  // when focused. Search stays on this list until the native field clears it.
  useFocusEffect(
    useCallback(() => {
      model?.phone.setFilters(filters)
    }, [model, filters]),
  )
  const keys = phone?.sections.map((section) => section.key) ?? []
  const { collapsed, toggle } = useCollapsedSet(keys, foldKey)
  const [pendingNav, setPendingNav] = useState<string | null>(null)
  const [menu, setMenu] = useState<(PoolWorkMenuData & { initialSheet?: WorkMenuSheet }) | null>(
    null,
  )
  useFocusEffect(
    useCallback(() => {
      setPendingNav(null)
      return () => setPendingNav(null)
    }, []),
  )

  const openIssue = useCallback(
    (issue: IssueNavigationModel) => {
      model?.select(issue.id)
      setPendingNav(issue.id)
      saveWorkNavigation(
        () =>
          router.setParams({
            ...workFilterParams(filters),
            workOffset: String(scrollOffset.current),
            workFocus: issue.id,
          }),
        () => {
          router.push(workTaskHref(pool, issue.id))
        },
      )
    },
    [filters, model, pool, router],
  )
  const openSession = useCallback(
    (sessionId: SessionId, rowKey: string) => {
      model?.select(rowKey)
      setPendingNav(rowKey)
      saveWorkNavigation(
        () =>
          router.setParams({
            ...workFilterParams(filters),
            workOffset: String(scrollOffset.current),
            workFocus: rowKey,
          }),
        () => router.push(sessionHref(sessionId, '/work')),
      )
    },
    [filters, model, router],
  )
  const openMenu = useCallback(
    (
      issue: IssueNavigationModel,
      lane: 'live' | 'snoozed' | 'closed' = 'live',
      initialSheet?: WorkMenuSheet,
    ) => {
      if (pool) {
        const target = resolvePoolWorkMenu(pool, issue.id, lane)
        if (target) setMenu({ ...target, initialSheet })
      }
    },
    [pool],
  )
  const onAction = useCallback(
    (id: string, action: WorkMenuActionId) => {
      const row = model?.knownRow(id)
      if (row?.ready !== 'ready') return
      const issue = row.issue as unknown as IssueNavigationModel
      if (action === 'read')
        void (issue.unread ? store.issues.markRead(id) : store.issues.markUnread(id))
      else if (action === 'undefer') void store.issues.undefer(id)
      else if (action === 'tuck') {
        if (row.canTuck) void store.issues.setTucked(id, true)
      } else if (action === 'bringBack') {
        if (row.canBringBack) void store.issues.setTucked(id, false)
      } else if (action === 'placement') {
        const placement = discoveredPlacement(issue)
        if (placement?.originId)
          void store.issues.setPlacement(
            id,
            placement.placement === 'mission' ? 'own' : 'mission',
            placement.originId,
          )
      } else openMenu(issue, 'live', { kind: action === 'delete' ? 'confirm-delete' : action })
    },
    [model, openMenu, store],
  )
  const onStatus = useCallback(
    (id: string, value: string) => {
      const intent = parseIssueStatusValue(value),
        row = model?.knownRow(id)
      if (!intent || row?.ready !== 'ready') return
      if (intent.kind === 'stage') void store.issues.update(id, { stage: intent.stage })
      else if (hasCloseBlockers(id))
        openMenu(row.issue as unknown as IssueNavigationModel, 'live', {
          kind: 'confirm-close',
          reason: intent.reason,
        })
      else void store.issues.close(id, intent.reason)
    },
    [hasCloseBlockers, model, openMenu, store],
  )
  const tuck = useCallback((id: string) => void store.issues.setTucked(id, true), [store])

  if (!phone)
    return (
      <Screen large title="Work" {...(Platform.OS === 'web' ? { subtitle: 'Loading…' } : {})}>
        {/* The list's own controls land in this space, so nothing moves. */}
        {Platform.OS === 'web' ? <ListControlsSkeleton /> : null}
        <WorkSkeleton />
      </Screen>
    )
  return (
    <>
      <WorkSurface
        scrollOffset={scrollOffset}
        returnOffset={position.offset}
        returnFocus={position.focus}
        phone={phone}
        collapsed={collapsed}
        onToggle={toggle}
        pendingNav={pendingNav}
        onOpenIssue={openIssue}
        onOpenSession={openSession}
        onMenu={openMenu}
        onAction={onAction}
        onStatus={onStatus}
        onTuck={tuck}
        refresh={refresh}
        bottomInset={bottomInset}
        loading={booting}
        startupReady={!booting}
        notices={
          <>
            <StorageNoticeAlert />
            <RefreshOffer />
            <WorkspaceContinuityNotice />
          </>
        }
      />
      {menu ? (
        <WorkIssueMenu
          key={`${menu.target.issue.id}:${menu.initialSheet?.kind ?? 'menu'}`}
          {...menu}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </>
  )
})
