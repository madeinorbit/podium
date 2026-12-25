import { relativeTime } from '@podium/client-core/focus'
import {
  type BoardFilter,
  type RankedTaskIssue,
  type TaskStateWord,
  taskStateWord,
} from '@podium/client-core/values'
import type { BoardListRow } from '@podium/client-graph/issue-board-schema'
import { here } from '@podium/client-graph/lookup'
import type {
  MobileTaskIssue,
  MobileTasksBoard,
  TaskRowMark,
} from '@podium/client-graph/mobile-tasks'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import type { IssueBoardStage } from '@podium/model'
import { isFinished } from '@podium/model/browser'
import { issueDisplayRef } from '@podium/protocol'
import { Stack } from 'expo-router'
import { observer } from 'mobx-react-lite'
import { useCallback, useState } from 'react'
import { ScrollView, SectionList, StyleSheet, Text, View } from 'react-native'
import { ActionSheet } from '../components/ActionSheet'
import { AssigneeName } from '../components/AssigneeName'
import { Icon } from '../components/Icon'
import { ChevronDown, ChevronRight, Filter, Plus, X } from '../components/icons'
import { BootstrapCrossfade, TasksSkeleton } from '../components/LaunchPlaceholders'
import { GUTTER, ListSearchField } from '../components/list-controls'
import { ListEmpty } from '../components/list-empty'
import { listWindow } from '../components/list-window'
import { NotSavedMark } from '../components/NotSavedMark'
import { PressableScale } from '../components/PressableScale'
import { PullToRefreshBoundary } from '../components/PullToRefreshBoundary'
import { RefreshOffer } from '../components/RefreshOffer'
import { HeaderButton, Screen } from '../components/Screen'
import { StorageNoticeAlert } from '../components/StorageNoticeAlert'
import { ANY, useProjectFacet } from '../components/task-filter-facets'
import { WorkspaceContinuityNotice } from '../components/WorkspaceContinuityNotice'
import { useRowPress } from '../hooks/useRowPress'
import { useAgeNow } from '../lib/clock-hooks'
import { taskRowAccessibilityProps } from '../lib/task-row-accessibility'
import { color, font, mono, radius, sans, space } from '../theme/theme'
import { type TasksSurfaceProps, taskRowFigure, tasksSubtitle } from './TasksSurface.types'
import { useStageFolds } from './tasks-folds'
import { ChildHitLine } from './WorkListRow'
import { workRowMenuEvents } from './work-row-menu-events'

const usesNativeHeader = process.env.EXPO_OS !== 'web'
const NO_FILTER: BoardFilter = {}

interface Section {
  key: IssueBoardStage
  stage: IssueBoardStage
  title: string
  /** How many TASKS this group holds over all history; null while counting. */
  total: number | null
  folded: boolean
  data: readonly BoardListRow[]
}

/**
 * THE TASKS TAB off iOS, under Work's own header: title and counts, the search
 * field, then the scope (the project picker and one chip per filter). Below
 * them stage groups as inset cards, each behind a chevron + name + count header
 * that folds it, and Proposed as one folded group with "Screen".
 */
export const TasksSurface = observer(function TasksSurface(props: TasksSurfaceProps) {
  const { board, filterCount } = props
  const counts = board?.stageCounts ?? LOADING
  const subtitle = tasksSubtitle(board?.filter.projectPaths, counts === LOADING ? null : counts)
  return (
    <Screen
      grouped
      large
      title="Tasks"
      refreshing={board?.refreshing ?? false}
      subtitle={subtitle.counts || 'Loading…'}
      right={
        <>
          <HeaderButton
            size={34}
            label={
              filterCount > 0 ? `Filter and display, ${filterCount} active` : 'Filter and display'
            }
            onPress={props.onFilters}
          >
            <Icon as={Filter} size={18} color={filterCount > 0 ? color.accentTint : color.text} />
          </HeaderButton>
          <HeaderButton size={34} label="New task" onPress={props.onNewTask}>
            <Icon as={Plus} size={19} color={color.text} />
          </HeaderButton>
        </>
      }
    >
      <View style={styles.controls}>
        {usesNativeHeader ? (
          <Stack.SearchBar
            placeholder="Search tasks or ID"
            hideWhenScrolling
            onChangeText={(event) => board?.search(event.nativeEvent.text)}
            onCancelButtonPress={() => board?.search('')}
          />
        ) : (
          <ListSearchField
            label="Search tasks"
            value={board?.searchFilter.text ?? ''}
            onChange={(text) => searchBoard(board, text)}
          />
        )}
        <TaskScope {...props} project={subtitle.project} />
      </View>
      <PullToRefreshBoundary
        connected={props.refresh.connected}
        refreshing={props.refresh.refreshing}
        onRefresh={props.refresh.onRefresh}
      >
        <StageSections {...props} />
      </PullToRefreshBoundary>
    </Screen>
  )
})

