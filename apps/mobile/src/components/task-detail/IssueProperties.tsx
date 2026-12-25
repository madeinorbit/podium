import type { IssueViewModel } from '@podium/client-core/replica'
import type { SessionView } from '@podium/client-core/session-values'
import {
  groupRelations,
  ISSUE_STAGE_LABELS,
  type IssueEdge,
  type RelationEntry,
  sessionTitle,
} from '@podium/client-core/values'
import type { PageIssue } from '@podium/client-graph/issue-page'
import { LOADING } from '@podium/client-graph/loading'
import {
  IssueType,
  issueStatusControlLabel,
  issueStatusMenuEntries,
  issueStatusValueOf,
  type SessionId,
} from '@podium/model'
import { isClosed } from '@podium/model/browser'
import { issueDisplayRef } from '@podium/protocol'
import { type ReactNode, useState } from 'react'
import { Linking, StyleSheet, TextInput, View } from 'react-native'
import { issueObserver as observer } from '../../client/issue-observer'
import type { IssueCommands } from '../../lib/issue-detail'
import { color, font, leading, mono, radius, sans, space } from '../../theme/theme'
import { NativePicker, type NativePickerOption } from '../action-sheet-native'
import { BodyPending } from '../BodyPending'
import { Icon } from '../Icon'
import { ChevronRight, ExternalLink, X } from '../icons'
import { PressableScale } from '../PressableScale'
import { PriorityGlyph, StageGlyph } from '../StageGlyph'
import { Disclosure } from './chrome'
import { DetailText as Text } from './DetailText'
import { WEB } from './detail-metrics'
import { useDetailLayout } from './detail-type'

/**
 * The properties block [POD-724] — the phone's answer to the desktop's rail.
 *
 * A DISCLOSURE, NOT AN ASIDE AND NOT A SHEET. The desktop keeps a 272px column
 * permanently beside the document; there is no such column here, and the
 * alternative — putting properties behind a modal — would mean every picker
 * inside them is a modal inside a modal, which iOS tolerates and
 * react-native-web does not reliably. Inline and folded, the pickers are ordinary
 * single-level sheets raised by the screen.
 *
 * The ORDER is the desktop's, which POD-591 ranked by the questions an operator
 * actually asks: what state and priority is it in (the bar above the fold),
 * who is working it, where is the branch, what does it touch, the long tail, and
 * provenance. Optional values render only when present; the tail is folded, not
 * padded with empty-value copy.
 *
 * Stage / priority / type are NOT here. Stage and priority live in the
 * always-visible property bar under the title; a non-default type joins them
 * only when it has something to say. Burying the stage picker two taps deep is
 * how a task sits in the wrong lane all afternoon.
 */
