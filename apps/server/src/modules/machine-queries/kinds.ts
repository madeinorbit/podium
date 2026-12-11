/**
 * THE KINDS OF MACHINE QUERY THE SERVER ASKS (POD-8022; design POD-8009 section 4).
 *
 * A feature declares its kind once, at module load:
 *
 *     defineQueryKind({ kind: K.dirBrowse, mayAsk: ({ machineId, machines }) => … })
 *
 * `mayAsk` is the access check for a person. It is required when the kind lists `'member'` in
 * `askedBy` (the definition throws without it), runs only when a member asks, and throws a
 * {@link MachineQueryRefused} (or any branded refusal, read as `forbidden`) or returns. Whether
 * the machine is linked, capable and not too busy is the mechanism's (`service.ts`), not the
 * kind's: a kind author writes none of it. The daemon side registers the same kind with the code
 * that answers it (`apps/daemon/src/machine-queries/`).
 *
 * A LIVE CONTROL kind (POD-8123, `machineControlKind`) is declared with {@link defineMachineControl}
 * and acted with `MachineQueryService.act`, never asked: it is asked by server code only (the
 * feature that acts checks the person itself, from rows, before it acts).
 */
import type { MachineId, UserId } from '@podium/model'
import type { AnyMachineQueryKind } from '@podium/protocol'
import type { z } from 'zod'
import type { SessionStore } from '../../store'
import type { MachinesService } from '../machines/service'

/** What a kind's `mayAsk` gets. */
export interface MayAskInput<Q extends AnyMachineQueryKind = AnyMachineQueryKind> {
  /** The signed-in member who asks. */
  readonly member: UserId
  readonly machineId: MachineId
  /** The request, parsed with the kind's shape. */
  readonly request: z.output<Q['request']>
  /** The machines of this workspace, for capability checks. */
  readonly machines: Pick<MachinesService, 'capabilityRejection' | 'machineName'>
  /** May this member use this machine now (`use`, with today's role and grants)? */
  readonly mayUseMachine: (member: UserId, machineId: MachineId) => Promise<boolean>
  /** Management access for queries that inspect a Podium-owned harness home. */
  readonly mayManageMachine?: (member: UserId, machineId: MachineId) => Promise<boolean>
  /** Stored facts only: a kind never acquires a resident session to answer a request. */
  readonly store: SessionStore
}

/**
 * What a kind's preparation gets: stored facts only, in every process that asks. The background
 * worker holds no machines service and checks no member (POD-8030), so neither is here.
 */
export type ForMachineContext = Pick<MayAskInput, 'machineId' | 'store'> & {
  readonly member: UserId | undefined
}

export interface ServerQueryKind<Q extends AnyMachineQueryKind = AnyMachineQueryKind> {
  readonly kind: Q
  /** Required when the kind lists `'member'`. Throws a refusal for a person, or returns. */
  readonly mayAsk?: (input: MayAskInput<Q>) => Promise<void> | void
  /** Discard these fields from the caller's request before parsing or checking access. */
  readonly serverFields?: readonly (keyof z.output<Q['request']> & string)[]
  /**
   * A capability the machine's link must have accepted besides machine.queries.v1, checked in
   * the link holder before the frame goes out: a link without it is `machine-too-old`. The login
   * copy's kinds name the identity guard (POD-8027): a daemon that cannot keep a different login
   * of the same harness must never receive one.
   */
  readonly linkCapability?: string
  /** Fill server-owned fields from stored facts before dispatch, for every asker. */
  readonly forMachine?: (
    request: z.output<Q['request']>,
    context: ForMachineContext,
  ) => z.input<Q['request']> | Promise<z.input<Q['request']>>
}

export interface MachineQueryKinds {
  define<Q extends AnyMachineQueryKind>(definition: ServerQueryKind<Q>): void
  get(kind: string): ServerQueryKind | undefined
  /** Every defined kind name, sorted. */
  names(): string[]
}

export function createMachineQueryKinds(): MachineQueryKinds {
  const kinds = new Map<string, ServerQueryKind>()
  return {
    define(definition) {
      const name = definition.kind.kind
      if (kinds.has(name)) throw new Error(`machine query kind '${name}' is defined twice`)
      if (definition.kind.askedBy.includes('member') && definition.mayAsk === undefined) {
        throw new Error(
          `machine query kind '${name}' may be asked by a member, so it must define mayAsk`,
        )
      }
      kinds.set(name, definition as unknown as ServerQueryKind)
    },
    get: (kind) => kinds.get(kind),
    names: () => [...kinds.keys()].sort(),
  }
}

/** The server's own kinds. */
export const machineQueryKinds: MachineQueryKinds = createMachineQueryKinds()

/** Declare a kind with the server. One call per kind, at module load. */
export function defineQueryKind<Q extends AnyMachineQueryKind>(
  definition: ServerQueryKind<Q>,
): void {
  if (definition.kind.control) {
    throw new Error(
      `'${definition.kind.kind}' is live control: declare it with defineMachineControl`,
    )
  }
  machineQueryKinds.define(definition)
}

/**
 * Declare a LIVE CONTROL kind with the server (POD-8123). One call per kind, at module load, by an
 * import every server role makes. No `mayAsk`: only server code acts.
 */
export function defineMachineControl<Q extends AnyMachineQueryKind>(
  definition: Omit<ServerQueryKind<Q>, 'mayAsk' | 'serverFields'>,
): void {
  if (!definition.kind.control) {
    throw new Error(`'${definition.kind.kind}' is a query: declare it with defineQueryKind`)
  }
  machineQueryKinds.define(definition)
}