/** The field shows typed and saved text alike, so clearing it clears both. */
function searchBoard(board: MobileTasksBoard | null, text: string): void {
  board?.search(text)
  if (!text && board?.filter.text) board.clearFilter('text')
}

/** Which tasks the list holds: the project, then a chip for every other filter. */
const TaskScope = observer(function TaskScope({
  board,
  chips,
  onRemoveFilter,
  project,
}: TasksSurfaceProps & { project: string }) {
  const [picking, setPicking] = useState(false)
  const facet = useProjectFacet({
    filter: board?.filter ?? NO_FILTER,
    onFilter: (filter) => board?.setFilter(filter),
  })
  return (
    <>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.scope}
        contentContainerStyle={styles.scopeContent}
      >
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={`Project: ${project}`}
          onPress={() => setPicking(true)}
          style={styles.chipTarget}
        >
          <View style={styles.chip}>
            <Text style={styles.chipProject} numberOfLines={1}>
              {project}
            </Text>
            <Icon as={ChevronDown} size={14} color={color.textDim} />
          </View>
        </PressableScale>
        {chips
          .filter((chip) => chip.key !== 'projectPaths')
          .map((chip) => (
            <PressableScale
              key={chip.key}
              accessibilityRole="button"
              accessibilityLabel={`Remove ${chip.label} filter`}
              onPress={() => onRemoveFilter(chip.key)}
              style={styles.chipTarget}
            >
              <View style={styles.chip}>
                <Text style={styles.chipText}>{chip.label}</Text>
                <Icon as={X} size={13} color={color.textDim} />
              </View>
            </PressableScale>
          ))}
      </ScrollView>
      {picking ? (
        <ActionSheet
          visible
          title="Project"
          actions={facet.options.map((option) => ({
            label: option.value === ANY ? 'All projects' : option.label,
            selected: option.value === facet.value,
            onPress: () => facet.apply(option.value),
          }))}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </>
  )
})

/** The list, below the header. */
const StageSections = observer(function StageSections(props: TasksSurfaceProps) {
  const { board, filterCount } = props
  const folds = useStageFolds()
  const onToggleExpanded = useCallback((id: string) => board?.toggleExpanded(id), [board])
  // The shared board's groups: non-empty lanes plus the Proposed screening group.
  const groups = board?.groups ?? LOADING
  const pending = props.booting || groups === LOADING
  const proposals = board?.proposals ?? LOADING
  const screenable = proposals !== LOADING && proposals > 0
  const sections: Section[] = (groups === LOADING ? [] : groups).map((s) => ({
    key: s.stage,
    stage: s.stage,
    title: s.title,
    total: s.total,
    folded: board?.isFolded(folds[s.stage][0]) ?? folds[s.stage][0],
    // A folded group keeps its header (and so its count) and drops its rows.
    data: (board?.isFolded(folds[s.stage][0]) ?? folds[s.stage][0]) ? [] : s.rows,
  }))

  return (
    <BootstrapCrossfade resolved={!pending} placeholder={<TasksSkeleton />}>
      <SectionList
        {...listWindow}
        ref={props.refresh.listRef as never}
        sections={sections}
        keyExtractor={(row) => row.id}
        stickySectionHeadersEnabled={false}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        refreshControl={props.refresh.refreshControl}
        contentContainerStyle={[
          styles.listContent,
          { paddingBottom: props.bottomInset + space.lg },
        ]}
        {...props.refresh.refreshAccessibilityProps}
        {...props.minimizeOnScroll}
        scrollEventThrottle={listWindow.scrollEventThrottle}
        ListHeaderComponent={
          <>
            <StorageNoticeAlert />
            <RefreshOffer />
            <WorkspaceContinuityNotice />
          </>
        }
        renderSectionHeader={({ section }) => (
          <GroupHeader
            title={section.title}
            count={section.total}
            collapsed={section.folded}
            // A search holds every group open, so there is nothing to fold.
            onToggle={
              board?.searching ? undefined : () => board?.toggleFold(folds[section.stage][1])
            }
            {...(section.stage === 'proposed' && screenable
              ? { onScreen: props.onScreenProposals }
              : {})}
          />
        )}
        // Rows exist only once the board does.
        renderItem={({ item, index, section }) =>
          board ? (
            <TaskRow
              row={item}
              board={board}
              issue={board.issue(item.id)}
              first={index === 0}
              last={index === section.data.length - 1}
              onOpen={props.onOpen}
              onToggleExpanded={onToggleExpanded}
              onOpenActions={props.onOpenActions}
            />
          ) : null
        }
        ListEmptyComponent={
          // `ListEmptyComponent` renders whenever data is empty, with no notion
          // of loading; without the guard it sits under the placeholder.
          pending ? null : board?.searching ? (
            <ListEmpty
              title="No matching tasks"
              body={
                board.includesDone
                  ? 'Try another title or ID, or clear a filter.'
                  : 'Try another title or ID. Done tasks are hidden unless a filter shows them.'
              }
              action={{ label: 'Clear search', onPress: () => searchBoard(board, '') }}
            />
          ) : filterCount > 0 ? (
            <ListEmpty
              title="No matching tasks"
              body="No task fits every filter you set."
              action={{ label: 'Change filters', onPress: props.onFilters }}
            />
          ) : (
            <ListEmpty
              title="No tasks"
              body="Tasks filed in your projects appear here."
              action={{ label: 'New task', onPress: props.onNewTask }}
            />
          )
        }
      />
    </BootstrapCrossfade>
  )
})

/** A group header on the card's own axis: chevron, name, count, and for
 *  Proposed a trailing "Screen". The whole bar folds the group. */
function GroupHeader({
  title,
  count,
  collapsed,
  onToggle,
  onScreen,
}: {
  title: string
  /** Null while the count over all history is on its way. */
  count: number | null
  collapsed: boolean
  onToggle: (() => void) | undefined
  onScreen?: () => void
}) {
  return (
    <View style={styles.header}>
      <PressableScale
        accessibilityRole="button"
        // `aria-expanded` beside `accessibilityState`: react-native-web reads
        // only the former. [POD-1664]
        accessibilityState={{ expanded: !collapsed }}
        aria-expanded={!collapsed}
        accessibilityLabel={
          count === null
            ? `${title}, counting tasks`
            : `${title}, ${count} task${count === 1 ? '' : 's'}`
        }
        accessibilityHint={collapsed ? 'Show this group' : 'Fold this group away'}
        disabled={!onToggle}
        onPress={onToggle}
        scaleTo={1}
        style={({ pressed }) => [styles.headerFold, pressed && styles.headerPressed]}
      >
        <Icon as={collapsed ? ChevronRight : ChevronDown} size={14} color={color.textFaint} />
        <Text style={styles.headerTitle}>{title}</Text>
        <Text style={styles.headerCount}>{count ?? '…'}</Text>
      </PressableScale>
      {onScreen ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Screen proposed"
          accessibilityHint={
            count === null
              ? 'Decide on proposals one at a time'
              : `Decide on ${count} proposal${count === 1 ? '' : 's'} one at a time`
          }
          onPress={onScreen}
          style={({ pressed }) => [styles.screen, pressed && styles.headerPressed]}
        >
          <Text style={styles.screenText}>Screen</Text>
        </PressableScale>
      ) : null}
    </View>
  )
}

