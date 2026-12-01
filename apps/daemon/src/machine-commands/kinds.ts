/**
 * THE KINDS OF MACHINE COMMAND THIS DAEMON CAN RUN (POD-7688).
 *
 * A feature brings its kind and the code that does the work on the machine; the store, the
 * order, the reports and the restart rules are the runner's. No production kind is registered
 * yet: the features that move onto machine commands register theirs.
 */
import type { MachineCommandKind } from '@podium/protocol/daemon'

/** What `run` and `check` get besides the body. */
export interface CommandRunContext {
  readonly commandId: string
  readonly partition: string
  /** Raised when the server asks to stop the command. */
  readonly signal: AbortSignal
}

/** How `run` ends: done with a result, failed with a reason, or stopped. */
export type CommandRunOutcome =
  | { readonly state: 'succeeded'; readonly result?: unknown }
  | { readonly state: 'failed'; readonly reason: string; readonly result?: unknown }
  | { readonly state: 'cancelled'; readonly reason?: string }

/** What a `check` after a crash found: an outcome, or that it cannot tell. */
export type CommandCheckOutcome =
  | CommandRunOutcome
  | { readonly state: 'unknown'; readonly reason?: string }

/**
 * What happens to a command found `running` when the daemon starts:
 * - `repeat`: running it again is harmless, so it runs again;
 * - `{ check }`: look at the world and say how it ended, or `unknown`;
 * - `unknown`: it ends `unknown` and does not run again.
 */
export type CommandRestartRule<Body> =
  | 'repeat'
  | 'unknown'
  | {
      readonly check: (body: Body, context: CommandRunContext) => Promise<CommandCheckOutcome>
    }

/** A body's shape: a zod schema fits. */
export interface CommandBodySchema<Body> {
  safeParse(value: unknown): { success: true; data: Body } | { success: false }
}

export interface CommandKindDefinition<Body = unknown> {
  /** The body's shape; a body that does not parse ends the command `failed`. */
  readonly schema: CommandBodySchema<Body>
  /** Do all the work. A throw ends the command `failed` with the error's message. */
  readonly run: (body: Body, context: CommandRunContext) => Promise<CommandRunOutcome>
  readonly onRestart: CommandRestartRule<Body>
  /**
   * Evaluate the command's `run_if` with this machine's own facts, just before it starts.
   * False ends the command `skipped`. A kind without it cannot take a command with a condition.
   */
  readonly runIf?: (condition: unknown, body: Body) => boolean | Promise<boolean>
}

export interface CommandKinds {
  register<Body>(kind: MachineCommandKind, definition: CommandKindDefinition<Body>): void
  get(kind: string): CommandKindDefinition | undefined
}

export function createCommandKinds(): CommandKinds {
  const kinds = new Map<string, CommandKindDefinition>()
  return {
    register(kind, definition) {
      if (kinds.has(kind)) throw new Error(`machine command kind '${kind}' is registered twice`)
      kinds.set(kind, definition as CommandKindDefinition)
    },
    get: (kind) => kinds.get(kind),
  }
}

/** The daemon's own kinds. */
export const machineCommandKinds: CommandKinds = createCommandKinds()

/** Register a kind with the daemon. One call per kind, at module load. */
export function registerCommandKind<Body>(
  kind: MachineCommandKind,
  definition: CommandKindDefinition<Body>,
): void {
  machineCommandKinds.register(kind, definition)
}
