/** The desktop's calm two-line row, with touch targets for the phone web app. */

import { relativeTime } from '@podium/client-core/focus'
import type { IssueNavigationModel } from '@podium/client-core/values'
import { omitGone } from '@podium/client-graph/lookup'
import { useWorklistModel } from '@podium/client-graph/react'
import type { WorklistIssue } from '@podium/client-graph/worklist/issue'
import type { MobileWorkRef } from '@podium/client-graph/worklist/mobile'
import { mobileWorkView } from '@podium/client-graph/worklist/mobile'
import type { PhoneWorkLane } from '@podium/client-graph/worklist/phone'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import type { RowTone } from '@podium/client-graph/worklist/voice'
import type { SessionId } from '@podium/model'
import { issueDisplayRef } from '@podium/protocol'
import { observer } from 'mobx-react-lite'
import { memo, useCallback, useEffect, useId, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import { useMobilePool } from '../client/mobile-pool'
import { AssigneeName } from '../components/AssigneeName'
import { DeliveryFailureMark } from '../components/DeliveryFailureMark'
import { GUTTER } from '../components/list-controls'
import { NotSavedMark } from '../components/NotSavedMark'
import { PressableScale } from '../components/PressableScale'
import { WorkingMark } from '../components/WorkingMark'
import { useRowPress } from '../hooks/useRowPress'
import { useAgeNow } from '../lib/clock-hooks'
import { mobileRowStamp } from '../lib/work-sections'
import { alpha } from '../theme/mix'
import { color, font, mono, sans, space } from '../theme/theme'
import { workRowMenuEvents } from './work-row-menu-events'

export const NAV_LOADER_DELAY_MS = 150
export function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!active) {
      setOn(false)
      return
    }
    const timer = setTimeout(() => setOn(true), delayMs)
    return () => clearTimeout(timer)
  }, [active, delayMs])
  return on
}

export interface WorkListRowProps {
  row: WorklistIssue
  lane?: PhoneWorkLane
  onTuck?: () => void
  navPending: boolean
  onOpen: () => void
  onLongPress: () => void
  onRestore?: () => void
  focusId?: string
  /** The sub-task a search matched, named under its task. */
  childHit?: string | null
}

export const WorkRow = observer(function WorkRow({
  row,
  lane = 'open',
  navPending,
  onOpen,
  onLongPress,
  onRestore,
  focusId,
  childHit,
}: WorkListRowProps) {
  const ownFocusId = useId()
  const press = useRowPress(onOpen, onLongPress)
  const navLoader = useDelayedFlag(navPending, NAV_LOADER_DELAY_MS)
  useEffect(() => {
    if (row.ready === 'ready') onRestore?.()
  }, [row, row.ready, onRestore])
  if (typeof row.ready === 'symbol') return <View accessibilityLabel="Loading work" />
  if (row.ready !== 'ready') return null
  const ref = issueDisplayRef(row.issue)
  const voice = row.voice
  const word =
    lane === 'snoozed'
      ? row.snoozeLabel
      : lane === 'closed'
        ? voice.word === 'Landed'
          ? 'Landed'
          : 'Closed'
        : voice.word
  const tone =
    lane === 'snoozed'
      ? 'idle'
      : lane === 'closed'
        ? word === 'Landed'
          ? 'done'
          : 'closed'
        : voice.tone
  const unread = row.emphasizeUnread
  return (
    <PressableScale
      nativeID={focusId ?? ownFocusId}
      {...workRowMenuEvents(onLongPress)}
      accessibilityRole="button"
      accessibilityLabel={`${ref} ${row.title}`}
      accessibilityValue={{
        text: `${word}${unread ? ' · Unread' : ''}${row.deliveryAttention === 'failed' ? ' · Message not delivered' : row.deliveryAttention === 'unknown' ? ' · Message not confirmed' : ''}`,
      }}
      accessibilityHint="Open task. Long press for actions."
      {...press}
      delayLongPress={450}
      scaleTo={1}
      style={({ pressed }) => [
        rowStyles.row,
        row.selected && rowStyles.selected,
        pressed && rowStyles.pressed,
      ]}
    >
      <View style={rowStyles.titleLine}>
        <Text
          style={[
            rowStyles.title,
            unread && rowStyles.unread,
            lane === 'closed' && rowStyles.closed,
          ]}
          numberOfLines={1}
        >
          {row.title}
        </Text>
        {row.deliveryAttention ? (
          <DeliveryFailureMark
            label={
              row.deliveryAttention === 'failed' ? 'Message not delivered' : 'Message not confirmed'
            }
            size={16}
          />
        ) : null}
        {unread ? <View style={rowStyles.unreadDot} /> : null}
        {navLoader ? (
          <ActivityIndicator accessibilityLabel="Opening" size="small" color={color.textDim} />
        ) : (
          <WorkStamp row={row} lane={lane} />
        )}
      </View>
      <View style={rowStyles.statusLine}>
        <StatusMark tone={tone} />
        <Text
          style={[
            rowStyles.status,
            tone === 'needs' && rowStyles.needs,
            tone === 'error' && rowStyles.error,
          ]}
          numberOfLines={1}
        >
          {word}
        </Text>
        {lane === 'open' && voice.sub ? (
          <Text style={rowStyles.fact} numberOfLines={1}>
            {voice.sub}
          </Text>
        ) : null}
        {row.ownerBadge ? (
          <AssigneeName assignee={row.ownerBadge} prefix="· " style={rowStyles.fact} />
        ) : null}
        <NotSavedMark kind="issue" id={row.id} />
        <View style={rowStyles.spacer} />
        <Text style={rowStyles.ref}>{ref}</Text>
      </View>
      {childHit ? <ChildHitLine id={childHit} /> : null}
    </PressableScale>
  )
})

