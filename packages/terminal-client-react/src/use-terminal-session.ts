import type { ConnectionState, SocketHub } from '@podium/client-core/socket-transport'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { TerminalAppearance } from '@podium/terminal-client/appearance'
import type { MountedSession, MountSessionOptions } from '@podium/terminal-client/session-mount'
import type { RefObject } from 'react'
import { useEffect, useRef, useState } from 'react'
import { nativePromise } from './native-promise'

type TerminalRuntime = typeof import('@podium/terminal-client/session-mount')

let terminalRuntimePromise: Promise<TerminalRuntime> | undefined

// Chunk fetches can fail while a deploy replaces assets or a connection drops.
// Keep the initial shell deferred, but give the live mount two chances to recover.
const TERMINAL_RUNTIME_RETRY_DELAYS_MS = [250, 1_000] as const
const INITIAL_GEOMETRY_WAIT_MS = 500

function loadTerminalRuntime(): Promise<TerminalRuntime> {
  // Metro implements split imports with a standards-compatible thenable, but
  // that object is not a native Promise and has no `.catch()`. Normalize it at
  // the boundary before the shared retry/cache logic uses Promise methods.
  // Vite returns a native Promise here, so this stays a no-op on desktop.
  terminalRuntimePromise ??= nativePromise(import('@podium/terminal-client/session-mount')).catch(
    (cause) => {
      terminalRuntimePromise = undefined
      throw cause
    },
  )
  return terminalRuntimePromise
}

/** Start the renderer chunk without mounting or attaching a PTY. The promise
 * lets an after-paint prefetch own the complete fetch/evaluation window. */
const log = createLogger('terminal-client-react:use-terminal-session')
export function preloadTerminalRuntime(): Promise<void> {
  return loadTerminalRuntime().then(
    () => {},
    (cause) => {
      log.error('Could not load the terminal renderer', { cause })
    },
  )
}

export interface UseTerminalSessionOptions {
  /** The hub this session attaches through. Null/undefined → nothing mounts (a
   *  not-yet-connected SocketHub, e.g. while useSocketHub is still connecting). */
  hub: SocketHub | null | undefined
  sessionId: SessionId
  /**
   * Machine hosting the current PTY. A move replaces server-side terminal
   * membership while keeping the session ID, so it needs a fresh attachment
   * even when the browser never rendered the intermediate transit state.
   */
  machineId?: string | undefined
  /**
   * Mount gate (default true). Flip false for a state with no live PTY to attach
   * to (hibernated/exited) or before the server has confirmed the session
   * (optimistic spawn, #119) — the terminal is torn down/held back, not just
   * hidden. Flipping it back on re-mounts.
   */
  enabled?: boolean
  /**
   * Foreground/visible eligibility (default true). Only an active terminal on a
   * visible page drives the PTY size and may claim control. Toggling this does
   * NOT remount — it flips {@link MountedSession.setActive} on the live
   * instance, so a chat/native (or tab) toggle never tears down the terminal.
   */
  active?: boolean
  /** Focus the terminal the instant it mounts (mountSession's own default is
   *  true — pass false when a "Starting…" overlay should own focus instead). */
  focusOnMount?: boolean
  /**
   * Focus the terminal once it becomes BOTH active and ready (default false).
   * The web panel prefers this over `focusOnMount` so the soft keyboard doesn't
   * pop over the "Starting…" overlay on a fresh mobile spawn.
   */
  focusWhenReady?: boolean
  /** Expose the browser-test hook (`globalThis.__podium`) — see mountSession. */
  test?: boolean
  testSessions?: MountSessionOptions['testSessions']
  /** Opt-in input-event→paint diagnostics. Toggle changes do not remount. */
  echoLatencyEnabled?: boolean
  /**
   * Rendering appearance (font size/family, line height, theme). Applied at
   * mount, and re-applied to the LIVE terminal when the object identity changes
   * — never a remount, so memoize it in the caller. Omit for the defaults.
   */
  appearance?: TerminalAppearance
  /** How this viewer presents a box that is not W; see MountSessionOptions.crop. */
  crop?: 'clip' | 'scroll'
  /**
   * The session's live grid W (POD-3239 B1). Wait up to 500 ms for its first
   * reading before constructing the buffer; then fall back to 80x24. A late
   * first reading can resize that fallback until the attach supplies a grid.
   * Later readings never remount the terminal or replace the attach's grid.
   */
  initialGeometry?: { cols: number; rows: number }
  readyTimeoutMs?: number
  onState?: (state: ConnectionState) => void
  /**
   * Fires synchronously right after this mount's `mountSession()` call resolves
   * — the one hook for app-specific per-mount wiring (file-link providers,
   * draft-flush machinery, …) that needs the live {@link MountedSession}. May
   * return a cleanup, run before dispose. Only the identity captured at mount
   * time is used — set state or refs from it, don't rely on later renders.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: a callback may have no cleanup
  onMounted?: (mounted: MountedSession) => void | (() => void)
}

export interface UseTerminalSessionResult {
  /** The outer viewport that IS the box — render it around containerRef (B3). */
  viewportRef: RefObject<HTMLDivElement | null>
  /** Attach to the terminal's container element. */
  containerRef: RefObject<HTMLDivElement | null>
  /** Attach to the optional mobile key-toolbar element. Render it in the same
   *  commit as (or before) the mount effect runs, or not at all. */
  toolbarRef: RefObject<HTMLDivElement | null>
  /** The live MountedSession, null while unmounted. Stable ref identity. */
  mountedRef: RefObject<MountedSession | null>
  /** True once the session is usable (attach confirmed / first frame / backstop). */
  ready: boolean
  /**
   * Has the PTY produced any output since it was spawned? False means the child
   * is attached but has printed NOTHING yet — a CLI still booting (first-run
   * setup, a self-update) rather than a session sitting at a prompt whose screen
   * we merely lack. A panel uses it to keep a startup affordance up instead of
   * revealing a blank terminal [POD-385]. True until an attach says otherwise.
   */
  outputSeen: boolean
  /** True while the view is pinned to the live tail — drives "Jump to bottom". */
  atBottom: boolean
}

