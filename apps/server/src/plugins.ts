import type { CloudMachineSize, UserId, WorkspaceId } from '@podium/model'
import type { SupervisedChildState } from '@podium/runtime/child-supervisor'
import type { PodiumConfig } from '@podium/runtime/config'
import type { Hono } from 'hono'
import type { ApiServices } from './api-services'
import type { DataEvents } from './data-events'
import type { LivePartServices } from './live-part'
import type { PluginAssistantAlerts } from './modules/assistant-connections/notify-parts'
import type {
  AssistantConnectionEnded,
  PluginAssistantConnections,
} from './modules/assistant-connections/platform-port'
import type { AssistantSignIns } from './modules/assistant-connections/sign-ins'
import type { PluginAssistantEndpoint } from './modules/assistant-mcp/resource'
import type { EventBus } from './modules/bus'
import type { JobKind, JobKindDefinition, JobKindRef } from './modules/jobs/kinds'
import type { WorkspaceImportGrants } from './modules/workspace-import/grants'
import type { ServerRoleConfig } from './roles'
import type { EntryPoint } from './workspace-edge'
import type { WorkspaceLifecycle } from './workspace-lifecycle'

/** Component liveness only; a health check never samples tenant runtime aggregates. */
export interface ProcessComponentHealth {
  readonly backgroundWorker: SupervisedChildState | null
}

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
 *  - `config` / `role` — the deployment identity the process booted with.
 *  - `lifecycle` — HOSTED ONLY (POD-8490): the workspace lifecycle over the pools' database
 *    (`workspace-lifecycle.ts`): provision, suspend and lift, read state and usage, and reserve
 *    or release accepted upload bytes. Membership counts stay behind the identity seam. The
 *    platform's own database is a separate one, so the authority over whether a workspace may
 *    be used is here. Absent on a self-hosted process, which never suspends its workspace.
 *  - `jobs` — schedule a declared background job on lane `worker`.
 *  - `memberships` — HOSTED ONLY (POD-8449): the platform says a workspace's memberships
 *    changed, after its own commit, and the workspace's identity catch-up comes due now.
 *  - `assistantConnections`: HOSTED ONLY (POD-9275): the outside assistants members connected,
 *    for the platform's sign-in server: make a connection at consent, and ask whether one is
 *    live. In every process that serves requests; see also `onAssistantConnectionEnded`.
 *
 * A process serves many workspaces and has no one registry: a plugin acts per workspace through
 * `onWorkspace` and `onMachineWorkspace` (POD-8184), and per request through `workspaceOf`.
 *
 * Sign-in is NOT part of this surface. A hosted composition root hands the
 * server each workspace's identity through `startServer({ workspaces: { identity } })`
 * (identity/server-identity.ts); a plugin never decides who a request is.
 *
 * tRPC router extension is intentionally absent: `appRouter` is a static type
 * (clients compile against it), so cloud procs mount their own endpoint via
 * `hono` instead of mutating the core router.
 */
export interface PodiumPluginHooks {
  /** The server's Hono app — register routes/middleware here. */
  hono: Hono
  /** Read-free component liveness for a plugin's health check; no process totals or stored facts. */
  readonly componentHealth?: () => ProcessComponentHealth
  /** The loaded config.json this process booted with. */
  config: PodiumConfig
  /** The resolved runtime role (roles.ts). */
  role: ServerRoleConfig
  /** Hosted only: the workspace lifecycle (see above). Absent when self-hosted. */
  lifecycle?: WorkspaceLifecycle
  readonly jobs: PluginJobs
  /** Hosted only: membership changes the platform made (see above). Absent when self-hosted. */
  memberships?: PluginMemberships
  /** Hosted only: the import job of a moved workspace (POD-9040). Absent when self-hosted. */
  workspaceImports?: PluginWorkspaceImports
  /** Hosted only: the connected assistants (see above, POD-9275). Absent when self-hosted. */
  assistantConnections?: PluginAssistantConnections
}

/**
 * A HOSTED IMPORT'S JOB, FOR THE PLATFORM (POD-9040, modules/workspace-import/job.ts). The
 * platform moved a grant to `aborting` (the owner revoked it, or it expired unused): the pools'
 * import job comes due now, reads the grant, removes whatever the import wrote and tells the
 * platform `aborted`. Idempotent; a burst coalesces into the workspace's one row.
 */