export const IssueProperties = observer(function IssueProperties({
  issue,
  sessions,
  sessionsUnavailable = false,
  parent,
  resolveEdge,
  busy,
  commands,
  open,
  onToggle,
  onOpenSession,
  onOpenIssue,
  onPickParent,
  onAddRelation,
  onPriority,
  onType,
}: {
  issue: IssueViewModel
  /** This task's member sessions, resolved against the session world. */
  sessions: SessionView[]
  /** The server refused the session history (POD-7595): say so, list none. */
  sessionsUnavailable?: boolean
  /** The parent row, when the replica holds it. */
  parent: IssueViewModel | undefined
  /** Shared cross-boundary policy, closed over this replica's exit record. */
  resolveEdge: (id: string | undefined | null) => IssueEdge
  busy: boolean
  commands: IssueCommands
  open: boolean
  onToggle: () => void
  onOpenSession: (id: SessionId) => void
  onOpenIssue: (id: string) => void
  onPickParent: () => void
  onAddRelation: () => void
  onPriority?: () => void
  onType?: () => void
}) {
  const { size: textSize, accessorySize: size, accessibility } = useDetailLayout()
  const [label, setLabel] = useState('')
  const relations =
    'relationGroups' in issue
      ? (issue as import('@podium/client-graph/issue-page').PageIssue).relationGroups
      : groupRelations(issue)
  // Merge axis only: a shared checkout's `ahead` is not this task's to land.
  const ahead = issue.gitState?.shared ? 0 : (issue.gitState?.ahead ?? 0)

  const parentTitle = parent
    ? `${issueDisplayRef(parent)}  ${'authoredTitle' in parent ? (parent as PageIssue).authoredTitle : parent.title}`
    : issue.parentId
      ? WEB && resolveEdge(issue.parentId).render !== 'issue'
        ? 'No access'
        : 'Loading'
      : 'None'

  const commitLabel = () => {
    if (!label.trim()) return
    commands.addLabel(label)
    setLabel('')
  }

  return (
    <View style={styles.section}>
      <Disclosure label="Details" open={open} onToggle={onToggle} testID="issue-details">
        {/* Settings-style rows, indented under their header (POD-2666): one
            44pt row per property, value trailing, chevron when it opens more. */}
        <View style={styles.nested}>
          {onPriority ? (
            <KeyRow
              label="Priority"
              value={`P${issue.priority}`}
              busy={busy}
              onPress={onPriority}
              first
            />
          ) : null}
          {onType ? (
            <KeyRow label="Type" value={capitalize(issue.type)} busy={busy} onPress={onType} />
          ) : null}
          <KeyRow
            label="Parent"
            value={parentTitle}
            busy={busy}
            onPress={parent ? () => onOpenIssue(parent.id) : onPickParent}
            first={!onPriority && !onType}
          />
          {issue.parentId ? (
            <>
              <ActionRow label="Change parent…" busy={busy} onPress={onPickParent} />
              <ActionRow
                label="Remove parent"
                busy={busy}
                destructive
                onPress={() => commands.setParent(null)}
              />
            </>
          ) : null}

          <View style={[styles.kv, styles.labelsRow]}>
            <Text style={styles.kvLabel}>Labels</Text>
            <View style={styles.labels}>
              {issue.labels.map((l) => (
                <PressableScale
                  key={l}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove label ${l}`}
                  accessibilityState={{ disabled: busy }}
                  disabled={busy}
                  onPress={() => commands.removeLabel(l)}
                  hitSlop={{ top: 9, bottom: 9 }}
                  style={({ pressed }) => [styles.label, pressed && styles.pressed]}
                >
                  <Text style={styles.labelText}>{l}</Text>
                  <Icon as={X} size={size(10)} color={color.accentTint} />
                </PressableScale>
              ))}
              <TextInput
                value={label}
                onChangeText={setLabel}
                accessibilityLabel="Add label"
                placeholder="Add"
                placeholderTextColor={color.textFaint}
                returnKeyType="done"
                onSubmitEditing={commitLabel}
                // A phone keyboard's Done key leaves the field without a submit.
                {...(WEB ? { onBlur: commitLabel, blurOnSubmit: false } : {})}
                style={[
                  styles.labelField,
                  WEB && styles.labelFieldWeb,
                  { minHeight: Math.max(32, textSize(leading(font.small))) },
                  accessibility && styles.labelFieldAccessible,
                ]}
              />
            </View>
          </View>

          {relations === LOADING ? (
            <BodyPending label="Relations" />
          ) : (
            relations.map((group) =>
              group.entries.map((entry) => (
                <PropertyRelationRow
                  key={`${entry.direction}:${entry.type}:${entry.id}`}
                  section={group.section}
                  entry={entry}
                  resolveEdge={resolveEdge}
                  busy={busy}
                  commands={commands}
                  onOpenIssue={onOpenIssue}
                />
              )),
            )
          )}
          <ActionRow label="Add relation…" busy={busy} onPress={onAddRelation} />

          {sessionsUnavailable && <BodyPending label="Sessions" unavailable />}
          {sessions.map((session) => (
            <PropertySessionRow
              key={session.sessionId}
              session={session}
              onOpenSession={onOpenSession}
            />
          ))}

          {issue.worktreePath ? (
            <>
              <KeyRow label="Branch" value={issue.branch ?? '—'} mono />
              {/* THE SIGNAL RULE: merge takes the accent only when there is
                  something to land. */}
              <ActionRow
                label="Merge (fast-forward only)"
                busy={busy}
                strong={ahead > 0}
                onPress={() => commands.gitAction('merge')}
              />
              <ActionRow
                label={`Rebase on ${issue.parentBranch}`}
                busy={busy}
                onPress={() => commands.gitAction('rebase')}
              />
              <ActionRow label="Open PR" busy={busy} onPress={() => commands.gitAction('pr')} />
              {issue.prUrl ? <External label="View PR" url={issue.prUrl} /> : null}
            </>
          ) : null}

          {issue.dueAt ? (
            <KeyRow label="Due" value={new Date(issue.dueAt).toLocaleDateString()} />
          ) : null}
          {issue.estimateMin != null ? (
            <KeyRow label="Estimate" value={`${issue.estimateMin}m`} />
          ) : null}
          {issue.deferUntil ? (
            <>
              <KeyRow
                label="Deferred until"
                value={new Date(issue.deferUntil).toLocaleDateString()}
              />
              <ActionRow label="Undefer" busy={busy} onPress={commands.undefer} />
            </>
          ) : null}
          {issue.linearUrl ? (
            <External
              label={`Linear ${issue.linearIdentifier ?? ''}`.trim()}
              url={issue.linearUrl}
            />
          ) : issue.linearIdentifier ? (
            <KeyRow label="Linear" value={issue.linearIdentifier} />
          ) : null}
        </View>
      </Disclosure>
    </View>
  )
})

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)

/** A Settings row: label leading, value trailing, a chevron when it opens something. */
const KeyRow = observer(function KeyRow({
  label,
  value,
  busy = false,
  onPress,
  first = false,
  mono: monospaced = false,
  yieldLabel = false,
}: {
  label: string
  value: string
  busy?: boolean
  onPress?: () => void
  first?: boolean
  mono?: boolean
  /** The label is content (a session's title): it wraps, and the value keeps its width. */
  yieldLabel?: boolean
}) {
  const { accessorySize: size, accessibility } = useDetailLayout()
  const body = (
    <>
      <Text
        style={[styles.kvLabel, yieldLabel && styles.kvLabelYield]}
        {...(yieldLabel ? { numberOfLines: 2 } : {})}
      >
        {label}
      </Text>
      <Text
        numberOfLines={accessibility ? 3 : 1}
        style={[
          styles.kvValue,
          yieldLabel && styles.kvValueKeep,
          monospaced && styles.kvMono,
          accessibility && styles.kvValueStacked,
        ]}
      >
        {value}
      </Text>
      {onPress && !accessibility ? (
        <Icon as={ChevronRight} size={size(13)} color={color.textFaint} />
      ) : null}
    </>
  )
  const style = [styles.kv, !first && styles.kvSeparated, accessibility && styles.kvStacked]
  if (!onPress) return <View style={style}>{body}</View>
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${value}`}
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => [...style, (busy || pressed) && styles.pressed]}
    >
      {body}
    </PressableScale>
  )
})

/** An action row in accent ink (Settings' "Add…" rows); red when destructive. */
const ActionRow = observer(function ActionRow({
  label,
  busy,
  onPress,
  destructive = false,
  strong = false,
}: {
  label: string
  busy: boolean
  onPress: () => void
  destructive?: boolean
  strong?: boolean
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => [styles.kv, styles.kvSeparated, (busy || pressed) && styles.pressed]}
    >
      <Text
        style={[
          styles.action,
          destructive && styles.actionDestructive,
          strong && styles.actionStrong,
        ]}
      >
        {label}
      </Text>
    </PressableScale>
  )
})

