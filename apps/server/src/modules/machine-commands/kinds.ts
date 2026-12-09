/**
 * THE KINDS OF MACHINE COMMAND THE SERVER CAN HAND OVER (POD-7688).
 *
 * A feature declares its kind once, at module load, with `defineCommandKind`, and reacts to the
 * end of its commands with `onCommandEnded`. The daemon side registers the same kind name with
 * the code that does the work (`apps/daemon/src/machine-commands/`). The features that move onto
 * machine commands bring theirs (`session.interrupt`, `session.run`).
 */
import type { MachineId, UserId } from '@podium/model'
import type { MachineCommandKind, MachineCommandState } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { ServerCommandStatus } from './command-status'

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
   * Never refused for a full backlog (POD-7907): for a kind that stops work, whose refusal would
   * lose a decision already stored, and whose number of waiting commands is bounded otherwise.
   * Such a command still counts toward both backlogs. A `session.park` is ordered once per stop
   * of a running row, and every start that made the row run was a capped `session.run`; a
   * refused park left the process running, and the next connect revived the parked row. A
   * `session.interrupt` expires unsent seconds after it is created. Kinds that start work stay
   * capped.
   */
  readonly neverRefusedForBacklog?: boolean
  /**
   * Optional work at hand-over, such as building the body from current data. Returns the body
   * to send. A {@link PrepareRefusal} ends the command `failed` with its own reason; any other
   * throw ends it `failed` with `prepare-failed`.
   */
  readonly prepare?: (command: MachineCommandView, store: SessionStore) => Promise<unknown>
  /**
   * The sessions `prepare` writes through the session repository, whose writes to one session
   * wait their turn in a queue (POD-7759). The hand-over takes their turns BEFORE its
   * transaction, as the machine report batch does (POD-7725): a write already queued on one of
   * them waits for the transaction's lease, and a `prepare` inside the transaction that waited
   * for that write's turn would wait forever.
   */
  readonly writeTurns?: (body: unknown) => readonly string[]
  /**
   * What a person sees of the kind's commands (POD-8015): with it, every command of the kind
   * has an effect record, written with the command and moved by its start and end, in their
   * transactions (`command-status.ts`). Its id is `effect:<effect id>`.
   */
  readonly status?: ServerCommandStatus<Body>
}

/**
 * A `prepare` that refuses the command with a reason of its own (POD-7680: "session is
 * archived"). The command ends `failed` with `reason` and is not sent.
 */
export class PrepareRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason)
    this.name = 'PrepareRefusal'
  }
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
