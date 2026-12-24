import {
  type AuthCapabilities,
  type AuthStatus,
  accountPageUrl,
  eraseGoneWorkspace,
  forgetSignedInReplicas,
  type SignInPrompt,
} from '@podium/client-core/accounts'
import {
  SIGNED_OUT_COPY,
  type SignedOutReason,
  type WorkspaceNoticeState,
} from '@podium/client-core/live-connection'
import { httpsRequiredRefusal } from '@podium/protocol'
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react'
import { clientRegistration } from '@/app/client-registration'
import { HttpsRequiredScreen } from '@/app/HttpsRequiredScreen'
import { LoadingScreen } from '@/app/LoadingScreen'
import { serverConfig } from '@/app/trpc'
import {
  AccountContext,
  expiredPrincipalOf,
  expiredReasonOf,
  SYNC_AUTH_EXPIRED_EVENT,
} from '@/lib/account-context'
import { webAccounts, webAuth } from '@/lib/accounts'
import { WorkingMark } from '@/lib/motion/WorkingMark'
import { nativeDesktopBridge } from '@/lib/nativeDesktop'
import { hasSyncedReplica } from '@/lib/replica-presence'
import { ServerAuthStatusContext } from '@/lib/server-auth-status'
import type { AuthBootstrap } from '@/lib/use-kernel-replica'
import { currentWorkspaceSlug, webWorkspace } from '@/lib/workspace-request'
import { beginDesktopSignIn } from './DesktopWelcome'
import { InviteView } from './InviteView'
import { AsciiWordmark, prefersReducedMotion } from './podium-wordmark'
import { WorkspaceNotice } from './WorkspaceNotice'

type GatePhase = 'loading' | 'login' | 'success' | 'reveal' | 'ready'

/* Fixed dark-screen tokens from the login spec (Podium Login 2b Handoff) — the login
   screen is intentionally theme-independent. */
const C = {
  bg: '#0a0a0e',
  bar: '#0e0e12',
  border: '#3a3a46',
  accent: '#D97757',
  accentText: '#2b1208',
  success: '#10b981',
  error: '#f43f5e',
  errorText: '#f87171',
  waiting: '#d9b477',
  warn: '#f5c518',
  text: '#f3f3f8',
  textDim: '#9a9aa8',
  textFaint: '#7a7a86',
} as const

const GLOW = {
  idle: 'rgba(217,119,87,.08)',
  busy: 'rgba(16,185,129,.09)',
  error: 'rgba(244,63,94,.11)',
  success: 'rgba(16,185,129,.13)',
} as const

const MONO = "'Geist Mono Variable', ui-monospace, Menlo, monospace"

/** The host you're signing in to, shown for reassurance on a self-hosted install. */
function originHost(httpOrigin: string): string {
  try {
    return new URL(httpOrigin).host
  } catch {
    return ''
  }
}

/* ── Login view ───────────────────────────────────────────────────────────── */

