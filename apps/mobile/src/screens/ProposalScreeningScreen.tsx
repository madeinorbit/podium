import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import { issueRepoName } from '@podium/client-core/values'
import { LOADING } from '@podium/client-graph/loading'
import { ProposalScreening } from '@podium/client-graph/mobile-triage'
import { issueWrites } from '@podium/commands/issues-synced'
import type { IssueId } from '@podium/model'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { observer } from 'mobx-react-lite'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTrpc } from '../client/hooks'
import { useMobilePool } from '../client/mobile-pool'
import type { MobileTrpc } from '../client/trpc'
import { Icon } from '../components/Icon'
import { Check, Inbox, Play, RotateCcw, SkipForward, X } from '../components/icons'
import { PressableScale } from '../components/PressableScale'
import { HeaderButton, Screen } from '../components/Screen'
import { ScreeningCard } from '../components/ScreeningCard'
import { EmptyState } from '../components/ui'
import { applyScreeningDecision, type ScreeningOutcome, screeningTally } from '../lib/screening'
import { color, font, gutter, leading, mono, monoLabel, radius, sans, space } from '../theme/theme'

const WEB = Platform.OS === 'web'
/** Past this many cards one segment each is thinner than its own gap. */
const MAX_SEGMENTS = 24

interface Failure {
  id: string
  ref: string
  outcome: ScreeningOutcome
  message: string
}

const repoName = (issue: IssueViewModel) => issueRepoName(issue)
const refOf = (issue: IssueViewModel) => issue.displayRef ?? `#${issue.seq}`
/**
 * "Screen proposed" [POD-277] — one agent proposal at a time, decided in a
 * couple of seconds from the couch.
 *
 * Start promotes the proposal and starts its agent; Decline closes it as
 * `cancelled`. Both are buttons only, so no swipe changes a task [POD-2527].
 * Skip (the button, or swiping the card either way) advances without touching
 * the issue, so it stays proposed for the next pass. Decisions apply optimistically — the
 * next card is immediately live — and a mutation that fails surfaces as a
 * retryable banner rather than a silently lost decision.
 *
 * The deck order is snapshotted when the flow opens; a board change underneath
 * only drops undecided cards that left the lane and appends new arrivals at the
 * end (see reconcileScreeningIds), so the card under the thumb never swaps.
 */
