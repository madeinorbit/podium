import type { WorkspaceId } from '@podium/model'
import type { PodiumConfig } from '@podium/runtime/config'
import type { Hono } from 'hono'
import type { ApiServices } from './api-services'
import type { DataEvents } from './data-events'
import type { EventBus } from './modules/bus'
import type { RegistryModules } from './relay'
import type { ServerRoleConfig } from './roles'
import type { EntryPoint } from './workspace-edge'

/**
 * The build-time extension seam for the private `cloud` module
 * (docs/offline-sync-architecture.md §4, issue #157): the OSS server ships NO
 * plugins and never references cloud code by path (lint-enforced — see
 * roles.ts). A private build entrypoint calls
 * `startServer({ plugins: [cloudPlugin] })`; everything cloud needs crosses
 * this one typed surface.
 *
 * Deliberately minimal — exactly what §4 requires (route/module registration
 * hooks), nothing speculative:
 *  - `hono`     — mount HTTP routes/middleware. Plugins register after the core
 *    routes and BEFORE the static SPA catch-alls, so plugin paths are reachable
 *    but can't shadow core surfaces. A handler reads its request's workspace
 *    with `workspaceOf(request)` (exported by this package, POD-8091): the data
 *    composition the edge bound the request to, for that request only.
 *  - `modules`, `bus` — the one workspace's registry modules and event bus, on a server that
 *    is not in hosted mode only. A server of many workspaces has no one registry: a plugin acts
 *    per workspace through `onWorkspace` and `onMachineWorkspace` (POD-8184).
 *  - `config` / `role` — the deployment identity the process booted with.
 *
 * Sign-in is NOT part of this surface. A hosted composition root hands the
 * server its identity through `startServer({ identity })`
 * (identity/server-identity.ts); a plugin never decides who a request is.
 *
 * tRPC router extension is intentionally absent: `appRouter` is a static type
 * (clients compile against it), so cloud procs mount their own endpoint via
 * `hono` instead of mutating the core router.
 */
export interface PodiumPluginHooks {
  /** The server's Hono app — register routes/middleware here. */
  hono: Hono
  // LEGACY(remove-after: 2027-03): the one-workspace plugin hook of today's hosted root; POD-8095 removes it
  /** The one workspace's registry modules; absent in hosted mode. */
  modules?: RegistryModules
  /** The one workspace's event bus, with the data events forwarded to it; absent in hosted mode. */
  bus?: EventBus
  /** The loaded config.json this process booted with. */
  config: PodiumConfig
  /** The resolved runtime role (roles.ts). */
  role: ServerRoleConfig
}

/** One composable server extension. `register` runs once during startServer,
 *  awaited in order, after core routes exist and before the server listens. */
export interface PodiumPlugin {
  /** Diagnostic name (logs/errors); e.g. 'podium-cloud'. */
  name: string
  /**
   * Runs before HTTP dispatch and WebSocket negotiation, and before the
   * workspace edge (workspace-edge.ts, the `plugin onRequest` row). Return a
   * response to stop dispatch. Meant for a router hop; a route that serves a
   * workspace's data belongs in `register`, behind the edge.
   */
  onRequest?(request: Request): Response | undefined | Promise<Response | undefined>
  /**
   * How the routes `register` adds are tied to a workspace, as rows of the
   * edge's entry-point table. Matched after the server's own rows. A route
   * with no row is bound, and on hosted admits only a member.
   */
  entryPoints?: readonly EntryPoint[]
  register(hooks: PodiumPluginHooks): void | Promise<void>
  /**
   * A workspace's data composition was built in this process, whatever its roles (an `api`
   * process included): its database services and its data-level events (`data-events.ts`:
   * sign-ins, created issues, stored crashes). Called once per load of the data composition;
   * the function it returns is called once when that composition closes. A hook that throws
   * fails the workspace's load (`workspace_unavailable`).
   */
  onWorkspace?(workspace: PluginWorkspace): undefined | (() => void)
  /**
   * A workspace's live composition was built in this process, which has the `machine` role:
   * its registry modules and its event bus (machines connecting, sessions, turn ends). Called
   * once per live load, never in a process without the `machine` role; the function it returns
   * is called once when that composition closes. A hook that throws fails the live load.
   */
  onMachineWorkspace?(workspace: PluginMachineWorkspace): undefined | (() => void)
}

/** What {@link PodiumPlugin.onWorkspace} is given: one workspace's data, no registry. */
export interface PluginWorkspace {
  readonly id: WorkspaceId
  readonly services: ApiServices
  readonly events: DataEvents
}

/** What {@link PodiumPlugin.onMachineWorkspace} is given: one workspace's live parts. */
export interface PluginMachineWorkspace {
  readonly id: WorkspaceId
  readonly modules: RegistryModules
  readonly bus: EventBus
}
