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
    <main className="flex h-full flex-col items-center justify-center gap-8 overflow-auto bg-[#16171a] px-8 py-10 text-center text-[#f2f3f5]">
      <AsciiWordmark color="#f2f3f5" />
      <div>
        <h1 className="text-3xl font-semibold tracking-tight">
          {choosing ? 'Welcome to Podium' : 'Sign in to Podium Cloud'}
        </h1>
        <p className="mt-2 text-base text-[#b3b7c0]">
          {choosing
            ? 'Choose where to run your workspace.'
            : 'Finish signing in in your browser, then return to Podium.'}
        </p>
      </div>
      <div className="flex w-full max-w-[340px] flex-col gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(true)}
          className="min-h-12 cursor-pointer rounded-xl bg-[#ffe4c4] px-5 font-semibold text-[#221c15] hover:brightness-95 disabled:opacity-60"
        >
          {choosing
            ? 'Continue with Podium Cloud'
            : busy
              ? 'Opening browser…'
              : 'Open browser again'}
        </button>
        {choosing && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(false)}
            className="min-h-12 cursor-pointer rounded-xl border border-[#444852] bg-[#23262d] px-5 font-semibold hover:bg-[#30343c] disabled:opacity-60"
          >
            Use my own server
          </button>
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
