/** Mobile invitations open the shared responsive screen with their fragment intact. */
export function mobileInvitationTarget(currentUrl: string): string | null {
  const url = new URL(currentUrl)
  if (!new URLSearchParams(url.hash.slice(1)).get('invite')) return null
  url.pathname = url.pathname.replace(/\/mobile(?:\/.*)?$/, '/')
  url.searchParams.set('desktop', '1')
  return url.href
}

/** Browser sessions use the account cookie, never the native handoff or keychain. */
export function hostedBrowserSignInUrl(
  signInUrl: string,
  currentUrl: string,
  switchAccount = false,
): string {
  const current = new URL(currentUrl)
  const page = new URL(signInUrl, current.origin)
  if (
    page.protocol !== 'https:' ||
    page.username ||
    page.password ||
    page.pathname !== '/account/sign-in'
  )
    throw new Error('Invalid account sign-in page.')

  // Only return to a mobile route on the account origin. Never forward an
  // arbitrary returnTo, handoff challenge, or a different browser origin.
  const mobile = current.pathname === '/mobile' || current.pathname.startsWith('/mobile/')
  const destination =
    current.origin === page.origin && mobile && !/[\\\r\n]/.test(current.pathname)
      ? current.pathname + current.search + current.hash
      : '/mobile/'
  const params = new URLSearchParams({ returnTo: destination })
  if (switchAccount) params.set('switchAccount', '1')
  page.search = params.toString()
  page.hash = ''
  return page.href
}
