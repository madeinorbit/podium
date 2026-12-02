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
 * Everything else (numbers, repeats, epochs, sizes, shapes, ownership, parking, confirmation) is
 * the mechanism's (`service.ts`); a kind author writes none of it.
 */
import type { MachineId, SessionId } from '@podium/model'
import type { MachineReportKindSpec } from '@podium/protocol/daemon'
import type { z } from 'zod'

/** What a session subject's report is checked and held under. */
export interface SessionReportSubject {
  readonly sessionId: string
}

/** How a kind's `apply` reaches the features it writes through. */
export interface MachineReportApplyContext<Ports = unknown> {
  /** The machine that reported, from the authenticated transport. */
  readonly machineId: MachineId
  /** The report's number on that machine. */
  readonly seq: number
  readonly now: number
  /** The features of this workspace a kind applies through. */
  readonly ports: Ports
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
  apply(body: z.infer<Spec['body']>, ctx: MachineReportApplyContext<Ports>): Promise<Result>
  afterCommit?(
    result: Result,
    body: z.infer<Spec['body']>,
    ctx: MachineReportApplyContext<Ports>,
  ): Promise<void> | void
}

/** Define how the server saves one kind of report. Refuses a definition without a subject. */
export function defineReportKind<Spec extends MachineReportKindSpec, Ports, Result>(
  definition: ReportKindDefinition<Spec, Ports, Result>,
): ReportKindDefinition<Spec, Ports, Result> {
  const subject = (definition as { subject?: unknown }).subject
  if (subject !== 'session' && subject !== 'machine') {
    throw new Error(
      `the report kind '${definition.kind.kind}' names no subject: a kind says whether it is ` +
        "about a 'session' or the reporting 'machine'",
    )
  }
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