/** Why a search shows this task: the sub-task that matched. */
export const ChildHitLine = observer(function ChildHitLine({ id }: { id: string }) {
  const pool = useMobilePool()
  const issue = pool ? omitGone(pool.model('issue', id)) : undefined
  if (!issue || typeof issue === 'symbol') return null
  return (
    <View style={rowStyles.statusLine}>
      <Text accessibilityElementsHidden style={rowStyles.ref}>
        ↳
      </Text>
      <Text style={rowStyles.ref}>{issue.displayRef}</Text>
      <Text style={rowStyles.fact} numberOfLines={1}>
        {issue.title}
      </Text>
    </View>
  )
})

export function StatusMark({ tone }: { tone: RowTone }) {
  if (tone === 'working') return <WorkingMark size={10} />
  if (tone === 'done' || tone === 'closed')
    return (
      <Text
        accessibilityElementsHidden
        style={[rowStyles.markText, tone === 'done' && rowStyles.blue]}
      >
        {tone === 'done' ? '✓' : '−'}
      </Text>
    )
  return (
    <View
      accessibilityElementsHidden
      style={[
        rowStyles.mark,
        tone === 'active' && rowStyles.activeMark,
        tone === 'needs' && rowStyles.needsMark,
        tone === 'error' && rowStyles.errorMark,
        tone === 'settled' && rowStyles.settledMark,
        tone === 'draft' && rowStyles.draftMark,
      ]}
    />
  )
}

const rowStyles = StyleSheet.create({
  row: {
    minHeight: 56,
    // Titles start where the group's name does, past its chevron.
    paddingLeft: GUTTER + 20,
    paddingRight: GUTTER,
    paddingVertical: 9,
    gap: space.xs,
  },
  selected: { backgroundColor: alpha(color.body, 0.045) },
  pressed: { backgroundColor: alpha(color.body, 0.07) },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  title: { ...sans(400), flex: 1, minWidth: 0, color: color.body, fontSize: font.small },
  unread: { ...sans(600), color: color.text },
  closed: { color: color.textDim },
  unreadDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: color.workingText },
  statusLine: { flexDirection: 'row', alignItems: 'center', minWidth: 0, gap: 6 },
  status: { ...sans(400), flexShrink: 1, color: color.textDim, fontSize: font.tiny },
  needs: { color: color.needsYouText },
  error: { color: color.dangerText },
  fact: { ...sans(400), color: color.textFaint, fontSize: font.tiny, flexShrink: 1 },
  spacer: { flex: 1 },
  ref: { ...mono(400), color: color.textFaint, fontSize: font.micro },
  stamp: { ...mono(400), color: color.textFaint, fontSize: font.micro },
  workingStamp: { color: color.workingText },
  mark: { width: 7, height: 7, borderRadius: 4, borderWidth: 1, borderColor: color.textMicro },
  activeMark: { borderColor: color.workingText },
  needsMark: { backgroundColor: color.needsYouText, borderColor: color.needsYouText },
  errorMark: { backgroundColor: color.dangerText, borderColor: color.dangerText },
  settledMark: { backgroundColor: color.textFaint, borderColor: color.textFaint },
  draftMark: { borderStyle: 'dashed' },
  markText: { width: 9, fontSize: font.micro, color: color.textMicro, lineHeight: 13 },
  blue: { color: color.workingText },
})

