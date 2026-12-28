import { useHttpOrigin, useRequestClient, useUi } from '@podium/client-core/react'
import type { SessionView } from '@podium/client-core/session-values'
import { matchesQuestionInteraction } from '@podium/client-core/values'
import { isMachineOfflineForLiveTerminal, type SessionId } from '@podium/model/browser'
import type { RefObject } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePoolMachine } from '@/app/header-data'
import type { Trpc } from '@/app/trpc'
import type { MediaLightboxItem } from '@/components/MediaLightbox'
import { useIsMobile } from '@/lib/hooks/use-is-mobile'
import { useAnswerSession } from './answer-session'
import { ChatViewModel } from './chat-view-model'
import { RENDER_WINDOW } from './conversation-presentation'
import { revealFoldedRow } from './fold-reveal'
import type { ChatImagePreview } from './ImageLightbox'
import { type UseAttachmentsResult, useAttachments } from './use-attachments'
import type { WebConversation } from './use-conversation'
import { useTranscriptReveal } from './use-transcript-reveal'
import { type UseTranscriptScrollResult, useTranscriptScroll } from './use-transcript-scroll'

export interface UseChatLayoutOptions {
  conversation: WebConversation
  sessionId: SessionId
  active: boolean
  compact: boolean
  initialPendingText: string | undefined
  onInitialPendingSettled?: () => void
  deferInitialTranscript: boolean
}

/** DOM ports and local UI only. Observers read their display facts from view. */
export interface ChatSurface {
  conversation: WebConversation
  view: ChatViewModel
  httpOrigin: string
  attachments: UseAttachmentsResult
  isMobile: boolean
  taRef: RefObject<HTMLTextAreaElement | null>
  scrollerRef: RefObject<HTMLDivElement | null>
  scroll: UseTranscriptScrollResult
  revealedRow: number | undefined
  /** A minimap jump into a closed fold (POD-2285); see fold-reveal.ts. */
  revealFoldedRow: (index: number) => boolean
  lightbox: string | ChatImagePreview | null
  setLightbox: (url: string | null, items?: readonly MediaLightboxItem[], index?: number) => void
  setDraft: (text: string) => void
  submitDraft: (draft: string) => void
  sendOfferPrompt: (prompt: string, at: string) => Promise<void>
  dismissOffer: (at: string) => Promise<void>
  retractQueuedMessage: (id: string) => Promise<void>
  retryPending: (id: string) => Promise<void>
  discardPending: (id: string) => Promise<void>
  sendAgain: (id: string) => Promise<void>
  answerAsk: (answer: import('./AskUserQuestionCard').AskUserQuestionAnswer) => Promise<void>
  interrupt: (draft: string) => void
  openFile: (sessionId: SessionId, path: string) => void
}

/** A far jump that has not reached its row by then gives up and puts the
 *  window back where it was. */
const JUMP_TIMEOUT_MS = 60_000
/** A jump still on its way after this long shows its caller's busy mark. */
const JUMP_BUSY_MS = 300
/** Rows a far jump adds to the window per frame, sized from the last frame's
 *  length, aiming at JUMP_FRAME_MS. A commit with a deep window carries a
 *  fixed cost (the feed renders, the layout runs), so parts stay large. */
const JUMP_GROW_START = 100
const JUMP_GROW_MIN = 40
const JUMP_GROW_MAX = 400
const JUMP_FRAME_MS = 150

