import {
  type AskAnswerChoice,
  type AskQuestion,
  askQuestionOutcome,
  askQuestionResult,
  codexAsyncQuestionReply,
  isChosenOption,
  isCodexAsyncQuestion,
  isPendingAskQuestion,
  isPreviewLayout,
  optionPreview,
  parseAskQuestions,
} from '@podium/client-core/values'
import { parseCodexQuestionReplies } from '@podium/harness/browser'
import { CircleHelp, SquareTerminal } from 'lucide-react'
import type { JSX, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import type { ChatBlock } from './chat'
import { useOpenTerminal } from './open-terminal'

/**
 * The agent asking the human (AskUserQuestion) — the transcript's decision
 * surface, and a deliberate sibling of `OfferBar`: same signal frame, same mono
 * "needs you" eyebrow, same 26px primary confirm. The two are the only places an
 * agent asks the operator for something, so they read as one component family.
 *
 * Two modes:
 *  - `livePending`: the latest unanswered question on a live session. Options are
 *    clickable; a click submits the chosen 1-based option index(es) through the
 *    server, which types the matching digit(s) into the agent's native selector
 *    menu (the native terminal is unmounted in chat mode, so this is the only
 *    route to the prompt). After submit the card shows an optimistic selection +
 *    a sending spinner and disables further clicks; the agent's tailed-back
 *    result then reconciles it to the read-only highlight.
 *  - otherwise (historical / already-answered / parked): read-only, with the
 *    chosen option highlighted from the tool result text.
 * Codex async interviews share the card and submit a correlated chat reply.
 * Their immediate tool acknowledgement only registers the question.
 *
 * ONE QUESTION AT A TIME (POD-594). A multi-question ask used to render every
 * question stacked — nine equally-weighted boxes for a three-question ask, a card
 * taller than the viewport, and a signal frame whose two edges were never on
 * screen together. The tool's own `header` field is a ≤12-character chip by
 * contract, so it becomes a rail of tabs: every question stays visible and
 * jumpable while only the open one spends vertical space.
 *
 * WHEN A CLICK COMMITS. A lone single-select question submits on click, matching
 * the native menu behind it (which commits the instant the option number is
 * pressed). Anything larger — several questions, or a multi-select — collects the
 * set and sends on one explicit press, so revising an earlier answer can never
 * fire the send.
 *
 * PREVIEWS BUY BROWSING (POD-708). Options may carry a `preview`: a monospace
 * mockup that IS the comparison — two layouts cannot be judged from their
 * labels. It renders in a well beside the option list, following whichever
 * option the pointer or the focus ring is on. That forces the commit rule open:
 * if looking at an option means choosing it, a card whose whole point is to be
 * browsed would answer itself on the first click. So a previewed question takes
 * an explicit send — which is what the terminal does too, where the arrows move
 * the preview and only Enter commits.
 *
 * The predicate is `isPreviewLayout`, not "has any preview", so the card and the
 * dialog behind it change shape on exactly the same condition (POD-770).
 */

/** Agents are told to write "(Recommended)" into the label (that is the tool's
 *  own guidance), so it arrives as text. Lift it out to a chip and render the
 *  label clean — the raw label is still what the result text is matched on. */
const REC_RE = /\s*\((?:recommended|recommendation)\)\s*$/i

function splitRecommendation(label: string): { text: string; recommended: boolean } {
  const text = label.replace(REC_RE, '')
  return { text: text.trim() === '' ? label : text, recommended: REC_RE.test(label) }
}

/** The rail's tab name: the tool's short `header`, else a positional fallback. */
const tabName = (q: AskQuestion, qi: number): string => q.header?.trim() || `Q${qi + 1}`

/**
 * Which option's preview the well shows: what the operator is browsing, else
 * what they have already picked, else the recommendation, else the first option
 * that has one. -1 when the question has nothing to draw.
 *
 * The fallback chain matters more than it looks: in a list where only SOME
 * entries drew a mockup, a hover over a preview-less row must not answer with an
 * empty well — the panel would blink out and back as the pointer travels. It
 * holds the last thing worth showing instead.
 */
function previewIndex(q: AskQuestion, peek: number | null, chosen: number): number {
  const has = (oi: number) => oi >= 0 && optionPreview(q.options[oi]) !== undefined
  if (has(peek ?? -1)) return peek as number
  if (has(chosen)) return chosen
  const rec = q.options.findIndex(
    (o) => splitRecommendation(o.label).recommended && optionPreview(o) !== undefined,
  )
  return rec >= 0 ? rec : q.options.findIndex((o) => optionPreview(o) !== undefined)
}

/** One option's mockup. Named, because on a wide card the well sits a long way
 *  from the row it belongs to and the pointer is not always what put it there. */
function OptionPreviewWell({ label, text }: { label: string; text: string }): JSX.Element {
  return (
    <div className="min-w-0" data-testid="ask-preview">
      <div className="mb-1 truncate font-mono shell-type-micro font-medium tracking-[0.12em] text-muted-foreground/70 uppercase">
        Preview · {label}
      </div>
      <div className="ask-preview">
        <pre>{text}</pre>
      </div>
    </div>
  )
}

/**
 * What the card submits: native menu choices or skip, or an async chat reply.
 * Who answered is never on the payload — the authority stamps it.
 */
/** How long a live question may wait for its menu to reach Podium before the
 *  card offers the terminal (POD-9065). The menu normally arrives within a
 *  second of the question; past this it is unlikely to come at all. */
export const MENU_WAIT_MS = 4_000

export type AskUserQuestionAnswer =
  | (({ skip: true } | { choices: AskAnswerChoice[] }) & {
      interactionId?: string
      question?: string
    })
  | { reply: { itemId: string; question: string; text: string } }

/**
 * One card per question. While an answer is on its way the question has no id to answer by; the
 * card stays the same one then, so a refused answer can still say that it was not delivered.
 */
export function AskUserQuestionCard(props: AskUserQuestionCardProps): JSX.Element {
  const held = useRef(props.interactionId)
  if (props.interactionId !== undefined) held.current = props.interactionId
  return <QuestionCard key={`${props.block.item.id}:${held.current ?? ''}`} {...props} />
}

interface AskUserQuestionCardProps {
  block: ChatBlock
  cls: string
  index: number
  livePending: boolean
  interactionId?: string
  /** The session's driver has not reported this menu yet, so there is no id
   *  to answer it by (POD-9065). */
  awaitingMenu?: boolean
  onAnswer: (answer: AskUserQuestionAnswer) => Promise<void>
}

function QuestionCard({
  block,
  cls,
  index,
  livePending,
  onAnswer,
  interactionId,
  awaitingMenu: menuNotReported = false,
}: AskUserQuestionCardProps): JSX.Element {
  const { item } = block
  const questions: AskQuestion[] = parseAskQuestions(item.toolInputJson)
  // The answer arrives as: …"<question>"="<chosen label>"… — match per option.
  const answer = askQuestionResult(block) ?? ''
  const outcome = askQuestionOutcome(block)
  const pending = livePending && isPendingAskQuestion(block)
  const codex = isCodexAsyncQuestion(item)
  const replies = codex ? parseCodexQuestionReplies(answer) : null
  const replyAt = (qi: number) => replies?.find((reply) => reply.questionIndex === qi)?.answer
  const isChosen = (label: string, qi: number) =>
    codex ? replyAt(qi) === label : isChosenOption(answer, label)
  const canSkip = !codex
  const openTerminal = useOpenTerminal()
  // WAITING FOR THE MENU (POD-9065). A native menu is answered only through the
  // ask the session's driver reported, by its id; the server refuses an answer
  // without one rather than type digits at a menu it cannot identify. Until that
  // id is here the options stay visible but cannot be chosen, so no click can
  // end in "not delivered". The card re-keys when the id arrives and opens
  // itself. A Codex interview is answered by a chat reply and never waits.
  const awaitingMenu = pending && !codex && menuNotReported
  const [menuLate, setMenuLate] = useState(false)
  useEffect(() => {
    if (!awaitingMenu) return
    const timer = setTimeout(() => setMenuLate(true), MENU_WAIT_MS)
    return () => clearTimeout(timer)
  }, [awaitingMenu])

  // Local answer state for a live question. `picks[qi]` is the set of selected
  // 0-based option indices for question qi. Multi-select toggles; single-select
  // replaces. `custom[qi]` is free text for that question (native Other path) —
  // mutually exclusive with picks for the same question. Once submitted we lock
  // the card and wait for the transcript to reconcile.
  const [picks, setPicks] = useState<Record<number, Set<number>>>({})
  const [custom, setCustom] = useState<Record<number, string>>({})
  const [submitState, setSubmitState] = useState<'idle' | 'sending' | 'failed'>('idle')
  // Answered, and open again: that answer did not arrive.
  const wasAwaiting = useRef(awaitingMenu)
  useEffect(() => {
    if (wasAwaiting.current && !awaitingMenu)
      setSubmitState((state) => (state === 'idle' ? state : 'failed'))
    wasAwaiting.current = awaitingMenu
  }, [awaitingMenu])
  const [step, setStep] = useState(0)
  // Which option's preview is showing on the OPEN question, when the pointer or
  // the focus ring is on one. Browsing only — it never becomes an answer.
  const [peek, setPeek] = useState<number | null>(null)
  const optionsRef = useRef<HTMLDivElement | null>(null)
  // Set whenever WE move the step. Focus follows the card to the new question so
  // the keyboard route survives the advance — but never on mount, which would
  // steal focus from the composer the moment a question arrives.
  const followFocus = useRef(false)
  const locked = submitState === 'sending' || !pending || awaitingMenu
  // The terminal's own menu answers what chat cannot: offered once the menu is
  // late, or after a send that did not land.
  const offerTerminal = (awaitingMenu && menuLate) || submitState === 'failed'

  // biome-ignore lint/correctness/useExhaustiveDependencies: `step` is the trigger, not a read
  useEffect(() => {
    if (!followFocus.current) return
    followFocus.current = false
    const first = optionsRef.current?.querySelector<HTMLElement>('button[role]')
    first?.focus()
  }, [step])

  const goToStep = (qi: number) => {
    followFocus.current = true
    setPeek(null)
    setStep(qi)
  }

  const answered = (qi: number) => (picks[qi]?.size ?? 0) > 0 || (custom[qi]?.trim() ?? '') !== ''
  const allAnswered = questions.length > 0 && questions.every((_, qi) => answered(qi))
  const remaining = questions.filter((_, qi) => !answered(qi)).length
  // A lone single-select commits on option click like the native menu; free
  // text, previews, and every larger shape wait for an explicit press (or Enter
  // in the box).
  // A previewed question is browsed before it is answered — see the header note.
  // Card-wide rather than per-question, so the commit rule cannot change under
  // the operator as they step through a rail.
  const previewed = questions.some(isPreviewLayout)
  const commitsOnClick =
    questions.length === 1 &&
    (questions[0]?.options.length ?? 0) > 0 &&
    !questions[0]?.multiSelect &&
    !previewed
  const current = questions[Math.min(step, Math.max(questions.length - 1, 0))]
  const currentIndex = Math.min(step, Math.max(questions.length - 1, 0))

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
      const text = nextCustom[qi]?.trim() ?? ''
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
    const choices = buildChoices(nextPicks, nextCustom)
    if (!choices) return
    setSubmitState('sending')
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
          : { choices, ...(interactionId ? { interactionId, question: item.toolInputJson } : {}) },
      )
    } catch {
      setSubmitState('failed')
    }
  }

  const skip = async () => {
    if (locked || !canSkip) return
    setSubmitState('sending')
    try {
      await onAnswer({
        skip: true,
        ...(interactionId ? { interactionId, question: item.toolInputJson } : {}),
      })
    } catch {
      setSubmitState('failed')
    }
  }

  const onOptionClick = (q: AskQuestion, qi: number, oi: number) => {
    if (locked) return
    const cur = new Set(picks[qi])
    if (q.multiSelect) {
      // Toggle within the question; the user confirms the set with the button.
      if (cur.has(oi)) cur.delete(oi)
      else cur.add(oi)
    } else {
      cur.clear()
      cur.add(oi)
    }
    const next = { ...picks, [qi]: cur }
    // Picking a listed option clears free text for this question.
    const nextCustom = { ...custom, [qi]: '' }
    setPicks(next)
    setCustom(nextCustom)
    // Keep the well on what was just picked — the digit keys reach options the
    // pointer never touched.
    setPeek(oi)
    if (commitsOnClick) {
      void submit(next, nextCustom)
      return
    }
    // Several questions: step to the next one still waiting on an answer, and
    // stay put once they are all answered so the send press stays deliberate.
    if (!q.multiSelect && questions.length > 1) {
      const nextOpen = questions.findIndex(
        (_, i) => (next[i]?.size ?? 0) === 0 && (nextCustom[i]?.trim() ?? '') === '',
      )
      if (nextOpen !== -1 && nextOpen !== qi) goToStep(nextOpen)
    }
  }

  const onCustomChange = (qi: number, value: string) => {
    if (locked) return
    setCustom({ ...custom, [qi]: value })
    // Free text and listed picks are mutually exclusive per question.
    if (value.trim() !== '' && (picks[qi]?.size ?? 0) > 0) {
      setPicks({ ...picks, [qi]: new Set() })
    }
  }

  const onCustomKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>, qi: number) => {
    if (locked) return
    if (e.key === 'Enter') {
      e.preventDefault()
      // Read from the input, not closed-over state — change + Enter in one tick
      // would otherwise see a stale empty string.
      const text = e.currentTarget.value.trim()
      if (text === '') return
      const nextCustom = { ...custom, [qi]: text }
      // Lone single-select: free text submits immediately on Enter. Previews
      // change how an OPTION commits, not what a finished typed answer is —
      // nothing is left to browse once the operator has written their own.
      if (questions.length === 1 && !questions[0]?.multiSelect) {
        void submit({ ...picks, [qi]: new Set() }, nextCustom)
        return
      }
      // Multi-question: mark this one done and step forward, or send if last.
      if (questions.length > 1) {
        const nextOpen = questions.findIndex(
          (_, i) => i !== qi && (picks[i]?.size ?? 0) === 0 && (nextCustom[i]?.trim() ?? '') === '',
        )
        if (nextOpen !== -1) {
          setCustom(nextCustom)
          goToStep(nextOpen)
          return
        }
        if (
          questions.every(
            (_, i) => (picks[i]?.size ?? 0) > 0 || (nextCustom[i]?.trim() ?? '') !== '',
          )
        ) {
          void submit(picks, nextCustom)
        }
        return
      }
      // Multi-select lone question: Enter in the box does not send the set —
      // the Send button is the commit (same as option toggles).
      setCustom(nextCustom)
    }
  }

  /** Number keys pick, arrows move, Enter sends — the mechanism behind this card
   *  is literally digits typed into a menu, so the keys are the honest route. */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (locked || !current) return
    // Don't steal keys while the free-text box is focused.
    if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return
    const buttons = () => [...(optionsRef.current?.querySelectorAll('button[role]') ?? [])]
    if (/^[1-9]$/.test(e.key)) {
      const oi = Number(e.key) - 1
      if (oi < current.options.length) {
        e.preventDefault()
        onOptionClick(current, currentIndex, oi)
      }
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = buttons()
      if (list.length === 0) return
      e.preventDefault()
      const at = list.indexOf(document.activeElement as Element)
      const delta = e.key === 'ArrowDown' ? 1 : -1
      const next = list[(at + delta + list.length) % list.length]
      ;(next as HTMLElement | undefined)?.focus()
      return
    }
    if (e.key === 'Enter' && !commitsOnClick && allAnswered) {
      e.preventDefault()
      void submit(picks, custom)
    }
    if (e.key === 'Escape' && canSkip) {
      e.preventDefault()
      void skip()
    }
  }

  // Flat Field (POD-159): an ANSWERED question collapses to a one-line receipt
  // (question + chosen option) so past decisions stay auditable without spending
  // attention. Nothing is asked of the operator any more, so nothing here may
  // carry the signal colour.
  if (!pending && (outcome === 'answered' || outcome === 'skipped') && questions.length > 0) {
    return (
      <div className={cn(cls)} data-block={index} data-testid="ask-receipt">
        <div className="transcript-rail transcript-rail--none" aria-hidden="true" />
        <div className="transcript-body flex flex-col gap-1 py-0.5">
          {questions.map((q, qi) => {
            const chosen = q.options
              .filter((o) => isChosen(o.label, qi))
              .map((o) => splitRecommendation(o.label).text)
            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: native question positions are immutable within this card's identity
                key={`${q.header ?? q.question}-${qi}`}
                className="flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground"
              >
                <span className="tool-glyph flex-none" aria-hidden="true">
                  ✓
                </span>
                <span className="min-w-0 truncate" title={q.question}>
                  {q.question}
                </span>
                <span className="max-w-[60%] flex-none truncate rounded-[5px] border border-border px-[7px] text-[11px] font-medium text-foreground">
                  {chosen.length > 0 ? chosen.join(', ') : (replyAt(qi) ?? 'answered')}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  // Read-only (parked, or historical without a parseable result): a record of
  // what was asked, not a control. Quiet frame, no key caps, no signal colour.
  const readOnly = !pending

  return (
    <div className={cn(cls)} data-block={index}>
      <div className="transcript-rail transcript-rail--none" aria-hidden="true" />
      <div
        data-testid={readOnly ? 'ask-readonly' : 'ask-live'}
        aria-busy={submitState === 'sending' || undefined}
        className={cn(
          'transcript-body',
          'rounded-[10px] border px-3.5 py-2.5',
          readOnly
            ? 'border-border'
            : // A pending question is the turn's single "needs you" surface — it
              // owns the signal colour while it is live, like the offer bar.
              'border-primary/40 bg-primary/[0.05]',
        )}
      >
        {outcome === 'failed' || outcome === 'unknown' ? (
          <div className="mb-2 text-sm text-destructive" role="status">
            {answer.trim() || 'No answer was recorded.'}
          </div>
        ) : null}
        <div className="flex min-h-[15px] items-center gap-2.5">
          <span
            className={cn(
              'flex items-center gap-1.5 font-mono shell-type-micro font-medium tracking-[0.12em] uppercase',
              readOnly ? 'text-muted-foreground/80' : 'text-primary',
            )}
          >
            <CircleHelp size={11} aria-hidden="true" />
            {readOnly ? 'Question · not answered' : 'Needs your input'}
          </span>
          {/* A multi-question card spends its headers on the rail below. A lone
              question has no rail, so its header — the <=12-char subject the
              agent chose, "Scope", "Runtime" — rides the eyebrow instead of
              going unsaid. Free: the row is already there. */}
          {!readOnly && questions.length === 1 && (questions[0]?.header?.trim() ?? '') !== '' && (
            <span className="inline-flex h-[15px] flex-none items-center rounded-[5px] border border-border px-[6px] font-mono shell-type-micro font-medium tracking-[0.1em] text-muted-foreground uppercase">
              {questions[0]?.header?.trim()}
            </span>
          )}
          {submitState === 'sending' && (
            <span className="ml-auto flex items-center gap-1.5 font-mono shell-type-micro tracking-[0.06em] text-muted-foreground">
              sending
            </span>
          )}
          {submitState === 'failed' && (
            <span
              role="alert"
              className="ml-auto font-mono shell-type-micro tracking-[0.06em] text-destructive"
            >
              not delivered — choose again
            </span>
          )}
          {submitState === 'idle' && awaitingMenu && (
            <span
              data-testid="ask-awaiting-menu"
              className="ml-auto font-mono shell-type-micro tracking-[0.06em] text-muted-foreground"
            >
              waiting for the menu
            </span>
          )}
          {submitState === 'idle' && !awaitingMenu && questions.length > 1 && (
            <span className="ml-auto font-mono shell-type-micro tracking-[0.06em] text-muted-foreground/70 tabular-nums">
              {currentIndex + 1} / {questions.length}
            </span>
          )}
        </div>

        {/* The rail: every question stays reachable, only one is open. */}
        {questions.length > 1 && (
          <div className="mt-1.5 flex flex-wrap gap-[3px]">
            {questions.map((q, qi) => (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: the native interview addresses questions by their fixed position
                key={`${tabName(q, qi)}-${qi}`}
                type="button"
                data-pressable
                aria-current={qi === currentIndex ? 'step' : undefined}
                onClick={() => goToStep(qi)}
                className={cn(
                  'inline-flex h-5 items-center gap-1.5 rounded-[5px] border border-transparent px-[7px]',
                  'font-mono shell-type-micro font-medium tracking-[0.08em] uppercase transition-colors',
                  qi === currentIndex
                    ? 'border-input bg-chip text-foreground'
                    : answered(qi)
                      ? 'text-muted-foreground hover:bg-foreground/[0.04]'
                      : 'text-muted-foreground/60 hover:bg-foreground/[0.04] hover:text-foreground',
                )}
              >
                {answered(qi) && (
                  <span
                    className="shell-type-micro leading-none text-foreground"
                    aria-hidden="true"
                  >
                    ✓
                  </span>
                )}
                {tabName(q, qi)}
              </button>
            ))}
          </div>
        )}

        {questions.length === 0 && (
          <div className="mt-1.5 text-xs text-muted-foreground">
            AskUserQuestion (unparseable input)
          </div>
        )}

        {/* Read-only shows every question; live shows the open one. */}
        {(readOnly ? questions : current ? [current] : []).map((q, i) => {
          const qi = readOnly ? i : currentIndex
          // Read-only has no pointer to follow, so its well shows the option the
          // agent's own result named — the record of what the decision was.
          const chosenIndex = readOnly
            ? q.options.findIndex((o) => isChosen(o.label, qi))
            : ([...(picks[qi] ?? new Set<number>())][0] ?? -1)
          const pvIndex = previewIndex(q, readOnly ? null : peek, chosenIndex)
          const pvOption = pvIndex >= 0 ? q.options[pvIndex] : undefined
          const pvText = optionPreview(pvOption)
          return (
            <div key={`${tabName(q, qi)}-${qi}`} className={readOnly && i > 0 ? 'mt-3.5' : ''}>
              {readOnly && q.header && (
                <div className="mt-2 font-mono shell-type-micro font-medium tracking-[0.08em] text-muted-foreground/70 uppercase">
                  {q.header}
                </div>
              )}
              <div
                className={cn(
                  'max-w-[84ch] text-[13px] leading-[1.4]',
                  readOnly && q.header ? 'mt-0.5' : 'mt-2',
                  readOnly ? 'font-medium text-muted-foreground' : 'font-semibold text-foreground',
                )}
              >
                {q.question}
              </div>
              {/* Two columns once a preview is in play AND the card is wide
                  enough to hold both. The measurement is a container query, not
                  a viewport one: this card lives in a transcript beside a
                  sidebar, so the window's width says nothing useful about the
                  space it actually got. Below the threshold the well stacks
                  under the options — a mockup is worth more narrow than it is
                  squeezed into half a column. */}
              <div className={cn(pvText && '@container')}>
                <div
                  className={cn(
                    pvText &&
                      'flex flex-col gap-2.5 @min-[600px]:flex-row @min-[600px]:items-start @min-[600px]:gap-3.5',
                  )}
                >
                  <div className={cn('min-w-0', pvText && '@min-[600px]:flex-1')}>
                    {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useAriaPropsSupportedByRole: both dynamic roles are labelled option groups with keyboard routing */}
                    <div
                      ref={readOnly ? undefined : optionsRef}
                      role={q.multiSelect ? 'group' : 'radiogroup'}
                      aria-label={q.question}
                      className="mt-1.5 flex flex-col gap-px"
                      // The keys live on the option group rather than the card: focus
                      // follows the card here on every advance, so this is where the
                      // operator's hands already are.
                      onKeyDown={readOnly ? undefined : onKeyDown}
                    >
                      {q.options.map((o, oi) => {
                        // Live: highlight the operator's local pick. Read-only:
                        // highlight the option the agent's result says was chosen.
                        const chosen = readOnly
                          ? isChosen(o.label, qi)
                          : (picks[qi]?.has(oi) ?? false)
                        const { text, recommended } = splitRecommendation(o.label)
                        const recommendedIndex = q.options.findIndex(
                          (option) => splitRecommendation(option.label).recommended,
                        )
                        // A one-click ask has no separate confirm button, so its
                        // recommended (or first) option is the one actionable yellow
                        // choice. Multi-question/multi-select cards spend yellow on
                        // the shared Send answers button instead.
                        const primaryAction =
                          commitsOnClick && oi === (recommendedIndex >= 0 ? recommendedIndex : 0)
                        const body = (
                          <>
                            <span
                              aria-hidden="true"
                              className={cn(
                                'row-span-2 mt-px flex size-4 items-center justify-center font-mono shell-type-micro font-medium tabular-nums',
                                q.multiSelect ? 'rounded-[3px]' : 'rounded-[4px]',
                                readOnly
                                  ? chosen
                                    ? 'text-foreground'
                                    : 'text-muted-foreground/60'
                                  : chosen
                                    ? 'bg-primary text-primary-foreground'
                                    : primaryAction
                                      ? 'bg-primary text-primary-foreground'
                                      : 'bg-foreground/[0.06] text-muted-foreground',
                              )}
                            >
                              {chosen ? '✓' : oi + 1}
                            </span>
                            <span className="flex min-w-0 flex-wrap items-baseline gap-x-[7px]">
                              <span
                                className={cn(
                                  'text-[12.5px] leading-[1.35]',
                                  chosen
                                    ? 'font-semibold text-foreground'
                                    : readOnly
                                      ? 'font-medium text-muted-foreground'
                                      : 'font-medium text-foreground',
                                )}
                              >
                                {text}
                              </span>
                              {recommended && (
                                <span className="inline-flex h-3.5 flex-none items-center rounded-[4px] border border-border px-[5px] font-mono shell-type-micro font-medium tracking-[0.1em] text-muted-foreground uppercase">
                                  rec
                                </span>
                              )}
                            </span>
                            {o.description && (
                              <span className="col-start-2 mt-px max-w-[76ch] text-[11.5px] leading-[1.45] text-muted-foreground">
                                {o.description}
                              </span>
                            )}
                          </>
                        )
                        const baseCls =
                          'grid grid-cols-[16px_1fr] gap-x-2.5 rounded-[7px] text-left'
                        return readOnly ? (
                          <div
                            // biome-ignore lint/suspicious/noArrayIndexKey: duplicate native option labels are distinguished by their fixed position
                            key={`${o.label}-${oi}`}
                            className={cn(baseCls, 'px-2 py-1.5', chosen && 'bg-foreground/[0.04]')}
                          >
                            {body}
                          </div>
                        ) : (
                          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: both dynamic roles, checkbox and radio, support aria-checked
                          <button
                            data-pressable
                            // biome-ignore lint/suspicious/noArrayIndexKey: the native menu addresses these immutable options by position
                            key={`${o.label}-${oi}`}
                            type="button"
                            role={q.multiSelect ? 'checkbox' : 'radio'}
                            aria-checked={chosen}
                            disabled={locked}
                            aria-busy={submitState === 'sending' || undefined}
                            onClick={() => onOptionClick(q, qi, oi)}
                            // Browsing, not answering. Focus carries the arrow keys;
                            // the pointer carries the mouse. Neither picks anything.
                            onMouseEnter={() => setPeek(oi)}
                            onFocus={() => setPeek(oi)}
                            className={cn(
                              baseCls,
                              'w-full border border-transparent px-2 pt-1.5 pb-[7px] transition-colors',
                              chosen && 'border-primary/35 bg-primary/[0.08]',
                              !chosen && primaryAction && 'border-primary/30 bg-primary/[0.035]',
                              locked
                                ? cn('cursor-default', !chosen && 'opacity-40')
                                : 'cursor-pointer hover:bg-foreground/[0.038]',
                            )}
                          >
                            {body}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                  {/* The mt matches the option group's, so the well's eyebrow
                      sits on the same line as the first option. The column takes
                      the width the DRAWING needs rather than an even half — a
                      mockup has one correct width and prose does not, so the
                      option text is what gives ground. Past 56% the well scrolls
                      instead, which is the lesser of the two evils. */}
                  {pvText && pvOption && (
                    <div className="mt-1.5 min-w-0 @min-[600px]:max-w-[56%] @min-[600px]:flex-none">
                      <OptionPreviewWell
                        label={splitRecommendation(pvOption.label).text}
                        text={pvText}
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* Free-text escape. In the classic list it is the native Other
                  row; in the preview layout there is no Other row and the server
                  routes the same text to the dialog's Notes field instead
                  (POD-770) — one box either way, because the operator is doing
                  the same thing. It sits BELOW both columns rather than in the
                  options one: stacked, the evidence has to be read before the
                  way out of the choice, not after it. */}
              {pending && !readOnly && (
                <div className="mt-1.5">
                  <label className="sr-only" htmlFor={`ask-free-${index}-${qi}`}>
                    Or type your own answer
                  </label>
                  <input
                    id={`ask-free-${index}-${qi}`}
                    data-testid="ask-free-text"
                    type="text"
                    disabled={locked}
                    value={custom[qi] ?? ''}
                    placeholder={
                      q.options.length > 0 ? 'Or type your own answer…' : 'Type your answer…'
                    }
                    onChange={(e) => onCustomChange(qi, e.target.value)}
                    onKeyDown={(e) => onCustomKeyDown(e, qi)}
                    className={cn(
                      'h-[28px] w-full rounded-[7px] border border-border bg-transparent px-2.5',
                      'text-[12.5px] text-foreground placeholder:text-muted-foreground/60',
                      'outline-none transition-colors focus:border-foreground/30',
                      locked && 'cursor-default opacity-40',
                    )}
                  />
                </div>
              )}
            </div>
          )
        })}

        {/* Several questions, or a multi-select: the set is sent on one press. */}
        {pending && questions.length > 0 && !commitsOnClick && (
          <div className="mt-2.5 flex items-center gap-2.5">
            <button
              data-pressable
              type="button"
              disabled={locked || !allAnswered}
              aria-busy={submitState === 'sending' || undefined}
              onClick={() => void submit(picks, custom)}
              className="h-[26px] rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-85 disabled:cursor-default disabled:opacity-40"
            >
              {questions.length > 1 ? 'Send answers' : 'Send answer'}
            </button>
            {canSkip && (
              <button
                data-pressable
                type="button"
                data-testid="ask-skip"
                disabled={locked}
                onClick={() => void skip()}
                className="h-[26px] rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground disabled:cursor-default disabled:opacity-40"
              >
                Skip
              </button>
            )}
            <span className="font-mono shell-type-micro tracking-[0.05em] text-muted-foreground/70">
              {questions.length > 1 && remaining > 0 ? `${remaining} left · ` : ''}
              {(current?.options.length ?? 0) > 0 &&
                `${current?.multiSelect ? 'digits toggle' : 'digits choose'} · `}
              ↵ send{canSkip && ' · esc skip'}
            </span>
          </div>
        )}
        {pending && commitsOnClick && (
          <div className="mt-2 flex items-center gap-2.5">
            {canSkip && (
              <button
                data-pressable
                type="button"
                data-testid="ask-skip"
                disabled={locked}
                onClick={() => void skip()}
                className="h-[26px] rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground disabled:cursor-default disabled:opacity-40"
              >
                Skip
              </button>
            )}
            <span className="font-mono shell-type-micro tracking-[0.05em] text-muted-foreground/70">
              digits choose · ↑↓ move · ↵ free text{canSkip && ' · esc skip'}
            </span>
          </div>
        )}
        {pending && offerTerminal && (
          <div
            data-testid="ask-terminal-fallback"
            className="mt-2 flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground"
          >
            {openTerminal ? (
              <>
                <span>This menu can be answered in the terminal.</span>
                <button
                  data-pressable
                  type="button"
                  data-testid="ask-open-terminal"
                  onClick={openTerminal}
                  className="inline-flex h-[26px] items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-foreground/[0.04]"
                >
                  <SquareTerminal size={12} aria-hidden="true" />
                  Answer in terminal
                </button>
              </>
            ) : (
              <span>This menu can be answered in the session's terminal.</span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