/**
 * One task: mark, title and age, then its ID and why it stands out (needs you,
 * blocked, working), whose it is and where it came from. A parent also gets its
 * progress ("21/25") as a second button beside the row, which shows its
 * children in place; the row itself opens the task.
 */
const TaskRow = observer(function TaskRow({
  row,
  board,
  issue,
  first,
  last,
  onOpen,
  onToggleExpanded,
  onOpenActions,
}: {
  row: BoardListRow
  board: MobileTasksBoard
  issue: MobileTaskIssue
  first: boolean
  last: boolean
  onOpen: (id: string) => void
  onToggleExpanded: (id: string) => void
  onOpenActions: (issue: MobileTaskIssue) => void
}) {
  const press = useRowPress(
    () => onOpen(issue.id),
    () => onOpenActions(issue),
  )
  const loaded = here(issue.row)
  const edge = [styles.rowWrap, first && styles.rowFirst, last && styles.rowLast]
  // The shared load window resolves just this drawn row; membership stays live.
  if (!loaded) return <View style={[edge, styles.rowPlaceholder]} />
  let workingAgents: number, progress: MobileTaskIssue['taskProgress'], mark: TaskRowMark
  try {
    workingAgents = issue.confirmedWorkingAgents
    progress = issue.taskProgress
    mark = board.task(issue.id).mark
  } catch (error) {
    if (error === LOADING) return <View style={[edge, styles.rowPlaceholder]} />
    throw error
  }
  const finished = isFinished(issue)
  const state = taskStateWord(issue as unknown as RankedTaskIssue, workingAgents, progress)
  const parent = issue.treeParent
  const parentModel = parent === LOADING ? null : parent
  const childCount = row.childCount
  const unread = Boolean((issue as unknown as { unread?: boolean }).unread)
  const ref = issueDisplayRef(issue)
  const childHit = board.task(issue.id).childHit
  const accessibility = taskRowAccessibilityProps({
    seq: issue.seq,
    title: issue.title,
    ...(state
      ? {
          stateText:
            state.tone === 'quiet'
              ? taskRowFigure(board.task(issue.id).progress, null)
              : state.text,
        }
      : {}),
    onOpen: () => onOpen(issue.id),
    onShowActions: () => onOpenActions(issue),
  })
  return (
    <View style={[edge, styles.rowLine]}>
      {first ? null : <View style={styles.separator} />}
      <PressableScale
        accessibilityRole="button"
        {...workRowMenuEvents(() => onOpenActions(issue))}
        {...accessibility}
        {...(unread ? { accessibilityLabel: `${accessibility.accessibilityLabel}, unread` } : {})}
        {...press}
        delayLongPress={450}
        scaleTo={1}
        style={({ pressed }) => [
          styles.row,
          row.depth > 0 && { paddingLeft: space.md + row.depth * CHILD_INDENT },
          pressed && styles.pressed,
        ]}
      >
        <View style={styles.gutter}>
          <Mark mark={mark} />
        </View>
        <View style={styles.rowText}>
          <View style={styles.titleLine}>
            <Text
              style={[styles.title, unread && styles.titleUnread, finished && styles.titleFinished]}
              numberOfLines={1}
            >
              {issue.title}
            </Text>
            {unread ? <View style={styles.unreadDot} /> : null}
            {childCount > 0 ? null : <TaskFigure issue={issue} board={board} />}
          </View>
          <View style={styles.factLine}>
            <Text style={styles.ref}>{ref}</Text>
            {state && state.tone !== 'quiet' ? (
              <Text style={[styles.fact, { color: STATE_COLOR[state.tone] }]} numberOfLines={1}>
                {state.text[0]?.toUpperCase()}
                {state.text.slice(1)}
              </Text>
            ) : null}
            <AssigneeName assignee={issue.assignee} style={styles.fact} />
            {parentModel && row.depth === 0 ? (
              <Text style={styles.fact} numberOfLines={1}>
                from {issueDisplayRef(parentModel)}
              </Text>
            ) : null}
            <NotSavedMark kind="issue" id={issue.id} />
          </View>
          {childHit ? <ChildHitLine id={childHit} /> : null}
        </View>
      </PressableScale>
      {childCount > 0 ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={`${row.expanded ? 'Hide' : 'Show'} sub-tasks of ${ref}`}
          accessibilityState={{ expanded: row.expanded }}
          aria-expanded={row.expanded}
          onPress={() => onToggleExpanded(issue.id)}
          scaleTo={1}
          style={({ pressed }) => [styles.disclosure, pressed && styles.pressed]}
        >
          <TaskFigure issue={issue} board={board} />
          <Icon as={row.expanded ? ChevronDown : ChevronRight} size={14} color={color.textFaint} />
        </PressableScale>
      ) : null}
    </View>
  )
})

