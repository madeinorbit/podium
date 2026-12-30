import {
  type AskAnswerChoice,
  askQuestionOutcome,
  codexAsyncQuestionReply,
  isChosenOption,
  isCodexAsyncQuestion,
  isPendingAskQuestion,
  isPreviewLayout,
  optionPreview,
  parseAskQuestions,
} from '@podium/client-core/values'
import type { TranscriptItem } from '@podium/model'
import { useEffect, useRef, useState } from 'react'
import {
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'
import { useLayoutMargin } from '../hooks/useLayoutMargin'
import { color, font, leading, mono, radius, sans, space } from '../theme/theme'
import { decisionTile } from './decision-tile'
import { Icon } from './Icon'
import { Pencil, SquareTerminal } from './icons'
import { useOpenTerminal } from './open-terminal'
import { PressableScale } from './PressableScale'

/**
 * How long a card waits for the driver to report the menu before it offers the
 * terminal (POD-9065). The report normally lands within a second of the hook.
 */
export const MENU_WAIT_MS = 4_000

/**
 * THE PHONE WEB CARD SAYS MORE THAN THE iOS ONE: what a tap will do, what each
 * answer means, and how to skip. The iOS card keeps its approved board layout.
 */
const WEB = Platform.OS === 'web'

/**
 * What the card submits — the mobile mirror of the web card's answer shape and
 * of `sessions.answerAskUserQuestion`: option digits, free text via the native
 * Other entry, or skip. Who answered is never on the payload; the authority
 * stamps it.
 */
export type AskQuestionAnswer =
  | (({ skip: true } | { choices: AskAnswerChoice[] }) & {
      interactionId?: string
      question?: string
    })
  | { reply: { itemId: string; question: string; text: string } }

/**
 * The agent asking the human — options rendered as big tap targets. Live cards
 * submit 1-based option indices (single-select commits on first tap, multi-select
 * gets an explicit confirm); answered cards show the chosen option highlighted.
 *
 * FREE TEXT AND SKIP (POD-602) match the web card and Claude's own contract:
 * the native menu always appends an Other entry after the agent's options, so a
 * typed answer rides `otherIndex` = optionCount + 1, and Skip is Esc on the
 * whole dialog. The box is deliberately single-line — the server types the text
 * straight into the live menu's Other field, where a newline would submit early.
 */
export function AskQuestionCard(props: AskQuestionCardProps) {
  // One card per question. While an answer is on its way the question has no id to answer by; the
  // card stays the same one then, so a refused answer can still say that it was not delivered.
  const held = useRef(props.interactionId)
  if (props.interactionId !== undefined) held.current = props.interactionId
  return <QuestionCard key={`${props.item.id}:${held.current ?? ''}`} {...props} />
}

interface AskQuestionCardProps {
  item: TranscriptItem
  live: boolean
  interactionId?: string
  /**
   * The ask is live, but the driver has not reported its menu yet, so there is
   * no interaction id to answer (POD-9065). An answer without one cannot land:
   * the card waits for the report, then offers the terminal.
   */
  awaitingMenu?: boolean
  onAnswer?: (answer: AskQuestionAnswer) => Promise<void>
  presentation?: 'card' | 'band'
  askedAt?: string
  compact?: boolean
}

function QuestionCard({
  item,
  live,
  onAnswer,
  interactionId,
  awaitingMenu: menuNotReported = false,
  presentation = 'card',
  compact = false,
}: AskQuestionCardProps) {
  const questions = parseAskQuestions(item.toolInputJson)
  const codex = isCodexAsyncQuestion(item)
  const outcome = askQuestionOutcome({ item })
  const pending = live && isPendingAskQuestion({ item })
  const resultDetail =
    outcome === 'failed' || outcome === 'unknown'
      ? item.toolResult?.trim() || 'No answer was recorded.'
      : undefined
  const { height: screenHeight, fontScale } = useWindowDimensions()
  const layoutMargin = useLayoutMargin()
  const bandEdge = WEB && presentation === 'band' ? { marginHorizontal: layoutMargin } : null
  const largeText = fontScale > 1.3
  // `picks[qi]` is the set of chosen 0-based option indices; `custom[qi]` is the
  // typed answer. The two are mutually exclusive per question — the native menu
  // cannot hold an option and an Other answer at once.
  const [picks, setPicks] = useState<Record<number, Set<number>>>({})
  const [custom, setCustom] = useState<Record<number, string>>({})
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle')
  const [editing, setEditing] = useState<Record<number, boolean>>({})
  const [expanded, setExpanded] = useState(false)
  const [answerFocused, setAnswerFocused] = useState(false)
  const [controlsHeight, setControlsHeight] = useState(0)
  useEffect(() => {
    if (!compact) setExpanded(false)
  }, [compact])
  const band = presentation === 'band'
  const answerSent = state === 'sent' && !resultDetail
  const awaitingMenu = pending && !codex && menuNotReported
  // Answered, and open again: that answer did not arrive.
  const wasAwaiting = useRef(awaitingMenu)
  useEffect(() => {
    if (wasAwaiting.current && !awaitingMenu)
      setState((state) => (state === 'idle' ? state : 'failed'))
    wasAwaiting.current = awaitingMenu
  }, [awaitingMenu])
  const [menuLate, setMenuLate] = useState(false)
  useEffect(() => {
    if (!awaitingMenu) {
      setMenuLate(false)
      return
    }
    const timer = setTimeout(() => setMenuLate(true), MENU_WAIT_MS)
    return () => clearTimeout(timer)
  }, [awaitingMenu])
  const openTerminal = useOpenTerminal()
  const offerTerminal = (awaitingMenu && menuLate) || (state === 'failed' && !codex)
  const locked = !pending || state === 'sending' || answerSent || awaitingMenu
  // As on the desktop, one tap answers only a lone question whose answers need
  // no comparing; anything larger waits for Send.
  const previewed = questions.some(isPreviewLayout)
  const tapSends =
    questions.every((q) => !q.multiSelect) && (!WEB || (questions.length === 1 && !previewed))

  const typed = (source: Record<number, string>, qi: number) => source[qi]?.trim() ?? ''

  /** One entry per question, in order; null when some question is unanswered. */
  const buildChoices = (
    nextPicks: Record<number, Set<number>>,
    nextCustom: Record<number, string>,
  ): AskAnswerChoice[] | null => {
    // The question's SHAPE travels with its answer: the native menu leaves a
    // multi-select only on Tab, and the server cannot infer that from one pick
    // (POD-609). A question with per-option previews draws a different dialog
    // again — no Other row, digits that only move a cursor — and answering it
    // with the list script silently commits option 1 (POD-770).
    const choices: AskAnswerChoice[] = []
    for (let qi = 0; qi < questions.length; qi++) {
      const q = questions[qi]
      const shape = {
        ...(q?.multiSelect ? { multiSelect: true as const } : {}),
        ...(q && isPreviewLayout(q) ? { previewLayout: true as const } : {}),
      }
      const text = typed(nextCustom, qi)
      if (text !== '') {
        choices.push({ freeText: text, otherIndex: (q?.options.length ?? 0) + 1, ...shape })
        continue
      }
      const indices = [...(nextPicks[qi] ?? new Set<number>())]
        .sort((a, b) => a - b)
        .map((oi) => oi + 1)
      if (indices.length === 0) return null
      choices.push({ optionIndices: indices, ...shape })
    }
    return choices
  }

  const submit = async (
    nextPicks: Record<number, Set<number>>,
    nextCustom: Record<number, string> = custom,
  ) => {
    if (!onAnswer) return
    const choices = buildChoices(nextPicks, nextCustom)
    if (!choices) return
    setState('sending')
    try {
      await onAnswer(
        codex
          ? {
              reply: {
                itemId: item.id,
                question: item.toolInputJson ?? '',
                text: codexAsyncQuestionReply(item, choices),
              },
            }
          : {
              choices,
              ...(interactionId ? { interactionId, question: item.toolInputJson } : {}),
            },
      )
      setState('sent')
    } catch {
      setState('failed')
    }
  }

  const skip = async () => {
    if (!onAnswer || locked || codex) return
    setState('sending')
    try {
      await onAnswer({
        skip: true,
        ...(interactionId ? { interactionId, question: item.toolInputJson } : {}),
      })
      setState('sent')
    } catch {
      setState('failed')
    }
  }

  const onOption = (qi: number, oi: number, multiSelect: boolean) => {
    if (locked) return
    const cur = new Set(picks[qi])
    if (multiSelect) {
      if (cur.has(oi)) cur.delete(oi)
      else cur.add(oi)
    } else {
      cur.clear()
      cur.add(oi)
    }
    const nextPicks = { ...picks, [qi]: cur }
    // Choosing a listed option drops this question's typed answer.
    const nextCustom = { ...custom, [qi]: '' }
    setPicks(nextPicks)
    setCustom(nextCustom)
    // Tap-to-commit only while the card is pure single-select taps. Any typed
    // answer anywhere hands the commit to the Send button instead — a tap must
    // never fire a half-typed sentence at the agent.
    const noneTyped = questions.every((_, i) => typed(nextCustom, i) === '')
    const everyAnswered = questions.every((_, i) => (nextPicks[i]?.size ?? 0) > 0)
    if (tapSends && noneTyped && everyAnswered) void submit(nextPicks, nextCustom)
  }

  const onCustomChange = (qi: number, value: string) => {
    if (locked) return
    setCustom({ ...custom, [qi]: value })
    if (value.trim() !== '' && (picks[qi]?.size ?? 0) > 0) setPicks({ ...picks, [qi]: new Set() })
  }

  const anyTyped = questions.some((_, qi) => typed(custom, qi) !== '')
  const commitsOnTap = tapSends && !anyTyped
  const needsConfirm = pending && !answerSent && !commitsOnTap
  const showActions = pending && !answerSent && questions.length > 0
  const allAnswered =
    questions.length > 0 &&
    questions.every((_, qi) => (picks[qi]?.size ?? 0) > 0 || typed(custom, qi) !== '')
  const editors = live && !answerSent ? questions.filter((_, qi) => !band || editing[qi]).length : 0
  const bandSkip = WEB && band && !codex
  const actionsVisible = showActions && (!band || needsConfirm || bandSkip)
  // A label alone rarely settles a question: with explanations the answers stack.
  const explained = (q: (typeof questions)[number]) =>
    WEB && q.options.some((opt) => Boolean(opt.description))
  const controlsVisible = editors > 0 || actionsVisible
  const optionsHeight = Math.max(
    80,
    // The web card also carries the explanations; on a small phone two fifths
    // of the screen showed a single answer.
    Math.min(420, screenHeight * (WEB ? 0.55 : 0.4)) -
      space.md * 2 -
      (controlsVisible ? controlsHeight + space.sm : 0),
  )

  if (resultDetail) {
    return (
      <View testID="ask-question-history" style={styles.history}>
        <Text style={styles.meta}>Not answered</Text>
        {questions.map((question) => (
          <Text key={question.question} style={[styles.question, !largeText && styles.regularText]}>
            {question.question}
          </Text>
        ))}
        <Text style={outcome === 'failed' ? styles.metaError : styles.meta}>{resultDetail}</Text>
      </View>
    )
  }

  if (questions.length === 0) {
    return (
      <View testID="ask-question-tile" style={[styles.card, band && styles.band, bandEdge]}>
        <Text style={[styles.question, !largeText && styles.regularText]}>
          {item.toolInput || 'AskUserQuestion (unparseable input)'}
        </Text>
      </View>
    )
  }

  if (compact && !expanded && !answerFocused)
    return (
      <View
        testID="ask-question-compact"
        style={[styles.card, band && styles.band, bandEdge, styles.compact]}
      >
        <Text
          style={[styles.question, !largeText && styles.regularText, styles.compactTitle]}
          numberOfLines={1}
        >
          {resultDetail ?? questions[0]?.question}
        </Text>
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Show question"
          onPress={() => setExpanded(true)}
          style={styles.compactButton}
        >
          <Text style={styles.compactLabel}>Show</Text>
        </PressableScale>
      </View>
    )

  return (
    <View testID="ask-question-tile" style={[styles.card, band && styles.band, bandEdge]}>
      <ScrollView
        testID="ask-question-scroll"
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        style={{ width: '100%', maxHeight: optionsHeight, flexShrink: 1, minHeight: 0 }}
        contentContainerStyle={styles.scrollContent}
      >
        {resultDetail ? (
          <Text style={styles.metaError} accessibilityLiveRegion="polite">
            {resultDetail}
          </Text>
        ) : null}
        {awaitingMenu && !menuLate ? (
          <Text testID="ask-awaiting-menu" style={styles.meta} accessibilityLiveRegion="polite">
            {WEB
              ? 'The agent is still opening this question. You can answer in a moment.'
              : 'Waiting for the menu…'}
          </Text>
        ) : null}
        {state !== 'idle' && !(state === 'sent' && resultDetail) ? (
          <Text
            style={state === 'failed' ? styles.metaError : styles.meta}
            accessibilityLiveRegion="polite"
          >
            {state === 'sending'
              ? 'Sending…'
              : state === 'sent'
                ? 'Answer sent'
                : 'Not delivered. Try again.'}
          </Text>
        ) : null}
        {offerTerminal ? (
          <View testID="ask-terminal-fallback" style={styles.terminalFallback}>
            <Text style={[styles.meta, styles.terminalFallbackText]}>
              {WEB && openTerminal && awaitingMenu
                ? 'Podium cannot answer this question from here. Answer it in the terminal.'
                : openTerminal
                  ? 'This menu can be answered in the terminal.'
                  : "This menu can be answered in the session's terminal."}
            </Text>
            {openTerminal ? (
              <PressableScale
                testID="ask-open-terminal"
                accessibilityRole="button"
                accessibilityLabel="Answer in terminal"
                onPress={openTerminal}
                style={styles.terminalButton}
              >
                <Icon as={SquareTerminal} size={14} color={color.accentTint} />
                <Text style={styles.confirmText}>Answer in terminal</Text>
              </PressableScale>
            ) : null}
          </View>
        ) : null}
        {WEB && pending && !locked && state === 'idle' && onAnswer ? (
          <Text testID="ask-hint" style={styles.meta}>
            {commitsOnTap
              ? 'Tap an answer to send it.'
              : questions.some((q) => q.multiSelect)
                ? 'Choose one or more, then send.'
                : questions.length > 1
                  ? 'Answer every question, then send.'
                  : 'Choose an answer, then send.'}
          </Text>
        ) : null}
        {questions.map((q, qi) => (
          <View key={q.question} style={[styles.questionBlock, band && styles.questionBlockBand]}>
            <Text
              style={[
                styles.question,
                !largeText && styles.regularText,
                band && styles.questionBand,
              ]}
            >
              {q.question}
            </Text>
            <View
              style={[
                styles.options,
                band && styles.optionsBand,
                (largeText || explained(q)) && styles.optionsLarge,
              ]}
            >
              {q.options.map((opt, oi) => {
                const picked = picks[qi]?.has(oi) ?? false
                const chosen = !pending && isChosenOption(item.toolResult ?? '', opt.label)
                const highlighted = picked || chosen || (answerSent && picked)
                return (
                  <PressableScale
                    key={opt.label}
                    accessibilityRole="button"
                    accessibilityLabel={opt.label}
                    aria-pressed={commitsOnTap ? undefined : picked}
                    disabled={locked && !chosen}
                    hitSlop={band ? 6 : undefined}
                    onPress={() => onOption(qi, oi, q.multiSelect === true)}
                    style={({ pressed }) => [
                      styles.option,
                      band && styles.optionBand,
                      (largeText || explained(q)) && styles.optionLarge,
                      // Answers nobody can press yet must not look pressable.
                      WEB && locked && !highlighted && styles.optionWaiting,
                      highlighted && styles.optionPicked,
                      pressed && !locked && styles.optionPressed,
                    ]}
                  >
                    <Text
                      style={[
                        styles.optionLabel,
                        highlighted && styles.optionLabelPicked,
                        !largeText && styles.regularText,
                      ]}
                    >
                      {opt.label}
                    </Text>
                    {opt.description && (!band || WEB) ? (
                      <Text
                        style={[styles.optionDesc, band && styles.optionDescBand]}
                        numberOfLines={band ? undefined : 3}
                      >
                        {opt.description}
                      </Text>
                    ) : null}
                  </PressableScale>
                )
              })}
              {band && live && !answerSent ? (
                <PressableScale
                  accessibilityRole="button"
                  accessibilityLabel="Write a different answer"
                  hitSlop={6}
                  disabled={locked}
                  onPress={() => setEditing({ ...editing, [qi]: true })}
                  style={({ pressed }) => [
                    styles.editAnswer,
                    WEB && explained(q) && styles.editAnswerWide,
                    WEB && locked && styles.optionWaiting,
                    pressed && !locked && styles.optionPressed,
                  ]}
                >
                  <Icon as={Pencil} size={14} color={color.textDim} />
                  {WEB && explained(q) ? (
                    <Text style={styles.editAnswerText}>Write a different answer</Text>
                  ) : null}
                </PressableScale>
              ) : null}
            </View>
            {WEB && pending && isPreviewLayout(q) ? (
              <OptionPreview question={q} picked={[...(picks[qi] ?? [])][0]} />
            ) : null}
          </View>
        ))}
      </ScrollView>
      {/* Keep editors outside the options scroller: its native content offset
          must not displace the input's touch/accessibility frame. */}
      {controlsVisible ? (
        <View
          testID="ask-question-controls"
          style={styles.controls}
          onLayout={(event) => setControlsHeight(event.nativeEvent.layout.height)}
        >
          {live && !answerSent
            ? questions.map((q, qi) =>
                !band || editing[qi] ? (
                  <View key={q.question} style={styles.editor}>
                    {questions.length > 1 ? <Text style={styles.meta}>{q.question}</Text> : null}
                    <TextInput
                      testID={`ask-free-text-${qi}`}
                      accessibilityLabel="Type your own answer"
                      autoFocus={band}
                      value={custom[qi] ?? ''}
                      onFocus={() => {
                        setAnswerFocused(true)
                        setExpanded(true)
                      }}
                      onBlur={() => setAnswerFocused(false)}
                      onChangeText={(text) => onCustomChange(qi, text)}
                      onSubmitEditing={() => {
                        if (!locked && allAnswered) void submit(picks)
                      }}
                      placeholder="Or type your own answer…"
                      placeholderTextColor={color.textFaint}
                      editable={!locked}
                      returnKeyType="send"
                      style={[styles.input, locked && styles.inputLocked]}
                    />
                  </View>
                ) : null,
              )
            : null}
          {actionsVisible ? (
            <View style={styles.actions}>
              {needsConfirm ? (
                <PressableScale
                  accessibilityRole="button"
                  accessibilityLabel="Send answer"
                  disabled={locked || !allAnswered}
                  onPress={() => void submit(picks)}
                  style={[styles.confirm, (locked || !allAnswered) && styles.confirmDisabled]}
                >
                  <Text style={styles.confirmText}>Send answer</Text>
                </PressableScale>
              ) : null}
              {(!band || bandSkip) && !codex ? (
                <PressableScale
                  testID="ask-skip"
                  accessibilityRole="button"
                  accessibilityLabel="Skip question"
                  disabled={locked}
                  onPress={() => void skip()}
                  style={[
                    styles.skip,
                    bandSkip && styles.skipBand,
                    locked && styles.confirmDisabled,
                  ]}
                >
                  <Text style={styles.skipText}>Skip</Text>
                </PressableScale>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  )
}

/** The mockup the agent drew for one answer: the picked one, else the first. */
function OptionPreview({
  question,
  picked,
}: {
  question: ReturnType<typeof parseAskQuestions>[number]
  picked: number | undefined
}) {
  const drawn = question.options.findIndex((option) => optionPreview(option) !== undefined)
  const index = picked !== undefined && optionPreview(question.options[picked]) ? picked : drawn
  const text = optionPreview(question.options[index])
  if (text === undefined) return null
  return (
    <View testID="ask-preview" style={styles.preview}>
      <Text style={styles.meta}>Preview: {question.options[index]?.label}</Text>
      <ScrollView horizontal nestedScrollEnabled>
        <Text style={styles.previewText}>{text}</Text>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  scrollContent: { gap: space.sm, width: '100%' },
  controls: { gap: space.sm, flexShrink: 0 },
  editor: { gap: space.sm, flexShrink: 0 },
  compact: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingVertical: 0 },
  compactTitle: { flex: 1, minWidth: 0 },
  compactButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: space.sm },
  compactLabel: { ...sans(600), color: color.accentTint, fontSize: font.small },
  card: { ...decisionTile.card, ...decisionTile.signal },
  history: {
    ...decisionTile.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
  },
  band: {
    marginHorizontal: space.lg,
    marginVertical: space.sm,
    flexShrink: 1,
    minHeight: 0,
  },
  meta: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
  },
  metaError: {
    ...sans(400),
    color: color.dangerText,
    fontSize: font.tiny,
  },
  questionBlock: {
    flexShrink: 0,
    minWidth: 0,
    width: '100%',
    gap: space.sm + 2,
  },
  questionBlockBand: {
    gap: space.sm,
  },
  question: {
    flexShrink: 0,
    minWidth: 0,
    maxWidth: '100%',
    ...sans(600),
    color: color.text,
    fontSize: 15,
  },
  questionBand: {
    fontSize: font.small,
  },
  options: {
    gap: space.sm,
  },
  optionsBand: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  optionsLarge: { flexDirection: 'column', alignItems: 'stretch' },
  optionLarge: { flexShrink: 0, alignItems: 'flex-start' },
  // Let the font supply its full ascender/descender at accessibility sizes.
  regularText: { lineHeight: 20 },
  option: {
    backgroundColor: color.surfaceHigh,
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: radius.control,
    paddingHorizontal: space.lg,
    paddingVertical: space.md + 1,
    gap: 3,
  },
  optionBand: { ...decisionTile.button, borderWidth: 0, alignItems: 'center', flexShrink: 1 },
  editAnswer: {
    width: WEB ? 40 : 32,
    height: WEB ? 40 : 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.surfaceHigh,
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: radius.sm,
  },
  editAnswerWide: {
    width: '100%',
    height: undefined,
    minHeight: 44,
    flexDirection: 'row',
    justifyContent: 'flex-start',
    gap: space.sm,
    paddingHorizontal: space.md,
    borderRadius: radius.control,
  },
  editAnswerText: { ...sans(500), color: color.textDim, fontSize: 14, lineHeight: 20 },
  optionWaiting: { opacity: 0.5 },
  optionPressed: {
    backgroundColor: color.surfacePressed,
  },
  optionPicked: {
    borderColor: color.accent,
    backgroundColor: color.accentSoft,
  },
  optionLabel: {
    maxWidth: '100%',
    minWidth: 0,
    ...sans(500),
    color: color.text,
    fontSize: 14,
  },
  optionLabelPicked: {
    color: color.accentTint,
  },
  optionDesc: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
  },
  optionDescBand: { fontSize: font.tiny, lineHeight: leading(font.tiny) },
  preview: {
    gap: space.xs,
    padding: space.sm,
    borderRadius: radius.control,
    backgroundColor: color.quaternaryFill,
  },
  previewText: { ...mono(400), color: color.body, fontSize: 12, lineHeight: 16 },
  input: {
    minHeight: 44,
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: radius.control,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    ...sans(400),
    color: color.text,
    // Safari zooms the page into a field under 16 px.
    fontSize: WEB ? font.body : font.small,
    ...(WEB ? ({ outlineStyle: 'none' } as object) : null),
  },
  inputLocked: {
    opacity: 0.4,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  // The same quiet-accent grammar as the band's primary option: keyline and
  // tinted label, not a filled slab. Still unmistakably the commit — it is the
  // only bordered-accent shape on the card.
  confirm: {
    flex: 1,
    backgroundColor: color.accentSoft,
    borderWidth: 1,
    borderColor: color.accentBorder,
    borderRadius: radius.control,
    alignItems: 'center',
    paddingVertical: space.md,
  },
  confirmDisabled: {
    opacity: 0.4,
  },
  confirmText: {
    ...sans(600),
    color: color.accentTint,
    fontSize: font.small,
  },
  // Bordered rather than bare text: alone on its row (the single-select case)
  // an unframed word does not read as the tap target it is.
  terminalFallback: { gap: space.sm, width: '100%' },
  terminalFallbackText: { flexShrink: 1 },
  terminalButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: space.xs,
    minHeight: 44,
    paddingHorizontal: space.md,
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: radius.control,
  },
  skip: {
    borderColor: color.border,
    borderWidth: 1,
    borderRadius: radius.control,
    alignItems: 'center',
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  // Quiet beside the answers: skipping is the exception.
  skipBand: { borderWidth: 0, minHeight: 44, justifyContent: 'center', paddingVertical: 0 },
  skipText: {
    ...sans(600),
    color: color.textDim,
    fontSize: font.small,
  },
})