export const ProposalScreeningScreen = observer(function ProposalScreeningScreen() {
  const router = useRouter()
  const { text = '' } = useLocalSearchParams<{ text?: string }>()
  const pool = useMobilePool()
  const trpc = useTrpc()
  const { close: closeIssue } = useCommands<MobileTrpc>().issues,
    { startIssueSession } = useCommands<MobileTrpc>().sessions
  const insets = useSafeAreaInsets()
  // A small phone cannot show a long proposal whole. On web the card grows and
  // the deck scrolls; a sideways drag is still the skip.
  const expanded = useWindowDimensions().fontScale >= 1.6 || WEB
  const CardStack = expanded ? ScrollView : View
  const deck = useMemo(() => (pool ? new ProposalScreening(pool, text) : null), [pool, text])
  useEffect(() => deck?.open(), [deck])
  const [outcomes, setOutcomes] = useState<Record<string, ScreeningOutcome>>({})
  const [failures, setFailures] = useState<Failure[]>([])
  const [pending, setPending] = useState<string[]>([])
  const inFlight = useRef(new Set<string>())
  const issueById = useCallback(
    (id: string) => {
      const issue = deck?.issue(id)
      return issue === LOADING ? undefined : issue
    },
    [deck],
  )
  const current = deck?.current
  const booting = !deck || deck.booting || current === LOADING

  const run = useCallback(
    async (issue: IssueViewModel, outcome: ScreeningOutcome) => {
      const ref = refOf(issue)
      inFlight.current.add(issue.id)
      setPending((p) => [...p, issue.id])
      try {
        await applyScreeningDecision(
          {
            promoteIssue: (id) => issueWrites(trpc).promote.mutate({ id }),
            // An `issue.begin` record (POD-6526), started once durably queued.
            startIssue: async (id) => {
              const { settled } = startIssueSession({ issueId: id as IssueId, mode: 'begin' })
              if (!(await settled)) throw new Error("Couldn't start the task")
            },
            closeIssue,
          },
          issue,
          outcome,
        )
        setFailures((f) => f.filter((entry) => entry.id !== issue.id))
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        setOutcomes((o) => {
          const next = { ...o }
          delete next[issue.id]
          return next
        })
        setFailures((f) => [
          ...f.filter((entry) => entry.id !== issue.id),
          { id: issue.id, ref, outcome, message },
        ])
      } finally {
        inFlight.current.delete(issue.id)
        setPending((p) => p.filter((id) => id !== issue.id))
      }
    },
    [trpc, closeIssue, startIssueSession],
  )

  const decide = useCallback(
    (issue: IssueViewModel, outcome: ScreeningOutcome) => {
      // A card can only be decided once; a second gesture on an in-flight
      // mutation is a no-op rather than a double promote/close.
      if (inFlight.current.has(issue.id)) return
      setOutcomes((o) => ({ ...o, [issue.id]: outcome }))
      deck?.advance()
      void run(issue, outcome)
    },
    [run, deck],
  )

  const retry = useCallback(
    async (failure: Failure) => {
      if (!deck || inFlight.current.has(failure.id)) return
      inFlight.current.add(failure.id)
      const issue = await deck.resolveIssue(failure.id)
      inFlight.current.delete(failure.id)
      if (!issue) {
        setFailures((f) => f.filter((entry) => entry.id !== failure.id))
        return
      }
      setOutcomes((o) => ({ ...o, [issue.id]: failure.outcome }))
      void run(issue, failure.outcome)
    },
    [deck, run],
  )

  // Opened from a deep link / notification there is nothing to go back to, so
  // leaving lands on the board rather than doing nothing.
  const leave = useCallback(() => {
    if (router.canGoBack()) router.back()
    else router.replace('/issues')
  }, [router])

  const previousId = deck?.order[deck.index - 1]
  const undoSkip =
    WEB && deck && previousId && outcomes[previousId] === 'skipped'
      ? () => {
          setOutcomes((o) => {
            const next = { ...o }
            delete next[previousId]
            return next
          })
          deck.back()
        }
      : undefined

  const tally = useMemo(() => screeningTally(Object.values(outcomes)), [outcomes])
  const skipped = useMemo(
    () => deck?.order.slice(0, deck.index).filter((id) => outcomes[id] === 'skipped') ?? [],
    [deck?.order, deck?.index, outcomes],
  )
  // The store paints from the local replica first; an empty board while the
  // socket is still down is "not loaded yet", not "nothing to screen".
  const failure = failures[failures.length - 1]

  const body = (() => {
    if (booting || !deck) {
      return (
        <View style={styles.centered}>
          <ActivityIndicator color={color.accentTint} />
          <Text style={styles.loading}>Loading proposals…</Text>
        </View>
      )
    }
    if (deck.order.length === 0) {
      return (
        <EmptyState
          title="No proposals waiting"
          body="Anything an agent proposes lands here for your call. Nothing needs screening right now."
          icon={<Icon as={Inbox} size={24} color={color.textFaint} />}
        />
      )
    }
    if (!current) {
      return (
        <View style={styles.summary}>
          <View style={styles.summaryMark}>
            <Icon as={Check} size={22} color={color.accentTint} />
          </View>
          <Text style={styles.summaryTitle}>Screening done</Text>
          <Text style={styles.summaryBody}>
            {WEB
              ? `You went through ${tally.total} proposal${tally.total === 1 ? '' : 's'}.`
              : `${tally.total} proposal${tally.total === 1 ? '' : 's'} decided`}
          </Text>
          <View style={styles.tally}>
            <Text style={styles.tallyItem}>{`${tally.accepted} started`}</Text>
            <Text style={styles.tallyDot}>·</Text>
            <Text style={styles.tallyItem}>{`${tally.declined} declined`}</Text>
            <Text style={styles.tallyDot}>·</Text>
            <Text style={styles.tallyItem}>{`${tally.skipped} skipped`}</Text>
          </View>
          <View style={styles.summaryActions}>
            {skipped.length > 0 ? (
              <PressableScale
                accessibilityRole="button"
                accessibilityLabel={`Screen the ${skipped.length} skipped proposals again`}
                onPress={() => {
                  setOutcomes((o) => {
                    const kept = { ...o }
                    for (const id of skipped) delete kept[id]
                    return kept
                  })
                  deck.restart(skipped)
                }}
                style={({ pressed }) => [styles.summaryBtn, pressed && styles.summaryBtnPressed]}
              >
                <Text style={styles.summaryBtnText}>{`Review ${skipped.length} skipped`}</Text>
              </PressableScale>
            ) : null}
            <PressableScale
              accessibilityRole="button"
              accessibilityLabel="Back to Tasks"
              onPress={() => leave()}
              style={({ pressed }) => [
                styles.summaryBtn,
                styles.summaryBtnPrimary,
                pressed && styles.summaryBtnPressed,
              ]}
            >
              <Text style={[styles.summaryBtnText, styles.summaryBtnPrimaryText]}>
                Back to Tasks
              </Text>
            </PressableScale>
          </View>
        </View>
      )
    }

    return (
      <View style={styles.deck}>
        {WEB && deck.order.length > MAX_SEGMENTS ? (
          <View style={[styles.progress, styles.progressTrack]}>
            <View
              style={[
                styles.progressFill,
                { width: `${((deck.index + 1) / deck.order.length) * 100}%` },
              ]}
            />
          </View>
        ) : (
          <View style={styles.progress}>
            {deck.order.map((id, i) => (
              <View
                key={id}
                style={[
                  styles.progressSeg,
                  i < deck.index && styles.progressSegDone,
                  i === deck.index && styles.progressSegCurrent,
                ]}
              />
            ))}
          </View>
        )}
        <CardStack
          key={current.id}
          style={styles.stack}
          {...(expanded ? { contentContainerStyle: styles.stackContent } : {})}
        >
          <View style={[styles.cardWrap, expanded && styles.growingCard]}>
            {/* The card underneath, peeking as a rim — the deck has depth only
                while something is actually behind it. */}
            {deck.nextId ? <View style={styles.behindCard} pointerEvents="none" /> : null}
            <ScreeningCard
              key={current.id}
              issue={current}
              repoName={repoName(current)}
              parent={current.parentId ? issueById(current.parentId) : undefined}
              onSkip={() => decide(current, 'skipped')}
              onOpen={() => router.push(`/issue/${encodeURIComponent(current.id)}`)}
            />
          </View>
        </CardStack>
        <Text style={styles.hint}>
          {WEB ? 'Swipe the card to skip it' : 'Swipe to skip · tap Start or Decline to decide'}
        </Text>
      </View>
    )
  })()

  return (
    <Screen
      title="Screen proposed"
      subtitle={
        !deck || deck.order.length === 0
          ? undefined
          : current && current !== LOADING
            ? `${deck.index + 1} of ${deck.total === LOADING ? deck.order.length : Math.max(deck.total, deck.order.length)} · ${repoName(current)}`
            : `${tally.total} ${WEB ? 'seen' : 'decided'}`
      }
      onBack={() => leave()}
      backLabel="Back to Tasks"
      right={
        undoSkip ? (
          <HeaderButton label="Undo skip" onPress={undoSkip}>
            <Icon as={RotateCcw} size={18} color={color.text} />
          </HeaderButton>
        ) : undefined
      }
    >
      <View style={styles.body}>
        {body}
        {pending.length > 0 ? (
          <Text style={styles.pending} accessibilityLiveRegion="polite">
            {`Applying ${pending.length} decision${pending.length === 1 ? '' : 's'}…`}
          </Text>
        ) : null}
        {failure ? (
          <View style={styles.failure} accessibilityLiveRegion="polite">
            <View style={styles.failureText}>
              <Text style={styles.failureTitle} numberOfLines={1}>
                {`${failure.ref} — ${failure.outcome === 'accepted' ? 'could not start' : 'could not close'}`}
              </Text>
              <Text style={styles.failureBody} numberOfLines={2}>
                {failure.message}
              </Text>
            </View>
            <PressableScale
              accessibilityRole="button"
              accessibilityLabel={`Retry ${failure.ref}`}
              onPress={() => retry(failure)}
              hitSlop={8}
              style={styles.failureBtn}
            >
              <Icon as={RotateCcw} size={14} color={color.text} />
            </PressableScale>
            <PressableScale
              accessibilityRole="button"
              accessibilityLabel={`Dismiss the ${failure.ref} error`}
              onPress={() => setFailures((f) => f.filter((entry) => entry.id !== failure.id))}
              hitSlop={8}
              style={styles.failureBtn}
            >
              <Icon as={X} size={14} color={color.textDim} />
            </PressableScale>
          </View>
        ) : null}
        {current && current !== LOADING ? (
          <View style={[styles.actions, { paddingBottom: Math.max(insets.bottom, space.md) }]}>
            <ActionButton
              label="Decline"
              hint={`Close ${refOf(current)} as won't fix`}
              icon={X}
              tint={color.dangerText}
              onPress={() => decide(current, 'declined')}
            />
            <ActionButton
              label="Skip"
              hint={`Leave ${refOf(current)} proposed and move on`}
              icon={SkipForward}
              tint={color.textDim}
              onPress={() => decide(current, 'skipped')}
            />
            <ActionButton
              label="Start"
              hint={`Accept ${refOf(current)} and start its agent`}
              icon={Play}
              tint={color.accent}
              primary
              onPress={() => decide(current, 'accepted')}
            />
          </View>
        ) : null}
      </View>
    </Screen>
  )
})

