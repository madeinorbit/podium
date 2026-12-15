/**
 * HOW THE SERVER SAVES EACH KIND OF MACHINE REPORT, DECLARED ONCE (POD-7725).
 *
 * A kind is defined with {@link defineReportKind}: its shared spec (name, form, body shape and
 * largest body, from `MACHINE_REPORT_KINDS` in the protocol), what the report is ABOUT, and how
 * it is saved:
 *
 * - `subject`: `'session'` (the body carries `sessionId`; the session must exist and belong to
 *   the reporting machine, or the report is refused `not-yours` before `apply` runs) or
 *   `'machine'` (about the reporting machine itself, which the transport authenticated). A kind
 *   without a subject cannot be defined.
 * - `apply(body, ctx)`: the database writes, in the batch's transaction. What it returns is
 *   handed to `afterCommit`.
 * - `afterCommit(result, body, ctx)`: what follows from the saved report (broadcasts, reactions,
 *   events), once the transaction committed. Not run for a report whose apply failed.
 *
 * A VALUE kind declares (POD-8012, POD-8225), each run in the batch's transaction:
 * - `key(body)`: required; the daemon's value key, for both values and removals. The mechanism
 *   records the last successfully applied report per key so a parked replay cannot replace it.
 * - `applyMany(bodies, ctx)` INSTEAD of `apply`: the mechanism hands it the longest run of
 *   consecutive value reports of the kind in a batch, in number order (a removal or a mark ends
 *   a run), so a kind that writes a whole list in a fixed number of statements does that once.
 *   A failure parks the whole run. Such a kind has no `afterCommit`.
 * - `remove(body, ctx)`: required for a kind whose spec declares `removal`; called for a report
 *   marked `removed`, with a body of the removal's shape.
 * - `restated(ctx)`: optional; called for the mark that follows the re-report of every current
 *   value of the kind in `ctx.epoch`. A kind that stamps its rows with the epoch in `apply` can
 *   drop here the rows of the machine not written in this epoch. A kind without it ignores the
 *   mark.
 *
 * Everything else (numbers, repeats, epochs, sizes, shapes, ownership, parking, confirmation) is
 * the mechanism's (`service.ts`); a kind author writes none of it.
 */
import type { MachineId, SessionId, SessionStatus } from '@podium/model'
import type { MachineReportKindSpec, MachineReportSpecRemoval } from '@podium/protocol/daemon'
import type { z } from 'zod'

/** What a session subject's report is checked and held under. */
export interface SessionReportSubject {
  readonly sessionId: string
}

/** How a kind's `apply` reaches the features it writes through. */
export interface MachineReportApplyContext<Ports = unknown> {
  /** The machine that reported, from the authenticated transport. */
  readonly machineId: MachineId
  /** The report's number on that machine; for a run given to `applyMany`, the last one's. */
  readonly seq: number
  /** The machine's report epoch the report was made in (POD-8012). */
  readonly epoch: number
  readonly now: number
  /** The features of this workspace a kind applies through. */
  readonly ports: Ports
  /**
   * The reports of the same batch applied after this one IN THIS TRANSACTION, in order: empty
   * when the batch is applied one report at a time. A start whose command's result follows here
   * leaves the record to that result, so the batch writes one change for it (POD-8015).
   */
  readonly later: readonly { readonly kind: string; readonly body: unknown }[]
  /**
   * A session subject's one report (`apply`, `afterCommit`): the session row's status as the
   * batch's ownership read found it (POD-8050). Absent for a machine subject and a run.
   */
  readonly sessionStatus?: SessionStatus
}

export interface ReportKindDefinition<
  Spec extends MachineReportKindSpec = MachineReportKindSpec,
  Ports = unknown,
  Result = unknown,
