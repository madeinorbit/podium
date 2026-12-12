/**
 * THE PORTS OF THE API SERVICES (POD-8187; design "API without session objects", POD-8105,
 * section 3.1, "The port table").
 *
 * An api service (`api-services.ts`) reads and writes rows. Where one still needs the live part
 * of its workspace (a resident session, a daemon link, the event bus), that need is a NAMED PORT:
 * a function the service is built with, declared here, outside `live/`. Each port is a row of
 * {@link API_PORTS}: the service, the port, what it reaches, how it is resolved, and the task
 * that resolves it. Each owner removes its rows; POD-8190 asserts the table is empty.
 *
 * WIRING, PER ROLE. `composeApiServices` builds every service on the forwarders of
 * {@link openPorts}. In a process with the `machine` role the live composition binds each group
 * to today's live implementation (`live/relay.ts`). In a process without it nothing binds them:
 * an open port called there throws {@link MachineRoleRequired}
 * (HTTP 503 `machine_role_required`) with the port's name, never a default value, never "not
 * running", never `undefined`.
 */
import type { WorkspaceId } from '@podium/model'
import { MachineRoleRequired } from './machine-role-required'
import type { ConcertmasterService } from './modules/concertmaster/service'
import type { ChatgptPlanService } from './modules/credentials/chatgpt-plan/service'
import type { CredentialHealth } from './modules/credentials/health'
import type { NativeLoginService } from './modules/credentials/native-login'
import type { MachineQueryService } from './modules/machine-queries'
import type { LoginPropagationService } from './modules/machines/login-propagation'
import type { MachinesService } from './modules/machines/service'
import type { OperationsModule } from './modules/operations'
import type { SessionLifecycle } from './modules/sessions/lifecycle'
import type { UpdatesService } from './modules/updates/service'

/** The tasks that resolve a port (design POD-8105, section 8.1), and the owners outside it. */
export type ApiPortOwner =
  | 'POD-7826'
  | 'POD-8024'
  | 'POD-8025'
  | 'POD-8026'
  | 'POD-8066'
  | 'POD-8076'
  | 'POD-8127'
  | 'POD-8160'
  | 'POD-8167'
  | 'POD-8190'

/** One port: a closure of an api service over the live part. */
export interface ApiPortRow {
  /** The `ApiServices` member. */
  readonly service: string
  /** The port's name, as the service's port group names it. */
  readonly port: string
  /** What it reaches in the machine process today. */
  readonly reaches: string
  /** What replaces it. */
  readonly resolution: string
  readonly owner: ApiPortOwner
}

type PortFunction = (...args: never[]) => unknown

/** A service's port group: every member a function. */
export type PortGroup<P> = { readonly [K in keyof P]: P[K] & PortFunction }

/** Every port name of a group, once: the literal `openPorts` takes, checked against `P`. */
export type PortNames<P> = { readonly [K in keyof P]: true }

/** A service's ports: the forwarders it is built with, and the binding of a machine process. */
export interface OpenPorts<P> {
  readonly service: string
  readonly names: readonly string[]
  /** The forwarders the service is built with: each calls the bound implementation or throws. */
  readonly call: P
  /** Wire the group to the live part of this process (a process with the `machine` role). */
  bind(live: P): void
  /** The live part went (the workspace was unloaded here): the ports are open again. */
  release(): void
}

/**
 * The ports of `service` in `workspaceId`'s api services, all open until a machine process binds
 * them. An open port throws {@link MachineRoleRequired} naming `service.port`.
 */
