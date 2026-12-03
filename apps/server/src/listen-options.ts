/**
 * Where a server process listens and whom it trusts in front of it, read once at start. Shared
 * by every server process (`server.ts`, `sync-process.ts`, POD-7766), so a Sync process binds
 * and reads forwarding headers exactly as the process beside it does.
 */

/**
 * Resolve the interface to bind. Defaults to loopback (127.0.0.1) so a fresh/open-source
 * install is NOT reachable from the LAN/internet out of the box — reaching the server lets
 * a caller drive agents that hold the user's OAuth creds and a shell. Exposing it on the
 * network is a deliberate opt-in via PODIUM_HOST (e.g. 0.0.0.0), and should be paired with
 * a login password (see the open-exposure warning in startServer).
 */
export function resolveBindHost(
  opts: { host?: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  return opts.host ?? env.PODIUM_HOST ?? '127.0.0.1'
}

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
