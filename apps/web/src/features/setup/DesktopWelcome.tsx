import { useCallback, useEffect, useRef, useState } from 'react'
import { type NativeDesktopBridge, nativeDesktopBridge } from '@/lib/nativeDesktop'
import { AsciiWordmark } from './podium-wordmark'

export async function beginDesktopSignIn(
  desktop: NativeDesktopBridge,
  api: string,
  destination: string,
) {
  if (!desktop.beginCloudSignIn)
    throw new Error('Update Podium Desktop to sign in through your browser.')
  const response = await fetch(`${api}/platform/auth/handoff/begin`, {
    method: 'POST',
    credentials: 'include',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  if (!response.ok) throw new Error('Could not start sign-in')
  const { challenge } = await response.json()
  if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge))
    throw new Error('Invalid sign-in challenge')
  const page = new URL(destination)
  page.searchParams.set('handoff', 'desktop')
  await desktop.beginCloudSignIn(page.href, challenge)
}

type Welcome = { choose: (cloud: boolean) => Promise<void> } | { signIn: () => Promise<void> }

// Run the handoff on the app origin so its webview receives the API's
// HttpOnly proof cookie. A reload or a deep-link return must not start it again.
export function desktopWelcome(): Welcome | undefined {
  const choose = (globalThis as { __PODIUM_CHOOSE_SERVER__?: (cloud: boolean) => Promise<void> })
    .__PODIUM_CHOOSE_SERVER__
  if (choose) return { choose }
  const desktop = nativeDesktopBridge()
  const origins = desktop?.hostedOrigins
  if (
    desktop &&
    origins &&
    location.origin === origins.app &&
    location.hash === '#podium-cloud-sign-in'
  ) {
    history.replaceState(null, '', location.pathname + location.search)
    return { signIn: () => beginDesktopSignIn(desktop, origins.api, origins.signIn) }
  }
}

export function DesktopWelcome(props: Welcome) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const started = useRef(false)
  const run = useCallback(
    async (cloud: boolean) => {
      setFailed(false)
      setBusy(true)
      try {
        if ('choose' in props) await props.choose(cloud)
        else await props.signIn()
      } catch {
        setFailed(true)
      } finally {
        setBusy(false)
      }
    },
    [props],
  )
  useEffect(() => {
    if ('signIn' in props && !started.current) {
      started.current = true
      void run(true)
    }
  }, [props, run])
  const choosing = 'choose' in props
  return (
    <main className="flex h-full flex-col items-center justify-center gap-8 overflow-auto bg-background px-8 py-10 text-center text-foreground">
      <AsciiWordmark color="currentColor" />
      <div>
        <h1 className="text-3xl font-semibold tracking-tight">
          {choosing ? 'Welcome to Podium' : 'Sign in to Podium Cloud'}
        </h1>
        <p className="mt-2 text-base text-muted-foreground">
          {choosing
            ? 'Start on this computer or connect to a server you run.'
            : 'Finish signing in in your browser, then return to Podium.'}
        </p>
      </div>
      <div className="flex w-full max-w-[340px] flex-col gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(!choosing)}
          className="min-h-12 cursor-pointer rounded-xl bg-primary px-5 font-semibold text-primary-foreground hover:brightness-95 disabled:opacity-60"
        >
          {choosing ? 'Use my own server' : busy ? 'Opening browser…' : 'Open browser again'}
        </button>
        {choosing && (
          <p className="mt-2 text-sm text-muted-foreground">
            Already have an account?{' '}
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(true)}
              className="cursor-pointer font-medium text-foreground underline underline-offset-4 hover:opacity-80 disabled:opacity-60"
            >
              Continue with Podium Cloud
            </button>
          </p>
        )}
        {failed && (
          <p role="alert">
            {choosing
              ? 'Could not save your choice. Restart Podium and try again.'
              : 'Could not open sign-in. Please try again.'}
          </p>
        )}
      </div>
    </main>
  )
}
