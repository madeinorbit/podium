import type { SessionView } from '@podium/client-core/session-values'
import type { IssueNavigationModel } from '@podium/client-core/values'
import {
  FULL_DECK_FILTERS,
  type FullDeck,
  type FullDeckFilter,
  type FullDeckTask,
} from '@podium/client-graph/mission-full-deck'
import { ProposalSubmissions } from '@podium/client-graph/mission-proposals'
import type { MissionScreen } from '@podium/client-graph/mission-screen'
import { settled } from '@podium/client-graph/mission-view'
import { ROW_WINDOW_SIZE } from '@podium/client-graph/row-window'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import { observer } from 'mobx-react-lite'
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import {
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native'
import { useIssueRowActions } from '../lib/issue-row-actions'
import { useProposalPorts } from '../lib/proposal-ports'
import { webHitArea } from '../lib/web-hit-area'
import { color, font, leading, mono, radius, sans, space } from '../theme/theme'
import { deckColor } from './deck-colors'
import { Icon } from './Icon'
import { Check, ChevronDown, ChevronRight } from './icons'
import { DoneHidden, DoneToggle } from './MissionDeckDone'
import {
  DeckContent,
  DeckGroup,
  DeckProposals,
  DeckRow,
  DeckTasks,
  MissionDeckList,
} from './MissionDeckList'
import {
  DECK_ROW_MENU_AHEAD,
  DeckAgentRow,
  DeckPhaseHeading,
  DeckSeatRow,
  DeckTaskRow,
} from './MissionDeckRows'
import { DeckGauge, DeckVitalsLine, deckVitals } from './MissionGauge'
import { MissionProposalRow } from './MissionProposalRow'
import { MissionProposalSlot } from './MissionProposalSlot'
import type { DeckTaskRowProps } from './mission-deck-rows.types'
import type { MissionProposalRowProps } from './mission-proposal-row.types'
import { StageGlyph } from './StageGlyph'
import { EmptyState } from './ui'
import type { WorkMenuSheet } from './WorkIssueMenu'

/** The shared FullDeck projection in a full-screen native list: the page right of the chat. */

/**
 * Reveal the selected seat using the deck's existing fold actions. A user can
 * fold it again without the selection continually reopening it.
 */
export function useRevealSeat(screen: MissionScreen | null | undefined, sessionId?: string) {
  const ready = screen?.ready === true
  useEffect(() => {
    if (!ready || !screen || !sessionId) return
    let id: string | null =
      screen.crew.find((session) => session.sessionId === sessionId)?.issueId ?? null
    while (id && screen.members.has(id)) {
      const task = screen.full.task(id)
      if (task.foldable && !task.open) screen.full.toggleFold(id)
      id = task.parentId
    }
  }, [ready, screen, sessionId])
}

const WEB = Platform.OS === 'web'

const FILTER_LABEL: Readonly<Record<FullDeckFilter, string>> = {
  all: 'All',
  'needs-you': 'Needs you',
  active: 'Active',
  'up-next': 'Up next',
}

/** As WorkIssueMenu's own acts: a refused row write leaves the row as it was. */
const ignoreRowError = () => {}

export const MissionDeck = observer(function MissionDeck({
  screen,
  currentSessionId,
  onOpenSession,
  onOpenTask,
  onOpenTaskMenu,
  onScreenProposals,
  showTitle = true,
}: {
  screen: MissionScreen
  currentSessionId: string | undefined
  onOpenSession: (session: SessionView) => void
  onOpenTask: (issue: IssueNavigationModel) => void
  /** A task row's menu, or (with `sheet`) the one sheet a native menu row asked for. */
  onOpenTaskMenu: (issue: IssueNavigationModel, sheet?: WorkMenuSheet) => void
  onScreenProposals: () => void
  showTitle?: boolean
}) {
  const full = screen.full
  const proposalPorts = useProposalPorts()
  const submissions = useMemo(() => new ProposalSubmissions(full, 'brief'), [full])
  const receiptDeadline = submissions.receiptDeadline
  useEffect(() => {
    if (receiptDeadline === null) return
    const timer = setTimeout(
      () => submissions.expireReceipts(),
      Math.max(0, receiptDeadline - Date.now()),
    )
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active') submissions.expireReceipts()
    })
    return () => {
      clearTimeout(timer)
      listener.remove()
    }
  }, [submissions, receiptDeadline])
  const vitals = deckVitals(full)
  // Past the filters' breakpoint the Done toggle takes its own line: beside
  // the vitals at accessibility sizes it ran off the screen edge as "Hide".
  const stackedVitals = useWindowDimensions().fontScale > SEGMENT_MAX_SCALE
  const [proposalsOpen, setProposalsOpen] = useState(true)
  const acceptedTree = full.ready ? submissions.acceptedTree : null
  // Beside Done the summary drops Up next; the done/total count always shows.
  // When the line and the toggle do not fit together, the row wraps the toggle
  // onto its own line instead of clipping it or dropping the count.
  const compactVitals = !stackedVitals && acceptedTree?.filterable === true
  const rowIds = acceptedTree?.rowIds ?? []
  const proposalIds = full.ready ? submissions.ids : []
  const seatIds = full.ready ? settled(() => full.root.sessionIds) : []
  const rootSeats = seatIds === LOADING ? [] : seatIds
  const title = settled(() => screen.rootTitle)
  const issueOf = useCallback(
    (id: string): IssueNavigationModel | null => {
      const value = screen.reader.issue(id)
      return value && value !== LOADING ? value : null
    },
    [screen],
  )
  const openSession = useCallback(
    (id: string) => onOpenSession(screen.pool.sessionObject(id) as unknown as SessionView),
    [screen, onOpenSession],
  )
  const openTask = useCallback(
    (id: string) => {
      const issue = issueOf(id)
      if (issue) onOpenTask(issue)
    },
    [issueOf, onOpenTask],
  )
  const openTaskMenu = useCallback(
    (id: string, sheet?: WorkMenuSheet) => {
      const issue = issueOf(id)
      if (issue) onOpenTaskMenu(issue, sheet)
    },
    [issueOf, onOpenTaskMenu],
  )
  // iOS task rows carry Work's row acts as a native context menu: direct acts
  // write through the store, and rename, delete or a guarded close hand back
  // to the host's WorkIssueMenu with the sheet to open.
  const rowActions = useIssueRowActions({
    openMenu: openTaskMenu,
    onError: ignoreRowError,
  })

  // The gauge heads the coordinator card when there is one: a header-only
  // section of its own would add List's empty-section padding beneath it.
  const head = (
    <View style={styles.head}>
      {showTitle ? (
        <Text style={styles.title} numberOfLines={2} accessibilityRole="header">
          {title === LOADING ? '' : title}
        </Text>
      ) : null}
      {vitals ? (
        <>
          <DeckGauge vitals={vitals} />
          <View style={stackedVitals ? styles.vitalsStacked : styles.vitalsRow}>
            <View style={styles.vitalsText} testID="deck-vitals-text">
              <DeckVitalsLine vitals={vitals} showUpNext={!compactVitals} />
            </View>
            {acceptedTree?.filterable ? <DoneToggle full={full} /> : null}
          </View>
        </>
      ) : (
        <Text style={styles.sub}>Loading tasks…</Text>
      )}
    </View>
  )

  return (
    <MissionDeckList>
      {rootSeats.length > 0 ? (
        <DeckGroup testID="deck-crew" header={<View style={styles.headAbove}>{head}</View>}>
          {rootSeats.map((id, index) => (
            <DeckRow key={id}>
              <SeatRow
                task={full.root}
                sessionId={id}
                first={index === 0}
                current={id === currentSessionId}
                onOpenSession={openSession}
              />
            </DeckRow>
          ))}
        </DeckGroup>
      ) : (
        <DeckContent>{head}</DeckContent>
      )}

      {acceptedTree?.filterable ? (
        <DeckContent>
          <View style={styles.filterBar}>
            <Filters full={full} />
          </View>
        </DeckContent>
      ) : null}

      <DeckTasks ids={rowIds}>
        <DeckRows
          full={full}
          rowIds={rowIds}
          currentSessionId={currentSessionId}
          onOpenSession={openSession}
          onOpenTask={openTask}
          onOpenTaskMenu={openTaskMenu}
          onAction={rowActions.onAction}
          onStatus={rowActions.onStatus}
        />
      </DeckTasks>

      {full.ready && rowIds.length === 0 && acceptedTree?.filterable && full.filter !== 'all' ? (
        <DeckContent>
          <Text style={styles.empty}>
            Nothing {FILTER_LABEL[full.filter].toLowerCase()} right now.
          </Text>
        </DeckContent>
      ) : null}
      {full.ready &&
      !acceptedTree?.filterable &&
      rootSeats.length === 0 &&
      proposalIds.length === 0 ? (
        <DeckContent>
          <EmptyState title="No tasks or agents on this mission yet." />
        </DeckContent>
      ) : null}
      <DeckProposals
        ids={proposalsOpen ? proposalIds : []}
        header={
          proposalIds.length > 0 ? (
            <View style={styles.section}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Proposals, ${proposalIds.length}`}
                accessibilityState={{ expanded: proposalsOpen }}
                aria-expanded={proposalsOpen}
                onPress={() => setProposalsOpen((open) => !open)}
                style={styles.sectionToggle}
              >
                <View style={styles.gutter}>
                  <StageGlyph stage="proposed" tint={deckColor.proposal} ground={color.groupedBg} />
                </View>
                <Text style={styles.sectionTitle} numberOfLines={2}>
                  Proposed
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Screen proposals"
                onPress={onScreenProposals}
                style={styles.sectionAction}
              >
                <Text style={styles.sectionActionLabel}>Screen</Text>
              </Pressable>
              <Pressable
                accessible={false}
                onPress={() => setProposalsOpen((open) => !open)}
                style={styles.sectionTrail}
              >
                <Text style={styles.sectionCount}>{proposalIds.length}</Text>
                <Icon
                  as={proposalsOpen ? ChevronDown : ChevronRight}
                  size={13}
                  color={color.textFaint}
                />
              </Pressable>
            </View>
          ) : undefined
        }
      >
        {proposalsOpen
          ? proposalIds.map((id, index) => (
              <MissionProposalSlot
                key={id}
                id={id}
                window={submissions.window}
                prime={index < ROW_WINDOW_SIZE}
                first={index === 0}
              >
                <ProposalContent
                  full={full}
                  id={id}
                  first={index === 0}
                  submissions={submissions}
                  onSubmit={(action) => void submissions.submit(id, action, proposalPorts)}
                  onPress={() => {
                    const issue = issueOf(id)
                    if (issue) onOpenTask(issue)
                  }}
                />
              </MissionProposalSlot>
            ))
          : null}
      </DeckProposals>
      {/* What Show Done would add, said once at the end of the list (POD-2666). */}
      {acceptedTree?.filterable ? <DoneHidden full={full} /> : null}
    </MissionDeckList>
  )
})

/** Resolve each task only inside the native slot's active window. */
const ProposalContent = observer(function ProposalContent({
  full,
  id,
  ...props
}: Omit<MissionProposalRowProps, 'task'> & { full: FullDeck; id: string }) {
  return <MissionProposalRow {...props} task={full.task(id)} />
})

/**
 * One segmented control over the shared filters: exactly one selected segment
 * (iOS UISegmentedControl, widths by content). Done is not a filter; it is the
 * separate Show/Hide toggle beside the counts. Each segment's 44pt hit area is
 * reserved in layout around the 32pt track. At accessibility text sizes the
 * segments stop fitting, so the same choices stack as full-width checkmark rows
 * at the person's own size (Settings' single-choice lists), never shrunk.
 */
const Filters = observer(function Filters({ full }: { full: FullDeck }) {
  const counts = full.phoneCounts
  // The shared tone: red when anything Needs you lists has errored, else amber.
  const needsTone = full.needsYouTone === 'error' ? styles.errorText : styles.needsText
  const { fontScale } = useWindowDimensions()
  if (fontScale > SEGMENT_MAX_SCALE) {
    return (
      <View style={styles.choices} accessibilityRole="tablist">
        {FULL_DECK_FILTERS.map((filter, index) => {
          const on = full.filter === filter
          const count = counts[filter]
          return (
            <Pressable
              key={filter}
              accessibilityRole="tab"
              aria-selected={on}
              accessibilityLabel={`${FILTER_LABEL[filter]}, ${count}`}
              testID={`deck-filter-${filter}`}
              onPress={() => full.setFilter(filter)}
              style={({ pressed }) => [
                styles.choice,
                index > 0 && styles.choiceRule,
                pressed && styles.choicePressed,
              ]}
            >
              <Text style={styles.choiceLabel}>
                {FILTER_LABEL[filter]}{' '}
                <Text
                  style={[styles.segmentCount, filter === 'needs-you' && count > 0 && needsTone]}
                >
                  {count}
                </Text>
              </Text>
              {on ? <Icon as={Check} size={17} color={deckColor.live} /> : null}
            </Pressable>
          )
        })}
      </View>
    )
  }
  if (WEB)
    return (
      // Work's segmented control, with segments as wide as their words: four
      // equal ones cut "Needs you" and lose every count at 320px.
      <View style={styles.webSegments} accessibilityRole="tablist" accessibilityLabel="Show tasks">
        {FULL_DECK_FILTERS.map((filter) => {
          const on = full.filter === filter
          const count = counts[filter]
          return (
            <Pressable
              key={filter}
              accessibilityRole="tab"
              aria-selected={on}
              accessibilityLabel={`${FILTER_LABEL[filter]}, ${count}`}
              testID={`deck-filter-${filter}`}
              onPress={() => full.setFilter(filter)}
              {...webHitArea({ top: 2, bottom: 2 })}
              style={({ pressed }) => [
                styles.webSegment,
                on && styles.webSegmentOn,
                pressed && !on && styles.webSegmentPressed,
              ]}
            >
              <Text style={[styles.webSegmentLabel, on && styles.webSegmentLabelOn]}>
                {FILTER_LABEL[filter]}{' '}
                <Text
                  style={[styles.webSegmentCount, filter === 'needs-you' && count > 0 && needsTone]}
                >
                  {count}
                </Text>
              </Text>
            </Pressable>
          )
        })}
      </View>
    )
  return (
    <View style={styles.segmentsBox} accessibilityRole="tablist">
      <View style={styles.segmentsTrack} />
      {FULL_DECK_FILTERS.map((filter) => {
        const on = full.filter === filter
        const count = counts[filter]
        return (
          <Pressable
            key={filter}
            accessibilityRole="tab"
            aria-selected={on}
            accessibilityLabel={`${FILTER_LABEL[filter]}, ${count}`}
            testID={`deck-filter-${filter}`}
            onPress={() => full.setFilter(filter)}
            style={styles.segmentHit}
          >
            <View style={[styles.segment, on && styles.segmentOn]}>
              <Text
                numberOfLines={1}
                // UISegmentedControl shrinks a label that does not fit its
                // segment; at accessibility sizes the rows above take over.
                adjustsFontSizeToFit
                minimumFontScale={0.85}
                maxFontSizeMultiplier={SEGMENT_MAX_SCALE}
                style={[styles.segmentLabel, on && styles.segmentLabelOn]}
              >
                {FILTER_LABEL[filter]}{' '}
                <Text
                  style={[styles.segmentCount, filter === 'needs-you' && count > 0 && needsTone]}
                >
                  {count}
                </Text>
              </Text>
            </View>
          </Pressable>
        )
      })}
    </View>
  )
})

/** The header of a card with no heading, so List keeps its gap above it. */
function GroupGap() {
  return <View style={styles.groupGap} />
}

/**
 * Phases become section headings; the tasks under one heading share one
 * grouped card. Tasks outside any phase group the same way.
 */
const DeckRows = observer(function DeckRows({
  full,
  rowIds,
  currentSessionId,
  onOpenSession,
  onOpenTask,
  onOpenTaskMenu,
  onAction,
  onStatus,
}: {
  full: FullDeck
  rowIds: readonly string[]
  currentSessionId: string | undefined
  onOpenSession: (id: string) => void
  onOpenTask: (id: string) => void
  onOpenTaskMenu: (id: string) => void
  onAction: ReturnType<typeof useIssueRowActions>['onAction']
  onStatus: ReturnType<typeof useIssueRowActions>['onStatus']
}) {
  const prime = new Set(rowIds.slice(0, ROW_WINDOW_SIZE))
  const blocks: { phase: FullDeckTask | null; tasks: FullDeckTask[]; phaseStart: boolean }[] = []
  for (const id of rowIds) {
    const task = full.task(id)
    if (settled(() => task.kind) === 'phase')
      blocks.push({ phase: task, tasks: [], phaseStart: true })
    else {
      const last = blocks[blocks.length - 1]
      const phaseId = settled(() => task.phaseId)
      const phase = typeof phaseId === 'string' ? full.task(phaseId) : null
      if (last && last.phase?.id === phase?.id) last.tasks.push(task)
      else blocks.push({ phase, tasks: [task], phaseStart: false })
    }
  }
  return (
    <>
      {blocks.map(({ phase, tasks, phaseStart }, index) => {
        // Key by group and its occurrence, not by its first task: a first task
        // that changes state must not remount the native rows beside it.
        const groupKey = phase?.id ?? 'loose'
        const occurrence = blocks
          .slice(0, index)
          .filter((block) => (block.phase?.id ?? 'loose') === groupKey).length
        const phaseSeats =
          phase && phaseStart ? settled(() => (phase.open ? phase.sessionIds : [])) : []
        const leadingSeats = phaseSeats === LOADING ? [] : phaseSeats
        return (
          <Fragment key={`${groupKey}-${occurrence}`}>
            <DeckGroup
              testID={`deck-group-${phase?.id ?? 'loose'}`}
              heading={phase ? <DeckPhaseHeading phase={phase} /> : undefined}
              header={phase || WEB ? undefined : <GroupGap />}
            >
              {phase &&
                leadingSeats.map((id) => (
                  <DeckRow key={id}>
                    <AgentRow
                      task={phase}
                      sessionId={id}
                      indent={0}
                      current={id === currentSessionId}
                      onOpenSession={onOpenSession}
                    />
                  </DeckRow>
                ))}
              {tasks.map((task, row) => (
                <TaskRows
                  key={task.id}
                  primeMenu={prime.has(task.id)}
                  task={task}
                  phase={phase}
                  first={row === 0 && leadingSeats.length === 0}
                  currentSessionId={currentSessionId}
                  onOpenTask={onOpenTask}
                  onOpenTaskMenu={onOpenTaskMenu}
                  onOpenSession={onOpenSession}
                  onAction={onAction}
                  onStatus={onStatus}
                />
              ))}
            </DeckGroup>
          </Fragment>
        )
      })}
    </>
  )
})

/** Each task owns its handlers and menu. Count/crew updates above it cannot
 * replace every row's props and redraw all native context menus. */
const TaskRows = observer(function TaskRows({
  primeMenu,
  task,
  phase,
  first,
  currentSessionId,
  onOpenTask,
  onOpenTaskMenu,
  onOpenSession,
  onAction,
  onStatus,
}: {
  primeMenu: boolean
  task: FullDeckTask
  phase: FullDeckTask | null
  first: boolean
  currentSessionId: string | undefined
  onOpenTask: (id: string) => void
  onOpenTaskMenu: (id: string) => void
  onOpenSession: (id: string) => void
  onAction: ReturnType<typeof useIssueRowActions>['onAction']
  onStatus: ReturnType<typeof useIssueRowActions>['onStatus']
}) {
  const shape = settled(() => ({
    depth: task.depth,
    base: phase ? phase.depth + 1 : 0,
    seats: task.open ? task.sessionIds : [],
  }))
  const indent = shape === LOADING ? 0 : Math.max(0, shape.depth - shape.base)
  const seats = shape === LOADING ? [] : shape.seats
  const onPress = useCallback(() => onOpenTask(task.id), [onOpenTask, task])
  const onLongPress = useCallback(() => onOpenTaskMenu(task.id), [onOpenTaskMenu, task])
  // Only the iOS row builds its context menu ahead of the press (UIKit owns
  // the long press there). Elsewhere the long press opens the sheet by id, so
  // a drawn row must not build the task's whole issue model (POD-9075: about
  // 28 MiB of phone web heap for the 1,286-task deck).
  // Keep the native labels and disclosure buttons for every row, but build
  // expensive menus only for the first window and appearing SwiftUI cells.
  const [appeared, setAppeared] = useState(false)
  const issue =
    DECK_ROW_MENU_AHEAD && (primeMenu || appeared)
      ? task.deck.screen.reader.issue(task.id)
      : undefined
  const menu = useMemo<DeckTaskRowProps['menu']>(
    () =>
      issue && issue !== LOADING
        ? {
            issue,
            onAction: (action) => onAction(task.id, action),
            onStatus: (value) => onStatus(task.id, value),
          }
        : undefined,
    [issue, task, onAction, onStatus],
  )
  return (
    <>
      <DeckRow>
        <DeckTaskRow
          task={task}
          indent={indent}
          first={first}
          onPress={onPress}
          onLongPress={onLongPress}
          onAppearance={setAppeared}
          menu={menu}
        />
      </DeckRow>
      {seats.map((id) => (
        <DeckRow key={id}>
          <AgentRow
            task={task}
            sessionId={id}
            indent={indent}
            current={id === currentSessionId}
            onOpenSession={onOpenSession}
          />
        </DeckRow>
      ))}
    </>
  )
})

const AgentRow = observer(function AgentRow({
  onOpenSession,
  ...props
}: Omit<Parameters<typeof DeckAgentRow>[0], 'onPress'> & { onOpenSession: (id: string) => void }) {
  const { sessionId } = props
  const onPress = useCallback(() => onOpenSession(sessionId), [onOpenSession, sessionId])
  return <DeckAgentRow {...props} onPress={onPress} />
})

const SeatRow = observer(function SeatRow({
  onOpenSession,
  ...props
}: Omit<Parameters<typeof DeckSeatRow>[0], 'onPress'> & { onOpenSession: (id: string) => void }) {
  const { sessionId } = props
  const onPress = useCallback(() => onOpenSession(sessionId), [onOpenSession, sessionId])
  return <DeckSeatRow {...props} onPress={onPress} />
})

/** Every row's glyph column, then its text column, on the 4pt grid. */
const GUTTER = 20
const INSET = space.lg
/** A child's glyph sits in its parent's title column, like its seats. */
const _INDENT = GUTTER + space.md
const _ROW_H = 44
/** UISegmentedControl stops growing its labels a little past the default size. */
const SEGMENT_MAX_SCALE = 1.35

/** Hit area reserved above the 32pt segment track: 44pt rows. */
const SEGMENT_HIT_PAD = 12
/** How far a 44pt header control reaches past a 22pt title line, each side. */
const SECTION_HIT_PAD = 11
const _DISCLOSURE_SLOP = { top: 4, bottom: 4, left: 8, right: 4 }
const styles = StyleSheet.create({
  // The web deck sits on the page's 20px gutter; its headings share that column.
  head: WEB ? { gap: space.sm } : { gap: space.sm, paddingHorizontal: INSET, paddingTop: space.sm },
  headAbove: { paddingBottom: WEB ? 0 : space.lg },
  webSegments: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: radius.lg,
    backgroundColor: color.surface,
  },
  webSegment: {
    flexGrow: 1,
    minHeight: 40,
    paddingHorizontal: 5,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: radius.md,
  },
  webSegmentOn: { backgroundColor: color.surfacePressed },
  webSegmentPressed: { opacity: 0.6 },
  webSegmentLabel: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
    ...({ whiteSpace: 'nowrap' } as object),
  },
  webSegmentLabelOn: { ...sans(600), color: color.text },
  webSegmentCount: {
    ...mono(400),
    color: color.textFaint,
    fontSize: font.micro,
  },
  title: {
    ...sans(600),
    color: color.text,
    fontSize: font.body,
    lineHeight: 24,
  },
  sub: { ...sans(400), color: color.textDim, fontSize: font.tiny, lineHeight: leading(font.tiny) },
  vitalsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.xs,
  },
  vitalsStacked: { alignItems: 'flex-start', gap: space.xs },
  // Content-sized basis, so the row wraps the toggle before shrinking the text.
  vitalsText: { flexGrow: 1, flexShrink: 1, minWidth: 0, maxWidth: '100%' },
  // SwiftUI keeps ~20pt between any header and its first row: that is the gap.
  groupGap: { height: 0 },
  /** The 44pt hit row; the 32pt track sits at its foot, so the reserved band
   * lies in the gap above it and the card below keeps List's spacing. */
  segmentsBox: { flexDirection: 'row', paddingHorizontal: 2, gap: 2 },
  segmentsTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: SEGMENT_HIT_PAD,
    bottom: 0,
    borderRadius: radius.card,
    backgroundColor: color.tertiaryFill,
  },
  segmentHit: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 'auto',
    minHeight: 44,
    paddingTop: SEGMENT_HIT_PAD + 2,
    paddingBottom: 2,
  },
  // The reserved hit band above the track keeps the visible 24pt gap.
  filterBar: { paddingTop: WEB ? 0 : space.xl - SEGMENT_HIT_PAD },
  choices: {
    borderRadius: radius.card,
    backgroundColor: color.groupedCard,
    overflow: 'hidden',
  },
  choice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    minHeight: 44,
    paddingHorizontal: INSET,
    paddingVertical: space.md,
  },
  choiceRule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.hairline },
  choicePressed: { backgroundColor: color.tertiaryFill },
  choiceLabel: { ...sans(400), flex: 1, color: color.text, fontSize: font.body },
  segment: {
    flexGrow: 1,
    minHeight: 28,
    paddingHorizontal: space.sm,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentOn: {
    backgroundColor: deckColor.segmentThumb,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
  },
  segmentLabel: { ...sans(500), color: color.text, fontSize: font.tiny },
  segmentLabelOn: { ...sans(600) },
  segmentCount: { ...sans(400), color: color.textDim, fontVariant: ['tabular-nums'] },
  // Its controls are 44pt rows in layout; the padding around them puts the
  // title 24 below the previous card and 12 above its own, as the native
  // phase headings (DeckPhaseHeading).
  section: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingLeft: WEB ? 0 : INSET,
    paddingRight: WEB ? 0 : INSET - space.sm,
    paddingTop: WEB ? 0 : space.xl - SECTION_HIT_PAD,
    paddingBottom: WEB ? 0 : space.md - SECTION_HIT_PAD,
  },
  sectionToggle: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  sectionTitle: {
    ...sans(600),
    flex: 1,
    minWidth: 0,
    color: color.text,
    fontSize: font.body,
    lineHeight: leading(font.body),
  },
  /** Count and chevron share one trailing column on every heading. */
  sectionTrail: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 44,
    paddingHorizontal: space.sm,
  },
  sectionCount: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
    fontVariant: ['tabular-nums'],
  },
  sectionAction: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: space.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionActionLabel: { ...sans(400), color: deckColor.proposalText, fontSize: font.small },
  gutter: { width: GUTTER, alignItems: 'center', justifyContent: 'center' },
  // Row glyphs sit on the title's first line (Reminders, Mail), whatever the
  // row's height: a box one title line tall, below the text's top padding.
  needsText: { color: deckColor.needsYou },
  errorText: { color: deckColor.error },
  empty: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
    paddingHorizontal: WEB ? 0 : INSET,
    paddingVertical: space.md,
  },
})
