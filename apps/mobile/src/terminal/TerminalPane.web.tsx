import type { ConnectionState } from '@podium/client-core/socket-transport'
import type { IssueId, SessionId, SessionMeta } from '@podium/model'
import { DEFAULT_THEME } from '@podium/terminal-client/appearance'
import { MobileTerminalKeyboard, useTerminalSession } from '@podium/terminal-client-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { useConnected, useHub } from '../client/hooks'
import {
  useSessionContextGeometry,
  useSessionContextNoTerminal,
  useSessionContextOfflineMachine,
  useSessionContextSession,
  useSessionContextSpawnPending as useSpawnPending,
} from '../client/use-session-context'
import { useTerminalReferences } from '../client/use-terminal-references'
import { Icon } from '../components/Icon'
import { Mic } from '../components/icons'
import { PressableScale } from '../components/PressableScale'
import { QuickNote, useQuickNote } from '../components/QuickNote'
import { WorkingMark } from '../components/WorkingMark'
import { copyText } from '../lib/copy-text'
import { color, font, leading, radius, sans, space } from '../theme/theme'
import { LEGACY_MOBILE_KEYBOARD_THEME, MOBILE_APPEARANCE } from './terminal-appearance'
import {
  type TerminalControlState,
  type TerminalControlView,
  terminalControlView,
} from './terminal-control'
import { terminalStatusLine } from './terminal-status'

export interface TerminalPaneProps {
  sessionId: SessionId
  active: boolean
  /**
   * Open the task a `PREFIX-N` token in agent output names (POD-724). Routing
   * belongs to the SCREEN, not to a pane that could be mounted anywhere, so the
   * pane resolves the token against the live projection and hands back an id.
   */
  onOpenIssue?: (issueId: IssueId) => void
  /** Publish who is driving the PTY so the screen header can own the action. */
  onControlState?: (state: TerminalControlState) => void
}

/** How long an attach may take before the pane explains itself. A host under
 *  load answers in a few seconds; past this the person needs a way on. */
const SLOW_ATTACH_MS = 10_000

/** What a session without a running program says in its terminal's place. */
function stoppedLine(
  session: Pick<SessionMeta, 'status' | 'agentKind'> | undefined,
): string | null {
  // A shell has no chat to go to: its task's menu opens it again (ShellScreen).
  const shell = session?.agentKind === 'shell'
  if (session?.status === 'hibernated')
    return shell
      ? 'This shell is asleep. Choose Open shell in its task to resume it.'
      : 'This session is hibernated. Send it a message in the chat to wake it.'
  if (session?.status === 'exited')
    return shell
      ? 'This shell has ended.'
      : 'This session has ended. Its chat is still there to read.'
  return null
}

/** Keyed by attempt: an attach is sent once per mount, so trying again is a
 *  new mount. */
export function TerminalPane(props: TerminalPaneProps) {
  const [attempt, setAttempt] = useState(0)
  return (
    <MountedTerminal
      key={`${props.sessionId}:${attempt}`}
      {...props}
      onRetry={() => setAttempt((count) => count + 1)}
    />
  )
}