export const PoolWorkRowSlot = memo(
  observer(function PoolWorkRowSlot({
    item,
    onTuck,
    lane = 'open',
    ...callbacks
  }: {
    item: MobileWorkRef
    lane?: PhoneWorkLane
    navPending: boolean
    focusId?: string
    onRestore?: () => void
    onOpenIssue: (issue: IssueNavigationModel) => void
    onOpenSession: (sessionId: SessionId, rowKey: string) => void
    onLongPress: (issue: IssueNavigationModel, lane?: 'live' | 'snoozed' | 'closed') => void
    onTuck: (id: string) => void
  }) {
    const pool = useMobilePool()
    const context = useWorklistModel()
    const model = context ?? (pool ? worklistView(pool) : null)
    const row = model?.knownRow(item.id)
    const value = row?.ready
    const reader = pool ? mobileWorkView(pool) : undefined
    const tuck = useCallback(() => onTuck(item.id), [item.id, onTuck])
    const openRow = useCallback(() => {
      const current = reader?.mobileRow(item.id)
      if (!current || typeof current === 'symbol') return
      if (current.navigation.kind === 'session')
        callbacks.onOpenSession(current.navigation.id as SessionId, item.id)
      else callbacks.onOpenIssue(current.issue as unknown as IssueNavigationModel)
    }, [callbacks.onOpenIssue, callbacks.onOpenSession, item.id, reader])
    const longPress = useCallback(() => {
      const current = reader?.mobileRow(item.id)
      if (current && typeof current !== 'symbol')
        callbacks.onLongPress(
          current.issue as unknown as IssueNavigationModel,
          lane === 'open' ? 'live' : lane,
        )
    }, [callbacks.onLongPress, item.id, lane, reader])
    if (!pool || typeof value === 'symbol') return <View accessibilityLabel="Loading work" />
    if (!row || !value) return null
    return (
      <WorkRow
        row={row}
        lane={lane}
        navPending={callbacks.navPending}
        focusId={callbacks.focusId}
        onRestore={callbacks.onRestore}
        onOpen={openRow}
        onLongPress={longPress}
        onTuck={row.canTuck ? tuck : undefined}
        childHit={model?.phone.childHit(item.id)}
      />
    )
  }),
  (a, b) =>
    a.lane === b.lane &&
    a.item.id === b.item.id &&
    a.item.listKey === b.item.listKey &&
    a.navPending === b.navPending &&
    a.focusId === b.focusId &&
    a.onRestore === b.onRestore &&
    a.onTuck === b.onTuck &&
    a.onOpenIssue === b.onOpenIssue &&
    a.onOpenSession === b.onOpenSession &&
    a.onLongPress === b.onLongPress,
)

const WorkStamp = observer(function WorkStamp({
  row,
  lane,
}: {
  row: WorklistIssue
  lane: PhoneWorkLane
}) {
  const timing = row.timing
  const updated =
    lane === 'closed'
      ? (row.issue.tuckedAt ?? row.issue.closedAt ?? row.issue.updatedAt)
      : row.issue.updatedAt
  const age = Date.parse(updated)
  const live = lane === 'open' && (timing.phase === 'working' || timing.phase === 'waiting')
  const now = useAgeNow(
    live ? timing.sinceMs : age,
    live ? (timing.baseMs ?? 0) : 0,
    true,
    live && timing.phase === 'working' ? 3_600_000 : 0,
  )
  const stamp = (live ? mobileRowStamp(timing, now) : relativeTime(updated, now))
    ?.replace(/ ago$/, '')
    .replace('just now', 'now')
  return stamp ? (
    <Text
      style={[rowStyles.stamp, live && timing.phase === 'working' && rowStyles.workingStamp]}
      numberOfLines={1}
    >
      {stamp}
    </Text>
  ) : null
})
