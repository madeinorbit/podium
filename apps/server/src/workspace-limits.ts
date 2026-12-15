/**
 * THE LIMITS ONE SERVER PROCESS KEEPS PER WORKSPACE AND IN ALL (POD-8093; design POD-8084
 * section 5a): so that many workspaces in one process cannot starve each other.
 *
 * Process settings, read once at start: `PODIUM_WORKSPACE_LOAD_CONCURRENCY`,
 * `PODIUM_WORKSPACE_MAX_LOADED`, `PODIUM_WORKSPACE_CLIENT_SOCKETS`,
 * `PODIUM_WORKSPACE_DAEMON_LINKS` and `PODIUM_WORKSPACE_HTTP_REQUESTS` (docs/configuration.md).
 * A start option overrides each. A malformed value fails the start, naming the setting.
 * None applies to a self-hosted server's permanent workspace. The HTTP limit applies to
 * every hosted workspace, including one held permanently.
 */
import { DEFAULT_WORKSPACE_LOAD_CONCURRENCY, DEFAULT_WORKSPACE_MAX_LOADED } from './workspace-host'

export interface WorkspaceLimits {
  /** Loads that run at once in each data or live host (the load gate). */
  readonly loadConcurrency: number
  /** Workspaces each data or live host holds at most; also the size of its write metrics. */
  readonly maxLoaded: number
  /** Client sockets (`/client`, the desktop stream) one workspace may have open in the process. */
  readonly clientSockets: number
  /** Daemon links (`/daemon`, `/machine`) one workspace may have open in the process. */
  readonly daemonLinks: number
  /** HTTP requests one hosted workspace may have in flight, through response completion. */
  readonly httpRequests: number
}

export const DEFAULT_WORKSPACE_CLIENT_SOCKETS = 200
export const DEFAULT_WORKSPACE_DAEMON_LINKS = 100
export const DEFAULT_WORKSPACE_HTTP_REQUESTS = 8

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = {
  loadConcurrency: DEFAULT_WORKSPACE_LOAD_CONCURRENCY,
  maxLoaded: DEFAULT_WORKSPACE_MAX_LOADED,
  clientSockets: DEFAULT_WORKSPACE_CLIENT_SOCKETS,
  daemonLinks: DEFAULT_WORKSPACE_DAEMON_LINKS,
  httpRequests: DEFAULT_WORKSPACE_HTTP_REQUESTS,
}

const SETTINGS: Record<keyof WorkspaceLimits, string> = {
  loadConcurrency: 'PODIUM_WORKSPACE_LOAD_CONCURRENCY',
  maxLoaded: 'PODIUM_WORKSPACE_MAX_LOADED',
  clientSockets: 'PODIUM_WORKSPACE_CLIENT_SOCKETS',
  daemonLinks: 'PODIUM_WORKSPACE_DAEMON_LINKS',
  httpRequests: 'PODIUM_WORKSPACE_HTTP_REQUESTS',
}

function positive(name: string, raw: string | number): number {
  const value = typeof raw === 'number' ? raw : Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive whole number, got ${JSON.stringify(raw)}`)
  return value
}

/** The process's limits: the start option, else the setting, else the default. */
export function resolveWorkspaceLimits(
  env: Readonly<Record<string, string | undefined>>,
  overrides: Partial<WorkspaceLimits> = {},
): WorkspaceLimits {
  const resolve = (key: keyof WorkspaceLimits): number => {
    const override = overrides[key]
    if (override !== undefined) return positive(key, override)
    const raw = env[SETTINGS[key]]
    if (raw !== undefined && raw.trim() !== '') return positive(SETTINGS[key], raw)
    return DEFAULT_WORKSPACE_LIMITS[key]
  }
  return {
    loadConcurrency: resolve('loadConcurrency'),
    maxLoaded: resolve('maxLoaded'),
    clientSockets: resolve('clientSockets'),
    daemonLinks: resolve('daemonLinks'),
    httpRequests: resolve('httpRequests'),
  }
}