/**
 * The two everyday properties stay visible under the title: stage and priority.
 * A non-default type renders beside them; the ordinary `task` value does not
 * spend a chip merely to repeat what page this is. Assignee is intentionally
 * absent: work is placed on agents in sessions, not on an assignee field.
 *
 * They are OUT of the fold on purpose. The desktop can afford to put stage in a
 * rail because the rail is never closed; here, a stage picker two taps deep is
 * how a finished task sits in `in_progress` all afternoon. Each chip opens a
 * single-level sheet raised by the SCREEN, which is why they take handlers
 * rather than owning the sheets themselves.
 */
export const PropertyBar = observer(function PropertyBar({
  issue,
  onStage,
  onPriority,
  onType,
  onSelect,
  project,
  trailing,
  statusOnly = false,
}: {
  issue: IssueViewModel
  onStage: () => void
  onPriority: () => void
  onType: () => void
  /**
   * iOS opens each chip's choices as a native menu anchored to the chip and
   * reports the pick here; elsewhere (and without these) a tap raises the
   * screen's sheet through `onStage`, `onPriority` and `onType`.
   */
  onSelect?: {
    status: (value: string) => void
    priority: (priority: number) => void
    type: (type: IssueType) => void
  }
  /** The repository name, as a plain pill. */
  project?: string
  /** Quiet text after the pills — the task's age. */
  trailing?: ReactNode
  statusOnly?: boolean
}) {
  const { accessorySize: size } = useDetailLayout()
  return (
    <View style={styles.bar}>
      <Chip
        label={
          WEB
            ? issueStatusControlLabel(issue)
            : isClosed(issue)
              ? `Closed — ${issue.closedReason}`
              : ISSUE_STAGE_LABELS[issue.stage]
        }
        accessibilityLabel={`Stage ${ISSUE_STAGE_LABELS[issue.stage]} — change`}
        onPress={onStage}
        glyph={<StageGlyph stage={issue.stage} size={size(13)} ground={color.surface} />}
        {...(onSelect
          ? {
              picker: {
                label: 'Status',
                options: issueStatusMenuEntries().map((entry) => ({
                  value: entry.value,
                  label: entry.label,
                })),
                selected: issueStatusValueOf(issue),
                onSelect: onSelect.status,
              },
            }
          : {})}
      />
      {project ? (
        <View style={styles.chip}>
          <Text style={styles.chipText}>{project}</Text>
        </View>
      ) : null}
      {!statusOnly ? (
        <Chip
          label={`P${issue.priority}`}
          accessibilityLabel={`Priority P${issue.priority} — change`}
          onPress={onPriority}
          glyph={<PriorityGlyph priority={issue.priority} size={size(13)} />}
          {...(onSelect
            ? {
                picker: {
                  label: 'Priority',
                  options: PRIORITIES.map((p) => ({ value: String(p), label: `P${p}` })),
                  selected: String(issue.priority),
                  onSelect: (value: string) => onSelect.priority(Number(value)),
                },
              }
            : {})}
        />
      ) : null}
      {!statusOnly && issue.type !== 'task' ? (
        <Chip
          label={issue.type}
          accessibilityLabel={`Type ${issue.type} — change`}
          onPress={onType}
          {...(onSelect
            ? {
                picker: {
                  label: 'Type',
                  options: IssueType.options.map((t) => ({ value: t, label: t })),
                  selected: issue.type,
                  onSelect: (value: string) => {
                    const parsed = IssueType.safeParse(value)
                    if (parsed.success) onSelect.type(parsed.data)
                  },
                },
              }
            : {})}
        />
      ) : null}
      {issue.needsHuman ? (
        <View style={[styles.chip, styles.chipNeedsYou]}>
          <Text style={[styles.chipText, styles.chipNeedsYouText]}>
            {WEB ? 'Needs you' : 'needs you'}
          </Text>
        </View>
      ) : null}
      {/* Blocked is a STATE, not a property — it has no picker, and it is here
          rather than in the fold because it is the one fact that changes whether
          this task can be worked at all. The board row says it too; a task page
          that only said it two taps down would be quieter than its own row. */}
      {issue.blocked ? (
        <View style={[styles.chip, styles.chipBlocked]}>
          <Text style={[styles.chipText, styles.chipBlockedText]}>
            {WEB ? 'Blocked' : 'blocked'}
          </Text>
        </View>
      ) : null}
      {trailing ? <Text style={styles.barTrailing}>{trailing}</Text> : null}
    </View>
  )
})