export interface PluginWorkspaceImports {
  schedule(workspaceId: WorkspaceId, grantId: string): Promise<void>
}

/**
 * A MEMBERSHIP CHANGE THE PLATFORM COMMITTED, TOLD TO THE WORKSPACE (POD-8449). A hosted
 * workspace's memberships live in the platform's identity database; its member rows, which every
 * gate reads, follow them through the identity catch-up job (`identity/identity-changes.ts`). The
 * identity notice reaches that job only through a process that holds the workspace live, so a
 * workspace served only by api and Sync processes would wait for its next live load. The platform
 * calls this after the commit instead: one job row, due now, through the jobs table; the
 * background worker's lane `identity` runs it and the member-access signal of its write closes the
 * member's sockets everywhere. Idempotent, and a burst coalesces into the one row.
 */
export interface PluginMemberships {
  changed(workspaceId: WorkspaceId): Promise<void>
}

/**
 * The hooks a plugin's `register` gets: the lifecycle and the membership hook only on a hosted
 * process. `lifecycle` is asked for only there.
 */
export function pluginHooksFor(input: {
  readonly hono: Hono
  readonly config: PodiumConfig
  readonly role: ServerRoleConfig
  readonly mode: 'hosted' | 'self-hosted'
  readonly lifecycle: () => WorkspaceLifecycle
  readonly jobs: PluginJobs
  readonly memberships: PluginMemberships
  readonly workspaceImports?: PluginWorkspaceImports
  readonly assistantConnections?: PluginAssistantConnections
  readonly componentHealth?: () => ProcessComponentHealth
}): PodiumPluginHooks {
  const { hono, config, role, jobs, memberships } = input
  const health = input.componentHealth ? { componentHealth: input.componentHealth } : {}
  const imports = input.workspaceImports ? { workspaceImports: input.workspaceImports } : {}
  const assistants = input.assistantConnections
    ? { assistantConnections: input.assistantConnections }
    : {}
  return input.mode === 'hosted'
    ? {
        hono,
        config,
        role,
        jobs,
        lifecycle: input.lifecycle(),
        memberships,
        ...imports,
        ...assistants,
        ...health,
      }
    : { hono, config, role, jobs, ...health }
}

/** A plugin declares the server's usual job options, on lane `worker` only. */
export type PluginJobKindDefinition<Payload> = Omit<
  JobKindDefinition<Payload>,
  'lane' | 'needsIdentity'
> & {
  readonly lane?: 'worker'
  readonly needsIdentity?: never
}

/** The registry given to {@link PodiumPlugin.jobKinds}. */
export interface PluginJobKinds {
  define<Payload>(definition: PluginJobKindDefinition<Payload>): JobKind<Payload>
}

/** Scheduling for plugin code, including routes registered by the plugin. */
export interface PluginJobs {
  /**
   * Schedule a declared worker kind in a short server-store write, outside a transaction.
   * Omit `workspaceId` for install-level work (the normal case for billing across workspaces).
   * `dueAt` is epoch milliseconds; omitted means now. Returns the row's due time (the earlier
   * time wins), or `null` when the row is parked.
   *
   * There is no `scheduleIn`: the plugin's platform Postgres database (billing, identity) is
   * separate from the pools database holding jobs. To write and schedule atomically, write an
   * outbox row in the plugin's database and let a recurring kind pick it up. Never put secrets
   * in a job's key or payload.
   */
  schedule<Payload>(
    kind: JobKindRef<Payload>,
    options: {
      readonly workspaceId?: WorkspaceId
      readonly key: string
      readonly payload: Payload
      readonly dueAt?: number
    },
  ): Promise<number | null>
}

/** One composable server extension. `register` runs once during startServer,
 *  awaited in order, after core routes exist and before the server listens. */
