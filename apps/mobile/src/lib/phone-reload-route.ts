import { MOBILE_WEB_RELOAD_PATH } from '@podium/model'

export function freshPhoneBuildUrl(href: string): string {
  const current = new URL(href)
  const entry = new URL(MOBILE_WEB_RELOAD_PATH, current.origin)
  entry.hash = encodeURIComponent(`${current.pathname}${current.search}${current.hash}`)
  return entry.href
}

let fromNetworkEntry = false

/** This document came from the server itself, past the browser's saved copy. */
export const openedFromNetworkEntry = (): boolean => fromNetworkEntry

/** Restore the deep link before Expo Router reads the first URL. */
export function restorePhoneReloadRoute(
  win: {
    location: Pick<Location, 'href'>
    history: Pick<History, 'state' | 'replaceState'>
  } = window,
): void {
  const entry = new URL(win.location.href)
  if (entry.pathname !== MOBILE_WEB_RELOAD_PATH) return
  fromNetworkEntry = true
  let destination = '/mobile'
  try {
    const route = new URL(decodeURIComponent(entry.hash.slice(1)), entry.origin)
    const isPhoneRoute = route.pathname === '/mobile' || route.pathname.startsWith('/mobile/')
    if (route.origin === entry.origin && isPhoneRoute)
      destination = `${route.pathname}${route.search}${route.hash}`
  } catch {
    // A malformed recovery link still opens Mobile Web.
  }
  win.history.replaceState(win.history.state, '', destination)
}
