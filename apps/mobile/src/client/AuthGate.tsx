import {
  type AuthBootstrap,
  eraseGoneWorkspace,
  forgetSignedInReplicas,
  offlineProfileStatus,
} from '@podium/client-core/accounts'
import type { WorkspaceNoticeState } from '@podium/client-core/live-connection'
import { createLogger } from '@podium/logger'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Platform } from 'react-native'
import { BootTroubleScreen } from '../components/BootTroubleScreen'
import { MembershipDeniedView } from '../components/MembershipDeniedView'
import { WorkspaceNotice } from '../components/WorkspaceNotice'
import { startupTiming } from '../lib/startup-timing'
import { LoginScreen } from '../screens/LoginScreen'
import { SignInServersScreen } from '../screens/SignInServersScreen'
import {
  type AuthStatus,
  accountWorkspaces,
  checkLiveAuth,
  logout,
  probeAuth,
  workspaceSettingsUrl,
} from './auth'
import { AuthStatusContext } from './auth-context'
import { demoEnabled } from './demoData'
import { mobileInvitationTarget } from './hosted-browser-sign-in'
import { LaunchReadyView } from './launch-ready'
import { discardRefusedMember, refusedPrincipal } from './refused-member'
import { useServerProfile } from './server-profile-context'
import { clearSignedOutNotice, signedOutNotice } from './signed-out-notice'
import { mobileWorkspace } from './workspace-access'
import { WorkspaceLoading } from './workspace-loading'

const log = createLogger('mobile:auth-gate')

type GateState = 'checking' | 'open' | 'login' | 'membership-denied' | 'failed'

/** The phone web export delegates invitation/reset links to the shared responsive screen. */
function browserInvitationTarget(): string | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null
  return mobileInvitationTarget(window.location.href)
}

