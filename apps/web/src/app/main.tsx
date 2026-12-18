import { installSideStateGuard } from '@podium/client-graph/side-state-guard'
import { configureDevelopmentChecks, setClockWakeSource } from '@podium/mobx-helpers'
import type { JSX } from 'react'
import { StrictMode, Suspense, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { DesktopWelcome, desktopWelcome } from '@/features/setup/DesktopWelcome'
import { LoginGate } from '@/features/setup/LoginGate'
import { restartPodiumShell } from '@/features/setup/restart-shell'
import { installInterfaceIdentityResponder } from '@/lib/boot-interface'
import { throughRestarts } from '@/lib/chunk-recovery'
import { browserClockWakeSource } from '@/lib/clock-wake-source'
import { lazy } from '@/lib/lazy-surface'
import { startWebLogging } from '@/lib/logging'
import { nativeDesktopBridge } from '@/lib/nativeDesktop'
import { navigateReload } from '@/lib/navigate'
import { startupPodiumHref, startupPodiumRouteHref } from '@/lib/podium-link'
import { restoreReloadRoute } from '@/lib/reload-route'
import { AppShell } from './AppShell'
import { AppStarted } from './AppStarted'
import { BootScreen } from './BootScreen'
import { WebDemoApp } from './demo-mode'
import '@/index.css'
import '@/styles.css'
import { CurrentInterface } from './CurrentInterface'
import { DaemonPairingBanner } from './DaemonPairingBanner'
import { HostedMoveNotice, receiveBrowserMove, type WebMove } from './hosted-move'
import { redirectPhoneToMobileApp } from './mobile-entry-redirect'
import { installVitePreloadErrorRecovery } from './preload-error-recovery'
import { ThemeProvider } from './theme'
import { WireSkewBanner } from './WireSkewBanner'

setClockWakeSource(browserClockWakeSource)

const MotionDemo = lazy(() =>
  throughRestarts(() => import('@/lib/motion/MotionDemo')).then((module) => ({
    default: module.MotionDemo,
  })),
)

// POD-5921: only a desktop window whose server did not answer at cold start shows
// this, and that window runs the BUNDLED app, so the chunk is local — never
// fetched from the server that is gone.
const RemoteServerSearchPage = lazy(() =>
  throughRestarts(() => import('./RemoteServerSearchPage')).then((module) => ({
    default: module.RemoteServerSearchPage,
  })),
)

const IterationModeFrame = import.meta.env.PODIUM_ITERATION_MODE
  ? lazy(() =>
      throughRestarts(() => import('./IterationModeFrame')).then((module) => ({
        default: module.IterationModeFrame,
      })),
    )
  : null

function AuthenticatedPodiumApp({
  initialPodiumHref,
  onMove,
}: {
  onMove: (move: WebMove) => void
  initialPodiumHref: string | null
}): JSX.Element {
  // Login and auth transitions may replace AppShell. Keep the canonical cold
  // address above that boundary until a host activates or expires it, then
  // clear it so a later shell cannot activate the same startup address twice.
  const pendingInitialPodiumHref = useRef(initialPodiumHref)
  return (
    <LoginGate>
      {(auth) => (
        <AppShell
          auth={auth}
          onMove={onMove}
          initialPodiumHref={pendingInitialPodiumHref.current}
          onInitialPodiumHrefConsumed={() => {
            pendingInitialPodiumHref.current = null
          }}
        />
      )}
    </LoginGate>
  )
}

// Deliberately EAGER, unlike the frame above: this is the screen shown when the
// payload could not start, so it must not depend on fetching another chunk from
// the very thing that is broken (POD-2508).
function PayloadUnavailablePage({ reason }: { reason?: string }): JSX.Element {
  const [status, setStatus] = useState<string | null>(null)
  const [repairing, setRepairing] = useState(false)

  const repair = (): void => {
    if (repairing) return
    const nativeRepair = nativeDesktopBridge()?.repairPayload
    if (!nativeRepair) {
      setStatus('This shell cannot restore its payload. Install the latest Podium app.')
      return
    }
    setRepairing(true)
    setStatus(null)
    void nativeRepair()
      .then(() => {
        setStatus('Signed recovery payload restored. Waiting for Podium to restart and catch up.')
      })
      .catch((error: unknown) => {
        setStatus(
          `Payload repair failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        setRepairing(false)
      })
  }

  return (
    <BootScreen
      eyebrow="Payload / unavailable"
      headline="Podium needs its payload repaired"
      prose="The app frame is intact, but the server, daemon, or web payload could not start. Restore the signed seed; the normal fleet updater will then bring this machine to the current target."
      fields={[
        { label: 'Payload home', value: 'App data folder' },
        { label: 'Startup failure', value: reason ?? 'Payload did not answer the shell' },
        { label: 'Recovery', value: status ?? 'Ready to restore signed seed' },
      ]}
      trace={{ from: 'App frame', to: 'Fleet payload' }}
      pending={repairing}
      reassurance="The damaged payload is retained beside the replacement for diagnosis."
      primary={{
        label: repairing ? 'Repairing…' : 'Repair payload',
        onClick: repair,
      }}
      secondary={{
        label: 'Try again',
        onClick: () => navigateReload('boot-notice', 'replica-repair-retry'),
      }}
    />
  )
}

function ServerTransportBlockedPage({ reason }: { reason?: string }): JSX.Element {
  return (
    <BootScreen
      eyebrow="Server / blocked"
      headline="This server needs a secure connection"
      prose="Podium Desktop allows HTTP and WS only for localhost and loopback IP addresses. Change every other server URL to HTTPS or WSS."
      fields={[
        {
          label: 'Connection refusal',
          value: reason ?? 'The configured server uses an insecure transport',
          tone: 'fault',
        },
        { label: 'Blocked server access', value: 'Not granted' },
      ]}
      trace={{ from: 'Desktop app', to: 'Remote server' }}
      detail={reason}
      primary={{
        label: 'Restart Podium',
        onClick: () => void restartPodiumShell(),
      }}
      panelLabel="Connection policy"
    />
  )
}

// FIRST, before anything can throw: the global handlers and the flight recorder
// are what turn a crash during boot into a report on the user's own server
// [spec: 2026-08-11-logging-strategy-design, "Crash capture (end-to-end)"].
installVitePreloadErrorRecovery()
installInterfaceIdentityResponder()
startWebLogging()
configureDevelopmentChecks(import.meta.env.DEV)
// Development warns when a screen reads side state it cannot track (POD-7454).
if (import.meta.env.DEV) installSideStateGuard('warn')
restoreReloadRoute()

const root = document.getElementById('root')
if (!root) throw new Error('Podium web root was not found')
receiveBrowserMove()
const welcome = desktopWelcome()
const params = new URLSearchParams(window.location.search)
const showMotionDemo = params.get('e2e') === '1' && params.get('motion-demo') === '1'
// Demo mode (POD-5277): made-up data, no server. Bypasses every gate that asks
// one — login, setup, replica — and renders the shell over demo rows instead.
const showDemo = !showMotionDemo && params.get('demo') === '1'
const payloadUnavailable =
  (globalThis as { __PODIUM_PAYLOAD_UNAVAILABLE__?: boolean }).__PODIUM_PAYLOAD_UNAVAILABLE__ ===
  true
const payloadStartupError = (globalThis as { __PODIUM_PAYLOAD_ERROR__?: string })
  .__PODIUM_PAYLOAD_ERROR__
const serverTransportBlocked =
  (globalThis as { __PODIUM_SERVER_TRANSPORT_BLOCKED__?: boolean })
    .__PODIUM_SERVER_TRANSPORT_BLOCKED__ === true
const serverTransportError = (globalThis as { __PODIUM_SERVER_TRANSPORT_ERROR__?: string })
  .__PODIUM_SERVER_TRANSPORT_ERROR__
// POD-5921: the desktop shell's remote server did not answer at cold start.
const remoteUnreachable =
  (globalThis as { __PODIUM_REMOTE_UNREACHABLE__?: boolean }).__PODIUM_REMOTE_UNREACHABLE__ === true
const unreachableServerUrl = (globalThis as { __PODIUM_SERVER__?: string }).__PODIUM_SERVER__

// A phone reaching the desktop shell means a cached service worker beat the
// server's redirect to it (POD-359) — send it on before mounting anything.
if (!redirectPhoneToMobileApp()) {
  const initialPodiumHref = startupPodiumHref(window.location)
  if (initialPodiumHref) {
    window.history.replaceState(null, '', startupPodiumRouteHref(window.location))
  }
  createRoot(root).render(
    <StrictMode>
      <WindowContent initialPodiumHref={initialPodiumHref} />
    </StrictMode>,
  )
}

// Unmount the whole old client, including status probes and the kernel, before
// showing the notice. The captured snapshot and eraser are all it needs.
function WindowContent({ initialPodiumHref }: { initialPodiumHref: string | null }) {
  const [move, setMove] = useState<WebMove>()
  if (move) return <HostedMoveNotice move={move} />
  return (
    <>
      <AppStarted />
      <ThemeProvider>
        {welcome ? (
          <DesktopWelcome {...welcome} />
        ) : serverTransportBlocked ? (
          <ServerTransportBlockedPage reason={serverTransportError} />
        ) : remoteUnreachable && unreachableServerUrl ? (
          <Suspense fallback={<div className="app-loading" aria-hidden="true" />}>
            <RemoteServerSearchPage serverUrl={unreachableServerUrl} />
          </Suspense>
        ) : payloadUnavailable ? (
          <PayloadUnavailablePage reason={payloadStartupError} />
        ) : (
          <>
            {/* OUTSIDE every gate (POD-1610). The boot check raises its notice before
            login or setup resolve, and a build that cannot read the server is
            worth saying on any screen — a banner mounted deeper renders only on
            the screens the skew has not already broken. Demo has no server to
            be skewed against, so its shell renders without these probes. */}
            {showDemo ? null : (
              <>
                <WireSkewBanner />
                <DaemonPairingBanner />
              </>
            )}
            {/* OUTSIDE every gate for the same reason, and for one more: the login
            and setup screens are exactly where an iterate tab is most easily
            mistaken for the installed app. Renders nothing in a built bundle. */}
            {IterationModeFrame ? (
              <Suspense fallback={null}>
                <IterationModeFrame />
              </Suspense>
            ) : null}
            {showMotionDemo ? (
              <Suspense fallback={<div className="app-loading" aria-hidden="true" />}>
                <MotionDemo />
              </Suspense>
            ) : showDemo ? (
              <WebDemoApp />
            ) : (
              <CurrentInterface>
                <AuthenticatedPodiumApp onMove={setMove} initialPodiumHref={initialPodiumHref} />
              </CurrentInterface>
            )}
          </>
        )}
      </ThemeProvider>
    </>
  )
}
