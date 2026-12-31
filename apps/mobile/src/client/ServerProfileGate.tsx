import type { AuthCapabilities } from '@podium/client-core/accounts'
import {
  accountPageUrl,
  activateServerProfile,
  adoptServerProfileMove,
  clearProfileIdentity,
  drainProfileCleanups,
  forgetSignedInReplicas,
  profileServerIdentity,
  rememberSignedInReplica,
  removeServerProfile,
  singleServerProfile,
  withPairingIdentity,
  withProfileServerIdentity,
} from '@podium/client-core/accounts'
import { replicaNamespaceKey } from '@podium/client-core/replica'
import { locateServer } from '@podium/client-core/server-follow'
import {
  parseServerOrigin,
  type ServerConfig,
  type WorkspaceSelector,
  workspaceSelectorFromLocation,
} from '@podium/client-core/transport'
import { createLogger } from '@podium/logger'
import { CONNECT_DEFAULT_BASE_URL, type ServerIdentity } from '@podium/protocol/server-locate'
import * as Haptics from 'expo-haptics'
import { router } from 'expo-router'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { ActivityModal as Modal } from '../components/ActivityModal'
import { KeyboardAvoidingRoot } from '../components/KeyboardAvoidingRoot'
import { MembershipDeniedView } from '../components/MembershipDeniedView'
import { PairingScanner } from '../components/PairingScanner'
import { PressableScale } from '../components/PressableScale'
import { setKnownPodiumOrigins } from '../lib/podium-link'
import { startupTiming } from '../lib/startup-timing'
import { color, font, radius, sans, space } from '../theme/theme'
import { mobileAccountCredentials } from './account-credentials'
import { mobileAccountEraser } from './account-data'
import { nativeMissionHref } from './app-link-intent'
import { clearInitialAppUrl, readInitialAppUrl, subscribeAppUrls } from './app-links'
import { accountWorkspaces, fetchAuthStatus, fetchSignInOptions, logout } from './auth'
import { mobileBrowserAccounts } from './browser-accounts'
import {
  CredentialWriteQueue,
  replaceCredentialForOwner,
  StaleCredentialOwnerError,
} from './credential-ownership'
import { HostedMoveNotice } from './HostedMoveNotice'
import { availableWorkspaces, type Workspace, WorkspaceChoices } from './HostedWorkspaceEntry'
import { hostedBuild } from './hosted-build'
import {
  finishPrivateMove,
  type PhoneMove,
  type PhoneMoveNotice,
  savedPhoneMove,
  switchPhoneToCloud,
} from './hosted-move'
import {
  type HostedReturn,
  type HostedSession,
  HostedSignInCanceledError,
  hostedSignInPage,
  isHostedReturn,
  parseHostedReturn,
} from './hosted-sign-in'
import { hostedSignIn } from './hosted-sign-in-runtime'
import { LaunchReadyView } from './launch-ready'
import {
  captureMobileHandoffUrl,
  consumePendingMobileHandoff,
  markPendingMobileHandoffProfileSelected,
  matchingMobileHandoffProfile,
  mobileHandoffFallbackStatus,
  parseMobileHandoffUrl,
  pendingMobileHandoffSnapshot,
  retirePendingMobileHandoff,
  subscribePendingMobileHandoff,
} from './mobile-handoff'
import {
  configureNativeWebSocketCredential,
  installNativeWebSocketAuthentication,
} from './native-websocket'
import { clearLocalCredentialSurfaces, preflightNativeOverride } from './override-lifecycle'
import {
  claimMobilePairing,
  forgetMobilePairingClaim,
  type MobilePairingEnvelope,
  normalizeManualServer,
  type PairingClaim,
  parsePairingLink,
  pollMobilePairing,
  preflightServer,
  type ServerPreflight,
} from './pairing'
import { PairingWelcome } from './pairing-welcome'
import {
  deleteProfileCredential,
  getProfileCredential,
  purgeOrphanedProfileCredentials,
  setProfileCredential,
} from './profile-credentials'
import { ServerProfileContext, type ServerProfileContextValue } from './server-profile-context'
import {
  canOpenProfileOffline,
  classifyServerTransport,
  createProfileId,
  defaultProfileName,
  loadServerProfiles,
  mobileServerProfiles,
  reusableProfileAtOrigin,
  type ServerProfile,
  type ServerProfileState,
  saveServerProfiles,
} from './server-profiles'
import { envServer, sameSiteBuildServer, setActiveServerRuntime } from './trpc'
import { WorkspaceLoading } from './workspace-loading'

const followLog = createLogger('mobile:server-follow')
const pairingLog = createLogger('mobile:pairing')

/** The identity a pairing envelope named, carried on the checked server (POD-5921). */
const pairedServerIdentity = (result: {
  installationId?: string
  installationPublicKey?: string
}): { installationId?: string; installationPublicKey?: string } =>
  result.installationId && result.installationPublicKey
    ? { installationId: result.installationId, installationPublicKey: result.installationPublicKey }
    : {}

function preflightSavedProfile(profile: ServerProfile) {
  return profile.workspaceId
    ? preflightServer(profile.httpOrigin, profile.workspaceId, profile)
    : preflightServer(profile.httpOrigin, profile.workspaceId)
}

/**
 * ONE ASK, AT A FAILED COLD START (POD-5921, spec rule 4). The saved address
 * did not answer; if the profile knows its installation, ask Connect where it
 * went and accept only an address that proves it holds the stored key.
 * `undefined` keeps today's behaviour exactly.
 */
async function locateMovedServer(profile: ServerProfile): Promise<string | undefined> {
  if (Platform.OS === 'web') return undefined
  const identity = profileServerIdentity(profile)
  if (!identity) return undefined
  return locateServer({
    identity,
    currentOrigin: profile.httpOrigin,
    connectBaseUrl: CONNECT_DEFAULT_BASE_URL,
    report: (miss) => followLog.info('saved server not found elsewhere', { ...miss }),
  })
}

// The context and its two hooks live in `./server-profile-context`, which does
// NOT import expo-router, expo-camera or expo-crypto — see the note there.
// Re-exported so existing importers of `./ServerProfileGate` are unaffected.
export { useOptionalServerProfile, useServerProfile } from './server-profile-context'

function configFor(origin: string, override: boolean, selector?: WorkspaceSelector): ServerConfig {
  const parsed = parseServerOrigin(origin, selector)
  if (!parsed) throw new Error('invalid server profile origin')
  return { ...parsed, override }
}

function webProfile(): { profile: ServerProfile; config: ServerConfig } {
  // A served web app belongs to its page origin because its HttpOnly session
  // cookie belongs there. Two things may redirect it: an explicit ?server
  // development override, and a build that declared its server same-site with
  // the page, where that cookie still rides every credentialed call (PDM-24).
  // Native build-time injection on its own must never win on web.
  const explicitOverride = overrideFromUrl(window.location.href)
  const origin = explicitOverride ?? sameSiteBuildServer() ?? window.location.origin
  const selector = workspaceSelectorFromLocation(window.location)
  const config = configFor(origin, explicitOverride !== null, selector)
  return {
    config,
    profile: singleServerProfile(config.httpOrigin, config.workspaceId),
  }
}

function isNativeStartupLink(raw: string | null): raw is string {
  if (!raw) return false
  if (parseMobileHandoffUrl(raw)) return true
  try {
    return new URL(raw).protocol === 'podium:' || raw.includes('#pair=')
  } catch {
    return false
  }
}

/** A full pairing link typed or pasted into the address field (POD-2364). */
export function isPastedPairingLink(value: string): boolean {
  return (
    /^podium:/i.test(value) || /#pair=/.test(value) || /^https?:\/\/[^/?#]+\/mobile$/i.test(value)
  )
}

function consumeWebPairingLink(): string | null {
  if (
    Platform.OS !== 'web' ||
    typeof window === 'undefined' ||
    !window.location.hash.includes('pair=')
  ) {
    return null
  }
  const raw = window.location.href
  // The fragment is a bearer secret. Remove it before a child, logger, redirect,
  // or browser-history entry can observe it.
  window.history.replaceState(null, '', window.location.pathname + window.location.search)
  return raw
}

