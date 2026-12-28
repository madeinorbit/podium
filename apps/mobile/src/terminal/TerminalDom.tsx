'use dom'

/**
 * THE NATIVE PANE'S TERMINAL PAGE — xterm inside the app's own webview.
 *
 * This is an Expo DOM component: Metro bundles it as a WEB page and the native
 * pane renders it on `@expo/dom-webview` (already autolinked in this binary —
 * the same runtime ArtifactViewer uses for HTML artifacts; NO new native
 * dependency). It runs the real `mountSession` from @podium/terminal-client —
 * the identical xterm mount, server-grid crop and fit policy as the Expo-web
 * pane — over the bridge in ./terminal-dom-bridge, because the webview cannot
 * authenticate its own /client socket (see that module's header). Frames and
 * connection state arrive through the imperative handle; keystrokes, resizes
 * and control claims leave through the async function props.
 */

import type { SessionId } from '@podium/model'
import { MobileTerminalKeyboard, useTerminalSession } from '@podium/terminal-client-react'
// The concrete module, not `expo/dom`: this app's tsconfig resolves module
// suffixes `.web` first, and expo's `dom.web.d.ts` (the web no-op surface)
// does not re-export the prop types.
import type { DOMProps, JSONValue } from 'expo/build/dom/dom.types'
import { useDOMImperativeHandle } from 'expo/dom'
import type { Ref } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { TerminalKeyboardDismiss } from './TerminalKeyboardDismiss'
import { LEGACY_MOBILE_KEYBOARD_THEME, MOBILE_APPEARANCE } from './terminal-appearance'
import { type TerminalControlView, terminalControlView } from './terminal-control'
import {
  createTerminalBridge,
  type TerminalDomActions,
  type TerminalDomBatch,
  type TerminalDomControlEvent,
  type TerminalDomHandle,
} from './terminal-dom-bridge'
import { type TerminalRefusal, terminalStatusLine } from './terminal-status'

interface TerminalDomProps extends TerminalDomActions {
  sessionId: string
  active: boolean
  /** The offline machine's name for a running session, from the native side (POD-7760). */
  offlineMachine?: string | null
  /** The session row says it has no terminal (headless runtime, POD-7988). */
  noTerminal?: boolean
  connected: boolean
  spawnPending: boolean
  /**
   * The session's last-known grid (POD-3239 B1), marshalled across the DOM
   * bridge from the native side's store. Primitives rather than an object
   * because everything crossing this boundary is serialized. The shared hook
   * waits up to 500 ms for this pair before mounting, just as on the web.
   */
  cols?: number
  rows?: number
  /** Control-state publication for the screen header (role/phase/grid/ready);
   *  the native wrapper re-binds `takeControl` onto it. */
  onControlState(view: TerminalDomControlEvent): Promise<void>
  ref?: Ref<TerminalDomHandle>
  dom?: DOMProps
}

/** Terminal canvas backdrop — DEFAULT_THEME.background in terminal-client. The
 *  page ground is the app's `color.bg` so the crop gutters read as app chrome,
 *  and it is painted on <html> too so nothing ever flashes white during load. */
const TERMINAL_BG = '#0e0e12'
const PAGE_BG = '#16171a' // theme.ts color.bg
const STATUS_FG = '#a8adb6' // theme.ts color.textDim

const PAGE_CSS = `
  html, body, #root { margin: 0; padding: 0; height: 100%; background: ${PAGE_BG}; }
  * { box-sizing: border-box; }
`

export default function TerminalDom(props: TerminalDomProps) {
  const [attempt, setAttempt] = useState(0)
  // Recreate the page's mount and bridge together. Disposing the previous
  // mount detaches it. A hard PTY redraw could send Ctrl-L to the program.
  return (
    <TerminalPage
      key={`${props.sessionId}:${props.connected}:${attempt}`}
      {...props}
      retry={() => setAttempt((value) => value + 1)}
    />
  )
}