/** Only custom servers supply their own account page to a native Cloud build. */
function AccountSignInButton({
  capabilities,
  httpOrigin,
  label,
}: {
  capabilities: AuthCapabilities
  httpOrigin: string
  label: string
}): ReactNode {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const origins = nativeDesktopBridge()?.hostedOrigins
  const destination =
    origins?.api === httpOrigin
      ? origins.signIn
      : accountPageUrl(
          capabilities,
          'sign-in',
          window.location.pathname + window.location.search + window.location.hash,
        )
  if (!destination) return null
  return (
    <div>
      <button
        data-pressable
        type="button"
        disabled={busy}
        style={{
          padding: '12px 20px',
          borderRadius: 8,
          border: `1px solid ${C.border}`,
          background: C.bar,
          color: C.text,
          fontFamily: MONO,
          cursor: 'pointer',
        }}
        onClick={() => {
          const desktop = nativeDesktopBridge()
          if (!desktop) {
            window.location.assign(destination)
            return
          }
          setBusy(true)
          setError(null)
          void beginDesktopSignIn(desktop, httpOrigin, destination)
            .catch((cause) =>
              setError(
                cause instanceof Error
                  ? cause.message
                  : 'Could not open your browser. Please try again.',
              ),
            )
            .finally(() => setBusy(false))
        }}
      >
        {label}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

type LoginState = 'empty' | 'typing' | 'busy' | 'error' | 'ok'

/**
 * Full-viewport password screen (fused bar, spec 2b). On a 200 the session cookie is set
 * and `onLoggedIn` fires immediately; `leaving` then fades the layer out over the app.
 */
export function LoginView({
  httpOrigin,
  onLoggedIn,
  leaving = false,
  capabilities,
  prompt,
  membershipError,
  signedOutNotice,
  server,
}: {
  httpOrigin: string
  onLoggedIn: (principal: string) => void | Promise<void>
  leaving?: boolean
  capabilities: AuthCapabilities | undefined
  prompt: SignInPrompt | undefined
  membershipError?: string
  /** Why the server ended this device's previous sign-in (POD-6910). */
  signedOutNotice?: string
  server?: AuthStatus['server']
}): ReactNode {
  const withEmail = prompt === 'email-password'
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [ok, setOk] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shaking, setShaking] = useState(false)
  const [caps, setCaps] = useState(false)
  const emailRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)

  // Focus the first field (login is the only thing on screen), lint-cleanly (no autoFocus).
  useEffect(() => {
    ;(withEmail ? emailRef : passwordRef).current?.focus()
  }, [withEmail])

  const submit = async (): Promise<void> => {
    if (!password || busy || ok || !capabilities?.passwordSignIn) return
    setBusy(true)
    setError(null)
    try {
      const result = await webAuth.login(
        httpOrigin,
        password,
        undefined,
        withEmail ? email : '',
        undefined,
        nativeDesktopBridge() ? 'desktop' : undefined,
      )
      if (result.ok && result.principal) {
        await onLoggedIn(result.principal)
        setBusy(false)
        setOk(true)
        return
      }
      setError('✗ ' + (result.ok ? "couldn't verify the signed-in account" : result.error))
      setShaking(true)
    } catch {
      setError("✗ couldn't reach the server")
      setShaking(true)
    } finally {
      setBusy(false)
    }
  }

  const trackCaps = (e: ReactKeyboardEvent): void => {
    const on = typeof e.getModifierState === 'function' && e.getModifierState('CapsLock')
    setCaps(on)
  }

  const state: LoginState = ok
    ? 'ok'
    : busy
      ? 'busy'
      : error
        ? 'error'
        : password
          ? 'typing'
          : 'empty'

  const glow =
    state === 'ok'
      ? GLOW.success
      : state === 'error'
        ? GLOW.error
        : state === 'busy'
          ? GLOW.busy
          : GLOW.idle
  const statColor =
    state === 'ok'
      ? C.success
      : state === 'error'
        ? C.errorText
        : state === 'busy'
          ? '#34d399'
          : state === 'typing'
            ? C.textDim
            : C.waiting
  const statText =
    state === 'ok'
      ? '✓ signed in — welcome back'
      : state === 'error'
        ? error
        : state === 'busy'
          ? 'verifying…'
          : state === 'typing'
            ? 'press ⏎ to sign in'
            : withEmail
              ? 'waiting on you — enter your email and password'
              : 'waiting on you — enter your password'
  // Verifying wears the app's working mark, in the button's own ink — the gate
  // is the first thing anyone sees, and it should already speak the language.
  const btnGlyph =
    state === 'busy' ? (
      <span style={{ display: 'flex', '--mark-color': C.accentText } as CSSProperties}>
        <WorkingMark size={18} />
      </span>
    ) : state === 'ok' ? (
      '✓'
    ) : (
      '→'
    )

  const host = server?.capabilities.hosted ? 'Podium Cloud' : originHost(httpOrigin)
  const reduced = prefersReducedMotion()
  const workspacesUrl =
    (capabilities && accountPageUrl(capabilities, 'workspaces')) ??
    (!nativeDesktopBridge() && currentWorkspaceSlug() ? '/account/workspaces' : undefined)

  return (
    <div
      className="podium-login"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 100,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 20,
        boxSizing: 'border-box',
        padding: 24,
        fontFamily: "'Geist Variable', sans-serif",
        color: '#d7d7e0',
        background: `radial-gradient(460px 280px at 50% 32%, ${glow}, transparent 72%), ${C.bg}`,
        transition: reduced ? 'opacity .2s ease' : 'background .5s, opacity .6s ease',
        opacity: leaving ? 0 : 1,
        pointerEvents: leaving ? 'none' : 'auto',
      }}
    >
      <style>{`
        .podium-login input::placeholder{color:#5a5a66}
        @keyframes podium-login-shake{0%,100%{transform:none}20%{transform:translateX(-6px)}40%{transform:translateX(5px)}60%{transform:translateX(-4px)}80%{transform:translateX(3px)}}
        @keyframes podium-login-ping{0%{box-shadow:0 0 0 0 rgba(16,185,129,.55)}70%{box-shadow:0 0 0 8px rgba(16,185,129,0)}100%{box-shadow:0 0 0 0 rgba(16,185,129,0)}}
        @keyframes podium-login-pop{0%{transform:scale(.3);opacity:0}60%{transform:scale(1.18);opacity:1}100%{transform:scale(1)}}
        @media (prefers-reduced-motion: reduce){.podium-login *{animation:none !important}}
      `}</style>

      <AsciiWordmark color={ok ? C.success : C.text} />

      <div
        style={{
          fontFamily: MONO,
          fontSize: 9,
          letterSpacing: '.16em',
          color: C.textFaint,
          textTransform: 'uppercase',
        }}
      >
        {membershipError ? 'Workspace access' : host ? `Sign in to ${host}` : 'Sign in'}
      </div>

      {signedOutNotice && !ok && <p role="alert">{signedOutNotice}</p>}
      {membershipError && <p role="alert">{membershipError}</p>}
      {membershipError && workspacesUrl && (
        <a style={{ color: C.accent }} href={workspacesUrl}>
          Your workspaces
        </a>
      )}
      {!ok && new URLSearchParams(window.location.search).get('handoff') === 'failed' && (
        <p role="alert">That sign-in link expired or was already used. Please try again.</p>
      )}
      {capabilities?.passwordSignIn && !membershipError && (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
            onAnimationEnd={() => setShaking(false)}
            style={{
              width: '100%',
              maxWidth: 520,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              border: `1px solid ${error ? C.error : C.border}`,
              borderRadius: 13,
              background: C.bar,
              padding: '6px 6px 6px 18px',
              boxShadow: error ? `0 0 0 1px ${C.error}33, 0 0 18px ${C.error}26` : 'none',
              animation: shaking ? 'podium-login-shake .35s ease' : 'none',
              transition: 'border-color .25s, box-shadow .25s',
            }}
          >
            {withEmail && (
              <input
                ref={emailRef}
                type="text"
                inputMode="email"
                aria-label="Email"
                placeholder="Email"
                autoComplete="username"
                autoCapitalize="none"
                maxLength={254}
                spellCheck={false}
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value)
                  if (error) setError(null)
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  background: 'transparent',
                  border: 0,
                  color: C.text,
                  fontFamily: MONO,
                  fontSize: 16,
                }}
              />
            )}
            <input
              ref={passwordRef}
              type="password"
              aria-label="Password"
              placeholder="Password"
              autoComplete="current-password"
              spellCheck={false}
              value={password}
              aria-invalid={error ? true : undefined}
              onChange={(e) => {
                setPassword(e.target.value)
                if (error) setError(null)
              }}
              onKeyDown={trackCaps}
              onKeyUp={trackCaps}
              style={{
                flex: 1,
                minWidth: 0,
                background: 'transparent',
                border: 0,
                outline: 'none',
                fontFamily: MONO,
                fontSize: 16,
                letterSpacing: '.06em',
                color: C.text,
                caretColor: C.accent,
              }}
            />
            <button
              data-pressable
              type="submit"
              aria-label="Log in"
              style={{
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 42,
                height: 42,
                border: 0,
                borderRadius: 9,
                background: ok ? C.success : C.accent,
                color: C.accentText,
                fontFamily: MONO,
                fontSize: 16,
                fontWeight: 600,
                cursor: 'pointer',
                opacity: (password && !busy) || ok ? 1 : 0.45,
                transition: 'opacity .3s, background .4s',
              }}
            >
              {btnGlyph}
            </button>
          </form>

          <div
            role={error ? 'alert' : 'status'}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              minHeight: 20,
              fontFamily: MONO,
              fontSize: 11,
              color: statColor,
              transition: 'color .4s',
            }}
          >
            {state !== 'busy' && (
              <span
                aria-hidden
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 99,
                  background: statColor,
                  animation: ok ? 'podium-login-ping 1.2s ease infinite' : 'none',
                  transition: 'background .4s',
                }}
              />
            )}
            {statText}
            {caps && !ok && (
              <span
                style={{
                  fontSize: 9,
                  letterSpacing: '.08em',
                  color: '#161006',
                  background: C.warn,
                  borderRadius: 99,
                  padding: '2px 8px',
                  animation: 'podium-login-pop .3s ease',
                }}
              >
                ⇪ CAPS LOCK ON
              </span>
            )}
          </div>
        </>
      )}
      {!ok && capabilities?.passwordReset === 'admin-link' && !membershipError && (
        <p style={{ fontFamily: MONO, fontSize: 11, color: C.textDim, textAlign: 'center' }}>
          {prompt === 'password' && server?.capabilities.setupRoutes !== false ? (
            <>
              Forgot it? Run <code>podium setup</code> on the machine that runs Podium.
            </>
          ) : (
            'Forgot your password? Ask an admin for a reset link.'
          )}
        </p>
      )}
      {!ok && capabilities?.accountUrl && (
        <>
          {prompt === 'email-password' &&
            capabilities.providers.map((provider) => (
              <AccountSignInButton
                key={provider}
                capabilities={capabilities}
                httpOrigin={httpOrigin}
                label={`Continue with ${provider === 'google' ? 'Google' : 'GitHub'}`}
              />
            ))}
          {membershipError && (
            <AccountSignInButton
              capabilities={capabilities}
              httpOrigin={httpOrigin}
              label="Use another account"
            />
          )}
          {capabilities.passwordReset === 'mail' && (
            <a style={{ color: C.textDim }} href={accountPageUrl(capabilities, 'forgot-password')}>
              Forgot password?
            </a>
          )}
          {capabilities.selfSignUp && (
            <a style={{ color: C.textDim }} href={accountPageUrl(capabilities, 'sign-up')}>
              Create account
            </a>
          )}
        </>
      )}
    </div>
  )
}

