/**
 * THE FLEET'S WRITES ON THE SYNC WRITE ENTRY POINT (POD-6417, plan Task 16).
 *
 * The machine and repository writes that are data edits: renames, the service
 * assignment, the update channel, sharing, custody (transfer, adopt,
 * supersede, revoke), and the repository registrations. Each is registered with
 * its contract, a target check and its handler; the entry point does the rest
 * (principal, coarse check, parse, dedup, provenance, one unit of work, the
 * receipt).
 *
 * THE TARGET CHECK is the fleet gate (`authz.ts`, POD-1079) as it was: the
 * contract's role floor against the account's role now, then the machine verb
 * against the machine's owner and grants, and the owner-or-admin rules. Its
 * refusals keep their words and codes (`refuseTarget`): the gate already
 * answers an invisible machine exactly as an absent one. A command declared for
 * the hub role is refused on a server that does not run it, as its route 404ed.
 *
 * WORK OUTSIDE THE DATABASE runs after the commit (ADR 2 D10): the daemon push
 * of an assignment, retiring a revoked or superseded machine's transports, the
 * release-feed refresh of a channel change and the clients' `machinesChanged`
 * (`machines/service.ts`, `machines/enrollment.ts`). Daemon reads that inform
 * a write (a repository's origin or whether its base branch exists) run in the
 * target before the unit of work. A missing branch refuses the write.
 *
 * Not here: the writes that are effects on a machine (scans, clone, folder and
 * repository creation, apply update, server move) are effect records, and their
 * routes create them through `sync.submit` (`discovery-effects.ts`,
 * `folder-effects.ts`, `update-effect.ts`, `server-move-effect.ts`).
 */

import {
  isSyncedFleetCommand,
  SYNCED_FLEET_COMMANDS,
  type SyncedFleetCommand,
} from '@podium/commands/fleet-synced'
import type { MachineId, UserId, UserRole } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { ApiMachines } from '../../api-services'
import { typedRefusal } from '../../client-error-diagnostics'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { RegistryModules } from '../../relay'
import type { PreparedRepoAdd, RepoRegistry } from '../../repo-registry'
import type { SessionStore } from '../../store'
import { SyncWriteRefused } from '../sync-write/entry'
import { trpcErrorRefusal } from '../sync-write/family'
import {
  NO_TARGET,
  refuseTarget,
  type SyncWriteRegistry,
  type SyncWriteTarget,
} from '../sync-write/registry'
import {
  type FleetAuthzDeps,
  type FleetAuthzMachines,
  fleetAuthzDepsFor,
  fleetAuthzFailure,
} from './authz'
import type { FleetSyncHandler, FleetWriteEnv } from './handlers'
import { FLEET_COMMANDS } from './registry'

/** Every fleet command on the entry point, by wire name: the clients' list. */
export const FLEET_SYNC_COMMANDS = SYNCED_FLEET_COMMANDS

export type FleetSyncCommandName = SyncedFleetCommand

export const isFleetSyncCommand = isSyncedFleetCommand

export interface FleetSyncDeps {
  /** The composed modules, read per call, only by a handler that still needs them. */
  modules(): RegistryModules
  /**
   * The machines from rows (`ApiServices.machines`): the permission check reads them (POD-8196),
   * and the machine writes run in them and answer with them (POD-8188).
   */
  machines(): ApiMachines
  roleOf(user: UserId): Promise<UserRole | undefined>
  /** The repository registry over the store (stateless). */
  repos(): RepoRegistry
  store(): SessionStore
  /** Whether this server runs the hub role (`roles.ts`). */
  servesHub(): boolean
}

/** The refusal a node gives a hub-only command: the one its route gave. */
const NOT_ON_THIS_SERVER = 'not available: this server does not run the hub role'