function TerminalPage({
  retry,
  sessionId,
  active,
  offlineMachine,
  noTerminal = false,
  connected,
  spawnPending,
  cols,
  rows,
  onAttachTerminal,
  onDetachTerminal,
  onOutputConsumed,
  onSendInput,
  onViewportRequest,
  onControlState,
  ref,
}: TerminalDomProps & { retry: () => void }) {
  // Latest native actions through one ref, so the bridge (built once per
  // session) never calls a stale proxy after a props re-marshal.
  const actionsRef = useRef<TerminalDomActions>({
    onAttachTerminal,
    onDetachTerminal,
    onOutputConsumed,
    onSendInput,
    onViewportRequest,
  })
  actionsRef.current = {
    onAttachTerminal,
    onDetachTerminal,
    onOutputConsumed,
    onSendInput,
    onViewportRequest,
  }
  const onControlStateRef = useRef(onControlState)
  onControlStateRef.current = onControlState

  // Only the session identity rebuilds the bridge — it reads the latest
  // actions through actionsRef, which is stable by construction.
  const bridge = useMemo(
    () => createTerminalBridge(sessionId as SessionId, actionsRef),
    [sessionId],
  )

  const [receivedOutput, setReceivedOutput] = useState(false)
  const firstFrameParsed = useRef(false)
  const [outcome, setOutcome] = useState<TerminalRefusal | null>(null)
  const [controlView, setControlView] = useState<TerminalControlView>({
    role: 'spectator',
    cols: undefined,
    rows: undefined,
  })

  // Same lifecycle as the Expo-web pane: hold the mount until the transport is
  // up and the spawn is confirmed (both facts are the NATIVE side's and arrive
  // as props); `active` flips eligibility on the live mount without remounting.
  const { viewportRef, containerRef, toolbarRef, mountedRef, ready, outputSeen } =
    useTerminalSession({
      hub: bridge.hub,
      sessionId: sessionId as SessionId,
      // A headless session never mounts: the server would refuse the attach
      // and the ready backstop would clear the wait over a black grid (POD-7988).
      enabled: connected && !spawnPending && !noTerminal,
      active,
      focusOnMount: false,
      focusWhenReady: true,
      appearance: MOBILE_APPEARANCE,
      // A phone that is merely looking must not resize a desktop-driven PTY —
      // identical presentation and policy to TerminalPane.web.tsx (POD-3239 B3).
      crop: 'scroll',
      // Born at W, like every other surface (B1).
      ...(cols !== undefined && rows !== undefined ? { initialGeometry: { cols, rows } } : {}),
      onState: (state) => {
        setControlView(terminalControlView(state))
        setOutcome(state.outcome ?? null)
      },
    })

  // The receiving half of the bridge: the native wrapper drives these through
  // the DOM ref proxy. Registered against the live bridge so a session change
  // re-points the handle at the new mount's callbacks.
  // Arguments arrive as JSONValue by the bridge's contract; the narrowing
  // casts restore the shapes the NATIVE side (typed by TerminalDomHandle)
  // actually sends.
  useDOMImperativeHandle(
    ref as Ref<never>,
    () => ({
      output(batch: JSONValue) {
        const delivery = batch as unknown as TerminalDomBatch
        bridge.push.batch(delivery, (parsed) => {
          const view = mountedRef.current?.view
          // An empty write is a parser fence; it emits no terminal bytes.
          if (view)
            view.write('', () => {
              if (
                !firstFrameParsed.current &&
                delivery.events.some((event) => event.type === 'frame' && event.data.length > 0)
              ) {
                firstFrameParsed.current = true
                setReceivedOutput(true)
              }
              parsed()
            })
          else parsed()
        })
      },
      takeControl() {
        mountedRef.current?.takeControl()
      },
    }),
    [bridge, mountedRef],
  )

  // The renderer's ready timeout alone cannot confirm a server attachment.
  const attached = ready && controlView.cols !== undefined && controlView.rows !== undefined
  useEffect(() => {
    void onControlStateRef.current({ ...controlView, ready: attached })
  }, [controlView, attached])

  const refusal: TerminalRefusal | null = noTerminal ? 'unsupported' : outcome
  const status = terminalStatusLine({
    refusal,
    offlineMachine,
    connected,
    spawnPending,
    ready: attached,
    outputSeen,
  })

  // A previously active PTY can acknowledge attachment before its picture
  // arrives. Give the user a way back even if no bytes follow that reply.
  const waiting =
    connected &&
    !spawnPending &&
    !offlineMachine &&
    !refusal &&
    (!attached || (outputSeen && !receivedOutput))
  const [stalled, setStalled] = useState(false)
  useEffect(() => {
    if (!waiting) {
      setStalled(false)
      return
    }
    const timer = setTimeout(() => setStalled(true), 5000)
    return () => clearTimeout(timer)
  }, [waiting])

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        minHeight: 0,
        overflow: 'hidden',
        background: PAGE_BG,
      }}
    >
      <style>{PAGE_CSS}</style>
      {status !== null || (waiting && stalled) ? (
        <div style={status === null ? pictureWaitStyle : statusStyle}>
          <span role="status">{status ?? 'Waiting for terminal output…'}</span>
          {waiting && stalled ? (
            <button type="button" onClick={retry} style={retryStyle}>
              Reconnect
            </button>
          ) : null}
        </div>
      ) : null}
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
          background: TERMINAL_BG,
          // The shared fit/crop policy subtracts the viewport's padding.
          padding: '0 12px',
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
          ready={attached}
          theme={LEGACY_MOBILE_KEYBOARD_THEME}
          trailingAction={<TerminalKeyboardDismiss containerRef={containerRef} />}
        />
      ) : null}
    </div>
  )
}

const retryStyle = {
  color: LEGACY_MOBILE_KEYBOARD_THEME.accent,
  background: LEGACY_MOBILE_KEYBOARD_THEME.card,
  border: 0,
  borderRadius: 8,
  minHeight: 44,
  padding: '0 12px',
  fontSize: 15,
  fontWeight: 600,
} as const

const statusStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  fontFamily: MOBILE_APPEARANCE.fontFamily,
  fontWeight: 400,
  color: STATUS_FG,
  fontSize: 15, // theme.ts font.small
  padding: 12,
} as const

// A delayed notice must not resize a controlled PTY just to offer a retry.
const pictureWaitStyle = {
  ...statusStyle,
  position: 'absolute',
  inset: '0 0 auto',
  zIndex: 1,
  background: PAGE_BG,
} as const