> {
  readonly kind: Spec
  readonly subject: 'session' | 'machine'
  /**
   * Session subjects only: which sessions are made resident while the report is applied.
   * `running` (the default): a session that is starting or live; a report about a parked one is
   * judged without loading it. `any`: every session of this machine.
   */
  readonly loads?: 'running' | 'any'
  /** Value kinds: purely compute the daemon's key from a value or removal body, without I/O. */
  key?(body: z.infer<Spec['body']> | MachineReportSpecRemoval<Spec>): string
  /** Save one report. Exactly one of `apply` and `applyMany` is given. */
  apply?(body: z.infer<Spec['body']>, ctx: MachineReportApplyContext<Ports>): Promise<Result>
  /** Value kinds: save a run of consecutive reports of the kind, in number order. */
  applyMany?(
    bodies: readonly z.infer<Spec['body']>[],
    ctx: MachineReportApplyContext<Ports>,
  ): Promise<void>
  /** Kinds with a removal: the key the body names no longer exists on the machine. */
  remove?(
    body: MachineReportSpecRemoval<Spec>,
    ctx: MachineReportApplyContext<Ports>,
  ): Promise<void>
  /** Value kinds: every current value of the kind was reported again in `ctx.epoch`. */
  restated?(ctx: MachineReportApplyContext<Ports>): Promise<void>
  afterCommit?(
    result: Result,
    body: z.infer<Spec['body']>,
    ctx: MachineReportApplyContext<Ports>,
  ): Promise<void> | void
}

/**
 * Define how the server saves one kind of report. Refuses a definition without a subject, one
 * with neither or both of `apply` and `applyMany`, a removal kind without `remove`, and the value
 * kind members on a kind they do not fit.
 */
export function defineReportKind<Spec extends MachineReportKindSpec, Ports, Result>(
  definition: ReportKindDefinition<Spec, Ports, Result>,
): ReportKindDefinition<Spec, Ports, Result> {
  const name = definition.kind.kind
  const refuse = (why: string): never => {
    throw new Error(`the report kind '${name}' ${why}`)
  }
  const subject = (definition as { subject?: unknown }).subject
  if (subject !== 'session' && subject !== 'machine') {
    refuse(
      "names no subject: a kind says whether it is about a 'session' or the reporting 'machine'",
    )
  }
  const one = typeof definition.apply === 'function'
  const many = typeof definition.applyMany === 'function'
  if (one === many) refuse('gives exactly one of apply and applyMany')
  const value = definition.kind.form === 'value'
  if (many && !value) refuse('is an event: only a value kind has applyMany')
  if (many && definition.afterCommit) refuse('has applyMany: a run has no afterCommit')
  if (definition.restated && !value) refuse('is an event: only a value kind has restated')
  const removal = definition.kind.removal !== undefined
  if (removal && typeof definition.remove !== 'function') {
    refuse('declares a removal: its definition gives remove')
  }
  if (!removal && definition.remove) refuse('declares no removal: it has no remove')
  if (value && typeof definition.key !== 'function') refuse('is a value: it declares its key')
  if (!value && definition.key) refuse('is an event: only a value kind has a key')
  return definition
}

/** The kinds one server knows, by name. */
export interface ReportKindRegistry<Ports = unknown> {
  get(kind: string): ReportKindDefinition<MachineReportKindSpec, Ports> | undefined
  /** Every known kind name, sorted. */
  names(): string[]
}

/** A registry of these definitions. A name defined twice is refused. */
export function createReportKindRegistry<Ports>(
  definitions: readonly ReportKindDefinition<MachineReportKindSpec, Ports, unknown>[],
): ReportKindRegistry<Ports> {
  const byName = new Map<string, ReportKindDefinition<MachineReportKindSpec, Ports>>()
  for (const definition of definitions) {
    const name = definition.kind.kind
    if (byName.has(name)) throw new Error(`the report kind '${name}' is defined twice`)
    defineReportKind(definition)
    byName.set(name, definition as ReportKindDefinition<MachineReportKindSpec, Ports>)
  }
  const names = [...byName.keys()].sort()
  return { get: (kind) => byName.get(kind), names: () => [...names] }
}

/** The session a session subject's body names. */
export const subjectSessionId = (body: unknown): SessionId | undefined => {
  const id = (body as Partial<SessionReportSubject> | null)?.sessionId
  return typeof id === 'string' && id.length > 0 ? (id as SessionId) : undefined
}