/**
 * Gates the app on the human-client login. Open mode (no password) and already-authed both
 * pass straight through; otherwise the password screen is shown. Deliberately separate from
 * SetupGate so the two concerns (which deployment mode vs. who are you) stay decoupled —
 * wrap it OUTSIDE SetupGate: authenticate to the server first, then resolve setup state.
 *
 * Success choreography (spec 2b §5): the app mounts BEHIND the opaque login layer the moment
 * auth succeeds — its first tRPC/WS connections are established then, carrying the fresh
 * session cookie, so no reload is needed. t=0 success beat → t=900ms the login layer fades
 * while the shell un-blurs → t=1500ms the login layer unmounts.
 */
export function LoginGate({
  children,
}: {
  children: ReactNode | ((auth: AuthBootstrap) => ReactNode)
}): ReactNode {
  const [inviteToken, setInviteToken] = useState(() =>
    new URLSearchParams(window.location.hash.slice(1)).get('invite'),
  )
  useEffect(() => {
    const changed = () =>
      setInviteToken(new URLSearchParams(window.location.hash.slice(1)).get('invite'))
    window.addEventListener('hashchange', changed)
    window.addEventListener('popstate', changed)
    return () => {
      window.removeEventListener('hashchange', changed)
      window.removeEventListener('popstate', changed)
    }
  }, [])
  const [status, setStatus] = useState<AuthStatus>()
  const [membershipError, setMembershipError] = useState<string>()
  const [signedOutReason, setSignedOutReason] = useState<SignedOutReason>()
  const [phase, setPhase] = useState<GatePhase>('loading')
  const [auth, setAuth] = useState<AuthBootstrap>()
  // Sign-out is offered only where a login is required: in open mode a sign-out
  // would sign straight back in as the sole member (POD-6292).
  const [loginRequired, setLoginRequired] = useState(false)
  const [authAttempt, setAuthAttempt] = useState(0)
  const authGeneration = useRef(0)
  const credentialOwner = authGeneration.current
  const mountedAuth = useRef<AuthBootstrap | undefined>(undefined)
  mountedAuth.current = auth
  useEffect(() => {
    const expired = (event: Event) => {
      // Only the mounted account can expire. A late refusal from one that is
      // already gone (a request in flight across a sign-out) must not throw
      // away the next person's sign-in (POD-6292).
      const mounted = mountedAuth.current
      if (mounted === undefined) return
      const named = expiredPrincipalOf(event)
      if (named !== undefined && mounted.kind === 'principal' && mounted.principal !== named) return
      clientRegistration.invalidateLogin()
      authGeneration.current += 1
      setSignedOutReason(expiredReasonOf(event))
      setAuth(undefined)
      setPhase('loading')
      // The server refused this account: disabled, removed or signed out
      // elsewhere, possibly while this device was offline. Its stored data
      // goes before anything is shown again (POD-6293); a failed erase is
      // retried from the cleanup intent at the next start.
      const refused = named ?? (mounted.kind === 'principal' ? mounted.principal : undefined)
      void (
        refused === undefined
          ? Promise.resolve()
          : webAccounts(serverConfig(window.location).httpOrigin).removePrincipal(refused)
      )
        .catch(() => {})
        .finally(() => setAuthAttempt((n) => n + 1))
    }
    window.addEventListener(SYNC_AUTH_EXPIRED_EVENT, expired)
    return () => window.removeEventListener(SYNC_AUTH_EXPIRED_EVENT, expired)
  }, [])
  const { httpOrigin, workspaceId, workspaceSlug } = serverConfig(window.location)
  const [notice, setNotice] = useState<WorkspaceNoticeState>()
  useEffect(
    () =>
      webWorkspace.watch({
        show: setNotice,
        check: () => webAuth.checkLiveAuth(httpOrigin, null, workspaceId),
        settings: () =>
          webAuth.workspaceSettingsUrl(httpOrigin, null, { workspaceId, workspaceSlug }),
        erase: async (reason, isCurrent) => {
          const accounts = webAccounts(httpOrigin)
          const mounted = mountedAuth.current
          const saved =
            mounted?.kind === 'principal'
              ? undefined
              : (await accounts.profiles.loadServerProfiles()).profiles[0]
          const principal =
            mounted?.kind === 'principal'
              ? mounted.principal
              : saved?.syncBoundaryId && saved.memberId
                ? JSON.stringify([saved.syncBoundaryId, saved.memberId])
                : undefined
          return eraseGoneWorkspace({
            reason,
            principal,
            workspaces: () => webAuth.accountWorkspaces(httpOrigin, null),
            isCurrent,
            erase: async (refused) => {
              clientRegistration.invalidateLogin()
              authGeneration.current += 1
              setAuth(undefined)
              await accounts.removePrincipal(refused)
            },
          })
        },
        resume: () => {
          setPhase('loading')
          setNotice(undefined)
          setAuthAttempt((n) => n + 1)
        },
      }),
    [httpOrigin, workspaceId, workspaceSlug],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: authAttempt explicitly re-probes live credentials after sign-out or expiry.
  useEffect(() => {
    if (inviteToken) return
    let alive = true
    const generation = ++authGeneration.current
    const current = () => alive && generation === authGeneration.current
    const accounts = webAccounts(httpOrigin)
    void (async () => {
      await accounts.drain()
      const decision = await webAuth.probeAuth(httpOrigin)
      if (current() && decision.kind === 'ready' && decision.auth.kind === 'principal')
        await accounts.recordPrincipal(decision.auth.principal, current)
      return decision
    })()
      .then((decision) => {
        if (!current()) return
        setStatus(decision.status)
        if (decision.kind !== 'ready') {
          // Nobody is signed in on this browser, or not the person this address last opened
          // for: none of their workspaces opens offline until they open it again (POD-9215).
          if (decision.kind === 'login' || hasSyncedReplica(httpOrigin)) forgetSignedInReplicas()
          setMembershipError(decision.kind === 'membership-denied' ? decision.reason : undefined)
          setPhase('login')
          // The 404 is conclusive. Optional account-switch controls must not
          // keep a refused workspace behind the loading screen.
          if (decision.kind === 'membership-denied' && !decision.status.capabilities)
            void webAuth.fetchSignInOptions(httpOrigin).then((options) => {
              if (current()) setStatus({ ...decision.status, ...options })
            })
          return
        }
        setLoginRequired(decision.status?.needsAuth === true)
        setAuth(decision.auth)
        setPhase('ready')
      })
      .catch((cause) => {
        if (!current()) return
        setAuth({ kind: 'failure', message: String(cause), failure: { kind: 'replica-blocked' } })
        setPhase('ready')
      })
    return () => {
      alive = false
    }
  }, [httpOrigin, inviteToken, authAttempt])

  const removeLocalAccount = async () => {
    authGeneration.current += 1
    setPhase('loading')
    try {
      await webAccounts(httpOrigin).remove()
    } catch (cause) {
      setAuth({ kind: 'failure', message: String(cause), failure: { kind: 'replica-blocked' } })
      setPhase('ready')
      throw cause
    }
    setAuth(undefined)
    setAuthAttempt((n) => n + 1)
  }
  const account = {
    signOut: async () => {
      setSignedOutReason(undefined)
      await webAuth.logout(httpOrigin)
      forgetSignedInReplicas()
      await removeLocalAccount()
    },
  }

  useEffect(() => {
    if (phase === 'success') {
      const id = setTimeout(() => setPhase('reveal'), 900)
      return () => clearTimeout(id)
    }
    if (phase === 'reveal') {
      const id = setTimeout(() => setPhase('ready'), prefersReducedMotion() ? 250 : 600)
      return () => clearTimeout(id)
    }
  }, [phase])

  // The splash, not nothing: this used to `return null` for a whole network
  // round-trip — the first slice of the boot's black screen (POD-1249).
  if (notice) return <WorkspaceNotice notice={notice} workspace={workspaceSlug ?? workspaceId} />
  if (inviteToken)
    return (
      <InviteView
        key={inviteToken}
        token={inviteToken}
        httpOrigin={httpOrigin}
        onDone={async (completed) => {
          if (completed) {
            await webAuth.logout(httpOrigin)
            forgetSignedInReplicas()
            await webAccounts(httpOrigin).remove()
            clientRegistration.invalidateLogin()
          }
          setAuth(undefined)
          setPhase('loading')
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
          setInviteToken(null)
        }}
      />
    )
  if (phase === 'loading' || (phase === 'ready' && auth === undefined)) return <LoadingScreen />
  if (auth?.kind === 'failure' && auth.failure.kind === 'auth-insecure')
    return <HttpsRequiredScreen guidance={auth.failure.guidance ?? httpsRequiredRefusal()} />
  const app =
    auth === undefined ? null : (
      <ServerAuthStatusContext.Provider value={status ?? null}>
        <AccountContext.Provider value={loginRequired ? account : null}>
          {typeof children === 'function' ? children(auth) : children}
        </AccountContext.Provider>
      </ServerAuthStatusContext.Provider>
    )
  if (phase === 'ready') return <>{app}</>

  if (!status || (!membershipError && (!status.capabilities || !status.prompt)))
    return <p role="alert">Sign-in options are unavailable. Reload to try again.</p>
  const reduced = prefersReducedMotion()
  const appMounted = phase === 'success' || phase === 'reveal'
  const blurred = phase === 'success' && !reduced
  return (
    <>
      {appMounted && (
        <div
          style={{
            height: '100%',
            filter: blurred ? 'blur(3px) saturate(.5) brightness(.6)' : 'none',
            transform: blurred ? 'scale(.985)' : 'scale(1)',
            transition: reduced ? 'none' : 'filter .6s ease, transform .6s ease',
          }}
        >
          {app}
        </div>
      )}
      <LoginView
        httpOrigin={httpOrigin}
        capabilities={status.capabilities}
        server={status.server}
        prompt={status.prompt}
        membershipError={membershipError}
        {...(signedOutReason ? { signedOutNotice: SIGNED_OUT_COPY[signedOutReason] } : {})}
        leaving={phase === 'reveal'}
        onLoggedIn={async (principal) => {
          if (credentialOwner !== authGeneration.current) return
          await webAccounts(httpOrigin).recordPrincipal(
            principal,
            () => credentialOwner === authGeneration.current,
          )
          if (credentialOwner !== authGeneration.current) return
          clientRegistration.retryAfterSignIn()
          setSignedOutReason(undefined)
          setLoginRequired(true)
          setAuth({ kind: 'principal', principal })
          setPhase('success')
        }}
      />
    </>
  )
}