const PRIORITIES = [0, 1, 2, 3, 4] as const

const Chip = observer(function Chip({
  label,
  accessibilityLabel,
  onPress,
  glyph,
  picker,
}: {
  label: string
  accessibilityLabel: string
  onPress: () => void
  glyph?: ReactNode
  /** The choices a native menu offers on iOS; `onPress` stays the fallback. */
  picker?: {
    label: string
    options: readonly NativePickerOption[]
    selected: string
    onSelect: (value: string) => void
  }
}) {
  const chip = (press: (() => void) | undefined) => (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint="Opens a picker"
      onPress={press}
      style={({ pressed }) => [styles.chipTarget, pressed && styles.chipPressed]}
    >
      <View style={styles.chip}>
        {glyph}
        <Text style={styles.chipText}>{label}</Text>
      </View>
    </PressableScale>
  )
  if (!picker) return chip(onPress)
  return (
    <NativePicker
      label={picker.label}
      style={styles.chipTarget}
      options={picker.options}
      selected={picker.selected}
      onSelect={picker.onSelect}
      onOpenFallback={onPress}
    >
      {chip}
    </NativePicker>
  )
})

const PropertyRelationRow = observer(function PropertyRelationRow({
  section,
  entry,
  resolveEdge,
  busy,
  commands,
  onOpenIssue,
}: {
  section: string
  entry: RelationEntry
  resolveEdge: (id: string | undefined | null) => IssueEdge
  busy: boolean
  commands: IssueCommands
  onOpenIssue: (id: string) => void
}) {
  const { accessorySize: size } = useDetailLayout()
  const [rowWidth, setRowWidth] = useState(0)
  const [labelWidth, setLabelWidth] = useState(0)
  const edge = resolveEdge(entry.id)
  if (edge.render === 'hidden') return null
  const target = edge.render === 'issue' ? edge.resolution.value : undefined
  // An explicit bound: on iOS 27 the pressable grew to its content despite flex,
  // pushing the remove button off the card. The row's own width, less the
  // 44pt remove target and the gap, is the most the reference may take.
  const bound = rowWidth > 0 ? { maxWidth: Math.max(0, rowWidth - 44 - space.sm) } : null
  // The title gets an explicit width too: there a Text never received one from
  // flex, so it neither truncated nor clipped. Label, glyph and two gaps out.
  const titleWidth =
    rowWidth > 0 && labelWidth > 0
      ? { width: Math.max(0, rowWidth - 44 - space.sm - labelWidth - size(12) - 2 * space.sm) }
      : null
  const title = target
    ? 'authoredTitle' in target
      ? (target as PageIssue).authoredTitle
      : target.title
    : undefined
  return (
    <View
      style={[styles.kv, styles.kvSeparated]}
      onLayout={(event) => setRowWidth(event.nativeEvent.layout.width)}
    >
      {target ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={`${section}: open ${issueDisplayRef(target)} ${title}`}
          onPress={() => onOpenIssue(target.id)}
          style={({ pressed }) => [styles.relOpen, bound, pressed && styles.pressed]}
        >
          <Text
            style={styles.kvLabel}
            onLayout={(event) => setLabelWidth(event.nativeEvent.layout.width)}
          >
            {section}
          </Text>
          <StageGlyph stage={target.stage} size={size(12)} />
          {/* The box takes the width that is left, so the text truncates; a
              Text that is itself the flexible item measured wider on iOS 27. */}
          <View style={styles.relValueBox}>
            <Text numberOfLines={1} style={[styles.relValue, titleWidth]}>
              <Text style={styles.linkRef}>{`${issueDisplayRef(target)}  `}</Text>
              {title}
            </Text>
          </View>
        </PressableScale>
      ) : (
        <View style={[styles.relOpen, bound]}>
          <Text style={styles.kvLabel}>{section}</Text>
          <View style={styles.relValueBox}>
            <Text
              numberOfLines={1}
              style={[styles.relValue, edge.render === 'opaque' ? styles.opaque : styles.inert]}
            >
              {edge.render === 'opaque' ? 'no access' : 'Loading'}
            </Text>
          </View>
        </View>
      )}
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={`Remove ${entry.type} relation`}
        accessibilityState={{ disabled: busy }}
        disabled={busy}
        style={styles.removeRelation}
        onPress={() => commands.removeRelation(entry)}
      >
        <Icon as={X} size={size(12)} color={color.textFaint} />
      </PressableScale>
    </View>
  )
})
const PropertySessionRow = observer(function PropertySessionRow({
  session,
  onOpenSession,
}: {
  session: SessionView
  onOpenSession: (id: SessionId) => void
}) {
  return (
    <KeyRow
      label={sessionTitle(session)}
      value={WEB ? capitalize(session.status) : session.status}
      yieldLabel={WEB}
      onPress={() => onOpenSession(session.sessionId)}
    />
  )
})

