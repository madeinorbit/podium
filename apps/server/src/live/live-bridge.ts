/**
 * THE LIVE BRIDGE (POD-8102; design "Many workspaces per machine process", POD-8084, section
 * 2.3).
 *
 * A request bound to a workspace reaches that workspace's live composition (its registry, its
 * repos, its modules) only through {@link liveOf}: when this process has the `machine` role and
 * the workspace is live here. It never loads one: a request is not a reason to hold session
 * objects in memory. Anywhere else it throws {@link MachineRoleRequired}, which the HTTP app
 * answers with `503 machine_role_required`.
 *
 * Every caller is a row of `live-bridge-allowlist.ts`, which says what replaces it; a test
 * fails when a file without a row calls `liveOf(`.
 */
import type { WorkspaceId } from '@podium/model'
import { boundWorkspaceOf } from '../workspace-edge'
import { countMachineRoleRequired } from './live-census'
import type { LiveComposition } from './live-composition'

/** This process cannot answer from live state: it has no `machine` role, or the workspace is not live here. */
export class MachineRoleRequired extends Error {
  override readonly name = 'MachineRoleRequired'
  readonly code = 'machine_role_required'
  readonly status = 503
  constructor(readonly workspaceId: WorkspaceId) {
    super(`machine_role_required: workspace ${workspaceId} is not live in this process`)
    // Counted here, so a throw a caller swallows is still seen (`live-census.ts`).
    countMachineRoleRequired()
  }
}

/** The live compositions this process holds, by workspace: the live host, when it has one. */
export interface LiveLookup {
  loaded(id: WorkspaceId): LiveComposition | undefined
}

let lookup: LiveLookup | undefined

/** Set once by the process's start: its live host, or nothing in a process without the role. */
export function installLiveLookup(next: LiveLookup | undefined): void {
  lookup = next
}

/** The live composition of the request's workspace, when it is live here; never loads one. */
export function liveOf(request: Request): LiveComposition {
  const id = boundWorkspaceOf(request)
  const live = lookup?.loaded(id)
  if (!live) throw new MachineRoleRequired(id)
  return live
}

/**
 * A stand-in that reaches `resolve()` only when one of its properties is read: the tRPC
 * context hands one for `registry`, `repos` and `modules`, so a context spread by a middleware
 * asks for nothing, and only a procedure that reads live state meets {@link MachineRoleRequired}.
 */
export function liveProxy<T extends object>(resolve: () => T): T {
  return new Proxy({} as T, {
    get: (_target, property) => {
      const target = resolve()
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    has: (_target, property) => Reflect.has(resolve(), property),
    set: (_target, property, value) => Reflect.set(resolve(), property, value),
  })
}
