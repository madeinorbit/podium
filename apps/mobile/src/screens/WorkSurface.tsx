import { headerView } from '@podium/client-graph/header-views'
import type { MobxPool } from '@podium/client-graph/pool'
import { observer } from '@podium/client-graph/react'
import { type MobileWorkRef, mobileWorkView } from '@podium/client-graph/worklist/mobile'
import type {
  PhoneListSection,
  PhoneWorklist,
  PhoneWorkSection,
} from '@podium/client-graph/worklist/phone'
import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useId, useRef } from 'react'
import { SectionList, StyleSheet, Text, View } from 'react-native'
import { useMobilePoolProjection } from '../client/mobile-pool'
import { UPDATING_SUBTITLE } from '../client/workspace-refresh'
import { Icon } from '../components/Icon'
import { ChevronDown, ChevronRight, Plus } from '../components/icons'
import { BootstrapCrossfade, WorkSkeleton } from '../components/LaunchPlaceholders'
import { ListSearchField, SegmentedControl } from '../components/list-controls'
import { ListEmpty } from '../components/list-empty'
import { listWindow } from '../components/list-window'
import { NewWorkButton, useOpenNewWork } from '../components/NewWorkButton'
import { NoticeBell } from '../components/NoticeBell'
import { PressableScale } from '../components/PressableScale'
import { PullToRefreshBoundary } from '../components/PullToRefreshBoundary'
import { Screen } from '../components/Screen'
import { useMinimizeTabBarOnScroll } from '../hooks/useMinimizeTabBarOnScroll'
import { quietProjectsLabel, workSubtitle } from '../lib/work-row-copy'
import { color, font, gutter, mono, sans, space } from '../theme/theme'
import { PoolWorkRowSlot } from './WorkListRow'
import { WORK_LANE_LABELS, WORK_LANES, type WorkSurfaceProps } from './WorkSurface.types'
import { restoreWorkFocus } from './work-restoration'

const readNeedYouCount = (pool: MobxPool) => mobileWorkView(pool).mobileSections().attentionCount
const readWorkingCount = (pool: MobxPool) => headerView(pool).workingCount()

/** The last list while its members are the same, so a count alone redraws no list. */
function useSameList<T>(list: readonly T[]): readonly T[] {
  const last = useRef(list)
  if (list.length !== last.current.length || list.some((item, i) => item !== last.current[i]))
    last.current = list
  return last.current
}

