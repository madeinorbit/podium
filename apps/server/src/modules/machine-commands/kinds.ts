/**
 * THE KINDS OF MACHINE COMMAND THE SERVER CAN HAND OVER (POD-7688).
 *
 * A feature declares its kind once, at module load, with `defineCommandKind`, and reacts to the
 * end of its commands with `onCommandEnded`. The daemon side registers the same kind name with
 * the code that does the work (`apps/daemon/src/machine-commands/`). No production kind exists
 * yet: the features that move onto machine commands bring theirs.
 */
import type { MachineId, UserId } from '@podium/model'
import type { MachineCommandKind, MachineCommandState } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'

/** A body's shape: a zod schema fits. */
export interface CommandBodySchema<Body> {
  safeParse(value: unknown): { success: true; data: Body } | { success: false }
}

/** What a feature, a test or a screen can read about one command. */
export interface MachineCommandView {
  readonly id: string
  readonly machineId: MachineId
  readonly seq: number
  readonly kind: string
  readonly partition: string
  readonly body: unknown
  readonly onBehalfOf: UserId | null
  readonly state: MachineCommandState
  readonly reason: string | null
  readonly result: unknown
  readonly cancelRequested: boolean
  readonly createdAt: number
  readonly endedAt: number | null
}

export interface ServerCommandKind<Body = unknown> {
  readonly kind: MachineCommandKind
  /** The body's shape, checked when the command is created. */
  readonly schema: CommandBodySchema<Body>
  /**
   * At hand-over, check again that `on_behalf_of` may still use the machine. When not, the
   * command ends `failed` with `access-ended` and is not sent.
   */
  readonly recheck?: boolean
  /**
   * Optional work at hand-over, such as building the body from current data. Returns the body
   * to send. A throw ends the command `failed` with `prepare-failed`.
   */
  readonly prepare?: (command: MachineCommandView, store: SessionStore) => Promise<unknown>
}

/** Called in the transaction that ended the command. A throw rolls that transaction back. */
export type CommandEndedHandler = (
  command: MachineCommandView,
  store: SessionStore,
) => Promise<void>

export interface MachineCommandKinds {
  define<Body>(definition: ServerCommandKind<Body>): void
  get(kind: string): ServerCommandKind | undefined
  onEnded(kind: MachineCommandKind, handler: CommandEndedHandler): () => void
  endedHandlers(kind: string): readonly CommandEndedHandler[]
}

export function createMachineCommandKinds(): MachineCommandKinds {
  const kinds = new Map<string, ServerCommandKind>()
  const ended = new Map<string, CommandEndedHandler[]>()
  return {
    define(definition) {
      if (kinds.has(definition.kind)) {
        throw new Error(`machine command kind '${definition.kind}' is defined twice`)
      }
      kinds.set(definition.kind, definition as ServerCommandKind)
    },
    get: (kind) => kinds.get(kind),
    onEnded(kind, handler) {
      const list = ended.get(kind) ?? []
      list.push(handler)
      ended.set(kind, list)
      return () => {
        const at = list.indexOf(handler)
        if (at >= 0) list.splice(at, 1)
      }
    },
    endedHandlers: (kind) => ended.get(kind) ?? [],
  }
}

/** The server's own kinds. */
export const machineCommandKinds: MachineCommandKinds = createMachineCommandKinds()

/** Declare a kind with the server. One call per kind, at module load. */
export function defineCommandKind<Body>(definition: ServerCommandKind<Body>): void {
  machineCommandKinds.define(definition)
}

/** React to the end of every command of `kind`, in the transaction that ended it. */
export function onCommandEnded(kind: MachineCommandKind, handler: CommandEndedHandler): () => void {
  return machineCommandKinds.onEnded(kind, handler)
}