async function authzFor(deps: FleetSyncDeps, principal: CommandPrincipal): Promise<FleetAuthzDeps> {
  const user = onBehalfOfUser(principal)
  const role = user === null ? undefined : await deps.roleOf(user)
  return await fleetAuthzDepsFor(deps.machines(), principal, role)
}

/** A gate refusal (a `TRPCError`) as the target's answer, in its own words. */
const refusedAs = (error: TRPCError): SyncWriteTarget =>
  refuseTarget(trpcErrorRefusal(error) ?? { kind: 'unauthorized' })

export async function fleetTarget(
  deps: FleetSyncDeps,
  name: FleetSyncCommandName,
  input: unknown,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  const { contract } = FLEET_COMMANDS[name]
  if (contract.serverRole === 'hub' && !deps.servesHub()) {
    return refusedAs(new TRPCError({ code: 'NOT_FOUND', message: NOT_ON_THIS_SERVER }))
  }
  const refusal = await fleetAuthzFailure(name, input, await authzFor(deps, principal))
  if (refusal !== undefined) return refusedAs(refusal)
  if (name === 'repos.setDefaultParentBranch') {
    // The branch is part of what the write names: asked of the machine that
    // holds the checkout, before the unit of work (POD-6417).
    const { path, branch, machineId } = input as {
      path: string
      branch: string | null
      machineId?: MachineId
    }
    try {
      await deps.repos().verifyDefaultParentBranch(path, branch, machineId)
    } catch (error) {
      // A refusal (no such branch, no machine) answers with its code and words;
      // a fault (the store read under it) is not a refusal (POD-7617).
      const refused = typedRefusal(error)
      if (refused === undefined) throw error
      return refusedAs(refused)
    }
  }
  return NO_TARGET
}

export function registerFleetCommands(registry: SyncWriteRegistry, deps: FleetSyncDeps): void {
  // One parsed command's machine evidence, held only until that command is gone.
  // The target runs outside the write transaction; its handler must not make an RPC.
  const repoAdds = new WeakMap<object, ReadonlyMap<string, PromiseSettledResult<PreparedRepoAdd>>>()
  for (const name of FLEET_SYNC_COMMANDS) {
    const { contract, handler } = FLEET_COMMANDS[name]
    const run = handler as FleetSyncHandler<unknown, unknown>
    registry.register({
      contract,
      target: async (input, { principal }) => {
        const target = await fleetTarget(deps, name, input, principal)
        if (target === NO_TARGET && (name === 'repos.add' || name === 'repos.addMany')) {
          const add = input as { path: string; paths: string[]; machineId?: MachineId }
          const prepared = new Map<string, PromiseSettledResult<PreparedRepoAdd>>()
          for (const path of name === 'repos.add' ? [add.path] : add.paths) {
            try {
              prepared.set(path, {
                status: 'fulfilled',
                value: await deps.repos().prepareAdd(path, add.machineId),
              })
            } catch (reason) {
              // addMany still reports each bad path independently in its handler.
              prepared.set(path, { status: 'rejected', reason })
            }
          }
          repoAdds.set(add, prepared)
        }
        return target
      },
      handle: async (ctx, input) => {
        const env: FleetWriteEnv = {
          // Read when a handler asks: the repository writes never do (POD-8196).
          get modules() {
            return deps.modules()
          },
          machines: deps.machines(),
          principal: ctx.principal,
          authz: await authzFor(deps, ctx.principal),
          repos: deps.repos(),
          store: deps.store(),
          writer: ctx.ledger,
          repoAdds: typeof input === 'object' && input !== null ? repoAdds.get(input) : undefined,
        }
        try {
          return await run({ env, input })
        } catch (error) {
          // The handler's own 4xx (a refused transfer, an invalid prefix) is a
          // definitive refusal with its message; anything else is a failure.
          const refusal = trpcErrorRefusal(error)
          if (refusal === undefined) throw error
          throw new SyncWriteRefused(refusal, { cause: error })
        }
      },
    })
  }
}
