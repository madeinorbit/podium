/**
 * ONE ENTRY FOR EVERY SERVER PROCESS (POD-7766).
 *
 * A process's role list decides which program it runs. `sync` alone is the Sync process
 * (`sync-process.ts`): it is handed over BEFORE any of the serving process is loaded, so it
 * builds no relay, registry, job runner or router, and does not even load their modules. Every
 * other list (`api`, `machine`, `worker`, or none) is `startServer`. The CLI's `podium server`
 * and a hosted root start a process through here.
 */

import { asMachineId } from '@podium/model'
import {
  isSyncProcess,
  loadConfig,
  resolveAllowedOrigins,
  resolveServerProcessRoles,
} from '@podium/runtime/config'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import { resolveBindHost, resolveTrustedProxyHops } from './listen-options'
import type { ServerHandle, startServer } from './server'
import type { SyncProcessHandle } from './sync-process'

export type ServerProcessOptions = NonNullable<Parameters<typeof startServer>[0]>

/** Start the process the role list names: the Sync process, or the serving process. */
export async function startServerProcess(
  opts: ServerProcessOptions = {},
): Promise<ServerHandle | SyncProcessHandle> {
  const roles = resolveServerProcessRoles(opts.roles, process.env)
  if (!isSyncProcess(roles)) {
    const { startServer } = await import('./server')
    return await startServer(opts)
  }
  // The Sync process's statements name it (POD-8545, store/executor/query-tags.ts).
  const { setProcessQueryRole } = await import('./store/executor/query-tags')
  setProcessQueryRole(roles)
  // Plugins declare the same kinds in every role. Sync builds no job runner or live parts.
  const { loadPluginJobKinds } = await import('./plugin-job-kinds')
  loadPluginJobKinds(opts.plugins)
  const [{ startSyncProcess }, { storeLocation }] = await Promise.all([
    import('./sync-process'),
    import('./store'),
  ])
  const config = loadConfig()
  const host = resolveBindHost(opts)
  const mode = opts.mode ?? 'self-hosted'
  return await startSyncProcess({
    location: storeLocation(process.env, config),
    ...(opts.onServerError ? { onServerError: opts.onServerError } : {}),
    mode,
    ...(opts.port === undefined ? {} : { port: opts.port }),
    host,
    ...(opts.workspaces ? { workspaces: opts.workspaces } : {}),
    ...(opts.identityWithoutSeamForTests ? { identityWithoutSeamForTests: true } : {}),
    hostMachine:
      mode === 'hosted' || opts.hostMachine === false
        ? null
        : { id: asMachineId(readOrCreateLocalMachineId()) },
    allowedOrigins: new Set(resolveAllowedOrigins(config, process.env)),
    trustedProxyHops: resolveTrustedProxyHops(opts.trustedProxyHops, process.env, host),
  })
}

/** A listener that could not bind its port: `PortInUseError` (server.ts) or Bun's own. */
export function isAddressInUseError(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'EADDRINUSE'
  )
}
