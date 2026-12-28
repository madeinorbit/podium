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
import type { LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { type CommandFilesDeclaration, checkCommandFilesDeclaration } from './command-files'
import type { ServerCommandStatus } from './command-status'

/** The verb a kind's hand-over checks again. */
export type MachineRecheckVerb = 'use' | 'manage'

/** The verb `recheck` names, or `undefined` for a kind that checks nothing at hand-over. */
export const recheckVerbOf = (
  recheck: ServerCommandKind['recheck'],
): MachineRecheckVerb | undefined =>
  recheck === true ? 'use' : recheck === false || recheck === undefined ? undefined : recheck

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
  /**
   * The command was handed to its machine (`sent_at` is set, POD-8060). A flow that branches on
   * "did the machine get it" reads this, never the reason.
   */
  readonly handedOver: boolean
  readonly createdAt: number
  readonly endedAt: number | null
}

export interface ServerCommandKind<Body = unknown> {
  readonly kind: MachineCommandKind
  /** The body's shape, checked when the command is created. */
  readonly schema: CommandBodySchema<Body>
  /**
   * At hand-over, check again that `on_behalf_of` still holds this verb on the machine: `use`,
   * or `manage` for a kind whose action needs it (POD-8074: installing an agent program). When
   * not, the command ends `failed` with `access-ended` and is not sent. `true` is read as `use`
   * while kinds of other branches still spell it so. A kind that only undoes or finishes has
   * none.
   */
  readonly recheck?: boolean | MachineRecheckVerb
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
   * to send. A {@link PrepareRefusal} ends the command `failed` with its own reason, a
   * {@link PrepareLater} leaves it waiting; any other throw ends it `failed` with
   * `prepare-failed`.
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
   * What a person sees of the kind's commands (POD-8015): by default an effect record follows
   * creation, start and end. `record: 'on-trouble'` only inserts an already-ended record for a
   * failed or unknown end (POD-8018). Every record write is in the command's transaction.
   */
  readonly status?: ServerCommandStatus<Body>
  /**
   * The bytes a command of the kind names, too large for its row (POD-8060,
   * `command-files.ts`): each file's name, largest size, source and when its rows go.
   */
  readonly files?: CommandFilesDeclaration
  /**
   * The body holds a person's text (a message, an answer): the transaction that ends the command
   * replaces the stored body by `{}`, AFTER the `onCommandEnded` handlers ran (they read it).
   */
  readonly scrubOnEnd?: true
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

/**
 * A `prepare` that cannot tell now whether the command may go (POD-9295: the memberships could
 * not be read). The command keeps waiting, with everything numbered after it for that machine,
 * and the hand-over is tried again in a moment. Only for a fault that passes by itself: the
 * machine gets no new command meanwhile.
 */
export class PrepareLater extends Error {
  constructor(options?: ErrorOptions) {
    super('the command cannot be handed over now', options)
    this.name = 'PrepareLater'
  }
}

/**
 * What an end handler writes with (POD-8177): the workspace's store and its ledger composition in
 * the process that ended the command, which may be any role (the machine process's report or
 * hand-over, a cancel or a machine's removal in an api process, the background worker's expiry
 * job). A handler takes what it writes with from here, never from a map one process's service
 * filled. `ledger` is the data composition's (`composeData`; the job runner's
 * `recordWritingStores` composes the same for a job's store), so a record written through it
 * reaches client apps with the rows, in the ending transaction.
 */
export interface CommandEndedContext {
  readonly store: SessionStore
  readonly ledger: LedgerComposition
}

/**
 * Called in the transaction that ended the command. A throw rolls that transaction back, so a
 * handler answers every case it can expect as a value (the brief rule 3b of POD-8058).
 */
export type CommandEndedHandler = (
  command: MachineCommandView,
  ctx: CommandEndedContext,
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
      checkCommandFilesDeclaration(definition.kind, definition.files)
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