/** Web keeps the desktop row grammar; iOS resolves WorkSurface.ios instead. */
export const WorkSurface = observer(function WorkSurface(props: WorkSurfaceProps) {
  const { phone, collapsed, onToggle, pendingNav, refresh, bottomInset } = props
  const searching = Boolean(phone.needle)
  const quiet = phone.quietSections
  const shown =
    phone.quietExpanded && quiet.length ? [...phone.activeSections, ...quiet] : phone.activeSections
  const sections = useSameList(
    shown.map((section) =>
      !searching && collapsed.has(section.key) ? section.foldedListSection : section.listSection,
    ),
  )
  const needYou = useMobilePoolProjection(readNeedYouCount, 0)
  const working = useMobilePoolProjection(readWorkingCount, 0)
  const openNewWork = useOpenNewWork()
  const minimizeOnScroll = useMinimizeTabBarOnScroll()
  // A stack may retain an older Work screen with the same task IDs.
  const focusPrefix = useId()
  // The saved place belongs to ONE return from an opened row. The route keeps
  // its parameters afterwards, so coming back from another tab, or a live
  // update after the row has gone, must not jump to it again.
  const restored = useRef(false)
  useEffect(() => {
    if (pendingNav) restored.current = false
  }, [pendingNav])
  const restore = useCallback(() => {
    if (restored.current || !props.returnFocus) return
    const scroller = refresh.listRef.current?.getScrollResponder?.()
    if (!scroller) return
    scroller.scrollTo({ y: props.returnOffset, animated: false })
    const focused = restoreWorkFocus(`${focusPrefix}--${props.returnFocus}`)
    const top = (
      scroller as { getScrollableNode?(): { scrollTop?: number } | null }
    ).getScrollableNode?.()?.scrollTop
    const arrived = top !== undefined && Math.abs(top - props.returnOffset) <= 2
    restored.current = focused || (arrived && !props.loading)
  }, [props.returnFocus, props.returnOffset, props.loading, refresh.listRef, focusPrefix])
  const keepPlace = useCallback(() => {
    restored.current = true
  }, [])
  useFocusEffect(
    useCallback(() => {
      const frame = requestAnimationFrame(restore)
      return () => cancelAnimationFrame(frame)
    }, [restore]),
  )
  const previousLane = useRef(phone.lane)
  useEffect(() => {
    if (previousLane.current === phone.lane) return
    previousLane.current = phone.lane
    props.scrollOffset.current = 0
    refresh.listRef.current?.getScrollResponder?.()?.scrollTo({ y: 0, animated: false })
  }, [phone.lane, refresh.listRef, props.scrollOffset])
  const renderItem = useCallback(
    ({ item }: { item: MobileWorkRef }) => (
      <PoolWorkRowSlot
        item={item}
        lane={phone.lane}
        navPending={pendingNav === item.id}
        focusId={`${focusPrefix}--${item.id}`}
        onRestore={props.returnFocus === item.id ? restore : undefined}
        onOpenIssue={props.onOpenIssue}
        onOpenSession={props.onOpenSession}
        onLongPress={props.onMenu}
        onTuck={props.onTuck}
      />
    ),
    [
      phone.lane,
      pendingNav,
      props.onOpenIssue,
      props.onOpenSession,
      props.onMenu,
      props.onTuck,
      props.returnFocus,
      restore,
      focusPrefix,
    ],
  )
  return (
    <Screen
      large
      title="Work"
      subtitle={
        phone.refreshing
          ? UPDATING_SUBTITLE
          : props.loading
            ? 'Loading…'
            : (workSubtitle(needYou, working)?.replace(/^1 need /, '1 needs ') ??
              'Nothing needs you')
      }
      refreshing={phone.refreshing}
      right={
        <>
          {/* My notices (POD-6881): the count, and the way to the inbox. */}
          <NoticeBell />
          <NewWorkButton size={34} />
        </>
      }
    >
      <View style={styles.controls}>
        <ListSearchField
          label="Search work"
          value={phone.query}
          onChange={(text) => phone.setQuery(text)}
        />
        <SegmentedControl
          label="Work list"
          value={phone.lane}
          onChange={(lane) => phone.setLane(lane)}
          options={WORK_LANES.map((lane) => ({
            value: lane,
            label: WORK_LANE_LABELS[lane],
            count: phone.counts[lane],
          }))}
        />
      </View>
      <BootstrapCrossfade resolved={!props.loading} placeholder={<WorkSkeleton />}>
        <PullToRefreshBoundary
          connected={refresh.connected}
          refreshing={refresh.refreshing}
          onRefresh={refresh.onRefresh}
        >
          <SectionList<MobileWorkRef, PhoneListSection>
            {...listWindow}
            {...minimizeOnScroll}
            {...refresh.refreshAccessibilityProps}
            onScroll={(event) => {
              props.scrollOffset.current = event.nativeEvent.contentOffset.y
              minimizeOnScroll.onScroll?.(event)
            }}
            onContentSizeChange={restore}
            onTouchStart={keepPlace}
            onEndReached={() => phone.moreSearch()}
            ref={refresh.listRef as never}
            sections={sections}
            keyExtractor={(ref) => ref.listKey}
            renderItem={renderItem}
            refreshControl={refresh.refreshControl}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            contentInsetAdjustmentBehavior="automatic"
            stickySectionHeadersEnabled
            contentContainerStyle={{ paddingBottom: bottomInset + space.xl }}
            ListHeaderComponent={<View>{props.notices}</View>}
            renderSectionHeader={({ section }) => (
              <WebGroupHeader
                section={section.source}
                collapsed={!searching && collapsed.has(section.key)}
                onToggle={searching ? undefined : onToggle}
                onNew={openNewWork}
              />
            )}
            renderSectionFooter={({ section }) =>
              !section.source.ids.length && !collapsed.has(section.key) ? (
                <Text style={styles.emptyProject}>No open tasks</Text>
              ) : null
            }
            ListEmptyComponent={
              <WorkEmpty phone={phone} connected={refresh.connected} onNew={openNewWork} />
            }
            ListFooterComponent={
              <View style={sections.length ? styles.footer : undefined}>
                {quiet.length ? <QuietProjects phone={phone} count={quiet.length} /> : null}
                {phone.searchMore && sections.length ? (
                  <FooterButton label="Show more results" onPress={() => phone.moreSearch()} />
                ) : null}
                {phone.lane === 'closed' && sections.length && !searching ? (
                  <Text style={styles.note}>Closed in the last 7 days</Text>
                ) : null}
                {WORK_LANES.filter((lane) => phone.otherLaneHits[lane] > 0).map((lane) => (
                  <FooterButton
                    key={lane}
                    label={`${phone.otherLaneHits[lane]} in ${WORK_LANE_LABELS[lane]}`}
                    onPress={() => phone.setLane(lane)}
                  />
                ))}
              </View>
            }
          />
        </PullToRefreshBoundary>
      </BootstrapCrossfade>
    </Screen>
  )
})

