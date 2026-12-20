// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mobileRedirectLocation } from '../mobile-routing'

const iphone =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'

describe('Vite mobile entry routing', () => {
  it('redirects a phone root request to the Expo app and preserves its query', () => {
    expect(mobileRedirectLocation('/?server=wss://x&e2e=1', iphone, true)).toBe(
      '/mobile?server=wss://x&e2e=1',
    )
  })

  it('does not redirect when mobile is unavailable or desktop was requested', () => {
    expect(mobileRedirectLocation('/', iphone, false)).toBeNull()
    expect(mobileRedirectLocation('/?desktop=1', iphone, true)).toBeNull()
  })

  it('leaves desktop, tablet, and deep-link requests alone', () => {
    expect(mobileRedirectLocation('/', 'Mozilla/5.0 (Macintosh) Safari/605.1.15', true)).toBeNull()
    expect(mobileRedirectLocation('/', 'Mozilla/5.0 (iPad) Mobile/15E148', true)).toBeNull()
    expect(
      mobileRedirectLocation('/', 'Mozilla/5.0 (Linux; Android 13; SM-X700) Safari/537.36', true),
    ).toBeNull()
    expect(mobileRedirectLocation('/session/s1', iphone, true)).toBeNull()
  })

  it('sends a phone opening a workspace session link to the phone session screen [POD-4689]', () => {
    const full = '1801ec74-1111-4222-8333-444444444444'
    expect(mobileRedirectLocation(`/workspace?pane=${full}`, iphone, true)).toBe(
      `/mobile/session/${full}`,
    )
    expect(mobileRedirectLocation('/workspace?pane=1801ec74', iphone, true)).toBe(
      '/mobile/session/1801ec74',
    )
    // The desktop-only keys go; ?server/?e2e survive the hop.
    expect(mobileRedirectLocation(`/workspace?wt=%2Frepo&pane=${full}&e2e=1`, iphone, true)).toBe(
      `/mobile/session/${full}?e2e=1`,
    )
  })

  it('keeps non-session workspace URLs and desktop session links on the shell [POD-4689]', () => {
    expect(mobileRedirectLocation('/workspace?wt=%2Frepo', iphone, true)).toBeNull()
    expect(mobileRedirectLocation('/workspace?pane=file%3A%2Fa', iphone, true)).toBeNull()
    expect(
      mobileRedirectLocation(
        '/workspace?pane=1801ec74',
        'Mozilla/5.0 (Macintosh) Safari/605.1.15',
        true,
      ),
    ).toBeNull()
    expect(mobileRedirectLocation('/workspace?pane=1801ec74&desktop=1', iphone, true)).toBeNull()
    expect(mobileRedirectLocation('/workspace?pane=1801ec74', iphone, false)).toBeNull()
  })

  it('sends a phone opening a hosted workspace link to the phone route with its slug [POD-9175]', () => {
    const full = '1801ec74-1111-4222-8333-444444444444'
    expect(
      mobileRedirectLocation(`/w/acme/workspace?wt=%2Frepo&pane=${full}&e2e=1`, iphone, true),
    ).toBe(`/mobile/session/${full}?e2e=1&workspace=acme`)
    expect(mobileRedirectLocation('/w/acme/?server=wss://x', iphone, true)).toBe(
      '/mobile?server=wss://x&workspace=acme',
    )
    // Desktop keeps the hosted shell, and ?desktop still opts out.
    expect(
      mobileRedirectLocation(
        `/w/acme/workspace?pane=${full}`,
        'Mozilla/5.0 (Macintosh) Safari/605.1.15',
        true,
      ),
    ).toBeNull()
    expect(
      mobileRedirectLocation(`/w/acme/workspace?pane=${full}&desktop=1`, iphone, true),
    ).toBeNull()
    expect(mobileRedirectLocation('/w/acme/issues', iphone, true)).toBeNull()
  })
})
