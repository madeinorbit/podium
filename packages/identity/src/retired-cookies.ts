import type { HostPolicy } from './types'

// LEGACY(remove-after: 2027-02): expires hosted parent-domain cookies after the host-only rollout; removing it requires browsers with old cookies to clear them manually.
export function retireSessionCookie(hosts: HostPolicy, headers: Headers): void {
  if (hosts.kind !== 'fixed' || !hosts.retiredCookieDomain) return
  const name = '__Secure-podium.session_token'
  if (!headers.getSetCookie().some((cookie) => cookie.startsWith(`${name}=`))) return
  headers.append(
    'set-cookie',
    `${name}=; Max-Age=0; Domain=${hosts.retiredCookieDomain}; Path=/; HttpOnly; Secure; SameSite=Lax`,
  )
}