export interface PodiumPlugin {
  /** Diagnostic name (logs/errors); e.g. 'podium-cloud'. */
  name: string
  /** Fixed-name numeric gauges, read on each private metrics scrape. No labels or content.
   * Never called by public routes, summaries or a new timer (POD-8533). */
  metricGauges?(): Promise<Readonly<Record<`podium_${string}`, number>>>
  /** Best-effort diagnostics only: no error message or user content is included. Never awaited. */
  onServerError?(report: ServerErrorReport): void
  /**
   * Declare job kinds once at boot in every process role, before a background worker claims
   * jobs or `register` schedules them. Each name must start with this plugin's `name` and a
   * dot (for example `podium-cloud.billing.sync`); a clash or wrong prefix fails boot.
   * Kinds use the server's normal retry, hold and recurring options, on lane `worker` only.
   *
   * Handlers must be idempotent and safe to repeat: the plugin's platform database is separate
   * from the pools database holding jobs, so its writes never commit atomically with the job's
   * finish. A crash between the plugin's write and the finish can run the handler again.
   */
  jobKinds?(registry: PluginJobKinds): void
  /**
   * Runs before HTTP dispatch and WebSocket negotiation, and before the
   * workspace edge (workspace-edge.ts, the `plugin onRequest` row). Return a
   * response to stop dispatch. Meant for a router hop; a route that serves a
   * workspace's data belongs in `register`, behind the edge.
   */
  onRequest?(request: Request): Response | undefined | Promise<Response | undefined>
  /**
   * A WORKSPACE SLUG TO ITS ID (POD-9106; design POD-9105 section 8), asked by a hosted `api`
   * process's workspace edge for the slug of the workspace header and a `?workspace=` value that
   * is not an id: a current or a retired slug (the edition's `workspaces` and
   * `workspace_slug_history`). Undefined for an unknown slug. The edition bounds and caches its
   * own lookups, per caller (`callerAddress`); a throw answers `503 workspace_unavailable`. The
   * first plugin that has it answers.
   */
  resolveWorkspaceSlug?(
    slug: string,
    callerAddress: string | undefined,
  ): Promise<WorkspaceId | undefined>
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
   * its api services, its live services (`LivePartServices`)
   * and its event bus (machines connecting, sessions, turn ends). Called
   * once per live load, never in a process without the `machine` role; the function it returns
   * is called once when that composition closes. A hook that throws fails the live load.
   */
  onMachineWorkspace?(workspace: PluginMachineWorkspace): undefined | (() => void)
  /**
   * What a workspace's plan allows (POD-8439). The server stores no plan and no limit: it asks
   * here each time an action would take more (an invitation or enabling a member, minting a
   * machine pairing code and enrolling the machine), before the action's transaction opens,
   * and compares inside it. `null`, or no member at all (a self-hosted server): no limit. An
   * absent field: that resource is unlimited. Several plugins answering: the smallest value of
   * each field wins. A call that throws refuses the action with `limits_unavailable`.
   */
  workspaceLimits?(workspaceId: WorkspaceId): Promise<WorkspaceLimits | null>
  /**
   * A deleted workspace's rows are gone from this server's database (POD-8495): the purge job
   * calls this, in the background worker, after its last row batch and before it writes the
   * tombstone, and waits for it. The platform deletes its own rows of the workspace here
   * (POD-8497). It must be safe to call again: a purge that is retried calls it again. A hook
   * that throws fails the purge's run, which is retried with backoff; the purge never finishes
   * without it.
   */
  onWorkspacePurged?(workspaceId: WorkspaceId): Promise<void>
  /**
   * AN ASSISTANT'S CONNECTION ENDED (POD-9275): its person revoked it, or left the workspace.
   * `isLive` answers no from the commit on; here the platform deletes the connection's refresh
   * tokens and grants, the second step of a revoke. Called in the background worker by a job
   * the revoke scheduled in its own transaction, and awaited. It must be safe to call again: a
   * hook that throws is called again with backoff. The connection id never comes back.
   */
  onAssistantConnectionEnded?(ended: AssistantConnectionEnded): Promise<void>
  /**
   * UNTIL WHEN CONNECTED ASSISTANTS CAN WORK WITHOUT THEIR PERSON (POD-9279). The platform keeps
   * the refresh tokens, and one can end while the connection stays live: nobody used it for a
   * month, or the platform withdrew it. Answered from the platform's own rows when a person opens
   * Settings; never stored here. See {@link AssistantSignIns} for the answer.
   */
  readonly assistantSignIns?: AssistantSignIns
  /**
   * THE ASSISTANT ENDPOINT (POD-9276, modules/assistant-mcp): its public address, and the
   * sign-in server whose tokens it takes. With it, a hosted `api` process serves
   * `/assistant/mcp`; without it (every self-hosted server) the path answers 404. The first
   * plugin that has it answers.
   */
  readonly assistantEndpoint?: PluginAssistantEndpoint
  /**
   * WHAT AN ALERT TO AN ASSISTANT NEEDS (POD-9406, modules/assistant-connections/notify-parts.ts):
   * the links in it, and the addresses it must not go to. Present in every process, whatever its
   * roles. Without it (every self-hosted server) alerts cannot be switched on. The first plugin
   * that has it answers.
   */
  readonly assistantAlerts?: PluginAssistantAlerts
  /**
   * THE IMPORT GRANTS of moved workspaces (POD-9040, modules/workspace-import/grants.ts): the
   * hosted edition issues them on its account page and answers for them here. With it, a hosted
   * `api` process serves the import routes (`/import/v1/*`) and the background worker runs the
   * import job; without it (every self-hosted server) neither exists. The first plugin that has
   * it answers.
   */
  readonly workspaceImports?: WorkspaceImportGrants
  /**
   * THE WORKSPACE'S GITHUB APP (POD-9341, docs/design/cloud-sandboxes.md 3.8): a token for one
   * repository on github.com, with the rights `memberId` has there and no more, minted at each
   * call and never kept. Asked only for a member's own cloud sandbox. A `refusal` is a sentence a
   * person reads; the server then tries the member's own git logins. Absent (every self-hosted
   * server, and a hosted one without an App): the source is skipped. The first plugin that has
   * it answers.
   */
  readonly githubInstallation?: {
    issue(
      workspaceId: WorkspaceId,
      memberId: UserId,
      repository: string,
    ): Promise<
      { readonly token: string; readonly expiresAt: number } | { readonly refusal: string }
    >
  }