const External = observer(function External({ label, url }: { label: string; url: string }) {
  const { accessorySize: size } = useDetailLayout()
  return (
    <PressableScale
      accessibilityRole="link"
      accessibilityLabel={`${label} (opens externally)`}
      onPress={() => void Linking.openURL(url).catch(() => {})}
      style={({ pressed }) => [styles.kv, styles.kvSeparated, pressed && styles.pressed]}
    >
      <Text style={styles.action}>{label}</Text>
      <Icon as={ExternalLink} size={size(12)} color={color.accentTint} />
    </PressableScale>
  )
})

const styles = StyleSheet.create({
  section: {
    paddingBottom: 0,
  },
  // The rows belong to the Details header: indented under it, a hairline above.
  nested: {
    // The web's fold body already carries the inset and the rule.
    ...(WEB
      ? { marginVertical: -space.md }
      : {
          marginLeft: space.lg,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: color.hairline,
        }),
  },
  kv: {
    minHeight: 44,
    paddingVertical: space.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  kvSeparated: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.hairline,
  },
  kvStacked: { flexDirection: 'column', alignItems: 'flex-start', gap: 2 },
  kvLabel: {
    ...sans(400),
    flexShrink: 0,
    color: color.text,
    fontSize: font.body,
  },
  kvValue: {
    ...sans(400),
    flex: 1,
    minWidth: 0,
    textAlign: 'right',
    color: color.textDim,
    fontSize: font.body,
  },
  kvLabelYield: { flexShrink: 1 },
  kvValueKeep: { flexGrow: 1, flexShrink: 0, flexBasis: 'auto' },
  kvValueStacked: { textAlign: 'left' },
  kvMono: { ...mono(400), fontSize: font.small },
  action: {
    ...sans(400),
    flex: 1,
    color: color.accentTint,
    fontSize: font.body,
  },
  actionDestructive: { color: color.dangerText },
  actionStrong: { ...sans(600) },
  labelsRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.hairline,
  },
  relValueBox: { flex: 1, minWidth: 0, overflow: 'hidden' },
  relValue: {
    ...sans(400),
    textAlign: 'right',
    color: color.textDim,
    fontSize: font.small,
  },
  // The board's header pills: 24pt fills on the control radius, no outline.
  bar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
  },
  barTrailing: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
  },
  chipTarget: {
    minHeight: 44,
    justifyContent: 'center',
    maxWidth: '100%',
    borderRadius: radius.control,
  },
  chip: {
    minHeight: 28,
    paddingVertical: space.xs,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    maxWidth: '100%',
    paddingHorizontal: space.sm,
    borderRadius: radius.control,
    backgroundColor: color.tertiaryFill,
  },
  chipPressed: {
    backgroundColor: color.surfacePressed,
  },
  chipNeedsYou: {
    backgroundColor: color.needsYouSoft,
  },
  chipText: {
    ...sans(400),
    flexShrink: 1,
    color: color.body,
    fontSize: font.small,
  },
  chipNeedsYouText: {
    color: color.needsYouText,
  },
  chipBlocked: {
    backgroundColor: color.dangerSoft,
  },
  chipBlockedText: {
    color: color.dangerText,
  },
  row: {
    gap: space.sm,
    paddingVertical: space.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.hairline,
  },
  firstRow: { borderTopWidth: 0, paddingTop: space.xs },
  rowBody: {
    gap: space.sm,
  },
  labels: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: space.xs,
  },
  // Label chips: small capsules inside the 44pt row, not tall blocks.
  label: {
    minHeight: 26,
    paddingVertical: 3,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: space.sm,
    borderRadius: radius.full,
    backgroundColor: color.accentSoft,
  },
  labelText: {
    ...sans(500),
    flexShrink: 1,
    color: color.accentTint,
    fontSize: font.tiny,
  },
  labelField: {
    ...sans(400),
    minWidth: 56,
    paddingVertical: 4,
    paddingHorizontal: 4,
    textAlign: 'right',
    color: color.text,
    fontSize: font.small,
  },
  // Below 16px, iPhone Safari zooms the page into a focused field.
  labelFieldWeb: { minWidth: 64, minHeight: 44, fontSize: 16 },
  labelFieldAccessible: { flexBasis: '100%', width: '100%' },
  linkRow: {
    minHeight: 44,
    paddingVertical: space.sm,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: space.sm,
    paddingHorizontal: space.sm,
    marginHorizontal: -space.sm,
    borderRadius: radius.control,
  },
  linkRef: {
    ...mono(400),
    color: color.textFaint,
    fontSize: font.tiny,
  },
  linkTitle: {
    ...sans(400),
    color: color.body,
    fontSize: font.small,
  },
  archived: {
    ...mono(500),
    color: color.textMicro,
    fontSize: font.tiny,
    letterSpacing: 0.5,
  },
  link: {
    ...sans(500),
    color: color.info,
    fontSize: font.tiny,
  },
  inert: {
    ...mono(400),
    color: color.textFaint,
    fontSize: font.tiny,
  },
  opaque: {
    ...sans(400),
    color: color.textFaint,
    fontSize: font.tiny,
    fontStyle: 'italic',
  },
  none: {
    ...sans(400),
    color: color.textMicro,
    fontSize: font.tiny,
  },
  meta: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
  },
  mono: {
    ...mono(400),
    color: color.body,
    fontSize: font.tiny,
  },
  removeRelation: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  referenceBody: { flex: 1, minWidth: 0, gap: space.xs },
  relGroup: {
    gap: space.xs,
    paddingBottom: space.xs,
  },
  relRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingVertical: space.sm,
    gap: space.sm,
  },
  relOpen: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    gap: space.sm,
    alignItems: 'center',
    minHeight: 44,
  },
  ghostRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: space.sm,
  },
  ghost: {
    maxWidth: '100%',
    minHeight: 44,
    paddingVertical: space.sm,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: space.md,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.surface,
  },
  ghostPrimary: {
    backgroundColor: color.accent,
    borderColor: color.accent,
  },
  ghostText: {
    ...sans(500),
    flexShrink: 1,
    color: color.textDim,
    fontSize: font.tiny,
  },
  ghostPrimaryText: {
    ...sans(600),
    color: color.onAccent,
  },
  pressed: {
    opacity: 0.6,
  },
})
