/**
 * Notification sound cues [POD-78]: a short synthesized cue when an agent's
 * state crosses into something the human should hear about — finished a turn,
 * asked a question, wants an approval, or errored.
 *
 * Sourced from the activity feed's changes (`LiveStore.sessionAgentChanges`,
 * POD-9450) rather than the server's `attentionEvent`: the attention broadcast
 * is gated on the web-notification setting and deliberately never fires for a
 * clean "done", while sounds want both. All triage happens client-side here.
 *
 * Policy (per POD-78 discussion):
 *  - a cue fires only on a *transition* observed live — a session first seen
 *    already-blocked stays silent, and the snapshot after a reload or a lost
 *    connection makes no change (it must not replay a chorus);
 *  - no cue for the session you are looking at in a focused window — the
 *    screen is the notification there;
 *  - across same-origin windows only the most recently focused one plays
 *    (localStorage election; the desktop shell is a different origin from a
 *    browser tab, which client code cannot dedupe — accepted for v1);
 *  - at most one cue per THROTTLE_MS, coalescing a burst to its
 *    highest-priority cue.
 */

import { asSessionId, type SessionAgentStateLive, type SessionId } from '@podium/model'
import { reaction } from 'mobx'
import type { SessionAgentChange } from '../live/live-store'
import { hasDomWindow } from '../platform-globals'
import type { UiState } from '../replica/contract'
import { SOUND_OWNER_KEY, SOUNDS_ENABLED_KEY } from '../ui-state'
import { play, prepareAudio, prewarmAudio, type SoundName } from './cuelume'

export { SOUND_OWNER_KEY, SOUNDS_ENABLED_KEY }

const THROTTLE_MS = 2000

export type NotificationCue = 'done' | 'question' | 'approval' | 'error'

/** Higher wins when a throttled burst coalesces. */
const CUE_PRIORITY: Record<NotificationCue, number> = {
  error: 3,
  approval: 2,
  question: 1,
  done: 0,
}

export const CUE_SOUNDS: Record<NotificationCue, SoundName> = {
  done: 'success',
  question: 'chime',
  approval: 'droplet',
  error: 'error',
}

/** What a blocked agent sounds like: something to approve, or something to answer. */
const requestCue = (state: SessionAgentStateLive): NotificationCue =>
  state.needKind === 'permission' || state.needKind === 'plan' ? 'approval' : 'question'

/**
 * The cue of one change, or null. A turn that ended by itself or failed moves `turnFinishedAt`; a
 * turn the human stopped does not, so it stays silent. A request refined while already asked, and
 * an error or a finished turn said again (after the machine lost sight of the agent), are no news.
 */
export function cueOfChange({ previous, current }: SessionAgentChange): NotificationCue | null {
  if (current === null) return null
  // The first report of an agent names a turn that may be long over: nothing to compare it with.
  const finished =
    previous !== null &&
    current.turnFinishedAt !== null &&
    current.turnFinishedAt !== previous.turnFinishedAt
  switch (current.state) {
    case 'error':
      return finished || (previous?.state !== 'error' && previous?.state !== 'unknown')
        ? 'error'
        : null
    case 'blocked': {
      const cue = requestCue(current)
      return previous?.state === 'blocked' && requestCue(previous) === cue ? null : cue
    }
    default:
      return finished ? 'done' : null
  }
}

export interface NotificationSounderDeps {
  /** The agents the feed's last batch moved; reading it holds the feed. */
  changes: () => readonly SessionAgentChange[]
  /** An archived session makes no sound. */
  archived: (sessionId: SessionId) => boolean
  ui: UiState
  /** Session ids currently on screen in this window (both split panes). */
  visibleSessionIds: () => string[]
  /** Injectable for tests; defaults to the real DOM/localStorage/clock. */
  windowFocused?: () => boolean
  playCue?: (cue: NotificationCue) => void
  now?: () => number
  readOwner?: () => string | null
  writeOwner?: (id: string) => void
}

/** What the pool supplies: which agents moved, and which sessions are archived. */
export type AgentChangeSource = Pick<NotificationSounderDeps, 'changes' | 'archived'>