// Module evaluation precedes the root logger and every provider. A secret in a
// fragment therefore gets one synchronous history replacement before any app
// component, redirect, or navigation observer exists.
let initialWebPairing = (() => {
  const raw = consumeWebPairingLink()
  if (!raw) return { present: false, envelope: null, error: null }
  try {
    return { present: true, envelope: parsePairingLink(raw).envelope, error: null }
  } catch (error) {
    return {
      present: true,
      envelope: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
})()

/** Native cold-start pairing link, consumed once per process — see the boot effect. */
let initialNativePairingConsumed = false

/** Keeps process-lifetime initial-link ownership deterministic in isolated tests. */
export function resetInitialNativeLinkConsumptionForTests(): void {
  initialNativePairingConsumed = false
}

function overrideFromUrl(raw: string | null): string | null {
  if (!raw) return null
  try {
    const value = new URL(raw).searchParams.get('server')
    return value ? normalizeManualServer(value) : null
  } catch {
    return null
  }
}

interface ActivationFailure {
  title: string
  detail: string
}

function profileReplacementFailure(profile: ServerProfile): ActivationFailure {
  return {
    title: 'This server was replaced',
    detail: `${profile.name} now reports a different Podium instance. Its saved session was not sent. Remove this profile or verify and pair with the replacement as a new server.`,
  }
}

function alertUnrevokedPhoneSession(): void {
  Alert.alert(
    'Phone session still active',
    'A superseded phone session could not be revoked. Revoke it from Settings → Account on the server.',
  )
}

async function revokePhoneSession(session: HostedSession): Promise<boolean> {
  const revoked = await logout(session.server, session.token, session.workspaceId)
    .then(() => true)
    .catch(() => false)
  if (!revoked) alertUnrevokedPhoneSession()
  return revoked
}

export function ServerProfileGate({ children }: { children: ReactNode }) {
  // Deliberately the static `router`, not `useRouter()`: that hook returns a
  // NEW object every render, and it sat in the boot effect's dependency chain
  // (via handleLink). Every state change re-ran the boot, whose own setStates
  // re-rendered, whose new router re-ran the boot — a livelock that killed each
  // run's `alive` before setReady(true) landed, leaving the launch splash up
  // forever on any cold start that raced a render (found 2026-08-27).
  const credentialWrites = useMemo(() => new CredentialWriteQueue(), [])
  const profileWrites = useMemo(() => new CredentialWriteQueue(), [])
  const [cloudMove, setCloudMove] = useState<PhoneMove | PhoneMoveNotice>()
  const [switched, setSwitched] = useState(false)
  const consumedInitialPairing = initialWebPairing
  const initialWeb = Platform.OS === 'web' ? webProfile() : null
  const [profileState, setProfileState] = useState<ServerProfileState>(() =>
    initialWeb
      ? { activeProfileId: initialWeb.profile.id, profiles: [initialWeb.profile] }
      : { activeProfileId: null, profiles: [] },
  )

  /**
   * EVERY PAIRED SERVER IS RECOGNIZED (POD-1606). The pairing list is the only
   * place that can classify an absolute Podium URL without guessing from the
   * active page or replica. Activation remains stricter: this issue opens only
   * targets on the active profile, and a different paired origin falls back to
   * that exact origin in the browser so it can never resolve against the wrong
   * replica. POD-1837 owns selecting that profile and retrying the target in-app.
   */
  useEffect(() => {
    setKnownPodiumOrigins(profileState.profiles.map((profile) => profile.httpOrigin))
  }, [profileState.profiles])
  const [ready, setReady] = useState(Platform.OS === 'web')
  const [bearer, setBearer] = useState<string | null>(null)
  const [credentialReleased, setCredentialReleased] = useState(Platform.OS === 'web')
  const [activation, setActivation] = useState<'verified' | 'offline-cache'>('verified')
  const [ephemeralConfig, setEphemeralConfig] = useState<ServerConfig | null>(
    initialWeb?.config ?? null,
  )
  const [revision, setRevision] = useState(0)
  const [setupOpen, setSetupOpen] = useState(consumedInitialPairing.present)
  const [incoming, setIncoming] = useState<MobilePairingEnvelope | null>(
    consumedInitialPairing.envelope,
  )
  // An object, not the message: the same refusal twice must still re-show (POD-2364).
  const [linkError, setLinkError] = useState<{ message: string } | null>(() =>
    consumedInitialPairing.error ? { message: consumedInitialPairing.error } : null,
  )
  const [activationFailure, setActivationFailure] = useState<ActivationFailure | null>(null)
  const [membershipRefusal, setMembershipRefusal] = useState<{
    reason: string
    server: string
    workspaceId?: string
    capabilities?: AuthCapabilities
  } | null>(null)
  const [handoffStatus, setHandoffStatus] = useState('')
  const [hostedReturn, setHostedReturn] = useState<{
    link: HostedReturn
    operation: number
  } | null>(null)
  const [workspaceChoice, setWorkspaceChoice] = useState<{
    operation: number
    rows: Workspace[]
    choose(id?: string): void
  }>()
  // A different OS link or closing setup releases the waiting callback. Its
  // finally block revokes the unused session, which never entered storage.
  useEffect(() => () => workspaceChoice?.choose(), [workspaceChoice])
  useEffect(() => {
    if (workspaceChoice && workspaceChoice.operation !== hostedReturn?.operation)
      setWorkspaceChoice(undefined)
  }, [hostedReturn, workspaceChoice])
  const hostedReturnConsumed = useRef<object | null>(null)
  const lastHostedCode = useRef<string | null>(null)
  const pendingHandoff = useSyncExternalStore(
    subscribePendingMobileHandoff,
    pendingMobileHandoffSnapshot,
    pendingMobileHandoffSnapshot,
  )
  const [activationRetry, setActivationRetry] = useState(0)
  const [credentialOwnerRevision, setCredentialOwnerRevision] = useState(0)
  const switchOperation = useRef(0)
  const switchInFlight = useRef(false)
  const savedProfileRestartPending = useRef(false)
  const revalidationInFlight = useRef(false)
  const handoffSwitchingRequest = useRef<number | null>(null)
  const startupLinkGeneration = useRef(0)
  const nativeLinkIntent = useRef<'handoff' | 'pairing' | null>(null)
  const initialNativeUrlConsumed = useRef(false)
  const setupOwnsStartup = useRef(false)
  const activeProfileIdRef = useRef(profileState.activeProfileId)
  const bearerRef = useRef<string | null>(null)
  const nativeOverrideActiveRef = useRef(false)
  activeProfileIdRef.current = profileState.activeProfileId

  useEffect(() => {
    bearerRef.current = bearer
  }, [bearer])

  useEffect(() => {
    initialWebPairing = { present: false, envelope: null, error: null }
  }, [])

  const clearUntrustedNativeCredentials = useCallback(() => {
    clearLocalCredentialSurfaces({
      clearHttpRuntime: () => setActiveServerRuntime(undefined, null),
      clearWebSocket: () => configureNativeWebSocketCredential(null, null),
      clearBearer: () => {
        bearerRef.current = null
        setBearer(null)
      },
      markCredentialUnreleased: () => setCredentialReleased(false),
    })
  }, [])

  const restartSavedProfile = useCallback(() => {
    if (Platform.OS === 'web') return
    setupOwnsStartup.current = false
    nativeLinkIntent.current = null
    startupLinkGeneration.current += 1
    setActivationFailure(null)
    setBearer(null)
    setCredentialReleased(false)
    setReady(false)
    if (switchInFlight.current) savedProfileRestartPending.current = true
    else setActivationRetry((value) => value + 1)
  }, [])

  useEffect(
    () => () => {
      if (!nativeOverrideActiveRef.current) return
      // Component teardown has no trusted server identity. Clear process-wide
      // clients and the synchronous token ref; never attempt remote logout.
      setActiveServerRuntime(undefined, null)
      configureNativeWebSocketCredential(null, null)
      bearerRef.current = null
    },
    [],
  )

  const handleLink = useCallback(
    (raw: string) => {
      if (Platform.OS !== 'web') {
        setupOwnsStartup.current = false
        // +native-intent opens mission URLs on the existing chat/deck screens.
        // Resetting the router here used to discard that navigation. Retire an
        // older handoff and its profile activation before returning to the router.
        if (nativeMissionHref(raw)) {
          setHostedReturn(null)
          startupLinkGeneration.current += 1
          retirePendingMobileHandoff()
          switchOperation.current += 1
          setCredentialOwnerRevision((value) => value + 1)
          nativeLinkIntent.current = null
          setHandoffStatus('')
          if (switchInFlight.current) restartSavedProfile()
          return
        }
      }
      if (Platform.OS !== 'web' && isHostedReturn(raw)) {
        try {
          const link = parseHostedReturn(raw)
          if (lastHostedCode.current === link.code) return
          lastHostedCode.current = link.code
          startupLinkGeneration.current += 1
          const operation = ++switchOperation.current
          nativeLinkIntent.current = 'pairing'
          retirePendingMobileHandoff()
          setIncoming(null)
          setLinkError(null)
          setSetupOpen(true)
          setHostedReturn({ link, operation })
          setMembershipRefusal(null)
          setHandoffStatus('')
        } catch {
          setHandoffStatus('This sign-in link is invalid. Start sign-in again.')
        }
        return
      }
      if (Platform.OS !== 'web') {
        setHostedReturn(null)
        void hostedSignIn.cancel().catch(() => {})
      }
      if (Platform.OS !== 'web' && captureMobileHandoffUrl(raw)) {
        startupLinkGeneration.current += 1
        switchOperation.current += 1
        setCredentialOwnerRevision((value) => value + 1)
        if (switchInFlight.current) savedProfileRestartPending.current = true
        nativeLinkIntent.current = 'handoff'
        setIncoming(null)
        setLinkError(null)
        setSetupOpen(false)
        return
      }
      if (Platform.OS !== 'web') {
        startupLinkGeneration.current += 1
        nativeLinkIntent.current = 'pairing'
        retirePendingMobileHandoff()
        switchOperation.current += 1
        setCredentialOwnerRevision((value) => value + 1)
      }
      try {
        const parsed = parsePairingLink(raw)
        setIncoming(parsed.envelope)
        setSetupOpen(true)
        setLinkError(null)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        // The reason only: the link itself can carry the pairing secret.
        pairingLog.warn('pairing link rejected', { reason })
        setLinkError({ message: reason })
        setSetupOpen(true)
      }
    },
    [restartSavedProfile],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: activationRetry is a deliberate retrigger counter — bumping it re-runs activation from the retry buttons
  useEffect(() => {
    installNativeWebSocketAuthentication()
    if (Platform.OS === 'web') {
      const onHashChange = () => {
        const raw = consumeWebPairingLink()
        if (raw) handleLink(raw)
      }
      window.addEventListener('hashchange', onHashChange)
      return () => window.removeEventListener('hashchange', onHashChange)
    }
    // Terminal setup owns only the startup run it superseded. A deliberate
    // activation retry starts after React cleans that run up and may proceed.
    setupOwnsStartup.current = false
    let alive = true
    void (async () => {
      startupTiming.mark('profile.restore.start')
      const shouldReadInitialUrl =
        !initialNativePairingConsumed && !initialNativeUrlConsumed.current
      initialNativeUrlConsumed.current = true
      const initialUrlGeneration = startupLinkGeneration.current
      const resolvedInitialUrl = shouldReadInitialUrl
        ? await startupTiming.measure('profile.initial-url', readInitialAppUrl)
        : null
      startupTiming.mark('profile.initial-url.end')
      if (!alive) return
      // A live Linking event that arrived while the cold URL was pending is
      // newer intent. The delayed cold result must never reclaim startup.
      const initialUrl =
        initialUrlGeneration === startupLinkGeneration.current ? resolvedInitialUrl : null
      if (isNativeStartupLink(initialUrl)) {
        initialNativePairingConsumed = true
        // A pairing secret or sign-in code must not stay in expo-linking's
        // registry for a reload or a later reader to replay.
        if (!parseMobileHandoffUrl(initialUrl)) clearInitialAppUrl()
        handleLink(initialUrl)
      }
      const buildOverride =
        (globalThis as { __PODIUM_SERVER__?: string }).__PODIUM_SERVER__ ?? envServer()
      const override =
        nativeLinkIntent.current === null
          ? (overrideFromUrl(initialUrl) ??
            (buildOverride ? normalizeManualServer(buildOverride) : null))
          : null
      if (override) {
        const generation = startupLinkGeneration.current
        nativeOverrideActiveRef.current = true
        const result = await preflightNativeOverride({
          clearLocalCredentials: clearUntrustedNativeCredentials,
          preflight: () => preflightServer(override),
        })
        if (!alive) return
        // A native link that arrived during override preflight owns startup.
        // Do not publish the override runtime before resolving that newer link.
        if (generation !== startupLinkGeneration.current) {
          nativeOverrideActiveRef.current = false
        } else {
          const now = new Date().toISOString()
          const profile: ServerProfile = {
            id: createProfileId(),
            name: 'Server override',
            httpOrigin: result.ok ? result.httpOrigin : override,
            ...(result.ok ? { instanceId: result.instanceId } : {}),
            ...(result.ok && result.workspaceId ? { workspaceId: result.workspaceId } : {}),
            mode: result.ok ? result.mode : 'protected',
            transport: result.transport,
            createdAt: now,
            updatedAt: now,
          }
          setProfileState({ activeProfileId: profile.id, profiles: [profile] })
          setEphemeralConfig(
            configFor(
              override,
              true,
              result.ok && result.workspaceId ? { workspaceId: result.workspaceId } : undefined,
            ),
          )
          setCredentialReleased(result.ok)
          setActivationFailure(result.ok ? null : { title: result.title, detail: result.detail })
          setReady(true)
          return
        }
      }
      nativeOverrideActiveRef.current = false
      // A restart must not observe the transient half of an older queued
      // activation write. The older owner restores its saved state before this
      // read is allowed to choose any profile or release any credential.
      await startupTiming.measure('profile.cleanup', () =>
        profileWrites.run(() =>
          drainProfileCleanups({
            profiles: mobileServerProfiles,
            credentials: mobileAccountCredentials,
            erasePrincipal: mobileAccountEraser.erase,
          }),
        ),
      )
      startupTiming.mark('profile.cleanup.end')
      const stored = await startupTiming.measure('profile.storage', () =>
        profileWrites.run(() => loadServerProfiles()),
      )
      startupTiming.mark('profile.storage.end')
      // Pairing can finish while cold startup is still draining. Keep orphan
      // cleanup in the same order as every credential read/write so a purge
      // based on the older profile snapshot cannot erase the newly paired
      // profile's bearer or registry entry.
      await startupTiming.measure('profile.credentials-purge', () =>
        credentialWrites.run(() =>
          purgeOrphanedProfileCredentials(stored.profiles.map((row) => row.id)),
        ),
      )
      startupTiming.mark('profile.credentials-purge.end')
      if (!alive || setupOwnsStartup.current) return
      while (alive && !setupOwnsStartup.current) {
        const generation = startupLinkGeneration.current
        const intent = nativeLinkIntent.current
        const pending = pendingMobileHandoffSnapshot()
        let startupState = stored
        let active = stored.profiles.find((profile) => profile.id === stored.activeProfileId)

        if (intent === 'pairing') {
          setProfileState(stored)
          setBearer(null)
          setCredentialReleased(false)
          setReady(true)
          return
        }
        // Ordinary issue/session links use the saved selection and must finish
        // its activation before the router's cold-link anchor can mount.
        if (intent === 'handoff' && pending.request && pending.request.kind !== 'navigation') {
          const selected =
            pending.request.kind === 'destination'
              ? matchingMobileHandoffProfile(
                  pending.request,
                  stored.profiles,
                  stored.activeProfileId,
                )
              : null
          if (!selected) {
            setProfileState(stored)
            setBearer(null)
            setCredentialReleased(false)
            setReady(true)
            return
          }
          startupState = { ...stored, activeProfileId: selected.id }
          active = selected
        }

        if (!active) {
          setProfileState(startupState)
          setCredentialReleased(false)
          setReady(true)
          return
        }

        // A confirmed move survives a restart in the middle of browser sign-in.
        // Never contact the retired server again, even if the callback was lost.
        if (
          !intent &&
          active.pendingMoveFrom &&
          active.workspaceId &&
          !active.memberId &&
          active.httpOrigin.startsWith('https://') &&
          !active.instanceId
        ) {
          setProfileState(startupState)
          setCredentialReleased(false)
          setCloudMove({
            profileId: active.id,
            notice: {
              source: active.pendingMoveFrom,
              movedTo: active.httpOrigin,
              workspaceId: active.workspaceId,
            },
            text: { memberId: '', workspaceId: active.workspaceId, drafts: [], queued: [] },
          })
          setSwitched(true)
          setReady(true)
          return
        }
        // Preflight is credential-free. A positive answer must revalidate
        // identity, wire support, and transport policy before SecureStore is
        // opened. A newer link restarts selection before any result or bearer
        // can publish the old active profile.
        let result = await preflightSavedProfile(active)
        if (!alive || setupOwnsStartup.current) return
        if (generation !== startupLinkGeneration.current) continue
        if (
          !result.ok &&
          !intent &&
          active.mode === 'protected' &&
          !active.signedOut &&
          active.memberId &&
          active.syncBoundaryId &&
          active.instanceId &&
          !active.workspaceId &&
          result.move &&
          (await getProfileCredential(active.id))
        ) {
          const move = await savedPhoneMove(active, result.move)
          if (!alive || setupOwnsStartup.current) return
          if (generation !== startupLinkGeneration.current) continue
          setProfileState(startupState)
          setCredentialReleased(false)
          setCloudMove(move)
          setReady(true)
          return
        }
        // Signed out here, or saved before profiles named their member: say where it went too.
        if (!result.ok && !intent && result.move) {
          setProfileState(startupState)
          setCredentialReleased(false)
          setCloudMove({ notice: result.move })
          setReady(true)
          return
        }
        if (!result.ok && result.kind === 'unreachable' && intent === null) {
          const found = await locateMovedServer(active).catch(() => undefined)
          if (!alive || setupOwnsStartup.current) return
          if (generation !== startupLinkGeneration.current) continue
          if (found) {
            const movingId = active.id
            try {
              const { state: movedState, moved } = await profileWrites.run(() =>
                adoptServerProfileMove({
                  profileId: movingId,
                  origin: found,
                  profiles: { ...mobileServerProfiles, loadServerProfiles, saveServerProfiles },
                  credentials: {
                    ...mobileAccountCredentials,
                    remove: (id) => credentialWrites.run(() => deleteProfileCredential(id)),
                  },
                  erasePrincipal: mobileAccountEraser.erase,
                }),
              )
              followLog.info('saved server moved', {
                profileId: moved.id,
                origin: moved.httpOrigin,
              })
              startupState = { ...movedState, activeProfileId: startupState.activeProfileId }
              active = moved
              result = await preflightSavedProfile(active)
              if (!alive || setupOwnsStartup.current) return
              if (generation !== startupLinkGeneration.current) continue
            } catch (error) {
              followLog.warn('could not move the saved server', { err: error })
            }
          }
        }
        setProfileState(startupState)
        if (!result.ok) {
          if (canOpenProfileOffline(active, result.kind) && intent === null) {
            setBearer(null)
            setActivation('offline-cache')
            setActivationFailure(null)
            setCredentialReleased(true)
            setReady(true)
          } else {
            setActivationFailure({ title: result.title, detail: result.detail })
            setCredentialReleased(false)
            setReady(true)
          }
          return
        }
        if (active.instanceId && active.instanceId !== result.instanceId) {
          setActivationFailure(profileReplacementFailure(active))
          setCredentialReleased(false)
          setReady(true)
          return
        }
        const validated: ServerProfile = {
          ...active,
          httpOrigin: result.httpOrigin,
          instanceId: result.instanceId,
          ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
          mode: result.mode,
          transport: result.transport,
          updatedAt: new Date().toISOString(),
        }
        const next = {
          ...startupState,
          profiles: startupState.profiles.map((row) => (row.id === active.id ? validated : row)),
        }
        const credential = await profileWrites.run(async () => {
          await saveServerProfiles(next)
          if (!alive || generation !== startupLinkGeneration.current) {
            await saveServerProfiles(stored)
            return null
          }
          const savedCredential = await getProfileCredential(active.id)
          if (!alive || generation !== startupLinkGeneration.current) {
            await saveServerProfiles(stored)
            return null
          }
          return savedCredential
        })
        if (!alive || setupOwnsStartup.current) return
        if (generation !== startupLinkGeneration.current) continue
        setProfileState(next)
        startupTiming.mark('profile.restore.end')
        setBearer(credential)
        setActivation('verified')
        setActivationFailure(null)
        setCredentialReleased(true)
        setReady(true)
        return
      }
    })()
      .catch(() => {
        startupTiming.mark('profile.restore.error')
        if (alive) {
          setActivationFailure({
            title: 'Could not open this server',
            detail: 'Podium couldn’t restore your saved profile. Unlock your phone and try again.',
          })
          setCredentialReleased(false)
          setReady(true)
        }
      })
      .finally(() => startupTiming.mark('profile.restore.settled'))
    const subscription = subscribeAppUrls(handleLink)
    return () => {
      alive = false
      subscription.remove()
    }
  }, [activationRetry, clearUntrustedNativeCredentials, handleLink, profileWrites])

  const profile =
    profileState.profiles.find((row) => row.id === profileState.activeProfileId) ?? null
  const profileOrigin = profile?.httpOrigin
  const config = useMemo(
    () =>
      ephemeralConfig ??
      (profileOrigin
        ? configFor(
            profileOrigin,
            false,
            profile?.workspaceId ? { workspaceId: profile.workspaceId } : undefined,
          )
        : null),
    [ephemeralConfig, profileOrigin, profile?.workspaceId],
  )
  const runtimeConfig = Platform.OS === 'web' || credentialReleased ? config : null
  setActiveServerRuntime(runtimeConfig ?? undefined, credentialReleased ? bearer : null)
  configureNativeWebSocketCredential(
    runtimeConfig?.httpOrigin ?? null,
    credentialReleased ? bearer : null,
  )

  const persistState = useCallback(
    async (next: ServerProfileState) => {
      await profileWrites.run(() => saveServerProfiles(next))
      setProfileState(next)
    },
    [profileWrites],
  )

  /**
   * MOVE A SAVED PROFILE TO WHERE ITS SERVER WENT (POD-5921): the same
   * profile id — so the same SecureStore bearer, attached by the socket at the
   * new origin — under a new address. Throws on a clash with another
   * installation; the caller keeps retrying the old address.
   */
  const moveProfile = useCallback(
    async (profileId: string, origin: string): Promise<ServerProfile> => {
      const { state, moved } = await profileWrites.run(() =>
        adoptServerProfileMove({
          profileId,
          origin,
          profiles: { ...mobileServerProfiles, loadServerProfiles, saveServerProfiles },
          credentials: {
            ...mobileAccountCredentials,
            remove: (id) => credentialWrites.run(() => deleteProfileCredential(id)),
          },
          erasePrincipal: mobileAccountEraser.erase,
        }),
      )
      setProfileState(state)
      followLog.info('saved server moved', { profileId, origin: moved.httpOrigin })
      return moved
    },
    [credentialWrites, profileWrites],
  )

  const finishSetup = useCallback(
    async (
      result: Extract<ServerPreflight, { ok: true }>,
      token: string | null,
      userId?: string,
      hosted?: { operation: number; workspaceName?: string; memberId?: string },
    ) => {
      // Invalidate an offline identity probe before any pairing write can race
      // it into restoring the previous profile or credential.
      const operation = hosted?.operation ?? ++switchOperation.current
      if (Platform.OS === 'web') {
        setIncoming(null)
        setSetupOpen(false)
        setRevision((value) => value + 1)
        return
      }
      let committedState: ServerProfileState | null = null
      try {
        setupOwnsStartup.current = true
        startupLinkGeneration.current += 1
        const now = new Date().toISOString()
        // Never reuse a profile/replica/credential boundary because a new origin
        // reports the same public instanceId. Address migration needs a separate,
        // authenticated rekey flow; ordinary setup creates a fresh profile.
        const existing = reusableProfileAtOrigin(
          profileState.profiles,
          result.httpOrigin,
          userId,
          result.workspaceId,
        )
        const nextProfile: ServerProfile = existing
          ? {
              ...existing,
              // A fresh sign-in must confirm both fields before offline reuse.
              pendingMoveFrom: undefined,
              syncBoundaryId: undefined,
              memberId: undefined,
              httpOrigin: result.httpOrigin,
              instanceId: result.instanceId,
              ...pairedServerIdentity(result),
              ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
              mode: result.mode,
              transport: result.transport,
              ...(userId ? { userId } : {}),
              updatedAt: now,
            }
          : {
              id: createProfileId(),
              name: hosted?.workspaceName ?? defaultProfileName(result.httpOrigin),
              httpOrigin: result.httpOrigin,
              instanceId: result.instanceId,
              ...pairedServerIdentity(result),
              ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
              mode: result.mode,
              transport: result.transport,
              ...(userId ? { userId } : {}),
              createdAt: now,
              updatedAt: now,
            }
        const priorCredential = existing
          ? await credentialWrites.run(() => getProfileCredential(existing.id))
          : null
        // Metadata first, then the secure value. If either store refuses the
        // issuance, restore the prior state before a newer terminal action can
        // enter the queue. An owner change also rolls back inside this turn so
        // the newer link's eventual write is guaranteed to remain last.
        committedState = await profileWrites.run(async () => {
          let profileAttempted = false
          let credentialAttempted = false
          let current: ServerProfileState | null = null
          const restoreCredential = async () => {
            if (!token || !credentialAttempted) return
            if (priorCredential && existing) {
              await credentialWrites.run(() => setProfileCredential(existing.id, priorCredential))
            } else {
              await credentialWrites.run(() => deleteProfileCredential(nextProfile.id))
            }
          }

          try {
            if (operation !== switchOperation.current) return null
            current = await loadServerProfiles()
            const durableExisting = current.profiles.find((row) => row.id === nextProfile.id)
            const durableNextProfile: ServerProfile = durableExisting
              ? {
                  ...durableExisting,
                  pendingMoveFrom: undefined,
                  httpOrigin: result.httpOrigin,
                  instanceId: result.instanceId,
                  ...pairedServerIdentity(result),
                  ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
                  mode: result.mode,
                  transport: result.transport,
                  ...(userId ? { userId } : {}),
                  updatedAt: now,
                }
              : nextProfile
            const completedMove = hosted
              ? await finishPrivateMove(
                  current.profiles.find((row) => row.id === current?.activeProfileId),
                  result.httpOrigin,
                  result.workspaceId,
                  hosted.memberId,
                )
              : undefined
            if (operation !== switchOperation.current) return null
            const profiles = current.profiles.filter((row) => row.id !== completedMove)
            const candidate: ServerProfileState = {
              activeProfileId: durableNextProfile.id,
              profiles: durableExisting
                ? profiles.map((row) => (row.id === durableExisting.id ? durableNextProfile : row))
                : [...profiles, durableNextProfile],
            }
            profileAttempted = true
            await saveServerProfiles(candidate)
            if (operation !== switchOperation.current) {
              await saveServerProfiles(current)
              return null
            }
            if (token) {
              credentialAttempted = true
              await credentialWrites.run(() => setProfileCredential(nextProfile.id, token))
            }
            if (operation !== switchOperation.current) {
              await restoreCredential()
              await saveServerProfiles(current)
              return null
            }
            return candidate
          } catch (cause) {
            await restoreCredential().catch(() => {})
            if (profileAttempted && current) await saveServerProfiles(current).catch(() => {})
            throw cause
          }
        })
        if (!committedState) {
          if (token)
            await revokePhoneSession({
              server: result.httpOrigin,
              token,
              workspaceId: result.workspaceId,
            })
          return
        }
      } catch (cause) {
        if (token) {
          const revoked = await revokePhoneSession({
            server: result.httpOrigin,
            token,
            workspaceId: result.workspaceId,
          })
          const detail = cause instanceof Error ? cause.message : String(cause)
          throw new Error(
            revoked
              ? `Could not save this phone session: ${detail}`
              : `Could not save this phone session, and remote revocation failed. Revoke it from Settings → Account: ${detail}`,
          )
        }
        throw cause
      }
      if (operation !== switchOperation.current) return
      // Cross-server switches clear the transport credential first. Even if a
      // renderer exposes intermediate state, a bearer is never sent to the old
      // or new wrong origin.
      setActiveServerRuntime(undefined, null)
      configureNativeWebSocketCredential(null, null)
      setBearer(null)
      setCloudMove(undefined)
      setHostedReturn(null)
      setSwitched(false)
      setProfileState(committedState)
      setBearer(token)
      setActivation('verified')
      setCredentialReleased(true)
      setEphemeralConfig(null)
      setIncoming(null)
      setSetupOpen(false)
      setActivationFailure(null)
      nativeLinkIntent.current = null
      setReady(true)
      setRevision((value) => value + 1)
    },
    [credentialWrites, profileState, profileWrites],
  )

  useEffect(() => {
    if (!ready || !hostedReturn || hostedReturnConsumed.current === hostedReturn) return
    hostedReturnConsumed.current = hostedReturn
    const current = () => switchOperation.current === hostedReturn.operation
    void (async () => {
      let session: HostedSession | null = null
      try {
        const redeemed = await hostedSignIn.redeem(hostedReturn.link)
        session = redeemed
        if (!current()) return
        // A first sign-in is account-wide. The hosted API cannot answer a
        // workspace status probe until the phone supplies an immutable ID.
        let workspaceName: string | undefined
        let workspaceId = redeemed.workspaceId
        if (!workspaceId) {
          const rows = availableWorkspaces(await accountWorkspaces(redeemed.server, redeemed.token))
          if (!current()) return
          workspaceId =
            rows.length === 1 && rows[0] && rows[0].status !== 'pending'
              ? rows[0].id
              : await new Promise<string | undefined>((choose) =>
                  setWorkspaceChoice({ operation: hostedReturn.operation, rows, choose }),
                )
          if (!current() || !workspaceId) return
          workspaceName = rows.find((row) => row.id === workspaceId)?.slug
          setWorkspaceChoice(undefined)
        }
        const result = { ...redeemed, workspaceId }
        session = result
        const checked = await preflightServer(result.server, workspaceId, undefined, true)
        if (!current()) return
        if (!checked.ok) throw new Error('Could not verify this workspace. Start sign-in again.')
        const status = await fetchAuthStatus(result.server, result.token, result.workspaceId)
        if (!current()) return
        if (!status.authed || !status.userId) {
          if (status.denied === 'not_workspace_member') {
            await revokePhoneSession(result)
            session = null
            if (!current()) return
            setMembershipRefusal({
              reason: 'This account is not a member of this workspace.',
              server: result.server,
              workspaceId: result.workspaceId,
              capabilities: status.capabilities,
            })
            setHostedReturn(null)
            setHandoffStatus('')
            setSetupOpen(false)
            return
          }
          throw new Error('This account cannot enter this workspace.')
        }
        if (status.syncBoundaryId !== workspaceId || checked.workspaceId !== workspaceId)
          throw new Error('The hosted sign-in belongs to another workspace.')
        session = null
        await finishSetup(checked, result.token, status.userId, {
          operation: hostedReturn.operation,
          memberId: status.memberId,
          workspaceName,
        })
        setHandoffStatus('')
      } catch (cause) {
        if (cause instanceof HostedSignInCanceledError) session = cause.session
        if (current()) {
          setHostedReturn(null)
          setLinkError({ message: 'Could not finish sign-in. Start sign-in again.' })
        }
      } finally {
        if (session) await revokePhoneSession(session)
      }
    })()
  }, [ready, hostedReturn, finishSetup])

  const saveOfflineProfile = useCallback(
    async (httpOrigin: string) => {
      const operation = ++switchOperation.current
      if (Platform.OS === 'web') return
      setupOwnsStartup.current = true
      startupLinkGeneration.current += 1
      const now = new Date().toISOString()
      const existing = profileState.profiles.find((row) => row.httpOrigin === httpOrigin)
      const nextProfile: ServerProfile = existing
        ? {
            ...existing,
            httpOrigin,
            transport: classifyServerTransport(httpOrigin),
            updatedAt: now,
          }
        : {
            id: createProfileId(),
            name: defaultProfileName(httpOrigin),
            httpOrigin,
            mode: 'protected',
            transport: classifyServerTransport(httpOrigin),
            createdAt: now,
            updatedAt: now,
          }
      const committed = await profileWrites.run(async () => {
        if (operation !== switchOperation.current) return null
        const current = await loadServerProfiles()
        const durableExisting = current.profiles.find((row) => row.id === nextProfile.id)
        const durableNextProfile: ServerProfile = durableExisting
          ? {
              ...durableExisting,
              httpOrigin,
              transport: classifyServerTransport(httpOrigin),
              updatedAt: now,
            }
          : nextProfile
        const candidate: ServerProfileState = {
          activeProfileId: durableNextProfile.id,
          profiles: durableExisting
            ? current.profiles.map((row) =>
                row.id === durableExisting.id ? durableNextProfile : row,
              )
            : [...current.profiles, durableNextProfile],
        }
        await saveServerProfiles(candidate)
        if (operation === switchOperation.current) return candidate
        await saveServerProfiles(current)
        return null
      })
      if (!committed || operation !== switchOperation.current) return
      setBearer(null)
      setProfileState(committed)
      setSetupOpen(false)
      setCredentialReleased(false)
      nativeLinkIntent.current = null
      setReady(true)
      setActivationFailure({
        title: 'Server saved for later',
        detail:
          'No credential was stored or sent. Retry when this phone can reach the secure server.',
      })
    },
    [profileState, profileWrites],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: credentialOwnerRevision deliberately rebinds credential callbacks to switchOperation.current after same-profile intents.
  const context = useMemo<ServerProfileContextValue | null>(() => {
    if (!profile || !config) return null
    const credentialOwnerOperation = switchOperation.current
    return {
      profile,
      profiles: profileState.profiles,
      config,
      bearer,
      activation,
      runtimeKey: `${profile.id}:${revision}`,
      offerHostedMove: (move) => {
        if (
          Platform.OS === 'web' ||
          config.override ||
          !bearer ||
          profile.signedOut ||
          profile.mode !== 'protected' ||
          profile.httpOrigin !== move.notice.source ||
          profile.id !== move.profileId ||
          profile.memberId !== move.text.memberId ||
          switchOperation.current !== credentialOwnerOperation ||
          switchInFlight.current
        )
          return
        setCloudMove(move)
      },
      isEphemeralOverride: config.override,
      beginAddServer: () => {
        setIncoming(null)
        setLinkError(null)
        setSetupOpen(true)
      },
      switchProfile: async (profileId) => {
        if (config.override || profileId === profile.id || switchInFlight.current) return
        const selected = profileState.profiles.find((row) => row.id === profileId)
        if (!selected) return
        switchInFlight.current = true
        const operation = ++switchOperation.current
        const priorBearer = bearer
        setActiveServerRuntime(undefined, null)
        configureNativeWebSocketCredential(null, null)
        setBearer(null)
        setCredentialReleased(false)
        try {
          const selectedAccount = await activateServerProfile({
            profile: selected,
            profiles: { ...mobileServerProfiles, loadServerProfiles, saveServerProfiles },
            credentials: mobileAccountCredentials,
            preflight: () => preflightSavedProfile(selected),
            profileWrites,
            credentialWrites,
            isCurrent: () => operation === switchOperation.current,
          })
          setProfileState(selectedAccount.state)
          setBearer(selectedAccount.bearer)
          setActivation(selectedAccount.activation)
          setActivationFailure(null)
          setCredentialReleased(true)
          setRevision((value) => value + 1)
        } catch (cause) {
          if (cause instanceof StaleCredentialOwnerError) return
          if (operation === switchOperation.current) {
            setBearer(priorBearer)
            setCredentialReleased(true)
          }
          throw cause
        } finally {
          switchInFlight.current = false
          if (savedProfileRestartPending.current) {
            savedProfileRestartPending.current = false
            setActivationRetry((value) => value + 1)
          }
        }
      },
      renameProfile: async (profileId, name) => {
        const clean = name.trim().slice(0, 120)
        if (!clean || config.override) return
        const now = new Date().toISOString()
        await persistState({
          ...profileState,
          profiles: profileState.profiles.map((row) =>
            row.id === profileId ? { ...row, name: clean, updatedAt: now } : row,
          ),
        })
      },
      removeProfile: async (profileId) => {
        if (Platform.OS === 'web') {
          forgetSignedInReplicas()
          await mobileBrowserAccounts(
            config.httpOrigin,
            config.workspaceId,
            config.workspaceSlug,
          ).remove()
          setRevision((value) => value + 1)
          return
        }
        if (config.override) return
        switchOperation.current += 1
        const removed = profileState.profiles.find((row) => row.id === profileId)
        if (!removed) return
        const removedState = await profileWrites.run(() =>
          removeServerProfile({
            profile: removed,
            profiles: { ...mobileServerProfiles, loadServerProfiles, saveServerProfiles },
            erasePrincipal: mobileAccountEraser.erase,
            credentials: {
              ...mobileAccountCredentials,
              remove: (id) => credentialWrites.run(() => deleteProfileCredential(id)),
            },
          }),
        )
        const profiles = removedState.profiles
        const nextId = removedState.activeProfileId
        let next: ServerProfileState = removedState
        if (profileState.activeProfileId !== profileId) {
          await profileWrites.run(() => saveServerProfiles(next))
          setProfileState(next)
          return
        }
        setActiveServerRuntime(undefined, null)
        configureNativeWebSocketCredential(null, null)
        setBearer(null)
        setCredentialReleased(false)
        const selected = profiles.find((row) => row.id === nextId)
        let nextCredential: string | null = null
        if (selected) {
          const result = await preflightSavedProfile(selected)
          if (!result.ok) {
            if (canOpenProfileOffline(selected, result.kind)) {
              await profileWrites.run(() => saveServerProfiles(next))
              setProfileState(next)
              setBearer(null)
              setActivation('offline-cache')
              setCredentialReleased(true)
              setRevision((value) => value + 1)
              return
            }
            await profileWrites.run(() => saveServerProfiles(next))
            setProfileState(next)
            setActivationFailure({ title: result.title, detail: result.detail })
            return
          }
          if (selected.instanceId && selected.instanceId !== result.instanceId) {
            await profileWrites.run(() => saveServerProfiles(next))
            setProfileState(next)
            setActivationFailure(profileReplacementFailure(selected))
            return
          }
          nextCredential = await credentialWrites.run(() => getProfileCredential(selected.id))
          const validated: ServerProfile = {
            ...selected,
            httpOrigin: result.httpOrigin,
            instanceId: result.instanceId,
            ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
            mode: result.mode,
            transport: result.transport,
            updatedAt: new Date().toISOString(),
          }
          next = {
            activeProfileId: validated.id,
            profiles: profiles.map((row) => (row.id === validated.id ? validated : row)),
          }
          await profileWrites.run(() => saveServerProfiles(next))
        } else {
          await profileWrites.run(() => saveServerProfiles(next))
        }
        setProfileState(next)
        setBearer(nextCredential)
        setActivation('verified')
        setCredentialReleased(next.activeProfileId !== null)
        setRevision((value) => value + 1)
      },
      updateCredential: async (token) => {
        if (
          switchOperation.current !== credentialOwnerOperation ||
          activeProfileIdRef.current !== profile.id
        ) {
          throw new StaleCredentialOwnerError()
        }
        const operation = ++switchOperation.current
        if (Platform.OS !== 'web' && !config.override) {
          await credentialWrites.run(() =>
            replaceCredentialForOwner({
              token,
              isCurrent: () =>
                switchOperation.current === operation && activeProfileIdRef.current === profile.id,
              read: () => getProfileCredential(profile.id),
              write: (next) => setProfileCredential(profile.id, next),
              remove: () => deleteProfileCredential(profile.id),
            }),
          )
        }
        if (switchOperation.current !== operation || activeProfileIdRef.current !== profile.id) {
          throw new StaleCredentialOwnerError()
        }
        if (token === null && Platform.OS !== 'web' && !config.override) {
          const next = await profileWrites.run(() =>
            clearProfileIdentity(
              { ...mobileServerProfiles, loadServerProfiles, saveServerProfiles },
              profile.id,
              () =>
                switchOperation.current === operation && activeProfileIdRef.current === profile.id,
            ),
          )
          setProfileState(next)
        }
        setBearer(token)
        setActivation('verified')
        setCredentialReleased(true)
        setRevision((value) => value + 1)
      },
      recordUser: async (userId, identity) => {
        if (Platform.OS === 'web') {
          const principal = replicaNamespaceKey(identity)
          const recorded = await mobileBrowserAccounts(
            config.httpOrigin,
            config.workspaceId,
            config.workspaceSlug,
          ).recordPrincipal(
            principal,
            () =>
              switchOperation.current === credentialOwnerOperation &&
              activeProfileIdRef.current === profile.id,
          )
          if (recorded) rememberSignedInReplica(principal)
          return
        }
        if (
          (profile.userId === userId &&
            profile.syncBoundaryId === identity.syncBoundaryId &&
            profile.memberId === identity.memberId &&
            !profile.signedOut) ||
          config.override
        )
          return
        if (
          switchOperation.current !== credentialOwnerOperation ||
          activeProfileIdRef.current !== profile.id
        ) {
          return
        }
        const next = await profileWrites.run(async () => {
          // Merge only this principal into the latest durable profile list.
          // A handoff or pairing write may have changed the active owner while
          // this call waited; its activeProfileId must never be restored from
          // this context's older closure.
          const current = await loadServerProfiles()
          const currentProfile = current.profiles.find((row) => row.id === profile.id)
          if (
            !currentProfile ||
            currentProfile.httpOrigin !== profile.httpOrigin ||
            currentProfile.instanceId !== profile.instanceId
          ) {
            return null
          }
          const merged: ServerProfileState = {
            ...current,
            profiles: current.profiles.map((row) =>
              row.id === profile.id
                ? {
                    ...row,
                    userId,
                    ...identity,
                    signedOut: undefined,
                    updatedAt: new Date().toISOString(),
                  }
                : row,
            ),
          }
          await saveServerProfiles(merged)
          return merged
        })
        if (next?.activeProfileId === profile.id && activeProfileIdRef.current === profile.id) {
          setProfileState(next)
        }
      },
      moveServer: async (origin) => {
        if (Platform.OS === 'web' || config.override) {
          throw new Error('this client does not move its saved server')
        }
        await moveProfile(profile.id, origin)
      },
      saveServerIdentity: async (identity: ServerIdentity) => {
        if (Platform.OS === 'web' || config.override) return
        const next = await profileWrites.run(async () => {
          const current = await loadServerProfiles()
          const row = current.profiles.find((candidate) => candidate.id === profile.id)
          // Learned at THIS origin: never write it onto a profile that moved meanwhile.
          if (!row || row.httpOrigin !== profile.httpOrigin) return null
          const updated = withProfileServerIdentity(current, profile.id, identity)
          if (updated === current) return null
          await saveServerProfiles(updated)
          return updated
        })
        if (next) {
          setProfileState((state) => ({
            ...state,
            profiles: state.profiles.map((row) =>
              row.id === profile.id
                ? {
                    ...row,
                    installationId: identity.installationId,
                    installationPublicKey: identity.installationPublicKey,
                  }
                : row,
            ),
          }))
        }
      },
      revalidateOfflineProfile: async () => {
        if (activation !== 'offline-cache' || revalidationInFlight.current) return
        const operation = switchOperation.current
        revalidationInFlight.current = true
        try {
          let target = profile
          let result = await preflightSavedProfile(profile)
          if (operation !== switchOperation.current) return
          if (
            !result.ok &&
            result.move &&
            !profile.signedOut &&
            profile.memberId &&
            profile.syncBoundaryId &&
            profile.mode === 'protected' &&
            (await getProfileCredential(profile.id))
          ) {
            const move = await savedPhoneMove(profile, result.move)
            if (operation === switchOperation.current) setCloudMove(move)
            return
          }
          if (!result.ok && result.kind === 'unreachable') {
            const found = await locateMovedServer(profile).catch(() => undefined)
            if (operation !== switchOperation.current) return
            if (found) {
              target = await moveProfile(profile.id, found)
              if (operation !== switchOperation.current) return
              result = await preflightSavedProfile(target)
              if (operation !== switchOperation.current) return
            }
          }
          if (!result.ok) {
            if (result.kind !== 'unreachable') {
              setCredentialReleased(false)
              setActivationFailure({ title: result.title, detail: result.detail })
            }
            return
          }
          if (profile.instanceId && profile.instanceId !== result.instanceId) {
            setCredentialReleased(false)
            setActivationFailure(profileReplacementFailure(profile))
            return
          }
          const validated: ServerProfile = {
            ...target,
            httpOrigin: result.httpOrigin,
            instanceId: result.instanceId,
            ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}),
            mode: result.mode,
            transport: result.transport,
            updatedAt: new Date().toISOString(),
          }
          const credential = await credentialWrites.run(() => getProfileCredential(profile.id))
          if (operation !== switchOperation.current) return
          setProfileState((current) => ({
            ...current,
            profiles: current.profiles.map((row) => (row.id === profile.id ? validated : row)),
          }))
          setBearer(credential)
          setActivation('verified')
          setCredentialReleased(true)
          setRevision((value) => value + 1)
        } finally {
          revalidationInFlight.current = false
        }
      },
    }
  }, [
    activation,
    bearer,
    config,
    credentialOwnerRevision,
    credentialWrites,
    moveProfile,
    persistState,
    profile,
    profileState,
    profileWrites,
    revision,
  ])

  // Profile selection must happen OUTSIDE AuthGate: the requested saved profile
  // may be signed out, so its authenticated client tree cannot mount until this
  // gate selects it. The existing switch path owns preflight, credential
  // clearing, and the POD-1812 owner fence; this effect only chooses its exact
  // origin + instance target and leaves authentication/replica proof downstream.
  useEffect(() => {
    if (!ready || !pendingHandoff.request) return
    const fallback = (reason: Parameters<typeof mobileHandoffFallbackStatus>[0]): void => {
      consumePendingMobileHandoff(pendingHandoff.id)
      setHandoffStatus(mobileHandoffFallbackStatus(reason))
      router.replace('/work')
      if (!credentialReleased) restartSavedProfile()
    }
    if (pendingHandoff.request.kind === 'unscoped') {
      fallback('unscoped')
      return
    }
    if (pendingHandoff.request.kind === 'navigation') {
      if (activationFailure) fallback('identity-unverified')
      else if (credentialReleased) {
        markPendingMobileHandoffProfileSelected(pendingHandoff.id)
        setHandoffStatus('')
      }
      return
    }
    const selected = matchingMobileHandoffProfile(
      pendingHandoff.request,
      profileState.profiles,
      profile?.id ?? profileState.activeProfileId,
    )
    if (!selected) {
      fallback('profile-unavailable')
      return
    }
    // A link captured during an older profile switch belongs to a newer
    // generation. Keep it claimed outside the authenticated host until that
    // switch settles, then this effect reruns and selects the latest target.
    if (switchInFlight.current) {
      setHandoffStatus('Opening the matching saved server.')
      return
    }
    if (selected.id !== profile?.id) {
      if (!context || handoffSwitchingRequest.current === pendingHandoff.id) return
      handoffSwitchingRequest.current = pendingHandoff.id
      setHandoffStatus('Opening the matching saved server.')
      void context
        .switchProfile(selected.id)
        .catch(() => {
          if (pendingMobileHandoffSnapshot().id !== pendingHandoff.id) return
          fallback('identity-unverified')
        })
        .finally(() => {
          if (handoffSwitchingRequest.current === pendingHandoff.id) {
            handoffSwitchingRequest.current = null
          }
        })
      return
    }
    if (activationFailure) fallback('identity-unverified')
    else if (credentialReleased) {
      markPendingMobileHandoffProfileSelected(pendingHandoff.id)
      setHandoffStatus('')
    }
  }, [
    activationFailure,
    context,
    credentialReleased,
    pendingHandoff,
    profile?.id,
    profileState.activeProfileId,
    profileState.profiles,
    ready,
    restartSavedProfile,
  ])

  // A newer pairing link must be able to replace and cancel a withheld cold
  // handoff even while the older profile write is still draining.
  if (ready) {
    startupTiming.mark('profile.ready')
    startupTiming.context({ activation })
  }
  if (membershipRefusal) {
    return (
      <LaunchReadyView screen="membership-denied">
        <MembershipDeniedView
          reason={membershipRefusal.reason}
          workspaceId={membershipRefusal.workspaceId}
          server={membershipRefusal.server}
          capabilities={membershipRefusal.capabilities}
        />
      </LaunchReadyView>
    )
  }
  if (!ready && !setupOpen) return <WorkspaceLoading />
  if (cloudMove && !setupOpen) {
    const { notice } = cloudMove
    return (
      <LaunchReadyView screen="server-unavailable">
        <HandoffStatus text={handoffStatus} />
        <HostedMoveNotice
          notice={notice}
          switched={switched}
          savedText={cloudMove.text !== undefined}
          onConfirm={async (server) => {
            const operation = ++switchOperation.current
            // Custom deployments can serve accounts separately from the API.
            // Discover the page without the old credential, before erasing anything.
            const capabilities =
              server === hostedBuild.hostedOrigins.api
                ? undefined
                : (await fetchSignInOptions(server)).capabilities
            if (operation !== switchOperation.current) return
            const page = hostedSignInPage(
              server,
              capabilities && accountPageUrl(capabilities, 'sign-in'),
            )
            if (!switched && cloudMove.text) {
              clearUntrustedNativeCredentials()
              setCredentialReleased(false)
              const next = await profileWrites.run(() =>
                switchPhoneToCloud(cloudMove, {
                  profiles: { ...mobileServerProfiles, loadServerProfiles, saveServerProfiles },
                  credentials: {
                    ...mobileAccountCredentials,
                    remove: (id) => credentialWrites.run(() => deleteProfileCredential(id)),
                  },
                  erasePrincipal: mobileAccountEraser.erase,
                  newId: createProfileId,
                }),
              )
              if (operation !== switchOperation.current) return
              setProfileState(next)
              setSwitched(true)
            }
            await hostedSignIn.begin(server, page.href, notice.workspaceId)
          }}
        />
      </LaunchReadyView>
    )
  }
  if (activationFailure && !setupOpen) {
    return (
      <LaunchReadyView screen="server-unavailable">
        <HandoffStatus text={handoffStatus} />
        <ActivationFailureView
          failure={activationFailure}
          onRetry={() => {
            setActivationFailure(null)
            setReady(false)
            setActivationRetry((value) => value + 1)
          }}
          onPairAnother={() => {
            setIncoming(null)
            setSetupOpen(true)
          }}
          onForget={async () => {
            if (!profile) return
            switchOperation.current += 1
            const next: ServerProfileState = config?.override
              ? { profiles: [], activeProfileId: null }
              : await profileWrites.run(() =>
                  removeServerProfile({
                    profile,
                    profiles: { ...mobileServerProfiles, loadServerProfiles, saveServerProfiles },
                    credentials: {
                      ...mobileAccountCredentials,
                      remove: (id) => credentialWrites.run(() => deleteProfileCredential(id)),
                    },
                    erasePrincipal: mobileAccountEraser.erase,
                  }),
                )
            // This recovery path deliberately does not call logout: identity
            // preflight failed, so the saved bearer must never reach whatever
            // now answers at the old origin.
            setActiveServerRuntime(undefined, null)
            configureNativeWebSocketCredential(null, null)
            setBearer(null)
            setCredentialReleased(false)
            if (next.activeProfileId) {
              setReady(false)
            }
            setEphemeralConfig(null)
            setProfileState(next)
            setActivationFailure(null)
            if (next.activeProfileId) {
              setActivationRetry((value) => value + 1)
            }
          }}
        />
      </LaunchReadyView>
    )
  }
  const cancelSetup = () => {
    switchOperation.current += 1
    setCredentialOwnerRevision((value) => value + 1)
    setHostedReturn(null)
    void hostedSignIn.cancel().catch(() => {})
    setHandoffStatus('')
    setIncoming(null)
    setSetupOpen(false)
    setLinkError(null)
    if (Platform.OS !== 'web' && !credentialReleased) restartSavedProfile()
  }
  const setup =
    !profile || !config || setupOpen ? (
      <LaunchReadyView screen="server-setup">
        {workspaceChoice && workspaceChoice.operation === hostedReturn?.operation ? (
          <ScrollView
            style={styles.setup}
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={styles.setupContent}
          >
            <Text style={styles.eyebrow}>PODIUM CLOUD</Text>
            <Text style={styles.setupTitle} accessibilityRole="header">
              Your workspaces
            </Text>
            <Text style={styles.setupBody}>
              {workspaceChoice.rows.length
                ? 'Choose a workspace to open on this phone.'
                : 'Ask a workspace owner for an invitation or sign in with another account.'}
            </Text>
            <WorkspaceChoices rows={workspaceChoice.rows} onChoose={workspaceChoice.choose} />
            <SecondaryButton label="Cancel" onPress={cancelSetup} />
          </ScrollView>
        ) : hostedReturn ? (
          <View style={styles.recovery}>
            <ActivityIndicator color={color.accentTint} />
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.setupBody, { textAlign: 'center' }]}
            >
              Finishing sign-in…
            </Text>
            <SecondaryButton label="Cancel" onPress={cancelSetup} />
          </View>
        ) : (
          <>
            <HandoffStatus text={handoffStatus} />
            <PairingSetup
              incoming={incoming}
              initialError={linkError}
              canCancel={profile !== null}
              onCancel={cancelSetup}
              onPairingStart={() => {
                switchOperation.current += 1
                setCredentialOwnerRevision((value) => value + 1)
                setHostedReturn(null)
                setHandoffStatus('')
                void hostedSignIn.cancel().catch(() => {})
              }}
              onComplete={finishSetup}
              onSaveOffline={saveOfflineProfile}
            />
          </>
        )}
      </LaunchReadyView>
    ) : null
  if (!profile || !config || (setupOpen && (Platform.OS === 'web' || !credentialReleased))) {
    return setup
  }
  // `ready` also lets gate-owned fallback effects run with a saved profile but
  // no activated runtime. Keep readiness, auth and route readers unmounted
  // until that runtime is available, including while switching profiles.
  if (Platform.OS !== 'web' && !credentialReleased) return <WorkspaceLoading />
  return (
    <ServerProfileContext.Provider value={context}>
      <View style={styles.fill} key={context?.runtimeKey}>
        <HandoffStatus text={setupOpen ? '' : handoffStatus} />
        {config.override ? (
          <View style={styles.overrideBanner}>
            <Text style={styles.overrideText}>SERVER OVERRIDE · NOT SAVED</Text>
          </View>
        ) : null}
        {children}
      </View>
      {/* Keep the activated navigator mounted: replacing it with setup resets
          NativeTabs to Work and loses the presenting Servers stack on Cancel. */}
      {setupOpen ? (
        <Modal visible presentationStyle="fullScreen" onRequestClose={cancelSetup}>
          {setup}
        </Modal>
      ) : null}
    </ServerProfileContext.Provider>
  )
}