function MountedTerminal({
  sessionId,
  active,
  onOpenIssue,
  onControlState,
  onRetry,
}: TerminalPaneProps & { onRetry: () => void }) {
  const hub = useHub()
  const connected = useConnected()
  const references = useTerminalReferences(active)
  // The live grid this pane opens at (POD-3239 B1). useTerminalSession waits
  // briefly for its first reading; later readings never remount the terminal.
  const geometry = useSessionContextGeometry(sessionId)
  // Live reads for callbacks the terminal keeps for the lifetime of the mount:
  // the overlay asks for a stage on every repaint, and a closure that captured
  // one render's projection would underline a stage the board has left behind.
  const referencesRef = useRef(references)
  referencesRef.current = references
  const onOpenIssueRef = useRef(onOpenIssue)
  onOpenIssueRef.current = onOpenIssue
  const onControlStateRef = useRef(onControlState)
  onControlStateRef.current = onControlState

  // The viewport declares only the prefixes and issue tokens it paints.
  // Source-owned identity questions answer cold tokens without a catalog.
  const refLinks = useMemo(
    () => ({
      beginPaint: () => referencesRef.current?.beginPaint(),
      endPaint: () => referencesRef.current?.endPaint(),
      isKnownPrefix: (prefix: string) => referencesRef.current?.isKnownPrefix(prefix) ?? false,
      onActivate: (ref: string) => {
        const issueId = referencesRef.current?.issueId(ref)
        if (issueId) onOpenIssueRef.current?.(issueId)
      },
      resolveStatus: (ref: string) => referencesRef.current?.resolveStatus(ref) ?? null,
    }),
    [],
  )

  // Who is driving the PTY. Spectator until the server says otherwise — the
  // honest default, since the phone attaches without claiming anything. This is
  // per-MOUNT state and the mount is per session (the route carries the id in
  // its path), so there is no reuse that could carry "in control" across to a
  // PTY this phone has never attached to.
  const [controlView, setControlView] = useState<TerminalControlView>({
    role: 'spectator',
    cols: undefined,
    rows: undefined,
  })
  // HOLD THE MOUNT UNTIL THE SPAWN IS CONFIRMED (POD-1613). The create path
  // lands here with an OPTIMISTIC session: the row is painted, so the screen
  // renders, but the server has not created the session and there is no PTY to
  // bind. `hub.attach` gets exactly one shot — it sends its frame at connection
  // construction and re-sends only across a socket reconnect — so attaching now
  // spends it on a frame the server drops, and nothing ever retries. The ready
  // backstop then hides "Attaching terminal…" over a grid that stays empty
  // forever, which is precisely what the operator saw. Leaving the screen
  // disposed the mount (`hub.detach`) and coming back built a fresh connection
  // whose attach finally landed — the "go to work and back and it's there".
  // Flipping this false→true remounts, so the attach that runs is the one with
  // a live PTY behind it. Same gate the desktop spends as `spawnConfirmed`.
  const spawnPending = useSpawnPending(sessionId)
  // NO TERMINAL, NO ATTACH (POD-7988). A headless session has no PTY: the
  // server refuses the attach (`terminalOutcome: unsupported`) and the ready
  // backstop then cleared "Attaching terminal…" over a black grid. The row
  // already says so, so the mount never starts; the server's own refusal covers
  // a row that did not know yet.
  const noTerminal = useSessionContextNoTerminal(sessionId)
  const [outcome, setOutcome] = useState<ConnectionState['outcome']>(null)
  const { viewportRef, containerRef, toolbarRef, mountedRef, ready, outputSeen } =
    useTerminalSession({
      hub,
      sessionId,
      enabled: connected && !spawnPending && !noTerminal,
      // Match the desktop AgentPanel lifecycle exactly: stay mounted while hidden,
      // flip eligibility on the live session, and focus only after reveal/attach.
      // This is what drives the shared reveal -> fit -> WebGL recovery sequence.
      active,
      focusOnMount: false,
      focusWhenReady: true,
      appearance: MOBILE_APPEARANCE,
      // THE BOX SCROLLS (POD-3239 B3), which on this client also means: a phone
      // that is merely looking must not resize a desktop-driven PTY. It keeps
      // xterm on the server's one authoritative grid and exposes the rest by
      // panning; the first actual keypress still takes control, as does the
      // header's explicit take-control action — so READING at this screen's size
      // costs no keystroke into someone's agent (POD-724).
      crop: 'scroll',
      // Born at W (POD-3239 B1). A phone crops rather than reflows, so a buffer
      // constructed at 80x24 and then moved is the same wrong first frame here
      // as on the desktop — with a scroll position that jumps as well.
      ...(geometry ? { initialGeometry: geometry } : {}),
      test: new URLSearchParams(window.location.search).get('e2e') === '1',
      // Ref underlines are configured at mount so the very first replayed frame
      // is already marked — the desktop AgentPanel arms them in the same place.
      onMounted: (mounted) => {
        mounted.view.setRefLinks(refLinks)
      },
      onState: (state) => {
        setControlView(terminalControlView(state))
        setOutcome(state.outcome ?? null)
      },
    })

  // Only a painted prefix/stage answer schedules a new underline paint.
  useEffect(() => {
    const paint = () => mountedRef.current?.view.setRefLinks(refLinks)
    paint()
    return references?.subscribe(paint)
  }, [references, refLinks, mountedRef])

  const takeControl = useCallback(() => {
    // THE EXPLICIT TAKEOVER (POD-724). `takeControl` rather than a bare
    // `connection.requestControl()`: the mount carries this phone's measured
    // viewport on the claim, so the server sizes the PTY and transfers control
    // in one mutation.
    mountedRef.current?.takeControl()
  }, [mountedRef])

  // `ready` also comes from a two-second backstop when nothing answered. Only
  // the server's grid proves an attach; without it the pane used to drop its
  // sentence and show a black screen for good.
  const attached = ready && controlView.cols !== undefined
  useEffect(() => {
    onControlStateRef.current?.({ ...controlView, ready: attached, takeControl })
  }, [controlView, attached, takeControl])

  // An offline machine and four waits, at most one sentence on screen at a time
  // — the decision (and each sentence's reason for existing) lives in
  // ./terminal-status so the native pane's DOM component speaks the identical words.
  const offlineMachine = useSessionContextOfflineMachine(sessionId)
  const refusal = noTerminal ? 'unsupported' : outcome
  // A stopped session still attaches, to a grid nothing writes on any more.
  // The pane showed that black grid without a word, over keys that type nowhere.
  const stopped = stoppedLine(useSessionContextSession(sessionId))
  const status =
    refusal === null && !offlineMachine && stopped !== null
      ? stopped
      : terminalStatusLine({
          refusal,
          offlineMachine,
          connected,
          spawnPending,
          ready: attached,
          outputSeen,
        })
  const waiting = refusal === null && !offlineMachine && stopped === null && !attached
  const attaching = waiting && connected && !spawnPending
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    if (!attaching) return
    const timer = setTimeout(() => setSlow(true), SLOW_ATTACH_MS)
    return () => clearTimeout(timer)
  }, [attaching])

  // The desk's grid is often wider than a phone. The header's icon can refit
  // it, but nothing on the screen said so.
  const [cropped, setCropped] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the grid's size decides the overflow.
  useEffect(() => {
    const box = viewportRef.current
    const grid = containerRef.current
    if (!box || !grid || !attached) {
      setCropped(false)
      return
    }
    const measure = () => setCropped(box.scrollWidth > box.clientWidth + 4)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    observer.observe(grid)
    return () => observer.disconnect()
  }, [attached, controlView.cols, viewportRef, containerRef])

  // A finger cannot select inside xterm's grid, so the key copies its text.
  const { note, show: showNote } = useQuickNote()
  const copyScreen = () => {
    const text = mountedRef.current?.view.screenText().trimEnd()
    if (!text) {
      showNote('Nothing to copy yet.')
      return
    }
    void copyText(text).then((done) =>
      showNote(done ? 'Terminal text copied' : 'Not copied. Try again.'),
    )
  }

  return (
    <View style={{ flex: 1, minHeight: 0, overflow: 'hidden' }} testID="web-terminal">
      <style>{TERMINAL_TOUCH_CSS}</style>
      {attached && cropped && controlView.role === 'spectator' ? (
        <View style={styles.crop} testID="terminal-cropped">
          <Text style={styles.cropText}>
            Sized for another screen. Swipe sideways to see it all.
          </Text>
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Fit the terminal to this phone"
            accessibilityHint="Resizes it on the other screens too"
            onPress={takeControl}
            style={({ pressed }) => [styles.cropAction, pressed && styles.pressed]}
          >
            <Text style={styles.actionText}>Fit here</Text>
          </PressableScale>
        </View>
      ) : null}
      {status !== null ? (
        <View
          pointerEvents="box-none"
          style={attached ? styles.statusLine : styles.statusPage}
          accessibilityLiveRegion="polite"
        >
          {waiting ? <WorkingMark size={24} label={null} /> : null}
          <Text style={styles.statusText}>{status}</Text>
          {slow ? (
            <>
              <Text style={styles.statusDetail}>
                The session's machine has not answered yet. It may be busy or asleep.
              </Text>
              <PressableScale
                accessibilityRole="button"
                accessibilityLabel="Try again"
                onPress={onRetry}
                style={({ pressed }) => [styles.retry, pressed && styles.pressed]}
              >
                <Text style={styles.actionText}>Try again</Text>
              </PressableScale>
            </>
          ) : null}
        </View>
      ) : null}
      {/* `minHeight: 0` (the desktop AgentPanel's `min-h-0`) lets this flex child
          SHRINK to the viewport. The old `minHeight: 260` floor meant a short
          phone screen could not contain the pane and the agent frame ran off the
          bottom of the screen (POD-338). A spectator intentionally keeps the
          SERVER grid, so overflow is scrollable instead of clipping or reflowing
          that wider canvas into shredded line fragments. */}
      <div
        ref={viewportRef}
        data-terminal-crop-viewport
        style={{
          flex: 1,
          minHeight: 0,
          width: '100%',
          overflow: 'auto',
          overscrollBehavior: 'contain',
          WebkitOverflowScrolling: 'touch',
          // One ground: the grid's own once it is there, below its last row
          // too, and the page's while there is nothing to frame.
          backgroundColor: attached ? DEFAULT_THEME.background : undefined,
        }}
      >
        <div
          ref={containerRef}
          style={{
            display: 'inline-block',
            minWidth: '100%',
            minHeight: '100%',
            opacity: attached ? 1 : 0,
          }}
        />
      </div>
      {/* Keys for a terminal that will never attach would type into nothing. */}
      {refusal === null ? (
        <MobileTerminalKeyboard
          mountedRef={mountedRef}
          toolbarRef={toolbarRef}
          ready={attached && stopped === null}
          voiceIcon={<Icon as={Mic} size={18} color={color.textDim} />}
          trailingAction={
            <button
              data-pressable
              type="button"
              className="key-act"
              title="Copy — the terminal's text"
              aria-label="Copy the terminal's text"
              onClick={copyScreen}
            >
              Copy
            </button>
          }
          theme={LEGACY_MOBILE_KEYBOARD_THEME}
        />
      ) : null}
      <QuickNote note={note} lift={KEY_ROWS + space.md} />
    </View>
  )
}