/** One runtime-owned sound service; one reaction, with no per-session cache. */
export function createNotificationSounds(options: NotificationSounderDeps) {
  const deps = {
    windowFocused: () => typeof document === 'undefined' || document.hasFocus(),
    playCue: (cue: NotificationCue) => play(CUE_SOUNDS[cue]),
    now: () => Date.now(),
    readOwner: () => options.ui.get(SOUND_OWNER_KEY),
    writeOwner: (id: string) => options.ui.set(SOUND_OWNER_KEY, id),
    ...options,
  }
  const windowId = Math.random().toString(36).slice(2)
  let lastPlayedAt = -Infinity
  let pending: NotificationCue | null = null
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let stopReaction: (() => void) | undefined
  let stopDom: (() => void) | undefined

  const enabled = () => deps.ui.get(SOUNDS_ENABLED_KEY) !== 'false'
  const suppressed = (sessionId: SessionId) => {
    if (!enabled()) return true
    if (deps.windowFocused() && deps.visibleSessionIds().includes(sessionId)) return true
    const owner = deps.readOwner()
    return owner !== null && owner !== windowId
  }
  function request(cue: NotificationCue): void {
    const now = deps.now()
    if (now - lastPlayedAt >= THROTTLE_MS) {
      lastPlayedAt = now
      deps.playCue(cue)
      return
    }
    if (pending === null || CUE_PRIORITY[cue] > CUE_PRIORITY[pending]) pending = cue
    if (flushTimer === null) {
      flushTimer = setTimeout(
        () => {
          flushTimer = null
          const flushed = pending
          pending = null
          if (flushed && enabled()) {
            lastPlayedAt = deps.now()
            deps.playCue(flushed)
          }
        },
        lastPlayedAt + THROTTLE_MS - now,
      )
    }
  }
  return {
    start(): void {
      if (stopReaction) return
      // No fireImmediately: attaching or restarting never replays a prior edge.
      stopReaction = reaction(
        deps.changes,
        (changes) => {
          for (const change of changes) {
            const cue = cueOfChange(change)
            const sessionId = asSessionId(change.sessionId)
            if (cue !== null && !deps.archived(sessionId) && !suppressed(sessionId)) request(cue)
          }
        },
        { name: 'notification sounds' },
      )
      // React Native has a window but no DOM; the reaction above still works.
      if (!hasDomWindow()) return
      // AudioContext construction can take >150 ms. Prepare it away from input
      // dispatch, but keep resume() directly in the gesture for Safari/WKWebView.
      const prepare = () => {
        if (enabled()) prepareAudio()
      }
      let cancelPrepare: () => void
      if (typeof window.requestIdleCallback === 'function') {
        const idle = window.requestIdleCallback(prepare, { timeout: 2000 })
        cancelPrepare = () => window.cancelIdleCallback(idle)
      } else {
        // A timer inside rAF runs after the first paint, including on WebKit
        // versions without requestIdleCallback.
        let timer: ReturnType<typeof setTimeout> | undefined
        const frame = window.requestAnimationFrame(() => {
          timer = setTimeout(prepare, 0)
        })
        cancelPrepare = () => {
          window.cancelAnimationFrame(frame)
          clearTimeout(timer)
        }
      }
      const prewarm = () => {
        if (enabled()) prewarmAudio()
      }
      const claim = () => deps.writeOwner(windowId)
      window.addEventListener('pointerdown', prewarm, { passive: true })
      window.addEventListener('keydown', prewarm)
      // A touch pointerdown need not carry activation; the resulting click does.
      window.addEventListener('click', prewarm, { passive: true })
      window.addEventListener('focus', claim)
      if (deps.windowFocused()) claim()
      stopDom = () => {
        cancelPrepare()
        window.removeEventListener('pointerdown', prewarm)
        window.removeEventListener('keydown', prewarm)
        window.removeEventListener('click', prewarm)
        window.removeEventListener('focus', claim)
      }
    },
    stop(): void {
      stopReaction?.()
      stopReaction = undefined
      stopDom?.()
      stopDom = undefined
      if (flushTimer !== null) clearTimeout(flushTimer)
      flushTimer = null
      pending = null
      lastPlayedAt = -Infinity
    },
  }
}
