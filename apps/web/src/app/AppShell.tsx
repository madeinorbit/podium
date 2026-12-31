import { cookieCredentials, watchAccountSwitch } from '@podium/client-core/accounts'
import {
  createLiveResolve,
  createSocketLogin,
  observeLiveConnection,
} from '@podium/client-core/live-connection'
import type { ClientPrincipal } from '@podium/client-core/principal'
import { useMoveText, useSocketHub } from '@podium/client-core/react'
import { useServerCapabilities } from '@podium/client-core/react/server-capabilities'
import { parseReplicaNamespaceKey, replicaNamespaceKey } from '@podium/client-core/replica'
import { observer } from '@podium/client-graph/react'
import type { JSX } from 'react'
import { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { toast } from 'sonner'
import { lazyScreen } from '@/components/LazyScreen'
import { PodiumLinkHost } from '@/components/PodiumLinkHost'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { WaitingForServer } from '@/components/WaitingForServer'
import { chordLabel } from '@/features/chat/use-composer-chord'
import { DockIssueProvider } from '@/features/issues/dock-issue'
import { CloudPlaces } from '@/features/machines/cloud-place'
import { AdminViewerContext, useAdminSections } from '@/features/settings/admin-viewer'
import {
  hasActivationState,
  hasStaleActivation,
  isActivationEligible,
  shouldStartBrowserAtProjectIntake,
  shouldStartRemoteClientAtHandoff,
} from '@/features/setup/activation-route'
import { NewTaskOverlay } from '@/features/setup/NewTaskOverlay'
import { restartPodiumShell } from '@/features/setup/restart-shell'
import { SetupGate, SetupRecoveryOnConnect } from '@/features/setup/SetupGate'
import { useActivationRoute } from '@/features/setup/use-activation-route'
import { useConfirmedVpsActivation } from '@/features/setup/use-vps-activation'
import {
  checkRefusedReconnect,
  checkServedAssets,
  recoverFromWireSkew,
} from '@/features/setup/version-guard'
import { vpsIntroState } from '@/features/setup/vps-activation'
import { SetupAgentsDialogHost } from '@/features/setup-agents/SetupAgentsDialogHost'
import { loadAgentPanel } from '@/features/terminal/AgentPanelBoundary'
import { DockShellLifecycle } from '@/features/terminal/dock-shell-lifecycle'
import { TipHost } from '@/features/tips/TipHost'
import { UpdatesProvider } from '@/features/updates/updates-context'
import { useNewTaskOverlayOpen } from '@/features/worklist/new-task-overlay'
import { SidebarUnified } from '@/features/worklist/SidebarUnified'
import {
  COLUMN_FOLD_EASE,
  COLUMN_FOLD_MS,
  ResizableAside,
  ResizableColumn,
} from '@/features/worklist/sidebar-common'
import { expireSignedInRuntime, useAccount } from '@/lib/account-context'
import { webAccounts } from '@/lib/accounts'
import { throughRestarts } from '@/lib/chunk-recovery'
import { ConfirmProvider } from '@/lib/hooks/use-confirm'
import { useSettingsShortcut } from '@/lib/hooks/use-settings-shortcut'
import { lazy, lazySurfaces } from '@/lib/lazy-surface'
import { nativeDesktopBridge } from '@/lib/nativeDesktop'
import { prefetchAfterFirstPaint } from '@/lib/prefetch-after-first-paint'
import { QuoteLayer } from '@/lib/quote/QuoteLayer'
import type { SyncProgressStore } from '@/lib/sync-progress'
import { useFeature } from '@/lib/use-feature'
import { useFileDropGuard } from '@/lib/use-file-drop-guard'
import { type AuthBootstrap, useKernelReplica } from '@/lib/use-kernel-replica'
import { usePersistedUiState, usePersistedUiValue } from '@/lib/use-persisted-ui-state'
import { useReducedMotion } from '@/lib/use-reduced-motion'
import { AppErrorPage } from './AppErrorPage'
import { AppSheet } from './AppSheet'
import { BrowserOpenOverlay } from './BrowserOpenOverlay'
import { ClientRegistrationNotice } from './ClientRegistrationNotice'
import { CommandPaletteBoundary } from './CommandPaletteBoundary'
import { DesktopMenuHost } from './DesktopMenuHost'
import { DensityProvider } from './density'
import { ErrorBoundary } from './ErrorBoundary'
import { FLIGHT_DECK_SIZING, readFlightDeckWidth } from './flight-deck-display'
import { SavedMoveText, type WebMove } from './hosted-move'
import { LoadingScreen } from './LoadingScreen'
import { OperatorFocusProvider } from './operator-focus'
import { ReplicaFailureShell } from './ReplicaFailureShell'
import { RightDock } from './RightDock'
import { RightRail } from './RightRail'
import { MainViewOutlet } from './routes'
import { StartupWorkspaceGate } from './StartupWorkspaceGate'
import { StatusStrip } from './StatusStrip'
import { SyncLoader } from './SyncLoader'
import { useShellActions, useShellChrome } from './shell-data'
import {
  CLOSE_RIGHT_PANEL,
  FLIGHT_DECK_COLUMN_MODE_KEY,
  isOverlayView,
  nextBaseView,
  OPEN_RIGHT_PANEL_EVENT,
  RIGHT_PANEL_KEY,
  type RightPanelTab,
  readFlightDeckCollapsed,
  readRightPanel,
  rightPanelAllowed,
} from './shell-state'
import { startSignInEndedWatch } from './sign-in-ended'
import { describeWireSkew, reportSkew } from './skew-notice'
import { type MainView, StoreProvider, useLive } from './store'
import { useStartupWorklistPool } from './store-worklist-pool'
import { ToolbarSlotProvider } from './ToolbarSlot'
import { TopBar } from './TopBar'
import { TimeZoneReporter } from './time-zone-reporter'
import { makeTrpc, serverConfig } from './trpc'
import { UpdateEffectsObserver } from './UpdateEffectsObserver'
import { useResponsiveSidebars } from './use-responsive-sidebars'

/**
 * EVERY LAZY SURFACE GOES THROUGH `throughRestarts` (POD-2762).
 *
 * The incident was Settings, and nothing about it was about Settings: any chunk
 * fetched after first paint can be asked for during the seconds a server is
 * handing over, and every one of them took the interface down when it was. So
 * the wrapper goes on all of them rather than on the one that happened to be
 * clicked, and it is deliberately shaped to leave these declarations reading
 * the way they always did.
 */
// The app lands on the work list. Loading Workspace here used to pull the chat,
// terminal and editor stack into first paint before a workspace was selected.
const Workspace = lazyScreen(
  () => import('./Workspace'),
  (module) => module.Workspace,
)
const SettingsView = lazyScreen(
  () => import('@/features/settings/SettingsView'),
  (module) => module.SettingsView,
  (content, { onClose }) => (
    <AppSheet
      label="Settings"
      title="Settings"
      className="app-sheet-settings app-sheet-fit"
      onClose={onClose}
    >
      {content}
    </AppSheet>
  ),
)
const UsageView = lazyScreen(
  () => import('@/features/usage/UsageView'),
  (module) => module.UsageView,
  (content, { onClose }) => (
    <AppSheet
      label="Usage & analytics"
      title="Usage & analytics"
      className="app-sheet-fit"
      onClose={onClose}
    >
      {content}
    </AppSheet>
  ),
)
// FlightDeck already unmounts when folded. Deferring its module in exactly that
// state changes no subscriptions or retained component state.
const FlightDeck = lazyScreen(
  () => import('./FlightDeck'),
  (module) => module.FlightDeck,
)
const FoldedFlightDeckBar = lazyScreen(
  () => import('./FoldedFlightDeckBar'),
  (module) => module.FoldedFlightDeckBar,
)
const OnboardingWizard = lazy(() =>
  throughRestarts(() => import('@/features/setup/OnboardingWizard')).then((module) => ({
    default: module.OnboardingWizard,
  })),
)
const ApprovalDialog = lazy(() =>
  throughRestarts(() => import('./ApprovalDialog')).then((module) => ({
    default: module.ApprovalDialog,
  })),
)
const AutoContinueDialog = lazy(() =>
  throughRestarts(() => import('./AutoContinueDialog')).then((module) => ({
    default: module.AutoContinueDialog,
  })),
)
/**
 * THE HOVER PREVIEW IS A GESTURE SURFACE, and it was the eager graph's single
 * largest leaf that no first paint can reach (POD-2730).
 *
 * `RefMiniviewHost` renders `null` until a ref is hovered — its own call site
 * below says so — and `RefPrefixSync` renders `null` always. Neither can put a
 * pixel on the first frame. Between them they were dragging 134,542 bytes of
 * eager source in, and only 34,904 of that is this app's code: the card mounts
 * a `<Select>`, and `@base-ui/react`'s select is 27 modules and ~90 KB that
 * nothing else on the first paint uses.
 *
 * Deferred the way every other gesture surface here is; no build check guards
 * this any more (the size budget was removed in POD-6423), so keep the import
 * lazy by hand. The first hover pays one chunk
 * fetch; `prefetchAfterFirstPaint` below spends the idle time after the shell
 * mounts so that in practice it has already arrived.
 */
const RefMiniviewHost = lazy(() =>
  throughRestarts(() => import('@/components/RefMiniview')).then((module) => ({
    default: module.RefMiniviewHost,
  })),
)
const RefPrefixSync = lazy(() =>
  throughRestarts(() => import('@/components/RefMiniview')).then((module) => ({
    default: module.RefPrefixSync,
  })),
)
function RouteFallback(): JSX.Element {
  return <WaitingForServer className="flex min-h-0 min-w-0 flex-1" />
}

function SheetFallback({
  label,
  title,
  onClose,
  className,
}: {
  label: string
  title: string
  onClose: () => void
  className?: string
}): JSX.Element {
  return (
    <AppSheet label={label} title={title} onClose={onClose} className={className}>
      {/* The sheet chrome is already up, so this is the one place the operator
          is looking when a restart eats the chunk behind it (POD-2762). */}
      <WaitingForServer className="flex min-h-0 flex-1" />
    </AppSheet>
  )
}

/** Observe socket build skew; HTTP bootstrap has no hub attachment cycle. */
function KernelWireSkewObserver({ httpOrigin }: { httpOrigin: string }): null {
  const hub = useSocketHub()
  useEffect(
    () =>
      observeLiveConnection(hub, {
        onWireSkew: (skew) => {
          reportSkew(describeWireSkew(skew))
          void recoverFromWireSkew(httpOrigin, skew)
        },
        onReconnect: () => {
          void checkServedAssets(httpOrigin)
        },
        onReconnectRefused: (dial) => {
          void checkRefusedReconnect(httpOrigin, dial)
        },
      }),
    [hub, httpOrigin],
  )
  return null
}

/** Ends the runtime when the server says this device's sign-in is gone (POD-6910). */
function SignInEndedObserver({
  onMove,
  httpOrigin,
  principal,
}: {
  httpOrigin: string
  principal: ClientPrincipal
  onMove: (move: WebMove) => void
}): null {
  const account = useAccount()
  const capture = useMoveText()
  const hub = useSocketHub()
  const { userId, syncBoundaryId } = principal
  useEffect(
    () =>
      startSignInEndedWatch(hub, {
        httpOrigin,
        onMoved:
          account && syncBoundaryId && httpOrigin === window.location.origin
            ? (notice) =>
                onMove({
                  notice,
                  text: capture(notice.workspaceId),
                  erase: () =>
                    webAccounts(httpOrigin).removePrincipal(
                      replicaNamespaceKey({ memberId: userId, syncBoundaryId }),
                    ),
                })
            : undefined,
        principal: syncBoundaryId === undefined ? { userId } : { userId, syncBoundaryId },
      }),
    [hub, httpOrigin, userId, syncBoundaryId, account, capture, onMove],
  )
  return null
}

/**
 * FOLLOW THE SERVER WHEN ITS ADDRESS CHANGES (POD-5921). A lost link asks
 * Connect where the server went and moves only to an address that proves it
 * holds the installation key; a transfer frame moves at once.
 */
function ServerFollowObserver(): null {
  const { serverTransfer } = useServerCapabilities()
  const hub = useSocketHub()
  useEffect(() => {
    if (!serverTransfer) return
    let stop: (() => void) | undefined
    let cancelled = false
    void import('./server-follow')
      .then(({ startWebFollowing }) => {
        if (cancelled) return
        stop = startWebFollowing(hub, {
          bridge: nativeDesktopBridge(),
          location: window.location,
          notify: (message) => toast(message),
        })
      })
      .catch(() => {
        // No follower this session: the client keeps retrying its server, as before.
      })
    return () => {
      cancelled = true
      stop?.()
    }
  }, [hub, serverTransfer])
  return null
}

function ReplicaReadyPodiumLinkHost({
  syncProgress,
  initialHref,
  onInitialHrefConsumed,
}: {
  syncProgress: SyncProgressStore
  initialHref: string | null
  onInitialHrefConsumed: () => void
}): JSX.Element {
  const sync = useSyncExternalStore(syncProgress.subscribe, syncProgress.getSnapshot)
  return (
    <PodiumLinkHost
      initialHref={initialHref}
      onInitialHrefConsumed={onInitialHrefConsumed}
      replicaReady={!sync.firstSync || sync.hasInstalled || sync.phase === 'ready'}
    />
  )
}

export function AppShell({
  auth,
  onMove,
  initialPodiumHref = null,
  onInitialPodiumHrefConsumed,
}: {
  auth: AuthBootstrap
  onMove: (move: WebMove) => void
  initialPodiumHref?: string | null
  onInitialPodiumHrefConsumed: () => void
}): JSX.Element {
  // Whole-window, and mounted at the top so it also covers the boot and error
  // screens — a drag released over a loading app would navigate it away too.
  useFileDropGuard()
  const [config] = useState(() => serverConfig(window.location))
  const [makeSocket] = useState(() =>
    createSocketLogin({
      credentials: cookieCredentials,
      httpOrigin: config.httpOrigin,
      bearer: () => null,
    }),
  )
  // Every `/client` dial asks the live directory first (POD-9105), with the cookie.
  const [resolveLive] = useState(() =>
    createLiveResolve({
      credentials: cookieCredentials,
      httpOrigin: config.httpOrigin,
      bearer: () => null,
    }),
  )
  const [appError, setAppError] = useState<string | null>(null)
  // Keep the current value above AppShell's own error/provider branches. The
  // parent owns the same handoff above LoginGate for a whole-shell replacement.
  const pendingInitialPodiumHref = useRef(initialPodiumHref)
  // One tRPC client for the gate, memoized on the origin so the gate's effect
  // does not re-run (and re-open IndexedDB) on every render.
  // The client is made for the member the gate resolves, so the assembly's
  // outbox drains fenced to that member (POD-6292).
  const [gateTrpc] = useState(
    () =>
      ({ principal, member }: { principal: string; member: string }) =>
        makeTrpc(config.httpOrigin, {
          member,
          onMemberRefused: () => expireSignedInRuntime(principal),
        }),
  )
  const kernel = useKernelReplica({
    trpcFor: gateTrpc,
    auth,
    httpOrigin: config.httpOrigin,
  })
  // Registration precedes replica opening, but uses the same verified member
  // fence as that replica's requests. The factory itself is not a tRPC client.
  const registrationPrincipal = auth.kind === 'principal' ? auth.principal : undefined
  const registrationTrpc = useMemo(() => {
    if (registrationPrincipal === undefined) return undefined
    const identity = parseReplicaNamespaceKey(registrationPrincipal)
    return identity
      ? gateTrpc({ principal: registrationPrincipal, member: identity.memberId })
      : undefined
  }, [gateTrpc, registrationPrincipal])

  // ANOTHER TAB SWITCHED THE ACCOUNT (POD-6292, MU-12). This tab's runtime ends
  // the moment the saved account no longer names its member, exactly as an
  // expired session ends it, so the next person never sees this one's world.
  const boundPrincipal = kernel.status === 'kernel' ? kernel.principal : null
  const boundMember = boundPrincipal?.userId
  const boundBoundary = boundPrincipal?.syncBoundaryId
  useEffect(() => {
    if (boundMember === undefined || boundBoundary === undefined) return
    return watchAccountSwitch({
      source: window,
      profilesKey: webAccounts(config.httpOrigin).profilesKey,
      identity: { syncBoundaryId: boundBoundary, memberId: boundMember },
      onSwitched: () =>
        expireSignedInRuntime(
          replicaNamespaceKey({ syncBoundaryId: boundBoundary, memberId: boundMember }),
        ),
    })
  }, [boundMember, boundBoundary, config.httpOrigin])

  // Queued offline writes the boot migration could not simply carry across
  // (POD-1232). Shown once, as a toast rather than a console line, because the
  // work is the user's and the two outcomes it reports — parked for review, or
  // kept on disk unsent — are things only they can act on.
  const migrationNotice = kernel.status === 'kernel' ? kernel.notice : undefined
  useEffect(() => {
    if (migrationNotice !== undefined) toast(migrationNotice)
  }, [migrationNotice])

  // The store must not mount until its private replica is open. The engine reads
  // rows synchronously at construction, so there is no usable fallback assembly.
  let shell: JSX.Element
  if (kernel.status === 'resolving') {
    shell = (
      <TooltipProvider>
        <LoadingScreen />
      </TooltipProvider>
    )
  } else if (kernel.status === 'failed') {
    // Not one screen: the gate's failure is a category, and a browser with no
    // session gets the sign-in screen rather than an error about a replica it was
    // never going to be allowed to open (POD-1304).
    shell = (
      <TooltipProvider>
        <ReplicaFailureShell
          cause={kernel.cause}
          detail={kernel.failure}
          httpOrigin={config.httpOrigin}
        />
      </TooltipProvider>
    )
  } else {
    shell = (
      <TooltipProvider>
        {/* The update surface wraps the whole shell (POD-2102): its panel renders
          here in the corner, and its indicator renders far below in the status
          strip. One provider so the two are the same state, never two pictures
          of one update. */}
        <UpdatesProvider httpOrigin={config.httpOrigin}>
          {appError ? (
            <AppErrorPage
              title={'Podium lost its\nline to the server.'}
              eyebrow="Connection / dropped"
              message="Your board is open on the host and your agents are still running there; this window just cannot reach it. The exact fault is below."
              detail={appError}
              trace={{ from: 'this browser', to: 'server' }}
              fields={[{ label: 'Server', value: config.httpOrigin }]}
              retryLabel="Reconnect"
              onRetry={() => setAppError(null)}
            />
          ) : (
            <ErrorBoundary resetKey={config.wsClientUrl} onRetry={() => setAppError(null)}>
              <StoreProvider
                // The principal the boot gate resolved from the authenticated
                // transport — the runtime, its socket, its replica and its outbox
                // are all bound to it, and a change to it rebuilds all three
                // (POD-404). Never read from the URL or a raw storage key.
                principal={kernel.principal}
                config={config}
                onFatalError={setAppError}
                createReplicaFn={kernel.assembly.createReplicaFn}
                feed={kernel.assembly.feed}
                feedShare={kernel.assembly.feedShare}
                createOutboxFn={kernel.assembly.createOutboxFn}
                makeSocket={makeSocket}
                resolveLive={resolveLive}
              >
                <KernelWireSkewObserver httpOrigin={config.httpOrigin} />
                <ServerFollowObserver />
                <SignInEndedObserver
                  onMove={onMove}
                  httpOrigin={config.httpOrigin}
                  principal={kernel.principal}
                />
                {auth.kind === 'principal' && <SavedMoveText principal={kernel.principal} />}
                <UpdateEffectsObserver />
                <ReplicaReadyPodiumLinkHost
                  syncProgress={kernel.assembly.progress}
                  initialHref={pendingInitialPodiumHref.current}
                  onInitialHrefConsumed={() => {
                    pendingInitialPodiumHref.current = null
                    onInitialPodiumHrefConsumed()
                  }}
                />
                <DensityProvider>
                  <SetupRecoveryReporter />
                  <TimeZoneReporter />
                  <BrowserOpenOverlay />
                  <ConfirmProvider>
                    {/* Above both TopBar and the view outlet: the command bar's centre
                  is a portal target the active mode fills (POD-365). */}
                    <ToolbarSlotProvider>
                      <CloudPlaces>
                        <AppBody syncProgress={kernel.assembly.progress} />
                      </CloudPlaces>
                    </ToolbarSlotProvider>
                  </ConfirmProvider>
                </DensityProvider>
              </StoreProvider>
            </ErrorBoundary>
          )}
        </UpdatesProvider>
        {/* Clear of the command bar, not through it: 24px put a two-line toast
          straight across the bar's controls, which is where the operator is
          working. --topbar-h plus the bar's own 10px rhythm gap (POD-1159).
          The safe-area term stays — it is what makes the toast tappable in
          standalone PWA mode on a notched phone. */}
        <QuoteLayer chord={chordLabel()} />
        <Toaster
          position="top-center"
          offset={{ top: 'calc(env(safe-area-inset-top, 0px) + var(--topbar-h) + 10px)' }}
          mobileOffset={{ top: 'calc(env(safe-area-inset-top, 0px) + var(--topbar-h) + 8px)' }}
        />
      </TooltipProvider>
    )
  }

  // Setup/version and the private replica both depend on auth, but not on each
  // other. Mount the setup gate beside the replica effect and keep the shell
  // itself behind the setup decision. An unreachable auth bootstrap is also
  // recovered inside the replica effect, so that check stays parallel too.
  return (
    <SetupGate>
      {registrationTrpc && <ClientRegistrationNotice auth={auth} trpc={registrationTrpc} />}
      {shell}
    </SetupGate>
  )
}

/** The degraded setup gate re-asks when this runtime's connection comes back (POD-5798). */
function SetupRecoveryReporter(): JSX.Element {
  return <SetupRecoveryOnConnect live={useLive()} />
}

/** Module-scope so the setter keeps a stable identity across renders — an inline
 *  arrow would hand `RightRail` a new callback every render (POD-540). */
const writeRightPanel = (panel: RightPanelTab | null): string => panel ?? ''

function AppBodyView({ syncProgress }: { syncProgress: SyncProgressStore }): JSX.Element {
  const startup = useStartupWorklistPool()
  const { setSelectedIssueId, setPaletteOpen, setView, uiState, trpc } = useShellActions()
  const {
    paletteOpen,
    view,
    repoCount,
    worktreeCount,
    selectedIssueId,
    missionRoot: flightDeckMission,
    settled: chromeSettled,
  } = useShellChrome()
  const sync = useSyncExternalStore(syncProgress.subscribe, syncProgress.getSnapshot)
  // Repositories and worktrees are records (POD-6644): they are here once the
  // replica holds a synced copy, saved or fresh (`hasInstalled` is set for both a
  // warm open and a cold install), AND the shell view has settled. Before that the
  // chrome's counts are placeholder zeros, not answers; reading them as "no repos,
  // no sessions" sent a populated instance into first-run setup.
  const reposLoaded = sync.hasInstalled && chromeSettled
  // Settings and Usage are utilities layered OVER a mode, not modes themselves
  // (POD-365). The shell keeps rendering the mode underneath, and closing the
  // sheet returns you to the one you actually came from rather than always
  // dumping you in the workspace.
  const overlay = isOverlayView(view)
  const [baseView, setBaseView] = useState<MainView>(() => (overlay ? 'workspace' : view))
  useEffect(() => {
    setBaseView((current) => nextBaseView(current, view))
  }, [view])
  const closeOverlay = (): void => setView(baseView)
  const newTaskOpen = useNewTaskOverlayOpen()
  const workspaceActive = baseView === 'workspace'
  const flightDeckMissionId = flightDeckMission?.id ?? 'empty'
  // The deck exists only for a selected task with a mission. A loading chrome
  // reads as "no mission", so the last settled answer holds through it rather
  // than folding the column away mid-switch.
  const [heldFlightDeck, setHeldFlightDeck] = useState(false)
  const flightDeckShown = chromeSettled ? flightDeckMission !== undefined : heldFlightDeck
  if (flightDeckShown !== heldFlightDeck) setHeldFlightDeck(flightDeckShown)
  const {
    state: activationState,
    setupInProgress,
    navigate: navigateActivation,
    reconcile: reconcileActivation,
    clear: clearActivation,
  } = useActivationRoute()
  const vpsActivation = useConfirmedVpsActivation(trpc)
  const hasActivationCheckpoint = hasActivationState(window.location.search)
  // WHO SETS THIS SERVER UP is the server's answer (POD-6882), not a reading of
  // this member's own repo list: a member who joined an existing workspace sees
  // nothing of anyone else's, and that emptiness sent them into the installer's
  // wizard with no way out. Undefined until the server has answered.
  const adminViewer = useAdminSections()
  const { setupRoutes } = useServerCapabilities()
  const setsUpServer = !setupRoutes
    ? false
    : adminViewer.status === 'ready'
      ? adminViewer.capabilities?.setUpServer
      : undefined
  const setupFinished = adminViewer.setupFinished
  const shouldContinueRemoteActivation =
    vpsActivation.ready &&
    shouldStartRemoteClientAtHandoff({
      launchMode: nativeDesktopBridge()?.launchMode,
      loaded: reposLoaded && setupFinished !== undefined,
      setsUpServer: setsUpServer === true,
      repoCount,
      setupFinished: setupFinished === true,
      route: activationState.route,
      hasActivationCheckpoint,
      hasVpsCheckpoint: vpsActivation.state !== null,
    })
  const shouldStartBrowserAtIntake =
    vpsActivation.ready &&
    shouldStartBrowserAtProjectIntake({
      nativeShell: nativeDesktopBridge() !== undefined,
      loaded: reposLoaded && setupFinished !== undefined,
      setsUpServer: setsUpServer === true,
      repoCount,
      setupFinished: setupFinished === true,
      route: activationState.route,
      hasActivationCheckpoint,
      hasVpsCheckpoint: vpsActivation.state !== null,
    })
  const activationFacts = {
    loaded: reposLoaded && setupFinished !== undefined,
    repoCount,
    setupFinished: setupFinished === true,
    setupInProgress,
    hasActivationCheckpoint,
    hasVpsCheckpoint: vpsActivation.state !== null,
  }
  const activationEligible = isActivationEligible({
    ...activationFacts,
    setsUpServer: setsUpServer === true,
  })
  // Only a window that could open setup waits for the shared viewer read.
  const awaitingSetupViewer =
    setupRoutes &&
    (setsUpServer === undefined || setupFinished === undefined) &&
    isActivationEligible({ ...activationFacts, loaded: reposLoaded, setsUpServer: true })
  // Setup owns the window outright (POD-1174). There is no exploring mode and no
  // other view to be in: while this is true the shell below simply does not
  // render, so nothing else can be reached until setup finishes.
  const activationVisible = activationEligible

  // The update prompt lives above this subtree (it owns the service worker and
  // must survive the error screens), so setup cannot simply not render it. It
  // still has no business here: on a phone its card covers a whole choice, and
  // it offers to update machines to someone who has not chosen a machine yet.
  useEffect(() => {
    if (!activationVisible) return
    const root = document.documentElement
    root.dataset.setupOnly = 'true'
    return () => {
      delete root.dataset.setupOnly
    }
  }, [activationVisible])

  // Handing the window back is the one moment the shell appears out of nothing.
  // Fade the command bar's contents in over that hand-off instead of snapping a
  // full instrument panel onto a screen that held one sentence a moment ago.
  const [revealingChrome, setRevealingChrome] = useState(false)
  const wasActivating = useRef(false)
  useEffect(() => {
    if (activationVisible) {
      wasActivating.current = true
      return
    }
    if (!wasActivating.current) return
    wasActivating.current = false
    setRevealingChrome(true)
    const timer = setTimeout(() => setRevealingChrome(false), 1_200)
    return () => clearTimeout(timer)
  }, [activationVisible])

  useEffect(() => {
    if (shouldContinueRemoteActivation) reconcileActivation('server-connected')
  }, [reconcileActivation, shouldContinueRemoteActivation])

  useEffect(() => {
    if (shouldStartBrowserAtIntake) reconcileActivation('local-project')
  }, [reconcileActivation, shouldStartBrowserAtIntake])

  // A durable setup checkpoint may arrive after the URL; reconstruct the route it names.
  useEffect(() => {
    if (
      activationEligible &&
      vpsActivation.ready &&
      vpsActivation.state &&
      activationState.route !== vpsActivation.state.route
    ) {
      reconcileActivation(vpsActivation.state.route)
    }
  }, [
    activationEligible,
    activationState.route,
    reconcileActivation,
    vpsActivation.ready,
    vpsActivation.state,
  ])

  const enterVpsActivation = async (): Promise<void> => {
    // A fresh install needs the topology explanation before Podium starts minting
    // credentials or waiting for another machine. Pairing follows from this overview.
    // Back from the install screen returns to the question that led here.
    const next = vpsIntroState('vps-choice')
    await vpsActivation.persist(next)
    navigateActivation(next.route)
  }

  // Retire a saved flag from a finished instance using the server's answer.
  const staleActivation = hasStaleActivation({
    loaded: setsUpServer !== undefined && setupFinished !== undefined,
    setsUpServer: setsUpServer !== false,
    setupFinished: setupFinished === true,
    setupInProgress,
    hasActivationCheckpoint,
  })
  useEffect(() => {
    if (staleActivation) clearActivation()
  }, [staleActivation, clearActivation])

  const completeActivation = (): void => {
    adminViewer.retry()
    clearActivation()
    if (vpsActivation.state) void vpsActivation.clear().catch(() => {})
    setSelectedIssueId(null)
    setView('workspace')
  }
  // SUBSCRIBED, not seeded into local state. This key is per-user REPLICATED
  // layout, and a `useState` initializer reads it on the first render — before
  // the replica has the row — then never runs again, so a stored "folded" is
  // read as null and the column boots open forever after. Device-local keys do
  // not have this problem (they are in the local cache at mount), which is why
  // the column's WIDTH persisted while its mode did not. Goes through the one
  // shared subscribe hook every replicated key now uses.
  const flightDeckCollapsed = usePersistedUiValue(
    FLIGHT_DECK_COLUMN_MODE_KEY,
    readFlightDeckCollapsed,
  )
  const flightDeckSize = FLIGHT_DECK_SIZING
  const reduceMotion = useReducedMotion()
  const flightDeckShellRef = useRef<HTMLDivElement>(null)
  const flightDeckOpenWidth = useRef(0)
  const flightDeckAnimation = useRef<Animation | null>(null)
  const [flightDeckWidth, setFlightDeckWidth] = useState<number | null>(null)
  useEffect(() => () => flightDeckAnimation.current?.cancel(), [])
  // SUBSCRIBED, not seeded — same reason as `flightDeckCollapsed` above: this
  // key is per-user REPLICATED, so a `useState` initializer reads it before the
  // replica has the row and never runs again. That is why opening the

  // (POD-540 handoff patch 1e).
  const [rightPanel, saveRightPanel] = usePersistedUiState<RightPanelTab | null>(
    RIGHT_PANEL_KEY,
    readRightPanel,
    writeRightPanel,
  )
  const { rightPanel: responsiveRightPanel, setRightPanel: setRightPanelStored } =
    useResponsiveSidebars({
      rightPanel,
      setRightPanel: saveRightPanel,
    })
  const commandPaletteEnabled = useFeature('command-palette')
  const gitPanelEnabled = useFeature('git-panel')
  const messagesPanelEnabled = useFeature('messages-panel')
  const concertmasterEnabled = useFeature('concertmaster')
  const panelAllowed = (panel: RightPanelTab | null): boolean =>
    rightPanelAllowed(panel, {
      git: gitPanelEnabled,
      messages: messagesPanelEnabled,
      concertmaster: concertmasterEnabled,
    })
  const visibleRightPanel = panelAllowed(responsiveRightPanel) ? responsiveRightPanel : null
  // What the dock RENDERS, which outlives what the rail says is open: the panel
  // has to still be there to slide back out under the rail. The column tells us
  // when that exit is over, so the closed dock holds no live panel (POD-769).
  const [dockPanel, setDockPanel] = useState<RightPanelTab | null>(visibleRightPanel)
  useEffect(() => {
    if (visibleRightPanel) setDockPanel(visibleRightPanel)
  }, [visibleRightPanel])

  const setFlightDeckCollapsed = (collapsed: boolean): void => {
    uiState.set(FLIGHT_DECK_COLUMN_MODE_KEY, collapsed ? 'folded' : 'open')
  }
  const persistedFlightDeckWidth = (): number =>
    readFlightDeckWidth((key) => uiState.get(key) ?? null)
  const animateFlightDeckWidth = (from: number, to: number, onFinish?: () => void): void => {
    const shell = flightDeckShellRef.current
    if (!shell) {
      onFinish?.()
      return
    }
    flightDeckAnimation.current?.cancel()
    const animation = shell.animate([{ width: `${from}px` }, { width: `${to}px` }], {
      // The left column's curve, since POD-1672 gave the shell's folds one that
      // is not the drawer's (`COLUMN_FOLD_EASE`). Two columns of one shell decelerating
      // differently is how a window stops feeling like a single object.
      duration: COLUMN_FOLD_MS,
      easing: COLUMN_FOLD_EASE,
      fill: 'both',
    })
    flightDeckAnimation.current = animation
    animation.onfinish = () => {
      animation.cancel()
      if (flightDeckAnimation.current === animation) flightDeckAnimation.current = null
      onFinish?.()
    }
  }
  const collapseFlightDeck = (): void => {
    const measured = Math.round(
      flightDeckShellRef.current?.getBoundingClientRect().width ?? persistedFlightDeckWidth(),
    )
    flightDeckOpenWidth.current = measured
    if (reduceMotion) {
      flightDeckAnimation.current?.cancel()
      flightDeckAnimation.current = null
      setFlightDeckWidth(44)
      setFlightDeckCollapsed(true)
      return
    }

    // Commit the child swap before this event can paint, then let WAAPI hold
    // the measured starting width over React's 44px end state. The wrapper is
    // persistent, so the same DOM node carries the whole transition.
    flushSync(() => {
      setFlightDeckCollapsed(true)
      setFlightDeckWidth(44)
    })
    animateFlightDeckWidth(measured, 44)
  }
  const expandFlightDeck = (): void => {
    if (reduceMotion) {
      flightDeckAnimation.current?.cancel()
      flightDeckAnimation.current = null
      setFlightDeckCollapsed(false)
      setFlightDeckWidth(null)
      return
    }
    const target = flightDeckOpenWidth.current || persistedFlightDeckWidth()
    flushSync(() => {
      setFlightDeckCollapsed(false)
      setFlightDeckWidth(target)
    })
    animateFlightDeckWidth(44, target, () => setFlightDeckWidth(null))
  }
  // The folded bar's edge drag (POD-2169). While the pointer moves the shell
  // follows it; a release past half the open minimum opens the deck at that
  // width — saved first, so the open column mounts at it — and anything
  // shorter springs back to the fold.
  const dragFoldedFlightDeck = (width: number): void => {
    flightDeckAnimation.current?.cancel()
    flightDeckAnimation.current = null
    setFlightDeckWidth(Math.min(flightDeckSize.max, Math.max(44, width)))
  }
  const releaseFoldedFlightDeck = (width: number): void => {
    const dragged = Math.min(flightDeckSize.max, Math.max(44, width))
    if (dragged < flightDeckSize.min / 2) {
      setFlightDeckWidth(null)
      if (!reduceMotion && dragged > 44) animateFlightDeckWidth(dragged, 44)
      return
    }
    const target = Math.max(flightDeckSize.min, dragged)
    uiState.set(flightDeckSize.storageKey, String(target))
    flightDeckOpenWidth.current = target
    flushSync(() => {
      setFlightDeckCollapsed(false)
      setFlightDeckWidth(target)
    })
    if (reduceMotion || dragged === target) setFlightDeckWidth(null)
    else animateFlightDeckWidth(dragged, target, () => setFlightDeckWidth(null))
  }
  const setRightPanel = (panel: RightPanelTab | null): void => {
    if (!panelAllowed(panel)) return
    setRightPanelStored(panel)
  }
  const lastRightPanel = useRef<RightPanelTab>('issue')
  if (rightPanel && panelAllowed(rightPanel)) lastRightPanel.current = rightPanel
  const toggleFlightDeck = (): void => {
    if (flightDeckCollapsed) expandFlightDeck()
    else collapseFlightDeck()
  }
  const toggleRightSidebar = (): void => {
    if (visibleRightPanel) setRightPanel(null)
    else setRightPanel(lastRightPanel.current)
  }

  /**
   * The surfaces POD-2730 moved out of the eager graph that the operator is
   * LIKELY to reach, warmed on the first idle after the shell paints. Deferring
   * them is about what the browser must parse before it can render; it is not an
   * argument for making the operator wait for a chunk later. See
   * prefetchAfterFirstPaint.
   *
   * SETTINGS JOINED THEM ON DIFFERENT GROUNDS (POD-2762). The other two are
   * warmed because a hitch would be felt; this one is warmed because of WHEN it
   * is reached. Settings is where a person goes to look at an update — which is
   * to say, the surface most likely to be opened during the exact seconds its
   * chunk cannot be fetched. Warming it moves that fetch into the quiet minutes
   * beforehand.
   *
   * It is a COMPLEMENT AND NOT A SUBSTITUTE, and the distinction is the reason
   * this is only one line of this issue: it narrows the window, it does not
   * close it. A tab opened mid-handover never gets a quiet minute, and every
   * other lazy surface still has the same exposure. `throughRestarts` is what
   * addresses the class; this just makes the common case commoner.
   */
  useEffect(
    () =>
      prefetchAfterFirstPaint(async () => {
        const likely: (() => Promise<unknown>)[] = [
          loadAgentPanel,
          // AgentPanel deliberately keeps chat-first sessions free of a hidden PTY.
          // Warm only the renderer bytes here: preloadTerminalRuntime neither mounts
          // xterm nor attaches a session, so the first CLI click avoids the cold
          // chunk without changing view leases or message delivery while Chat runs.
          async () => {
            const { preloadTerminalRuntime } = await import('@podium/terminal-client-react')
            await preloadTerminalRuntime()
          },
          () => import('@/components/RefMiniview'),
          () => import('@/features/settings/SettingsView'),
        ]
        // One after the other: each brings up to 60 files, and a proxy may refuse
        // requests when there are too many at once (POD-9570).
        for (const load of likely) await load().catch(() => {})
        await lazySurfaces.warm()
      }),
    [],
  )

  // Deep surfaces (the pane header's git stamp [POD-98]) ask for a dock panel
  // via a window event — the panel state is AppShell-local. A request for a
  // feature-gated panel falls back to the Task panel (its Git section is the
  // next-best detail view).
  useEffect(() => {
    const onOpenPanel = (event: Event): void => {
      const detail = (event as CustomEvent).detail
      if (detail === CLOSE_RIGHT_PANEL) {
        setRightPanel(null)
        return
      }
      const panel = readRightPanel(typeof detail === 'string' ? detail : null)
      if (!panel) return
      setRightPanel(panelAllowed(panel) ? panel : 'issue')
    }
    window.addEventListener(OPEN_RIGHT_PANEL_EVENT, onOpenPanel)
    return () => window.removeEventListener(OPEN_RIGHT_PANEL_EVENT, onOpenPanel)
  })

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (
        commandPaletteEnabled &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault()
        setPaletteOpen(!paletteOpen)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [commandPaletteEnabled, paletteOpen, setPaletteOpen])

  useSettingsShortcut(() => setView('settings'))

  const menuHost = (
    <DesktopMenuHost
      openSettings={() => setView('settings')}
      toggleFlightDeck={toggleFlightDeck}
      toggleRightSidebar={toggleRightSidebar}
    />
  )

  // THE FIRST-SYNC GATE (POD-1249). A cold launch waits for the bootstrap to
  // INSTALL, and shows the detailed sync screen instead of the splash. The
  // repositories are records in that bootstrap (POD-6644), so there is no
  // separate repository read to wait for.
  if ((!reposLoaded && !(startup && sync.hasInstalled)) || awaitingSetupViewer) {
    return (
      <>
        {menuHost}
        {awaitingSetupViewer && adminViewer.status === 'error' ? (
          <AppErrorPage
            title="Setup status is unavailable"
            message="Podium could not check whether this server needs setup. Try again to continue."
            onRetry={adminViewer.retry}
          />
        ) : sync.firstSync ? (
          <SyncLoader
            store={syncProgress}
            reposLoaded={reposLoaded}
            repoCount={repoCount}
            worktreeCount={worktreeCount}
          />
        ) : (
          <LoadingScreen />
        )}
      </>
    )
  }

  // SETUP OWNS THE WINDOW (POD-1174). No work sidebar, Flight Deck, dock, rail
  // or status strip, and a command bar with nothing in it but its drag region
  // and the platform window buttons. Every instrument in this shell reports on
  // work that cannot exist yet, and the one escape hatch we did offer landed
  // people in an empty product they reasonably read as broken.
  if (activationVisible) {
    return (
      <>
        {menuHost}
        <div className="desktop-shell" data-setup-only="true">
          <TopBar chromeless />
          <div className="desktop-shell-row">
            <Suspense fallback={<RouteFallback />}>
              <OnboardingWizard
                route={activationState.route}
                onRouteChange={navigateActivation}
                onComplete={completeActivation}
                onConnectionConfigured={async () => {
                  // The saved topology survives a restart; the old setup URL must not.
                  // Retire it synchronously before Tauri or reload can terminate this page.
                  clearActivation()
                  return restartPodiumShell()
                }}
                onEnterVps={enterVpsActivation}
                trpc={trpc}
                vps={vpsActivation}
              />
            </Suspense>
          </div>
        </div>
      </>
    )
  }

  return (
    <OperatorFocusProvider missionId={selectedIssueId}>
      {/* The task panel's pointer lives ABOVE the dock: the panel unmounts when
          the dock closes, and the pointer keeps following the shell meanwhile. */}
      <DockIssueProvider>
        {menuHost}
        {!startup && <DockShellLifecycle />}
        <div className="desktop-shell">
          <TopBar revealing={revealingChrome} />
          {/* Inert under a sheet: a terminal or composer that becomes ready behind
              Settings would otherwise take the keyboard from it (POD-9571). */}
          <div className="desktop-shell-row" inert={overlay}>
            <ResizableAside>
              <SidebarUnified />
            </ResizableAside>
            {/* THE NEW TASK OVERLAY'S HOST (POD-2079): the deck, the stage and
                the dock, so the overlay covers exactly the workspace column and
                leaves the sidebar in place. */}
            <div className="new-task-host" data-new-task-open={newTaskOpen || undefined}>
              {/* The deck belongs to a task: with no task selected (or only an
                empty draft) there is no column at all, open or folded. The
                empty workspace is the composer's alone. */}
              {!startup && workspaceActive && flightDeckShown && (
                <div
                  ref={flightDeckShellRef}
                  className="flex min-h-0 min-w-0 flex-[0_1_auto] overflow-hidden"
                  data-flight-deck-shell={flightDeckCollapsed ? 'folded' : 'open'}
                  style={{ width: flightDeckWidth ?? (flightDeckCollapsed ? 44 : undefined) }}
                >
                  {flightDeckCollapsed ? (
                    <Suspense fallback={null}>
                      <FoldedFlightDeckBar
                        onExpand={expandFlightDeck}
                        onDragWidth={dragFoldedFlightDeck}
                        onDragEnd={releaseFoldedFlightDeck}
                      />
                    </Suspense>
                  ) : (
                    <ResizableColumn
                      storageKey={flightDeckSize.storageKey}
                      min={flightDeckSize.min}
                      max={flightDeckSize.max}
                      defaultWidth={persistedFlightDeckWidth()}
                      handleLabel="Resize Flight Deck"
                      // The workspace beside it keeps at least 300px.
                      className="max-w-[calc(100vw-300px)]"
                    >
                      <Suspense fallback={<RouteFallback />}>
                        {/* The arrival latch and the scrolling node both belong
                          to one mission; carrying either into the next one
                          turns its existing sessions into late arrivals. */}
                        <FlightDeck key={flightDeckMissionId} onCollapse={collapseFlightDeck} />
                      </Suspense>
                    </ResizableColumn>
                  )}
                </div>
              )}
              <MainViewOutlet
                workspace={
                  <StartupWorkspaceGate>
                    <Suspense fallback={<RouteFallback />}>
                      <Workspace />
                    </Suspense>
                  </StartupWorkspaceGate>
                }
                view={baseView}
              />
              {!startup && workspaceActive && (
                <ResizableColumn
                  storageKey="podium:rightdock:width"
                  min={280}
                  max={860}
                  defaultWidth={316}
                  handleLabel="Resize right dock"
                  handleSide="left"
                  collapsed={!visibleRightPanel}
                  onCollapsed={() => setDockPanel(null)}
                  className="max-w-[45vw]"
                >
                  {/* The dock uses the theme's default surface (POD-516
                  item 9) — see `.right-dock-shell` in styles.css. */}
                  {dockPanel && (
                    <aside className="right-dock-shell">
                      <RightDock tab={dockPanel} onClose={() => setRightPanel(null)} />
                    </aside>
                  )}
                </ResizableColumn>
              )}
              {!startup && workspaceActive && newTaskOpen && (
                <NewTaskOverlay
                  selectedIssueId={selectedIssueId}
                  view={view}
                  baseView={baseView}
                  setView={setView}
                />
              )}
            </div>
            {!startup && workspaceActive && (
              <RightRail rightPanel={visibleRightPanel} onPanelChange={setRightPanel} />
            )}
          </div>
          {!startup && <StatusStrip syncProgress={syncProgress} />}
        </div>
        {/* The utility tier (POD-365): an inset sheet over a live shell. The mode
          underneath stays mounted, so closing is instant and the chrome never
          blinks out of existence. */}
        {view === 'settings' && (
          <Suspense
            fallback={
              <SheetFallback
                label="Settings"
                title="Settings"
                className="app-sheet-settings app-sheet-fit"
                onClose={closeOverlay}
              />
            }
          >
            <SettingsView onClose={closeOverlay} />
          </Suspense>
        )}
        {view === 'usage' && (
          <Suspense
            fallback={
              <SheetFallback
                label="Usage & analytics"
                title="Usage & analytics"
                className="app-sheet-fit"
                onClose={closeOverlay}
              />
            }
          >
            <UsageView onClose={closeOverlay} />
          </Suspense>
        )}
        {!startup && (
          <>
            <Suspense fallback={null}>
              <AutoContinueDialog />
              <ApprovalDialog />
            </Suspense>
            <SetupAgentsDialogHost />
            {commandPaletteEnabled && <CommandPaletteBoundary />}
            {/* Ref linkify (#474): keep the known-prefix set fresh and host the single
              floating miniview. Both render nothing until there's something to show —
              which is why both are lazy (POD-2730). `fallback={null}` is the same
              nothing they render once loaded, so the boundary is invisible. */}
            <Suspense fallback={null}>
              <RefPrefixSync />
              <RefMiniviewHost />
            </Suspense>
          </>
        )}
      </DockIssueProvider>
    </OperatorFocusProvider>
  )
}

/** The shell body, exported for the `?demo=1` shell (POD-5277), which renders
 *  this same tree over demo rows instead of the kernel assembly. */
const ObservedAppBody = observer(AppBodyView)
export function AppBody(props: { syncProgress: SyncProgressStore }): JSX.Element {
  return (
    <TipHost>
      <SharedAdminViewer>
        <ObservedAppBody {...props} />
      </SharedAdminViewer>
    </TipHost>
  )
}

/**
 * ONE `/auth/admin/viewer` READ FOR THE WHOLE SHELL (POD-6882). Setup reads
 * from it who sets this server up; the command palette and Settings read the
 * admin sections. Below this provider they share one answer instead of each
 * asking the server.
 */
function SharedAdminViewer({ children }: { children: JSX.Element }): JSX.Element {
  const viewer = useAdminSections()
  return <AdminViewerContext.Provider value={viewer}>{children}</AdminViewerContext.Provider>
}
