import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeDesktopBridge } from '@/lib/nativeDesktop'
import { redirectPhoneToMobileApp } from './mobile-entry-redirect'

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'

const desktopGlobal = globalThis as { __PODIUM_DESKTOP__?: NativeDesktopBridge }

/** Point the app at a URL with a given UA and capture any location.replace(). */
function boot(url: string, userAgent: string) {
  const replace = vi.fn()
  const { pathname, search, hash } = new URL(url, 'http://podium.local')
  vi.spyOn(window, 'location', 'get').mockReturnValue({
    pathname,
    search,
    hash,
    replace,
  } as unknown as Location)
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent)
  return { replace, redirected: redirectPhoneToMobileApp() }
}

afterEach(() => {
  vi.restoreAllMocks()
  desktopGlobal.__PODIUM_DESKTOP__ = undefined
})

describe('redirectPhoneToMobileApp [POD-359]', () => {
  it('sends a phone that landed on the cached desktop shell to the Expo app', () => {
    // The shell can only be here because a stale service worker answered `/`
    // from its precache before the server could redirect.
    const { replace, redirected } = boot('/', IPHONE)
    expect(redirected).toBe(true)
    expect(replace).toHaveBeenCalledWith('/mobile')
  })

  it.each([
    'invitation-secret',
    'reset-secret',
  ])('keeps %s on the shared screen when a cached shell handles a phone link', (token) => {
    const { replace, redirected } = boot(`/#invite=${token}`, IPHONE)
    expect(redirected).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })

  it('carries the query string across', () => {
    const { replace } = boot('/?server=wss://x&e2e=1', IPHONE)
    expect(replace).toHaveBeenCalledWith('/mobile?server=wss://x&e2e=1')
  })

  it('stays put once the server has marked the landing ?desktop', () => {
    // This is the loop-breaker: no Expo build means /mobile bounced us back
    // here, and a second hop would ping-pong forever.
    const { replace, redirected } = boot('/?desktop=1', IPHONE)
    expect(redirected).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })

  it('sends a phone that landed on a workspace session link to the phone session screen [POD-4689]', () => {
    // The shell served here would drop the pane at phone width instead of
    // opening the session; the phone app opens it at /mobile/session/<id>.
    const full = '1801ec74-1111-4222-8333-444444444444'
    const { replace, redirected } = boot(`/workspace?pane=${full}&e2e=1`, IPHONE)
    expect(redirected).toBe(true)
    expect(replace).toHaveBeenCalledWith(`/mobile/session/${full}?e2e=1`)
  })

  it('leaves desktops, deep links, and the Tauri shell alone', () => {
    expect(boot('/', MAC).replace).not.toHaveBeenCalled()
    expect(boot('/session/s1', IPHONE).replace).not.toHaveBeenCalled()
    // A desktop opening the same session link keeps the shell (POD-4642).
    expect(boot('/workspace?pane=1801ec74', MAC).replace).not.toHaveBeenCalled()
    // Non-session panes are not phone session links either.
    expect(boot('/workspace?wt=%2Frepo', IPHONE).replace).not.toHaveBeenCalled()

    desktopGlobal.__PODIUM_DESKTOP__ = { platform: 'macos' } as NativeDesktopBridge
    expect(boot('/', IPHONE).replace).not.toHaveBeenCalled()
  })

  it('sends a cached hosted shell to the phone route with its workspace slug [POD-9175]', () => {
    const full = '1801ec74-1111-4222-8333-444444444444'
    const session = boot(`/w/acme/workspace?pane=${full}&e2e=1`, IPHONE)
    expect(session.redirected).toBe(true)
    expect(session.replace).toHaveBeenCalledWith(`/mobile/session/${full}?e2e=1&workspace=acme`)

    const entry = boot('/w/acme/?server=wss://x', IPHONE)
    expect(entry.redirected).toBe(true)
    expect(entry.replace).toHaveBeenCalledWith('/mobile?server=wss://x&workspace=acme')

    expect(boot('/w/acme/workspace?pane=1801ec74', MAC).replace).not.toHaveBeenCalled()
    expect(boot('/w/acme/workspace?pane=1801ec74&desktop=1', IPHONE).replace).not.toHaveBeenCalled()
  })
})