export function useChatLayout(opts: UseChatLayoutOptions): ChatSurface {
  const { conversation, sessionId, active, compact } = opts
  const { trpc, openFile, httpOrigin } = {
    trpc: useRequestClient<Trpc>(),
    openFile: useUi().openFile,
    httpOrigin: useHttpOrigin(),
  }
  const answerSession = useAnswerSession()
  // Thread routing belongs to the conversation's existing identity. An inline
  // parent prop with the same thread must not replace this mounted reader.
  const view = useMemo(() => new ChatViewModel(conversation, compact), [conversation, compact])
  useEffect(() => {
    view.open()
    return () => view.close()
  }, [view])
  const presentation = view.presentation
  useEffect(() => view.setActive(active), [view, active])

  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const taRef = useRef<HTMLTextAreaElement | null>(null)
  const [lightbox, updateLightbox] = useState<string | ChatImagePreview | null>(null)
  // The ordered album is a UI snapshot taken on open, so later transcript
  // changes cannot move an image out from under the person inspecting it.
  const setLightbox = useCallback(
    (url: string | null, items?: readonly MediaLightboxItem[], index = 0) => {
      updateLightbox(
        url && items?.length
          ? {
              items,
              index: Math.max(0, Math.min(index, items.length - 1)),
            }
          : url,
      )
    },
    [],
  )
  const log = conversation.transcript
  const loadOlder = useCallback(() => {
    void presentation.loadOlder().catch(() => {})
  }, [presentation])
  const onFollowChange = useCallback(
    (follow: boolean) => presentation.setFollowTail(follow),
    [presentation],
  )
  // Only geometry is watched here. Labels, offers, errors and attachment facts
  // are read by the observers that display them.
  const scroll = useTranscriptScroll({
    sessionId,
    scrollerRef,
    active,
    blockCount: presentation.blockCount,
    renderStart: presentation.renderStart,
    stickyEnabled: view.stickyEnabled,
    moreAbove: view.moreAbove,
    loadingOlder: log.loadingOlder,
    loadOlder,
    rowsToRender: view.rowsToRender,
    onFollowChange,
    lookupAnchorRow: presentation.anchorRow,
  })
  const revealedRow = useTranscriptReveal({
    active,
    sessionId,
    request: view.transcriptReveal,
    lookupRow: presentation.revealRow,
    rowVersion: presentation.rowVersion,
    rowCount: presentation.rowCount,
    blockCount: presentation.blockCount,
    headKey: presentation.headKey,
    initialLoaded: log.initialLoaded,
    computeReady: presentation.computeReady,
    loadingOlder: log.loadingOlder,
    moreAbove: view.moreAbove,
    renderStart: presentation.renderStart,
    setRenderCount: presentation.setRenderCount,
    loadOlder: scroll.loadOlder,
    scrollToBlock: scroll.scrollToBlock,
    clear: view.clearTranscriptReveal,
  })
  const attachments = useAttachments({ sessionId, trpc })
  const sends = conversation.sends
  const setDraft = view.setDraft
  const submitDraft = useCallback(
    (draft: string) => {
      const text = draft.trim()
      const { paths, legacyPaths, refs, tags } = attachments.ready()
      if ((!text && paths.length === 0 && refs.length === 0) || attachments.uploading) return
      conversation.rememberPrompt(text)
      view.captureContext()
      attachments.clearReady()
      scroll.pinToBottom()
      void sends.submit({
        text:
          legacyPaths.length > 0 ? [legacyPaths.join('\n'), text].filter(Boolean).join('\n') : text,
        ...(tags.length ? { tags } : {}),
        ...(paths.length ? { toolPaths: paths } : {}),
        ...(refs.length ? { attachments: refs } : {}),
      })
    },
    [attachments, conversation, view, scroll.pinToBottom, sends],
  )
  const sendOfferPrompt = useCallback(
    async (prompt: string, at: string) => {
      scroll.pinToBottom()
      await sends.sendOffer(prompt, at)
    },
    [scroll.pinToBottom, sends],
  )
  const interrupt = useCallback(
    (draft: string) => {
      taRef.current?.focus()
      void sends.interrupt(draft)
    },
    [sends],
  )
  const sendActions = useMemo(
    () => ({
      dismissOffer: sends.dismissOffer.bind(sends),
      retractQueuedMessage: sends.retract.bind(sends),
      retryPending: sends.retry.bind(sends),
      discardPending: sends.discard.bind(sends),
      sendAgain: sends.sendAgain.bind(sends),
    }),
    [sends],
  )
  const answerAsk = useCallback(
    async (answer: import('./AskUserQuestionCard').AskUserQuestionAnswer) => {
      if ('reply' in answer) {
        if (!view.composer.sendable || !view.composer.deliverable)
          throw new Error('The question changed; wait for the current question.')
        scroll.pinToBottom()
        await conversation.replyToAsyncQuestion(answer.reply)
        return
      }
      const question = view.question
      if (
        question &&
        (answer.interactionId !== question.id ||
          !answer.question ||
          !matchesQuestionInteraction(question, answer.question))
      )
        throw new Error('The question changed; wait for the current menu.')
      // A `session.answer` record (POD-6415); its result is the delivery's reply.
      const sent = await answerSession(
        sessionId,
        'skip' in answer
          ? { via: 'menu', interactionId: answer.interactionId, skip: true }
          : {
              via: 'menu',
              interactionId: answer.interactionId,
              choices: answer.choices as readonly Record<string, unknown>[],
            },
      )
      if (!sent.ok) throw new Error(sent.reason ?? 'answer not delivered')
    },
    [view, conversation, answerSession, sessionId, scroll.pinToBottom],
  )
  /** Land on a row that may lie above the render window: the window loads
   *  down to `boundary` first, then `land` runs once. One path for a Find
   *  result and the shelf's prompt (POD-9198). `row` is the row to measure up
   *  to, the boundary unless given. Returns a cancel when deferred.
   *
   *  The rows it brings above the window enter unmeasured, and a step per
   *  frame measures them from the bottom of the gap up to the row while the
   *  reader's view stands still: one commit of a thousand rich rows, each
   *  measured, took seconds on Chromium and most of a minute on WebKit.
   *  Wheel, touch or a scrolling key from the reader cancels it. */
  const landFrom = useCallback(
    (
      boundary: number,
      land: () => void,
      row: () => number = () => boundary,
      busy?: (on: boolean) => void,
    ): (() => void) | undefined => {
      const scroller = scrollerRef.current
      if (boundary >= presentation.renderStart) {
        land()
        return undefined
      }
      if (!scroller) {
        presentation.setRenderCount(presentation.rowCount - boundary + RENDER_WINDOW)
        const frame = requestAnimationFrame(land)
        return () => cancelAnimationFrame(frame)
      }
      // The window grows a part per frame too: a thousand rows, even as
      // shells, made one long commit (20 s on WebKit).
      const target = presentation.rowCount - boundary + RENDER_WINDOW
      // A jump that does not land (the reader cancels it, it times out, a new
      // one replaces it) puts the window back: unmeasured rows exist only
      // while a jump runs.
      const mark = presentation.windowMark()
      const started = performance.now()
      let part = JUMP_GROW_START
      let grown = 0
      const grow = () => {
        const now = performance.now()
        if (grown)
          part = Math.max(
            JUMP_GROW_MIN,
            Math.min(JUMP_GROW_MAX, Math.round((part * JUMP_FRAME_MS) / Math.max(now - grown, 1))),
          )
        grown = now
        scroller.dispatchEvent(new Event('podium-transcript-jump-enter'))
        presentation.setRenderCount((count) => Math.max(count, Math.min(target, count + part)))
      }
      scroller.dispatchEvent(new Event('podium-transcript-jump-start'))
      grow()
      let frame: number | null = null
      // Until the window reaches the row, then while a step measured rows.
      const more = () => {
        if (presentation.renderStart > boundary) {
          grow()
          return true
        }
        const node = scroller.querySelector<HTMLElement>(
          `[data-transcript-row][data-transcript-index="${row()}"]:not([data-transcript-detached])`,
        )
        return (
          !node ||
          !node.dispatchEvent(
            new Event('podium-transcript-fill', { bubbles: true, cancelable: true }),
          )
        )
      }
      const doc = scroller.ownerDocument
      let done = false
      const slow = busy ? setTimeout(() => busy(true), JUMP_BUSY_MS) : undefined
      const finish = () => {
        done = true
        clearTimeout(slow)
        busy?.(false)
        if (frame !== null) cancelAnimationFrame(frame)
        frame = null
        scroller.removeEventListener('wheel', cancel, true)
        scroller.removeEventListener('touchstart', cancel, true)
        doc.removeEventListener('keydown', key, true)
      }
      const cancel = () => {
        if (done) return
        finish()
        presentation.restoreWindow(mark)
      }
      // Typing in Find or the composer is not the reader scrolling.
      const key = (event: KeyboardEvent) => {
        const target = event.target as HTMLElement | null
        if (!target?.closest('input, textarea, [contenteditable="true"]')) cancel()
      }
      const step = () => {
        frame = null
        if (!more()) {
          finish()
          land()
        } else if (performance.now() - started > JUMP_TIMEOUT_MS) cancel()
        else frame = requestAnimationFrame(step)
      }
      scroller.addEventListener('wheel', cancel, { capture: true, passive: true })
      scroller.addEventListener('touchstart', cancel, { capture: true, passive: true })
      doc.addEventListener('keydown', key, true)
      frame = requestAnimationFrame(step)
      return cancel
    },
    [presentation],
  )
  const activeRow = presentation.search.activeRow
  const activeMatch = presentation.search.activeMatch
  const activeMatchKey = presentation.activeMatchKey
  const landedMatch = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (activeRow === undefined || activeMatch === undefined || activeMatchKey === undefined) {
      landedMatch.current = undefined
      return
    }
    // A page loading above moves the match's position, not the match: it
    // stays where it landed. Landing again chased the rows entering above it
    // with a smooth scroll, out of view (POD-9198).
    if (activeMatchKey === landedMatch.current) return
    // Materialize the turn owner, then land on the selected member. Several
    // commands share one row address; cursor moves within that row still scroll.
    const boundary = presentation.turnBoundaryAt(activeRow)
    const owner = () => presentation.turnFolds.byMember.get(activeRow)?.start ?? activeRow
    const land = () => {
      landedMatch.current = activeMatchKey
      // At once: the history Find loads keeps prepending, and an anchor hold
      // during a smooth scroll stopped it short of the match (POD-9198).
      scroll.scrollToBlock(owner(), { memberKey: activeMatchKey, instant: true })
    }
    return landFrom(boundary, land, owner, presentation.setFindJumping)
  }, [activeRow, activeMatch, activeMatchKey, presentation, scroll.scrollToBlock, landFrom])
  // The queued landing belongs to this session's feed: a new jump, another
  // session or an unmount cancels it.
  const pendingFoldReveal = useRef<(() => void) | undefined>(undefined)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a queued reveal belongs to these exact session and scroll ports.
  useEffect(
    () => () => {
      pendingFoldReveal.current?.()
      pendingFoldReveal.current = undefined
    },
    [sessionId, presentation, scroll.releaseFollow, scroll.scrollToBlock],
  )
  const revealFoldedRowAt = useCallback(
    (index: number): boolean => {
      pendingFoldReveal.current?.()
      pendingFoldReveal.current = revealFoldedRow(
        {
          presentation,
          scroll: { releaseFollow: scroll.releaseFollow, scrollToBlock: scroll.scrollToBlock },
        },
        index,
      )
      return pendingFoldReveal.current !== undefined
    },
    [presentation, scroll.releaseFollow, scroll.scrollToBlock],
  )
  // The shelf can carry the prompt of the turn the window starts in while that
  // prompt's row is kept out of flow, rows above the window's first row
  // (POD-9198). Its jump loads the window down to it, as for a Find result,
  // and lands there as the shelf always does: the row is in flow then, and
  // the rows below it are measured up through it first.
  const pinnedKey = scroll.pinnedBrief?.key
  // A second click replaces a jump still on its way; leaving the chat ends it.
  const shelfJump = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => shelfJump.current?.(), [])
  const scrollToPinned = useCallback(() => {
    shelfJump.current?.()
    shelfJump.current = undefined
    const scroller = scrollerRef.current
    const detached = [
      ...(scroller?.querySelectorAll<HTMLElement>('[data-transcript-detached]') ?? []),
    ].find((row) =>
      [...row.querySelectorAll<HTMLElement>('[data-operator-prompt="true"]')].some(
        (prompt) => (prompt.dataset.rowKey ?? prompt.dataset.block) === pinnedKey,
      ),
    )
    const index = Number(detached?.dataset.transcriptIndex)
    if (!scroller || !detached || !Number.isInteger(index)) {
      scroll.scrollToPinned()
      return
    }
    shelfJump.current = landFrom(index, () => {
      const row = scroller.querySelector<HTMLElement>(
        `[data-transcript-row][data-transcript-index="${index}"]`,
      )
      if (row?.hasAttribute('data-transcript-placeholder'))
        row.dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
      scroll.scrollToPinned()
    })
  }, [pinnedKey, landFrom, scroll.scrollToPinned])
  const shelfScroll = useMemo(() => ({ ...scroll, scrollToPinned }), [scroll, scrollToPinned])
  const isMobile = useIsMobile()
  return {
    conversation,
    view,
    httpOrigin,
    attachments,
    isMobile,
    taRef,
    scrollerRef,
    scroll: shelfScroll,
    revealedRow,
    revealFoldedRow: revealFoldedRowAt,
    lightbox,
    setLightbox,
    setDraft,
    submitDraft,
    sendOfferPrompt,
    ...sendActions,
    answerAsk,
    interrupt,
    openFile,
  }
}

/** Presence follows only the addressed machine while the panel is visible. */
export function useChatMachinePresence(
  session: SessionView | undefined,
  active: boolean,
): string | null {
  const machine = usePoolMachine(active ? session?.machineId : undefined)
  return machine && !machine.sandbox && isMachineOfflineForLiveTerminal(machine)
    ? (session?.machineName ?? machine.name ?? session?.machineId ?? null)
    : null
}
