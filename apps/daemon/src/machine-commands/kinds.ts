/**
 * THE KINDS OF MACHINE COMMAND THIS DAEMON CAN RUN (POD-7688).
 *
 * A feature brings its kind and the code that does the work on the machine; the store, the
 * order, the reports and the restart rules are the runner's. A kind that needs no part of the
 * daemon registers at module load (`registerCommandKind`); one that needs the daemon's sessions
 * (`session.interrupt`, POD-7675) is registered by the host runtime on the daemon's own kinds,
 * which fall back to the module-load ones.
 */
import type { MachineCommandKind } from '@podium/protocol/daemon'
import type { WrittenCommandFile } from './command-file-writes'

/** What `run` and `check` get besides the body. */
export interface CommandRunContext {
  readonly commandId: string
  readonly partition: string
  /** Raised when the server asks to stop the command. */
  readonly signal: AbortSignal
  /**
   * The command was found `running` at a daemon start and runs again (`onRestart: repeat`): an
   * earlier run may have done part of the work.
   */
  readonly repeated: boolean
  /**
   * The command's file `name` (POD-8060), read from the server over the link while it runs. It
   * rejects when the signal aborts or the server refuses (`command-ended`, `no-such-file`, ...).
   */
  readFile(name: string, opts?: CommandFileReadOptions): Promise<Uint8Array>
  /** The command's file `name`, written to `path` (created or replaced); its size. */
  readFileTo(name: string, path: string, opts?: CommandFileReadOptions): Promise<number>
  /** Upload bytes for this command. No result is reported until its completeness mark is durable. */
  writeFile(
    name: string,
    source: Uint8Array | { readonly path: string },
    opts?: CommandFileReadOptions,
  ): Promise<WrittenCommandFile>
  /** A restart check's durable evidence that the server acknowledged the whole file. */
  writtenFile(name: string): Promise<WrittenCommandFile | undefined>
  /**
   * The step the command is at now ("downloading", "installing"), a name its kind's status
   * declares in `stages` (POD-8017); at most 64 characters. It never throws and never waits.
   * Only the newest step goes to the server, at most one per 2 seconds; a call after the
   * command ended, or with unchanged progress, does nothing. Only a clone reports a percent.
   */
  progress(stage: string, percent?: number): void
}

export interface CommandFileReadOptions {
  /** Stops the read too (the kind's own time limit); the command's signal always does. */
  readonly signal?: AbortSignal
}

/**
 * What a context with no link to the server does (a test of a kind): it reads and writes no
 * file, and its steps go nowhere.
 */
export const NO_COMMAND_LINK: Pick<
  CommandRunContext,
  'readFile' | 'readFileTo' | 'writeFile' | 'writtenFile' | 'progress'
> = {
  readFile: async (name) => {
    throw new Error(`this command cannot read its file '${name}' here`)
  },
  readFileTo: async (name) => {
    throw new Error(`this command cannot read its file '${name}' here`)
  },
  writeFile: async (name) => {
    throw new Error(`this command cannot write its file '${name}' here`)
  },
  writtenFile: async () => undefined,
  progress: () => {},
}

/**
 * How `run` ends: done with a result, failed with a reason, stopped, or skipped because the
 * machine's own facts say not now (as a false `runIf` does).
 */
export type CommandRunOutcome =
  | { readonly state: 'succeeded'; readonly result?: unknown }
  | { readonly state: 'failed'; readonly reason: string; readonly result?: unknown }
  | { readonly state: 'cancelled'; readonly reason?: string }
  | { readonly state: 'skipped'; readonly reason: string }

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
  /** Optional cleanup after the runner has durably saved the result and its report. */
  readonly resultSaved?: (body: Body, context: CommandRunContext) => Promise<void>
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

/** A set of kinds; with `parent`, a kind not registered here is looked up there. */
export function createCommandKinds(parent?: CommandKinds): CommandKinds {
  const kinds = new Map<string, CommandKindDefinition>()
  return {
    register(kind, definition) {
      if (kinds.has(kind) || parent?.get(kind)) {
        throw new Error(`machine command kind '${kind}' is registered twice`)
      }
      kinds.set(kind, definition as CommandKindDefinition)
    },
    get: (kind) => kinds.get(kind) ?? parent?.get(kind),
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