const STATE_COLOR: Record<TaskStateWord['tone'], string> = {
  alert: color.dangerText,
  attention: color.needsYouText,
  live: color.workingText,
  quiet: color.textFaint,
}

const TaskFigure = observer(function TaskFigure({
  issue,
  board,
}: {
  issue: MobileTaskIssue
  board: MobileTasksBoard
}) {
  return issue.childCount > 0 ? (
    <Text style={styles.figure}>{taskRowFigure(board.task(issue.id).progress, null)}</Text>
  ) : (
    <TaskAge issue={issue} />
  )
})

const TaskAge = observer(function TaskAge({ issue }: { issue: MobileTaskIssue }) {
  const now = useAgeNow(issue.updatedAt)
  return (
    <Text style={styles.figure}>{taskRowFigure(null, relativeTime(issue.updatedAt, now))}</Text>
  )
})

function Mark({ mark }: { mark: TaskRowMark }) {
  if (mark === 'needs')
    return <View style={[styles.dot, { backgroundColor: color.needsYouText }]} />
  if (mark === 'done') return <View style={[styles.dot, { backgroundColor: color.successText }]} />
  return (
    <View
      style={[
        styles.ring,
        { borderColor: mark === 'working' ? color.workingText : color.textFaint },
      ]}
    />
  )
}

