/**
 * THE STATUS OF A MACHINE COMMAND KIND, DECLARED ONCE (POD-8015, design POD-8010 Q2, Q6, Q8).
 *
 * A machine command kind that a person should see declares here what its effect record says:
 * its title, its running line, its done line, which results fall short for a person, when it
 * may be cancelled, and the text of each reason it can end with. The server reads it to write
 * the record's failure code and text; the web app, the phone and the command line app read it
 * to draw the record ({@link commandStatusText}). One declaration, so no surface can come to
 * disagree with another about what a command did.
 *
 * This file imports nothing: the web app and the phone load it without the wire schema.
 */

/**
 * When a person may cancel a command of the kind:
 * - `never`;
 * - `before-start`: while it waits; once the machine has it, no more;
 * - `any-time`;
 * - `abandon` (POD-8060): while it waits, as `before-start`; once the machine has it, only while
 *   the machine is offline, and then the cancel is "Stop waiting": the record ends at once,
 *   `unknown` with the reason `abandoned` (the machine may still do it when it is back), and the
 *   cancel still reaches the machine at its next connect.
 */
export type CommandCancelRule = 'never' | 'before-start' | 'any-time' | 'abandon'

export interface CommandStatusDeclaration<Result = unknown, Reason extends string = string> {
  /** The machine command kind, which is also the effect record's kind. */
  readonly kind: string
  /** What a person calls it: "Remove worktree". */
  readonly title: string
  /** The line while it runs: "Removing the worktree". */
  readonly running: string
  /**
   * The steps its daemon handler reports with `context.progress(name)` (POD-8017), each with
   * the line shown while the command is at it: `{ downloading: 'Downloading the installer' }`.
   * A step this reader does not know is shown by its name.
   */
  readonly stages?: Readonly<Record<string, string>>
  /** The line once it succeeded, from its result. Absent: "Done". */
  readonly done?: (result: Result) => string
  /** Full failure text written by the server, including the reason and what to do. */
  readonly failed?: (reason: string) => string
  /** Full text written by the server when the outcome is unknown. */
  readonly unknown?: string
  /** When a person may cancel it. */
  readonly cancel: CommandCancelRule
  /**
   * A succeeded command whose result falls short for a person (unsaved changes kept a
   * worktree): the reason it is shown as failed with. `undefined`: it did what was asked.
   */
  readonly shortfall?: (result: Result) => Reason | undefined
  /** More lines a person needs to act on an ended record (the files with changes). */
  readonly detail?: (result: Result) => readonly string[] | undefined
  /** How a command the machine skipped ends its record. Default `cancelled`. */
  readonly skipped?: 'cancelled' | 'succeeded'
  /** The kind's own reasons and their texts. Each says what happened and what to do. */
  readonly reasons: Readonly<Record<Reason, string>>
}

/** Any kind's declaration, as a reader that does not know the kind's result type holds it. */
// biome-ignore lint/suspicious/noExplicitAny: a registry of every kind's declaration.
export type AnyCommandStatus = CommandStatusDeclaration<any, string>

// side-state: declaration: filled once per kind at module load, never written after.
const declarations = new Map<string, AnyCommandStatus>()

/** Declare a kind's status. One call per kind, at module load. */
export function defineCommandStatus<Result, Reason extends string = string>(
  declaration: CommandStatusDeclaration<Result, Reason>,
): CommandStatusDeclaration<Result, Reason> {
  const existing = declarations.get(declaration.kind)
  if (existing !== undefined && existing !== declaration) {
    throw new Error(`command status of '${declaration.kind}' is declared twice`)
  }
  declarations.set(declaration.kind, declaration as AnyCommandStatus)
  return declaration
}

/** The declaration of `kind`, or `undefined` for a kind with none known to this reader. */
export function commandStatusOf(kind: string): AnyCommandStatus | undefined {
  return declarations.get(kind)
}

/** Every declared kind, sorted: what a server's record kind token fingerprints. */
export function commandStatusKinds(): readonly string[] {
  return [...declarations.keys()].sort()
}