function ActionButton({
  label,
  hint,
  icon,
  tint,
  primary,
  onPress,
}: {
  label: string
  hint: string
  icon: typeof X
  tint: string
  primary?: boolean
  onPress: () => void
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        primary
          ? { backgroundColor: color.accent, borderColor: color.accent }
          : { borderColor: color.border },
        pressed && styles.actionPressed,
      ]}
    >
      <Icon as={icon} size={16} color={primary ? color.onAccent : tint} />
      <Text
        style={[styles.actionLabel, { color: primary ? color.onAccent : tint }]}
        numberOfLines={1}
        maxFontSizeMultiplier={ACTION_MAX_SCALE}
        adjustsFontSizeToFit
        minimumFontScale={0.8}
      >
        {label}
      </Text>
    </PressableScale>
  )
}

/**
 * Three equal buttons share the bottom bar, so their labels stop at the bar-chrome
 * cap the deck and mission bar use; uncapped, "Decline" broke mid-word at AX3.
 */
const ACTION_MAX_SCALE = 1.35

const styles = StyleSheet.create({
  body: {
    flex: 1,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.md,
  },
  loading: {
    ...sans(400),
    color: color.textFaint,
    fontSize: font.small,
  },
  deck: {
    flex: 1,
    paddingHorizontal: gutter,
    paddingTop: space.sm,
    gap: space.sm,
  },
  progress: {
    flexDirection: 'row',
    gap: 3,
    height: 3,
  },
  progressTrack: { borderRadius: radius.full, backgroundColor: color.hairline, overflow: 'hidden' },
  progressFill: { height: '100%', backgroundColor: color.accent },
  progressSeg: {
    flex: 1,
    borderRadius: radius.full,
    backgroundColor: color.hairline,
  },
  progressSegDone: {
    backgroundColor: color.textFaint,
  },
  progressSegCurrent: {
    backgroundColor: color.accent,
  },
  // Top-anchored: the ID square and title hold the same spot from card to card,
  // so screening is a rhythm instead of a re-read. No child layout here: this is
  // a ScrollView where the card scrolls, and a development build refuses it.
  stack: { flex: 1 },
  cardWrap: {
    maxHeight: '100%',
  },
  stackContent: { paddingBottom: space.md },
  growingCard: { maxHeight: undefined },
  behindCard: {
    position: 'absolute',
    left: 9,
    right: 9,
    top: 12,
    bottom: -9,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderColor: color.hairline,
    backgroundColor: color.surface,
    opacity: 0.6,
  },
  hint: {
    ...(WEB ? sans(400) : mono(400)),
    color: WEB ? color.textFaint : color.textMicro,
    fontSize: WEB ? font.tiny : font.micro,
    textAlign: 'center',
  },
  pending: {
    ...mono(400),
    color: color.textFaint,
    fontSize: font.micro,
    textAlign: 'center',
    paddingTop: space.xs,
  },
  failure: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    marginHorizontal: space.md,
    marginTop: space.sm,
    paddingHorizontal: space.sm + 2,
    paddingVertical: space.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(229, 48, 63, 0.4)',
    backgroundColor: color.dangerSoft,
  },
  failureText: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  failureTitle: {
    ...sans(600),
    color: color.dangerText,
    fontSize: font.small,
  },
  failureBody: {
    ...mono(400),
    color: color.textDim,
    fontSize: font.micro,
    lineHeight: leading(font.micro),
  },
  failureBtn: {
    width: WEB ? 44 : 28,
    height: WEB ? 44 : 28,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.surface,
  },
  actions: {
    flexDirection: 'row',
    gap: space.sm,
    paddingHorizontal: gutter,
    paddingTop: space.sm + 2,
  },
  action: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 46,
    borderRadius: radius.lg,
    borderWidth: 1,
    backgroundColor: color.surface,
  },
  actionPressed: {
    opacity: 0.8,
  },
  actionLabel: {
    ...sans(600),
    // Three buttons share a 320px bar.
    fontSize: WEB ? font.small : font.body,
  },
  summary: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    paddingHorizontal: space.xl,
  },
  summaryMark: {
    width: 52,
    height: 52,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.accentSoft,
    borderWidth: 1,
    borderColor: color.accentBorder,
    marginBottom: space.xs,
  },
  summaryTitle: {
    ...sans(600),
    color: color.text,
    fontSize: font.title,
    letterSpacing: -0.2,
  },
  summaryBody: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
  },
  tally: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: space.xs,
  },
  tallyItem: {
    ...monoLabel(),
    color: color.label,
  },
  tallyDot: {
    ...mono(400),
    color: color.textMicro,
    fontSize: font.micro,
  },
  summaryActions: {
    flexDirection: 'row',
    ...(WEB ? { flexWrap: 'wrap' as const, justifyContent: 'center' as const } : {}),
    gap: space.sm,
    marginTop: space.lg,
  },
  summaryBtn: {
    minHeight: 44,
    paddingHorizontal: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryBtnPrimary: {
    backgroundColor: color.accent,
    borderColor: color.accent,
  },
  summaryBtnPressed: {
    opacity: 0.85,
  },
  summaryBtnText: {
    ...sans(600),
    color: color.body,
    fontSize: font.small,
  },
  summaryBtnPrimaryText: {
    color: color.onAccent,
  },
})