/** The two key rows' height, for what floats above them. */
const KEY_ROWS = 90

/**
 * The shared key rows at thumb size, for this pane only: the keys are 36 high
 * and reach 4 px into each gap, so 44 px targets cost the terminal two rows. The hidden input xterm types into is 16 px,
 * because Safari zooms the page into anything smaller.
 */
const TERMINAL_TOUCH_CSS = `
[data-testid="web-terminal"] .xterm-helper-textarea { font-size: 16px !important; }
[data-testid="web-terminal"] .mobile-terminal-keyboard .key,
[data-testid="web-terminal"] .mobile-terminal-keyboard .key-act,
[data-testid="web-terminal"] .mobile-terminal-keyboard .key-mic,
[data-testid="web-terminal"] .mobile-terminal-keyboard .ask-key {
  position: relative; height: 36px; min-width: 44px; font-size: 13px;
}
[data-testid="web-terminal"] .mobile-terminal-keyboard .key::before,
[data-testid="web-terminal"] .mobile-terminal-keyboard .key-act::before,
[data-testid="web-terminal"] .mobile-terminal-keyboard .key-mic::before {
  content: ''; position: absolute; inset: -4px -2px;
}
[data-testid="web-terminal"] .mobile-terminal-keyboard .key-actions { padding: 4px 8px; }
[data-testid="web-terminal"] .mobile-terminal-keyboard .toolbar { padding-top: 4px; padding-bottom: calc(4px + (1 - var(--kb-open, 0)) * env(safe-area-inset-bottom, 0px)); }
[data-testid="web-terminal"] .mobile-terminal-keyboard .key-act { padding: 0 4px; }
[data-testid="web-terminal"] .mobile-terminal-keyboard .toolbar-frame::before,
[data-testid="web-terminal"] .mobile-terminal-keyboard .toolbar-frame::after { height: 44px; }
[data-testid="web-terminal"] .mobile-terminal-keyboard button:focus-visible {
  outline: 2px solid ${color.accent}; outline-offset: 1px;
}
`

const styles = StyleSheet.create({
  /** Before there is a picture the sentence is the page. */
  statusPage: {
    ...StyleSheet.absoluteFill,
    zIndex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
    paddingHorizontal: space.xl,
  },
  statusLine: { paddingHorizontal: space.lg, paddingVertical: space.sm },
  statusText: {
    ...sans(500),
    color: color.text,
    fontSize: font.small,
    lineHeight: leading(font.small),
    textAlign: 'center',
  },
  statusDetail: {
    ...sans(400),
    color: color.textDim,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
    maxWidth: 300,
    textAlign: 'center',
  },
  retry: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: space.lg,
    marginTop: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.surfaceHigh,
  },
  crop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingLeft: space.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
    backgroundColor: color.bar,
  },
  cropText: {
    ...sans(400),
    flex: 1,
    minWidth: 0,
    color: color.textDim,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
    paddingVertical: space.sm,
  },
  cropAction: { minHeight: 44, justifyContent: 'center', paddingHorizontal: space.lg },
  actionText: { ...sans(600), color: color.accentTint, fontSize: font.small },
  pressed: { opacity: 0.6 },
})