export function openPorts<P extends PortGroup<P>>(
  service: string,
  workspaceId: WorkspaceId,
  names: PortNames<P>,
): OpenPorts<P> {
  let live: P | undefined
  const list = Object.keys(names)
  const call = Object.fromEntries(
    list.map((name) => [
      name,
      (...args: unknown[]) => {
        if (live === undefined) throw new MachineRoleRequired(workspaceId, `${service}.${name}`)
        // `apply` on the bound object: a bound service instance keeps its `this`.
        return (live[name as keyof P] as (...a: unknown[]) => unknown).apply(live, args)
      },
    ]),
  ) as P
  return {
    service,
    names: list,
    call,
    bind: (next) => {
      live = next
    },
    release: () => {
      live = undefined
    },
  }
}

// ---------------------------------------------------------------------------
// THE PORT GROUPS. One group per live part an api service reaches, so that each owner removes
// a group (or its rows) in one diff, and the machine process binds a group to one object.
// ---------------------------------------------------------------------------

/**
 * THE LIVE SERVICES A REQUEST STILL REACHES (POD-8167): what the families that still read the
 * machine process's live part read of it, through the live bridge (`familyState(ctx).live` on
 * tRPC, `SyncFamilyState.live` in a sync family, a plain handler's `source.live`). Each family
 * that reads it names its owner in `API_SURFACE`; POD-8190 deletes it.
 *
 * Declared here, outside `live/`, so a file a request reaches names no live file. The machine
 * process's `LiveServices` (`live/live-services.ts`) extends it.
 */
export interface LiveBridgeServices {
  /** The fleet's update state, as the daemons report it. */
  readonly updates: UpdatesService
  /** Durable long-running operations (POD-2097): the engine, its timers and its kinds. */
  readonly operations: OperationsModule
  /** The machines' links half: who is linked here, what each daemon supports, the frames. */
  readonly machines: MachinesService
  /** Asking a machine over this process's links (POD-8022). */
  readonly machineQueries: MachineQueryService
  /** The resident sessions, their terminals and their daemon lifecycle. */
  readonly sessions: SessionLifecycle
  /** What a rejected, expiring, renewed or removed credential does to its live sessions. */
  readonly credentialHealth: CredentialHealth
  /** Sign in with ChatGPT and the keeper of those sign-ins (§11). */
  readonly chatgptPlan: ChatgptPlanService
  /** The native logins of each machine's agents, as their daemons report them. */
  readonly nativeLogin: NativeLoginService
  /** A login copied to the machines that hold it, over their links. */
  readonly loginPropagation: LoginPropagationService
  /** Concertmaster sessions as their resident sessions drive them (POD-7211). */
  readonly concertmaster: ConcertmasterService
}

/**
 * The live bridge, for the families that still read live services (see
 * {@link LiveBridgeServices}): `machine_role_required` in a process without the machine role.
 */
export interface LiveBridgePorts {
  live(): LiveBridgeServices
}

/** Every port group of a workspace's api services. */
export interface ApiPortGroups {
  readonly liveBridge: OpenPorts<LiveBridgePorts>
}

/** Open every port group of `workspaceId`'s api services. */
export function openApiPorts(workspaceId: WorkspaceId): ApiPortGroups {
  return {
    liveBridge: openPorts<LiveBridgePorts>('liveBridge', workspaceId, { live: true }),
  }
}

/** Release every group: the live composition that bound them went. */
export function releaseApiPorts(groups: ApiPortGroups): void {
  for (const group of Object.values(groups) as OpenPorts<unknown>[]) group.release()
}

const row = (
  service: string,
  port: string,
  owner: ApiPortOwner,
  reaches: string,
  resolution: string,
): ApiPortRow => ({ service, port, owner, reaches, resolution })

/**
 * EVERY OPEN PORT, one row each. `api-ports.test.ts` fails when a port group names a port
 * without a row, or a row names no port.
 */
export const API_PORTS: readonly ApiPortRow[] = [
  row(
    'liveBridge',
    'live',
    'POD-8190',
    "the machine process's live services (`LiveBridgeServices`), for a family that still reads them: the sync families, the plain handlers and the tRPC live bridge (each family's owner is its API_SURFACE row)",
    'the family reads ApiServices',
  ),
]