/**
 * Mounts the app only once the server is reachable and (when a password is set)
 * the browser cookie or native bearer is valid — so the socket + tRPC clients
 * never start in a 401 loop. Auth-disabled servers pass straight through.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const {
    activation,
    config,
    bearer,
    profile,
    isEphemeralOverride,
    updateCredential,
    removeProfile,
  } = useServerProfile()
  const demo = demoEnabled()
  const invitationTarget = browserInvitationTarget()
  const [state, setState] = useState<GateState>(() => (demo ? 'open' : 'checking'))
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null)
  const [failure, setFailure] = useState<Extract<AuthBootstrap, { kind: 'failure' }>>()
  const [attempt, setAttempt] = useState(0)
  const [choosingServer, setChoosingServer] = useState(false)
  const [notice, setNotice] = useState<WorkspaceNoticeState>()
  const { httpOrigin, workspaceSlug } = config
  const workspaceId = profile.workspaceId ?? config.workspaceId
  const cleanupOwner = useRef({ profile, updateCredential })
  cleanupOwner.current = { profile, updateCredential }
  useEffect(() => {
    return mobileWorkspace.watch({
      show: setNotice,
      check: () => checkLiveAuth(httpOrigin, bearer, workspaceId),
      settings: () => workspaceSettingsUrl(httpOrigin, bearer, { workspaceId, workspaceSlug }),
      erase: async (reason, isCurrent) => {
        // recordUser can learn the member after this gate mounted. Capture
        // that current owner before awaiting, never a later profile's credential.
        const owner = cleanupOwner.current
        // Clearing the native credential remounts this gate. A deleted
        // workspace can now answer 404 anonymously. Its signed-out profile
        // still identifies the former member, but has already been cleaned.
        if (Platform.OS !== 'web' && !bearer && owner.profile.signedOut) return false
        const accounts =
          Platform.OS === 'web'
            ? (await import('./browser-accounts')).mobileBrowserAccounts(
                httpOrigin,
                workspaceId,
                workspaceSlug,
              )
            : undefined
        const saved = accounts
          ? (await accounts.profiles.loadServerProfiles()).profiles[0]
          : owner.profile
        return eraseGoneWorkspace({
          reason,
          principal: refusedPrincipal(undefined, saved),
          workspaces: () => accountWorkspaces(httpOrigin, bearer),
          isCurrent,
          erase: async (principal) =>
            discardRefusedMember({
              principal,
              web: Platform.OS === 'web',
              erase: (await import('./account-data')).mobileAccountEraser.erase,
              removeWebPrincipal: async (key) => {
                if (!accounts) throw new Error('browser account unavailable')
                await accounts.removePrincipal(key)
              },
              // Browser cookies belong to the account, across workspaces. Native
              // credentials belong to this saved profile; keep its server entry.
              clearCredential: () =>
                Platform.OS === 'web' ? Promise.resolve() : owner.updateCredential(null),
              report: (cause) => log.error('workspace data erasure failed', { err: cause }),
            }),
        })
      },
      resume: () => {
        setState('checking')
        setNotice(undefined)
        setAttempt((n) => n + 1)
      },
    })
  }, [httpOrigin, bearer, workspaceId, workspaceSlug])

  // biome-ignore lint/correctness/useExhaustiveDependencies: selected profile fields own the probe; attempt explicitly retries it.
  useEffect(() => {
    if (invitationTarget) {
      window.location.replace(invitationTarget)
      return
    }
    if (demo) return
    const offline = activation === 'offline-cache' ? offlineProfileStatus(profile) : undefined
    if (offline) {
      startupTiming.mark('auth.offline-cache')
      setAuthStatus(offline)
      setState('open')
      return
    }
    let alive = true
    startupTiming
      .measure('auth.probe', () => probeAuth(config.httpOrigin, bearer, profile.workspaceId))
      .then((decision) => {
        if (!alive) return
        startupTiming.mark(`auth.${decision.kind}`)
        setAuthStatus(decision.status ?? null)
        if (decision.kind === 'ready') {
          if (decision.auth.kind === 'failure') {
            setFailure(decision.auth)
            setState('failed')
          } else setState('open')
        } else {
          if (Platform.OS === 'web') {
            if (decision.kind === 'login') forgetSignedInReplicas()
            else
              void import('./held-offline').then(({ forgetRefusedWorkspace }) =>
                forgetRefusedWorkspace(profile.workspaceId ?? config.workspaceId),
              )
          }
          setState(decision.kind)
        }
      })
      .catch((cause) => {
        if (!alive) return
        setFailure({ kind: 'failure', message: String(cause), failure: { kind: 'unknown' } })
        setState('failed')
      })
    return () => {
      alive = false
    }
  }, [
    attempt,
    invitationTarget,
    activation,
    bearer,
    config.httpOrigin,
    demo,
    profile.instanceId,
    profile.mode,
    profile.userId,
    profile.syncBoundaryId,
    profile.memberId,
    profile.signedOut,
    profile.workspaceId,
  ])

  // The persistent LaunchBoundary above this gate owns the visible splash.
  // Returning null keeps it mounted instead of starting the reveal over here.
  if (notice)
    return (
      <LaunchReadyView screen="boot-trouble">
        <WorkspaceNotice notice={notice} workspace={workspaceSlug ?? workspaceId} />
      </LaunchReadyView>
    )
  if (invitationTarget) return null
  if (state === 'checking') return <WorkspaceLoading />
  if (state === 'failed' && failure) {
    return (
      <LaunchReadyView screen="boot-trouble">
        <BootTroubleScreen
          kind="failed"
          detail={failure.message}
          cause={failure.failure}
          onRetry={() => {
            setState('checking')
            setAttempt((value) => value + 1)
          }}
        />
      </LaunchReadyView>
    )
  }
  if (state === 'login' && (!authStatus?.capabilities || !authStatus.prompt)) {
    return (
      <LaunchReadyView screen="boot-trouble">
        <BootTroubleScreen
          kind="failed"
          detail="Sign-in options are unavailable."
          onRetry={() => setAttempt((value) => value + 1)}
        />
      </LaunchReadyView>
    )
  }
  if (state === 'login' && authStatus?.capabilities && authStatus.prompt) {
    if (choosingServer) {
      return (
        <LaunchReadyView>
          <SignInServersScreen onCancel={() => setChoosingServer(false)} />
        </LaunchReadyView>
      )
    }
    // Older pairings were unsigned 32-byte tokens. Shared sign-ins are signed.
    return (
      <LaunchReadyView screen="sign-in">
        <LoginScreen
          httpOrigin={config.httpOrigin}
          repairNeeded={bearer !== null && /^[A-Za-z0-9_-]{43}$/.test(bearer)}
          notice={signedOutNotice(profile.id)}
          capabilities={authStatus.capabilities}
          prompt={authStatus.prompt}
          onChangeServer={
            Platform.OS !== 'web' && !isEphemeralOverride
              ? () => setChoosingServer(true)
              : undefined
          }
          onAuthed={async (token) => {
            clearSignedOutNotice()
            await updateCredential(token)
            // Updating the credential increments the profile runtime key. The
            // fresh AuthGate then re-reads status and names the authenticated
            // principal before any client/replica construction.
          }}
        />
      </LaunchReadyView>
    )
  }
  if (state === 'membership-denied') {
    return (
      <LaunchReadyView screen="membership-denied">
        <MembershipDeniedView
          reason="This account is not a member of this workspace."
          server={config.httpOrigin}
          workspaceId={profile.workspaceId}
          capabilities={authStatus?.capabilities}
          onBegin={async () => {
            // Revoke/clear the refused account before starting a new handoff.
            // The new account must never inherit this profile's bearer.
            await logout(config.httpOrigin, bearer, profile.workspaceId).catch(() => {})
            await removeProfile(profile.id)
          }}
        />
      </LaunchReadyView>
    )
  }
  return <AuthStatusContext.Provider value={authStatus}>{children}</AuthStatusContext.Provider>
}
