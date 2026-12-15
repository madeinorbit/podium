import type { AppRouter } from '@podium/api-types'
import { memberFencedFetch } from '@podium/client-core/principal'
import {
  DEFAULT_RECOVERY_DELAYS_MS,
  type ReportingFetchOptions,
  restartRecoveryLink,
  reportingFetch as sharedReportingFetch,
} from '@podium/client-core/replica-assembly/server-calls'
import {
  parseServer,
  parseServerOrigin,
  resolveServerConfig,
  type ServerConfig,
  type ServerOrigin,
} from '@podium/client-core/transport'
import { workspaceCapacityLink } from '@podium/client-core/workspace-capacity'
import { createLogger } from '@podium/logger'
import { TRPC_MAX_BATCH_SIZE, TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink, TRPCClientError } from '@trpc/client'
import { webWorkspace, workspaceRequestInit, workspaceSocketUrl } from '@/lib/workspace-request'

export type { ReportingFetchOptions } from '@podium/client-core/replica-assembly/server-calls'
export {
  isServerUnavailable,
  SERVER_UNAVAILABLE_MESSAGE,
  ServerUnavailableError,
  trpcProcedurePath,
} from '@podium/client-core/replica-assembly/server-calls'
export type { ServerConfig, ServerOrigin }
export { parseServer, parseServerOrigin }
export type Trpc = ReturnType<typeof createTRPCClient<AppRouter>>
const log = createLogger('web:trpc')

function cookieFetch(base: typeof fetch): typeof fetch {
  return (input, init) =>
    webWorkspace.observe(
      base(input, workspaceRequestInit(input, { ...init, credentials: 'include' })),
    )
}
export function reportingFetch(
  base: typeof fetch = fetch,
  options: ReportingFetchOptions = {},
): typeof fetch {
  return sharedReportingFetch(cookieFetch(base), { ...options, logger: log })
}

/**
 * Resolve relay endpoints. Honors injected or explicit backend overrides;
 * otherwise derives same-origin URLs from window.location.
 */
export function serverConfig(loc: Location): ServerConfig {
  const injected = (globalThis as { __PODIUM_SERVER__?: string }).__PODIUM_SERVER__
  const config = resolveServerConfig(loc, injected)
  return { ...config, wsClientUrl: workspaceSocketUrl(config.wsClientUrl, loc.pathname) }
}

export interface MakeTrpcOptions extends ReportingFetchOptions {
  /** Fetch implementation; injectable for the restart recovery test. */
  fetch?: typeof fetch
  /** Readiness retry schedule. Overridden with zero-delay entries by focused tests. */
  recoveryDelaysMs?: readonly number[]
  /**
   * The member this client acts for, when it belongs to one principal's runtime
   * (POD-6292). Every call then carries the member fence, so a tab still bound to
   * a member who signed out elsewhere is refused instead of acting with the next
   * member's cookie. Absent for the pre-authentication clients.
   */
  member?: string
  /** The member's runtime ends when the server refuses a call as someone else's. */
  onMemberRefused?: () => void
}

export function makeTrpc(httpOrigin: string, options: MakeTrpcOptions = {}): Trpc {
  const {
    fetch: unfenced = fetch,
    recoveryDelaysMs = DEFAULT_RECOVERY_DELAYS_MS,
    report = true,
    member,
    onMemberRefused,
  } = options
  const base =
    member === undefined ? unfenced : memberFencedFetch(unfenced, member, onMemberRefused)
  // The login session (podium_session cookie) is the operator's authentication; the tracker
  // grants full authority to any authenticated /trpc caller (no separate issue credential).
  return createTRPCClient<AppRouter>({
    links: [
      workspaceCapacityLink<AppRouter>(),
      restartRecoveryLink<AppRouter>({
        base: cookieFetch(base),
        httpOrigin,
        report,
        recoveryDelaysMs,
        logger: log,
        errorType: TRPCClientError,
      }),
      httpBatchLink({
        url: `${httpOrigin}/trpc`,
        maxItems: TRPC_MAX_BATCH_SIZE,
        headers: TRPC_REQUEST_HEADERS,
        fetch: reportingFetch(base, { report }),
      }),
    ],
  })
}
