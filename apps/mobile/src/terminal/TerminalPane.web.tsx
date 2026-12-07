import type { ConnectionState } from '@podium/client-core/socket-transport'
import type { IssueId, SessionId } from '@podium/model'
import { MobileTerminalKeyboard, useTerminalSession } from '@podium/terminal-client-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Text, View } from 'react-native'
import { useConnected, useHub } from '../client/hooks'
import {
  useSessionContextGeometry,
  useSessionContextNoTerminal,
  useSessionContextOfflineMachine,
  useSessionContextSpawnPending as useSpawnPending,
} from '../client/use-session-context'
import { useTerminalReferences } from '../client/use-terminal-references'
import { Icon } from '../components/Icon'
import { Mic } from '../components/icons'
import { color, font, mono } from '../theme/theme'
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

export function TerminalPane({
  sessionId,
  active,
  onOpenIssue,
  onControlState,
}: TerminalPaneProps) {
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
        setOutcome(state.outcome)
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

  useEffect(() => {
    onControlStateRef.current?.({ ...controlView, ready, takeControl })
  }, [controlView, ready, takeControl])

  // An offline machine and four waits, at most one sentence on screen at a time
  // — the decision (and each sentence's reason for existing) lives in
  // ./terminal-status so the native pane's DOM component speaks the identical words.
  const offlineMachine = useSessionContextOfflineMachine(sessionId)
  const refusal = noTerminal ? 'unsupported' : outcome
  const status = terminalStatusLine({
    refusal,
    offlineMachine,
    connected,
    spawnPending,
    ready,
    outputSeen,
  })

  return (
    <View style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
      {status !== null ? <Text style={statusStyle}>{status}</Text> : null}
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
        }}
      >
        <div
          ref={containerRef}
          style={{ display: 'inline-block', minWidth: '100%', minHeight: '100%' }}
        />
      </div>
      {/* Keys for a terminal that will never attach would type into nothing. */}
      {refusal === null ? (
        <MobileTerminalKeyboard
          mountedRef={mountedRef}
          toolbarRef={toolbarRef}
          ready={ready}
          voiceIcon={<Icon as={Mic} size={16} color={color.textDim} />}
          theme={LEGACY_MOBILE_KEYBOARD_THEME}
        />
      ) : null}
    </View>
  )
}

const statusStyle = {
  ...mono(400),
  color: color.textDim,
  fontSize: font.small,
  padding: 12,
} as const
