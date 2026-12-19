/**
 * Where a server process listens and whom it trusts in front of it, read once at start. Shared
 * by every server process (`server.ts`, `sync-process.ts`, POD-7766), so a Sync process binds
 * and reads forwarding headers exactly as the process beside it does.
 */

export { resolveBindHost } from '@podium/runtime/config'

/** Whether a bind host stays on the local machine (no network exposure). */
export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

function proxyHopsFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.PODIUM_TRUSTED_PROXY_HOPS
  if (raw === undefined || raw === '') return 0
  return /^\d+$/.test(raw) ? Number(raw) : Number.NaN
}

/** A loopback-bound Podium can only receive network traffic through a local
 *  proxy, so trust that one hop by default. This makes a newly saved Tailscale
 *  Serve or Funnel setup work without a restart or a second environment setting.
 *  Explicit options and env configuration always win, including zero. */
export function resolveTrustedProxyHops(
  explicit: number | undefined,
  env: Record<string, string | undefined>,
  bindHost: string,
): number {
  if (explicit !== undefined) return explicit
  if (env.PODIUM_TRUSTED_PROXY_HOPS !== undefined && env.PODIUM_TRUSTED_PROXY_HOPS !== '') {
    return proxyHopsFromEnv(env)
  }
  return isLoopbackHost(bindHost) ? 1 : 0
}