function HandoffStatus({ text }: { text: string }) {
  useEffect(() => {
    if (Platform.OS === 'ios' && text) AccessibilityInfo.announceForAccessibility(text)
  }, [text])
  return text ? (
    <Text role="status" accessibilityLiveRegion="polite" style={styles.srStatus}>
      {text}
    </Text>
  ) : null
}

function ActivationFailureView({
  failure,
  onRetry,
  onPairAnother,
  onForget,
}: {
  failure: ActivationFailure
  onRetry(): void
  onPairAnother(): void
  onForget(): Promise<void>
}) {
  const [confirmForget, setConfirmForget] = useState(false)
  const [forgetting, setForgetting] = useState(false)
  const [forgetError, setForgetError] = useState<string | null>(null)

  const forgetLocally = async () => {
    if (forgetting) return
    setForgetting(true)
    setForgetError(null)
    try {
      await onForget()
    } catch (error) {
      setForgetError(error instanceof Error ? error.message : String(error))
      setForgetting(false)
    }
  }

  return (
    <View style={styles.recovery} accessibilityLiveRegion="polite">
      <Text style={styles.eyebrow}>SERVER CONNECTION PAUSED</Text>
      <Text style={styles.setupTitle}>{failure.title}</Text>
      <Text style={styles.setupBody}>{failure.detail}</Text>
      {confirmForget ? (
        <View style={styles.serverCard} accessibilityLiveRegion="polite">
          <Text style={styles.serverName}>Forget locally only?</Text>
          <Text style={styles.setupBody}>
            Podium cannot safely contact or trust this server, so its remote mobile session may
            remain active. The saved bearer will not be sent. Revoke the session later from Settings
            → Account on another signed-in client.
          </Text>
          <PrimaryButton
            label={forgetting ? 'Forgetting…' : 'Forget locally'}
            onPress={() => void forgetLocally()}
            disabled={forgetting}
          />
          <SecondaryButton
            label="Keep server"
            onPress={() => {
              setConfirmForget(false)
              setForgetError(null)
            }}
            disabled={forgetting}
          />
          {forgetError ? (
            <Text
              style={styles.errorText}
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
            >
              {forgetError}
            </Text>
          ) : null}
        </View>
      ) : (
        <>
          <PrimaryButton label="Retry safely" onPress={onRetry} />
          <SecondaryButton label="Pair another server" onPress={onPairAnother} />
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Forget this saved server"
            style={styles.forgetButton}
            onPress={() => setConfirmForget(true)}
          >
            <Text style={styles.linkText}>Forget this server</Text>
          </PressableScale>
        </>
      )}
    </View>
  )
}