/**
 * The one React binding over @podium/terminal-client's imperative
 * `mountSession`: owns the mount/unmount lifecycle, keeps the terminal mounted
 * across active/hidden toggles (size/focus eligibility flips on the live
 * instance instead of remounting — see {@link MountedSession.setActive}), and
 * surfaces ready/at-bottom state a panel typically needs for its own chrome
 * (a "Starting…" overlay, a "Jump to bottom" pill).
 */
export function useTerminalSession(opts: UseTerminalSessionOptions): UseTerminalSessionResult {
  const {
    hub,
    sessionId,
    machineId,
    enabled = true,
    active = true,
    focusOnMount,
    focusWhenReady = false,
  } = opts
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef<MountedSession | null>(null)
  const geometryArrivedRef = useRef<(() => void) | undefined>(undefined)
  const [ready, setReady] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [outputSeen, setOutputSeen] = useState(true)

  // Latest callbacks via refs so identity churn on every render never tears
  // down and re-attaches the terminal (only hub/sessionId/machineId/enabled do that).
  const onStateRef = useRef(opts.onState)
  onStateRef.current = opts.onState
  const onMountedRef = useRef(opts.onMounted)
  onMountedRef.current = opts.onMounted
  // Mount-time-only options: read via refs inside the effect so they don't
  // need to sit in its dependency array (they're constants for a given mount).
  const testRef = useRef(opts.test)
  testRef.current = opts.test
  const testSessionsRef = useRef(opts.testSessions)
  testSessionsRef.current = opts.testSessions
  const focusOnMountRef = useRef(focusOnMount)
  focusOnMountRef.current = focusOnMount
  const readyTimeoutMsRef = useRef(opts.readyTimeoutMs)
  readyTimeoutMsRef.current = opts.readyTimeoutMs
  // Initial eligibility for the mount call itself; runtime toggles go through
  // the setActive effect below without remounting.
  const activeRef = useRef(active)
  activeRef.current = active
  // Appearance at mount time; runtime changes flow through the setAppearance
  // effect below on the live instance (a font change must not remount the PTY).
  const appearanceRef = useRef(opts.appearance)
  appearanceRef.current = opts.appearance
  const cropRef = useRef(opts.crop)
  cropRef.current = opts.crop
  // The first grid belongs to this mount. The attach owns subsequent geometry.
  const initialGeometryRef = useRef(opts.initialGeometry)
  initialGeometryRef.current = opts.initialGeometry
  const echoLatencyEnabledRef = useRef(opts.echoLatencyEnabled)
  echoLatencyEnabledRef.current = opts.echoLatencyEnabled

  // biome-ignore lint/correctness/useExhaustiveDependencies: a machine move replaces terminal membership even though attach itself is addressed by the unchanged session ID.
  useEffect(() => {
    if (!hub || !enabled) return
    const el = containerRef.current
    if (!el) {
      log.error('Could not mount the terminal: container ref is empty', { sessionId })
      return
    }
    setReady(false)
    setAtBottom(true)
    // Optimistic until the attach reports the session's durable output counter:
    // a mount that never gets that far must not accuse the PTY of silence.
    setOutputSeen(true)
    let cancelled = false
    let mounted: MountedSession | null = null
    let offScroll: (() => void) | undefined
    let cleanupMounted: (() => void) | undefined
    let runtimeRetryTimer: ReturnType<typeof setTimeout> | undefined
    let runtimeRetryCount = 0
    let geometryWaitTimer: ReturnType<typeof setTimeout> | undefined
    let resolveGeometryWait!: () => void
    let awaitingFirstGeometry = false
    const geometryReady = new Promise<void>((resolve) => {
      resolveGeometryWait = resolve
      if (initialGeometryRef.current) resolve()
      else geometryWaitTimer = setTimeout(resolve, INITIAL_GEOMETRY_WAIT_MS)
    })
    const geometryArrived = () => {
      resolveGeometryWait()
      if (geometryWaitTimer !== undefined) clearTimeout(geometryWaitTimer)
      const geometry = initialGeometryRef.current
      if (!geometry || !mounted || !awaitingFirstGeometry) return
      awaitingFirstGeometry = false
      // The topic and attach travel independently. An attach that already
      // supplied a grid wins over a slower topic reply; never rewind it.
      const state = mounted.connection.state()
      if (state.cols !== undefined && state.rows !== undefined) return
      mounted.view.resize(geometry.cols, geometry.rows)
      mounted.view.forceRepaint()
    }
    geometryArrivedRef.current = geometryArrived

    const mount = (): void => {
      // Fetch the renderer and the first live size concurrently. The panel's
      // first render acquires the topic, so the reply cannot precede that render.
      void Promise.all([loadTerminalRuntime(), geometryReady]).then(
        ([{ mountSession }]) => {
          if (cancelled) return
          try {
            awaitingFirstGeometry = initialGeometryRef.current === undefined
            const nextMounted = mountSession(el, {
              hub,
              sessionId,
              active: activeRef.current,
              ...(appearanceRef.current ? { appearance: appearanceRef.current } : {}),
              ...(cropRef.current ? { crop: cropRef.current } : {}),
              ...(initialGeometryRef.current
                ? { initialGeometry: initialGeometryRef.current }
                : {}),
              ...(viewportRef.current ? { viewportEl: viewportRef.current } : {}),
              ...(toolbarRef.current ? { toolbarEl: toolbarRef.current } : {}),
              ...(testRef.current
                ? { test: true, testSessions: () => testSessionsRef.current?.() ?? [] }
                : {}),
              ...(echoLatencyEnabledRef.current ? { echoLatencyEnabled: true } : {}),
              ...(focusOnMountRef.current !== undefined
                ? { focusOnMount: focusOnMountRef.current }
                : {}),
              ...(readyTimeoutMsRef.current !== undefined
                ? { readyTimeoutMs: readyTimeoutMsRef.current }
                : {}),
              onReady: () => setReady(true),
              onState: (state) => {
                setOutputSeen(state.outputSeen)
                onStateRef.current?.(state)
              },
            })
            mounted = nextMounted
            mountedRef.current = nextMounted
            offScroll = nextMounted.view.onScroll(() => setAtBottom(nextMounted.view.atBottom()))
            const cleanup = onMountedRef.current?.(nextMounted)
            cleanupMounted = typeof cleanup === 'function' ? cleanup : undefined
          } catch (cause) {
            log.error('Could not mount the terminal renderer', { cause })
          }
        },
        (cause) => {
          if (cancelled) return
          const retryDelay = TERMINAL_RUNTIME_RETRY_DELAYS_MS[runtimeRetryCount]
          if (retryDelay === undefined) {
            log.error('Could not load the terminal renderer after 3 attempts', { cause })
            return
          }
          runtimeRetryCount += 1
          runtimeRetryTimer = setTimeout(mount, retryDelay)
        },
      )
    }

    mount()
    return () => {
      cancelled = true
      if (geometryWaitTimer !== undefined) clearTimeout(geometryWaitTimer)
      resolveGeometryWait()
      if (geometryArrivedRef.current === geometryArrived) geometryArrivedRef.current = undefined
      if (runtimeRetryTimer !== undefined) clearTimeout(runtimeRetryTimer)
      cleanupMounted?.()
      offScroll?.()
      mounted?.dispose()
      mountedRef.current = null
    }
  }, [hub, sessionId, machineId, enabled])

  useEffect(() => {
    if (opts.initialGeometry) geometryArrivedRef.current?.()
  }, [opts.initialGeometry])

  // Eligibility flips on the live instance — never a remount (warm toggles).
  useEffect(() => {
    mountedRef.current?.setActive(active && enabled)
  }, [active, enabled])

  const { echoLatencyEnabled = false } = opts
  useEffect(() => {
    // Optional CALL, not just an optional ref: a MountedSession that predates
    // the echo probe (or any test double) has no such method, and `?.` on the ref
    // alone still throws. session-mount.ts guards it the same way at :468/:564.
    mountedRef.current?.setEchoLatencyEnabled?.(echoLatencyEnabled)
  }, [echoLatencyEnabled])

  // Appearance changes apply to the live instance — never a remount. The mount
  // effect already passed the current value, so the redundant first run is a
  // cheap idempotent re-apply (option writes + a no-op fit).
  const { appearance } = opts
  useEffect(() => {
    if (appearance) mountedRef.current?.setAppearance(appearance)
  }, [appearance])

  // Deferred focus: once ready and this is the active surface, hand it the
  // keyboard. Opt-in — see focusWhenReady.
  useEffect(() => {
    if (focusWhenReady && active && enabled && ready) mountedRef.current?.view.focus()
  }, [focusWhenReady, active, enabled, ready])

  return { viewportRef, containerRef, toolbarRef, mountedRef, ready, outputSeen, atBottom }
}
