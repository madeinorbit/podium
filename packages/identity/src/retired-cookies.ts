import type { HostPolicy } from './types'

// LEGACY(remove-after: 2027-02): expires hosted __Secure- cookies after the __Host- rollout; removing it requires browsers with old cookies to clear them manually.
export function retireSessionCookie(hosts: HostPolicy, headers: Headers): void {
  if (hosts.kind !== 'fixed') return
  if (!headers.getSetCookie().some((cookie) => cookie.startsWith('__Host-podium.session_token=')))
    return
  const name = '__Secure-podium.session_token'
  headers.append('set-cookie', `${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`)
  if (hosts.retiredCookieDomain) {
    headers.append(
      'set-cookie',
      `${name}=; Max-Age=0; Domain=${hosts.retiredCookieDomain}; Path=/; HttpOnly; Secure; SameSite=Lax`,
    )
  }
}