  /**
   * WHO MAY HOLD A SUPPORT GRANT (POD-8549): the Podium staff accounts a workspace admin can let
   * in from the People screen, and the only accounts the break-glass route accepts. Asked each
   * time a grant is shown or made; never stored. Absent on every plugin (a self-hosted server):
   * the People screen shows no support section, and every grant is refused. Several plugins
   * answering: their lists are joined.
   */
  supportStaff?(): Promise<readonly SupportStaffAccount[]>
}

/** One Podium staff account that may hold a support grant: its platform account id and name. */
export interface SupportStaffAccount {
  readonly accountId: string
  readonly label: string
}

/** A server failure safe to send to an error tracker. `stack` contains frames only. */
export interface ServerErrorReport {
  readonly kind: 'http-5xx' | 'uncaught' | 'unhandled-rejection' | 'job-failed' | 'boot-failed'
  readonly errorClass: string
  readonly stack: string
  readonly workspaceId?: string
  /** The registered route pattern, never a request URL or path parameter. */
  readonly route?: string
  readonly jobKind?: string
  readonly role: string
  readonly release: string
  readonly requestId?: string
}

/**
 * A workspace's plan limits, as {@link PodiumPlugin.workspaceLimits} answers them: counts of
 * `active` and `invited` memberships, of live machines (neither revoked nor superseded), and
 * the stored bytes of the workspace's files. `upgradeUrl` is where a refusal sends the person.
 */
export interface WorkspaceLimits {
  readonly members?: number
  readonly machines?: number
  readonly storedBytes?: number
  readonly upgradeUrl?: string
  /**
   * The plan's cloud machines (design record docs/design/cloud-machines.md 5.10). Absent: the
   * plan has none, and `cloud.capabilities` answers disabled. The worker checks sizes
   * and both awake counts when admitting a create or wake (cloud-sandboxes.md 3.12).
   */
  readonly cloudMachines?: {
    readonly perMember: number
    readonly awakePerMember: number
    readonly awakePerWorkspace: number
    readonly sizes: readonly CloudMachineSize[]
    readonly awakeHoursPerMonth?: number
  }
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
  /** The workspace's database services: the data composition's, as {@link PluginWorkspace}. */
  readonly services: ApiServices
  readonly live: LivePartServices
  readonly bus: EventBus
}