type SetupStep = 'welcome' | 'scan' | 'manual' | 'checking' | 'confirm' | 'claiming' | 'waiting'

function PairingSetup({
  incoming,
  initialError,
  canCancel,
  onCancel,
  onComplete,
  onSaveOffline,
  onPairingStart,
}: {
  incoming: MobilePairingEnvelope | null
  initialError: { message: string } | null
  canCancel: boolean
  onPairingStart(): void
  onCancel(): void
  onComplete(
    result: Extract<ServerPreflight, { ok: true }>,
    bearer: string | null,
    userId?: string,
  ): Promise<void>
  onSaveOffline(httpOrigin: string): Promise<void>
}) {
  const [step, setStep] = useState<SetupStep>(incoming ? 'checking' : 'welcome')
  const [manual, setManualValue] = useState('')
  const checkRevision = useRef(0)
  const [deviceName, setDeviceName] = useState(
    Platform.OS === 'ios'
      ? 'My iPhone'
      : Platform.OS === 'android'
        ? 'My Android phone'
        : 'My phone',
  )
  const [deviceId] = useState(() => createProfileId())
  const [envelope, setEnvelope] = useState(incoming)
  const [preflight, setPreflight] = useState<Extract<ServerPreflight, { ok: true }> | null>(null)
  const [claim, setClaim] = useState<PairingClaim | null>(null)
  const [error, setError] = useState<string | null>(initialError?.message ?? null)
  const [offlineCandidate, setOfflineCandidate] = useState<string | null>(null)
  const manualSubmitInFlight = useRef(false)
  const connectInFlight = useRef(false)

  const returnToWelcome = () => {
    checkRevision.current += 1
    setError(null)
    setOfflineCandidate(null)
    setStep('welcome')
  }

  const check = useCallback(async (origin: string, nextEnvelope: MobilePairingEnvelope | null) => {
    const revision = ++checkRevision.current
    setStep('checking')
    setError(null)
    setOfflineCandidate(null)
    try {
      const result = await preflightServer(origin, nextEnvelope?.workspaceId)
      if (revision !== checkRevision.current) return
      if (!result.ok) {
        pairingLog.warn('pairing server check failed', { kind: result.kind, title: result.title })
        setError(`${result.title}\n${result.detail}`)
        if (
          !nextEnvelope &&
          result.kind === 'unreachable' &&
          (result.transport === 'trusted-https' || result.transport === 'tailscale-serve')
        ) {
          setOfflineCandidate(normalizeManualServer(origin))
        }
        setStep(nextEnvelope ? 'welcome' : 'manual')
        return
      }
      if (nextEnvelope?.instanceId && nextEnvelope.instanceId !== result.instanceId) {
        setError(
          'This code belongs to a different server instance at the same address. Create a new code.',
        )
        setStep('welcome')
        return
      }
      if (nextEnvelope?.workspaceId && nextEnvelope.workspaceId !== result.workspaceId) {
        setError(
          'This code belongs to a different workspace at the same address. Create a new code.',
        )
        setStep('welcome')
        return
      }
      if (nextEnvelope?.mode === 'pair' && result.mode !== 'protected') {
        setError(
          'This protected pairing code no longer matches the server mode. Create a new code.',
        )
        setStep('welcome')
        return
      }
      setEnvelope(nextEnvelope)
      // The envelope names the installation (POD-5921): saved with the profile
      // so it can follow this server when its address changes.
      setPreflight(withPairingIdentity(result, nextEnvelope))
      setStep('confirm')
    } catch (cause) {
      if (revision !== checkRevision.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
      setStep(nextEnvelope ? 'welcome' : 'manual')
    }
  }, [])

  const setManual = (value: string) => {
    // A queued native edit may arrive after a check started hiding the input.
    // That check's result belongs to the old value, even if it finishes later.
    checkRevision.current += 1
    setManualValue(value)
    setError(null)
    setOfflineCandidate(null)
    setStep('manual')
  }

  // Once per delivered envelope: StrictMode's dev double-effect and a repeated
  // render must not re-run the server check for the same link (POD-2364).
  const checkedIncoming = useRef<MobilePairingEnvelope | null>(null)
  useEffect(() => {
    if (!incoming || checkedIncoming.current === incoming) return
    checkedIncoming.current = incoming
    void check(incoming.serverUrl, incoming)
  }, [check, incoming])

  useEffect(() => {
    if (initialError) setError(initialError.message)
  }, [initialError])

  useEffect(() => {
    if (step !== 'waiting' || !claim || !preflight) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const result = await pollMobilePairing(
          preflight.httpOrigin,
          claim,
          Platform.OS === 'web' ? 'web' : 'native',
        )
        if (!alive) return
        if (result.status === 'pending') {
          timer = setTimeout(() => void poll(), 1_500)
        } else if (result.status === 'denied') {
          if (envelope?.mode === 'pair') forgetMobilePairingClaim(envelope.pairCode)
          setError(result.reason)
          setStep('confirm')
        } else {
          await onComplete(preflight, result.bearer, result.userId)
        }
      } catch (cause) {
        if (alive) {
          setError(cause instanceof Error ? cause.message : String(cause))
          setStep('confirm')
        }
      }
    }
    void poll()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [claim, envelope, onComplete, preflight, step])

  const scan = (raw: string, failedStep: 'welcome' | 'manual' = 'welcome') => {
    try {
      const parsed = parsePairingLink(raw)
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
      return check(parsed.envelope.serverUrl, parsed.envelope)
    } catch (cause) {
      // Open mode's QR is intentionally URL-only: no secret, claim, approval,
      // or envelope is meaningful when network reachability already grants the
      // open principal. It still passes the same preflight and warning policy.
      try {
        const url = new URL(raw)
        if (
          (url.protocol !== 'http:' && url.protocol !== 'https:') ||
          url.username ||
          url.password ||
          url.pathname !== '/mobile' ||
          url.search ||
          url.hash
        ) {
          throw cause
        }
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
        return check(url.origin, null)
      } catch {
        setError(cause instanceof Error ? cause.message : String(cause))
        setStep(failedStep)
      }
    }
  }

  const submitManual = async () => {
    if (step !== 'manual' || manualSubmitInFlight.current) return
    manualSubmitInFlight.current = true
    try {
      const value = manual.trim()
      // A pasted pairing link (podium://pair…, …/mobile#pair=…) takes
      // the same path as a scanned code instead of the origin check.
      if (isPastedPairingLink(value)) {
        await scan(value, 'manual')
      } else {
        await check(normalizeManualServer(value), null)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      manualSubmitInFlight.current = false
    }
  }

  if (step === 'scan')
    return <PairingScanner onScanned={(raw) => scan(raw)} onCancel={returnToWelcome} />

  const connect = async () => {
    if (!preflight || connectInFlight.current) return
    connectInFlight.current = true
    try {
      if (!envelope || envelope.mode === 'open') {
        await onComplete(preflight, null)
        return
      }
      setStep('claiming')
      setError(null)
      const nextClaim = await claimMobilePairing(
        envelope,
        deviceId,
        deviceName.trim().slice(0, 120) || 'My phone',
        Platform.OS,
      )
      setClaim(nextClaim)
      setStep('waiting')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setStep('confirm')
    } finally {
      connectInFlight.current = false
    }
  }

  if (step === 'welcome')
    return (
      <PairingWelcome
        canCancel={canCancel}
        error={error}
        onCancel={onCancel}
        onHostedBegin={onPairingStart}
        onScan={() => {
          onPairingStart()
          setStep('scan')
        }}
        onManual={() => {
          onPairingStart()
          setStep('manual')
        }}
      />
    )

  return (
    <KeyboardAvoidingRoot
      style={styles.setup}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      automaticOffset
    >
      <ScrollView contentContainerStyle={styles.setupContent} keyboardShouldPersistTaps="handled">
        {canCancel ? (
          <PressableScale
            style={styles.cancelSetup}
            onPress={onCancel}
            accessibilityRole="button"
            accessibilityLabel="Cancel server setup"
          >
            <Text style={styles.linkText}>Cancel</Text>
          </PressableScale>
        ) : null}
        <Text style={styles.eyebrow}>PODIUM MOBILE</Text>
        <Text style={styles.setupTitle}>
          {step === 'waiting' ? 'Confirm on your computer' : 'Connect to your Podium'}
        </Text>
        {step === 'manual' ? (
          <>
            <Text style={styles.setupBody}>Enter the address your phone can reach.</Text>
            <TextInput
              accessibilityLabel="Server address"
              style={styles.urlInput}
              value={manual}
              onChangeText={setManual}
              onSubmitEditing={submitManual}
              placeholder="https://podium.example"
              placeholderTextColor={color.textMicro}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="go"
            />
            <PrimaryButton label="Check server" onPress={submitManual} />
            <SecondaryButton label="Back" onPress={returnToWelcome} />
          </>
        ) : null}
        {step === 'checking' || step === 'claiming' ? (
          <View style={styles.busy}>
            <ActivityIndicator color={color.workingText} />
            <Text style={styles.setupBody}>
              {step === 'checking'
                ? 'Checking server and transport…'
                : 'Claiming this one-time code…'}
            </Text>
          </View>
        ) : null}
        {step === 'confirm' && preflight ? (
          <>
            <View style={styles.serverCard}>
              <Text style={styles.serverName}>{defaultProfileName(preflight.httpOrigin)}</Text>
              <Text style={styles.serverOrigin}>{preflight.httpOrigin}</Text>
              <Text
                style={[styles.grade, preflight.transport === 'insecure-lan' && styles.warning]}
              >
                {preflight.transport === 'tailscale-serve'
                  ? 'PRIVATE · TAILSCALE HTTPS'
                  : preflight.transport === 'trusted-https'
                    ? 'TRUSTED HTTPS'
                    : 'INSECURE LAN · OPEN MODE ONLY'}
              </Text>
            </View>
            {envelope?.mode === 'pair' ? (
              <TextInput
                style={styles.urlInput}
                value={deviceName}
                onChangeText={setDeviceName}
                accessibilityLabel="Device name"
              />
            ) : null}
            {preflight.transport === 'insecure-lan' ? (
              <Text style={styles.warningText}>
                Anyone on this network may read Podium traffic. No password or pairing credential
                will be sent.
              </Text>
            ) : null}
            <PrimaryButton
              label={
                preflight.transport === 'insecure-lan'
                  ? 'Connect insecurely'
                  : envelope?.mode === 'pair'
                    ? 'Request approval'
                    : 'Connect'
              }
              onPress={() => void connect()}
            />
            <SecondaryButton label="Back" onPress={returnToWelcome} />
          </>
        ) : null}
        {step === 'waiting' && claim ? (
          <>
            <View
              style={styles.phrase}
              accessible
              accessibilityLabel={`Confirmation words: ${claim.phrase.join(', ')}`}
              accessibilityLiveRegion="polite"
            >
              {claim.phrase.map((word, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the phrase is a fixed, never-reordered word list, and words can repeat
                <Text key={`${index}:${word}`} style={styles.phraseText}>
                  {word}
                </Text>
              ))}
            </View>
            <Text style={styles.setupBody}>
              Confirm these exact words on your computer, then approve this phone.
            </Text>
            <ActivityIndicator color={color.workingText} />
            <SecondaryButton label="Cancel" onPress={returnToWelcome} />
          </>
        ) : null}
        {offlineCandidate ? (
          <SecondaryButton
            label="Save for later"
            onPress={() => void onSaveOffline(offlineCandidate)}
          />
        ) : null}
        {error ? (
          <Text
            style={styles.errorText}
            accessibilityRole="alert"
            accessibilityLiveRegion="assertive"
          >
            {error}
          </Text>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingRoot>
  )
}

function PrimaryButton({
  label,
  onPress,
  disabled = false,
}: {
  label: string
  onPress(): void
  disabled?: boolean
}) {
  return (
    <PressableScale
      style={[styles.primary, disabled && styles.buttonDisabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={label}
    >
      <Text style={styles.primaryText}>{label}</Text>
    </PressableScale>
  )
}

function SecondaryButton({
  label,
  onPress,
  disabled = false,
}: {
  label: string
  onPress(): void
  disabled?: boolean
}) {
  return (
    <PressableScale
      style={[styles.secondary, disabled && styles.buttonDisabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={label}
    >
      <Text style={styles.secondaryText}>{label}</Text>
    </PressableScale>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1, minHeight: 0 },
  srStatus: { position: 'absolute', width: 1, height: 1, overflow: 'hidden' },
  overrideBanner: { backgroundColor: color.needsYou, paddingVertical: 4, flexShrink: 0 },
  overrideText: {
    color: color.onAccent,
    ...sans(700),
    fontSize: font.micro,
    letterSpacing: 1,
    textAlign: 'center',
    paddingHorizontal: 16,
  },
  setup: { flex: 1, backgroundColor: color.bg },
  recovery: {
    flex: 1,
    justifyContent: 'center',
    padding: space.xl,
    gap: space.lg,
    maxWidth: 560,
    width: '100%',
    alignSelf: 'center',
  },
  setupContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: space.xl,
    gap: space.lg,
    maxWidth: 560,
    width: '100%',
    alignSelf: 'center',
  },
  cancelSetup: {
    position: 'absolute',
    top: 54,
    right: 24,
    zIndex: 2,
    minHeight: 44,
    justifyContent: 'center',
  },
  linkText: { color: color.accentTint, ...sans(600), fontSize: font.body },
  forgetButton: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { color: color.accentTint, ...sans(700), fontSize: font.micro, letterSpacing: 1.5 },
  setupTitle: { color: color.text, ...sans(700), fontSize: font.largeTitle },
  setupBody: { color: color.body, fontSize: font.body, lineHeight: 24 },
  primary: {
    minHeight: 50,
    backgroundColor: color.accent,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space.lg,
  },
  primaryText: { color: color.onAccent, ...sans(700), fontSize: font.body },
  buttonDisabled: { opacity: 0.5 },
  secondary: {
    minHeight: 46,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.borderStrong,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryText: { color: color.text, ...sans(600), fontSize: font.body },
  urlInput: {
    minHeight: 50,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.borderStrong,
    borderRadius: radius.md,
    backgroundColor: color.surface,
    color: color.text,
    fontSize: font.body,
    paddingHorizontal: space.lg,
  },
  busy: { alignItems: 'center', gap: space.md, paddingVertical: space.xl },
  serverCard: {
    backgroundColor: color.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.borderStrong,
    padding: space.lg,
    gap: space.sm,
  },
  serverName: { color: color.text, ...sans(700), fontSize: font.heading },
  serverOrigin: { color: color.textDim, fontSize: font.small },
  grade: { color: color.successText, ...sans(700), fontSize: font.micro, letterSpacing: 1 },
  warning: { color: color.needsYouText },
  warningText: { color: color.needsYouText, fontSize: font.small, lineHeight: 20 },
  phrase: {
    paddingVertical: space.xl,
    paddingHorizontal: space.md,
    backgroundColor: color.accentSoft,
    borderColor: color.accentBorder,
    borderWidth: 1,
    borderRadius: radius.lg,
    alignItems: 'center',
  },
  phraseText: { color: color.accentTint, ...sans(700), fontSize: font.heading },
  errorText: { color: color.dangerText, fontSize: font.small, lineHeight: 20 },
})