/** How far a revealed child sits in from its parent. */
const CHILD_INDENT = space.md

const styles = StyleSheet.create({
  controls: { paddingTop: space.xs, gap: 2 },
  scope: { flexGrow: 0, flexShrink: 0 },
  scopeContent: { paddingHorizontal: GUTTER, gap: space.sm },
  chipTarget: { minHeight: 44, justifyContent: 'center' },
  chip: {
    minHeight: 32,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: space.md,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.surface,
  },
  chipProject: { ...sans(600), maxWidth: 220, color: color.text, fontSize: font.tiny },
  chipText: { ...sans(400), color: color.body, fontSize: font.tiny },
  listContent: { flexGrow: 1 },
  pressed: { backgroundColor: color.surfacePressed },
  // Compact headers retain a full 44pt control target.
  header: {
    minHeight: 44,
    marginHorizontal: GUTTER,
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerFold: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingHorizontal: space.md,
    borderRadius: radius.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  headerPressed: { backgroundColor: color.quaternaryFill },
  headerTitle: { ...sans(600), color: color.textDim, fontSize: font.tiny },
  headerCount: { ...mono(400), color: color.textFaint, fontSize: font.micro },
  screen: {
    minHeight: 44,
    paddingHorizontal: space.md,
    borderRadius: radius.md,
    justifyContent: 'center',
  },
  screenText: { ...sans(600), color: color.accentTint, fontSize: font.tiny },
  rowWrap: {
    marginHorizontal: GUTTER,
    backgroundColor: color.surface,
    overflow: 'hidden',
  },
  rowFirst: { borderTopLeftRadius: radius.card, borderTopRightRadius: radius.card },
  rowLast: { borderBottomLeftRadius: radius.card, borderBottomRightRadius: radius.card },
  rowPlaceholder: { height: 56 },
  rowLine: { flexDirection: 'row', alignItems: 'stretch' },
  row: {
    flex: 1,
    minWidth: 0,
    minHeight: 56,
    flexDirection: 'row',
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: 9,
  },
  // Separators start where the title does: 12 inset + 14 mark + 8 gap.
  separator: {
    position: 'absolute',
    top: 0,
    left: 34,
    right: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: color.hairline,
  },
  // The mark centres on the title's line, not on the row.
  gutter: { width: 14, height: 20, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  ring: { width: 8, height: 8, borderRadius: 4, borderWidth: 1.5 },
  rowText: { flex: 1, minWidth: 0, gap: 3 },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  title: {
    ...sans(400),
    flex: 1,
    minWidth: 0,
    color: color.text,
    fontSize: font.small,
    lineHeight: 20,
  },
  titleUnread: { ...sans(600) },
  titleFinished: { color: color.textDim },
  unreadDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: color.workingText },
  factLine: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minWidth: 0 },
  ref: { ...mono(400), color: color.textFaint, fontSize: font.micro, lineHeight: 16 },
  fact: {
    ...sans(400),
    flexShrink: 1,
    color: color.textFaint,
    fontSize: font.tiny,
    lineHeight: 16,
  },
  disclosure: {
    minWidth: 60,
    paddingLeft: space.sm,
    paddingRight: space.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space.xs,
  },
  figure: {
    ...mono(400),
    textAlign: 'right',
    color: color.textFaint,
    fontSize: font.micro,
    fontVariant: ['tabular-nums'],
  },
})