const WorkEmpty = observer(function WorkEmpty({
  phone,
  connected,
  onNew,
}: {
  phone: PhoneWorklist
  connected: boolean
  onNew: () => void
}) {
  if (phone.needle) {
    // The server searches history after the device answers: not "no" yet.
    if (phone.searchResults.pending) return <ListEmpty title="Searching…" />
    return (
      <ListEmpty
        title="No matching tasks"
        body={
          connected
            ? 'Try a title, reference or status.'
            : 'You are offline, so only the tasks on this phone were searched.'
        }
        action={{ label: 'Clear search', onPress: () => phone.setQuery('') }}
      />
    )
  }
  if (phone.lane === 'closed')
    return <ListEmpty title="No closed tasks" body="Tasks closed in the last 7 days appear here." />
  if (phone.lane === 'snoozed')
    return (
      <ListEmpty title="No snoozed tasks" body="A snoozed task waits here until it is due again." />
    )
  return (
    <ListEmpty
      title={phone.quietSections.length ? 'No open tasks' : 'No work yet'}
      body="Your tasks appear here, grouped by project."
      action={{ label: 'New task', onPress: () => onNew() }}
    />
  )
})

function FooterButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <PressableScale
      accessibilityRole="button"
      onPress={onPress}
      scaleTo={1}
      style={({ pressed }) => [styles.footerButton, pressed && styles.pressed]}
    >
      <Text style={styles.footerLabel}>{label}</Text>
      <Icon as={ChevronRight} size={14} color={color.textFaint} />
    </PressableScale>
  )
}

/** Projects with nothing open share one row, as on iOS; a press shows them. */
const QuietProjects = observer(function QuietProjects({
  phone,
  count,
}: {
  phone: PhoneWorklist
  count: number
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityState={{ expanded: phone.quietExpanded }}
      aria-expanded={phone.quietExpanded}
      onPress={() => phone.toggleQuiet()}
      scaleTo={1}
      style={({ pressed }) => [styles.quiet, pressed && styles.pressed]}
    >
      <Icon
        as={phone.quietExpanded ? ChevronDown : ChevronRight}
        size={14}
        color={color.textFaint}
      />
      <Text style={styles.quietLabel}>{quietProjectsLabel(count)}</Text>
    </PressableScale>
  )
})

const WebGroupHeader = observer(function WebGroupHeader({
  section,
  collapsed,
  onToggle,
  onNew,
}: {
  section: PhoneWorkSection
  collapsed: boolean
  /** Absent while a search holds every group open. */
  onToggle: ((key: string) => void) | undefined
  onNew: (repoPath: string) => void
}) {
  const repoPath = section.repoPath
  return (
    <View style={styles.group}>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={`${section.label} · ${section.ids.length}`}
        accessibilityState={{ expanded: !collapsed }}
        aria-expanded={!collapsed}
        disabled={!onToggle}
        onPress={() => onToggle?.(section.key)}
        scaleTo={1}
        style={({ pressed }) => [styles.groupFold, pressed && styles.pressed]}
      >
        <Icon as={collapsed ? ChevronRight : ChevronDown} size={14} color={color.textFaint} />
        <Text style={styles.groupLabel} numberOfLines={1}>
          {section.label}
        </Text>
        <Text style={styles.count}>{section.ids.length}</Text>
      </PressableScale>
      {repoPath ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={`New work in ${section.label}`}
          onPress={() => onNew(repoPath)}
          style={({ pressed }) => [styles.groupNew, pressed && styles.pressed]}
        >
          <Icon as={Plus} size={18} color={color.textFaint} />
        </PressableScale>
      ) : null}
    </View>
  )
})

const styles = StyleSheet.create({
  controls: { gap: space.sm, paddingTop: space.xs, paddingBottom: space.sm },
  count: { ...mono(400), fontSize: font.micro, color: color.textFaint },
  // Sticky, so it is as opaque as the ground it covers.
  group: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: color.bg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
  },
  groupFold: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingLeft: gutter,
    paddingRight: space.sm,
  },
  groupLabel: { ...sans(600), color: color.body, fontSize: font.tiny, flexShrink: 1 },
  // The glyph ends on the gutter; the target runs to the screen edge.
  groupNew: { width: 58, height: 44, alignItems: 'center', justifyContent: 'center' },
  pressed: { backgroundColor: color.quaternaryFill },
  emptyProject: {
    ...sans(400),
    paddingLeft: gutter + 20,
    paddingBottom: space.md,
    color: color.textFaint,
    fontSize: font.tiny,
  },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  note: {
    ...sans(400),
    color: color.textFaint,
    fontSize: font.tiny,
    paddingHorizontal: gutter,
    paddingVertical: space.lg,
  },
  footerButton: {
    minHeight: 48,
    paddingHorizontal: gutter,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  footerLabel: { ...sans(400), fontSize: font.small, color: color.textDim },
  quiet: {
    minHeight: 44,
    paddingHorizontal: gutter,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  quietLabel: { ...sans(400), fontSize: font.tiny, color: color.textFaint },
})
