/**
 * THE EFFECT KINDS AS DATA (POD-8161, design "API without session objects" 3.4 and 5.1).
 *
 * An effect kind has two halves, and they run in different processes:
 *
 *  - the REQUEST half, declared here: the input schema, how long a record may wait, who may ask
 *    for it (`target`), the checks that need the input (`admit`), who may act on an existing
 *    record (`onRecord`), a human gate's decision (`gate`), a cancel the kind answers itself
 *    (`cancel`) and whether a machine command settles the record (`settledByCommand`). These
 *    read and write rows only, through {@link EffectKindContext}, so an api process creates,
 *    cancels and dismisses every kind without holding an executor;
 *  - the RUN half (`EffectExecutor`, `registry.ts`): `ready`, `run` and `recover`. Only the live
 *    part of the machine process registers executors (`live/effect-executors.ts`), and only its
 *    runner claims a record.
 *
 * Every kind the server serves is one row of the table `EFFECT_KINDS` (`kind-table.ts`), the
 * same in every process.
 */

import type { EffectDecision, EffectTarget, MachineId } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import type { z } from 'zod'
import type { ApiServices } from '../../api-services'
import type { CommandPrincipal } from '../../command-principal'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { SyncWriteContext, SyncWriteTarget } from '../sync-write/registry'

/** What a kind's request half reads: the workspace's rows and its api services. */
export interface EffectKindContext {
  readonly store: SessionStore
  readonly services: ApiServices
  /** Whether this process serves the hub's writes (`process.role.hub`). */
  readonly servesHub: boolean
}

export interface EffectKind<In = unknown> {
  readonly kind: string
  /**
   * An outside assistant's connection may ask for it (POD-9275): its {@link target} runs the
   * connection's guard, and its run checks the connection again. Absent: refused.
   */
  readonly servesConnections?: true
  /** Parses the input at create and before a run; its own input type is whatever the wire carried. */
  readonly input: z.ZodType<In, z.ZodTypeDef, unknown>
  /**
   * How long a record may wait to start. `null`: no deadline, the record waits pending until it
   * can start, however long that is (a start for a machine that is offline, POD-7758).
   */
  readonly deadlineMs: number | null
  /** What the kind acts on, decided from rows; `undefined` refuses. */
  target(
    target: EffectTarget,
    principal: CommandPrincipal,
    ctx: EffectKindContext,
  ): Promise<SyncWriteTarget>
  /**
   * Who may act on an EXISTING record (cancel, dismiss, a gated kind's decision), when that turns
   * on the record itself rather than its target: an approval is its person's alone (POD-6674).
   * Absent: `target`, asked of the record's target.
   */
  onRecord?(
    record: EffectRow,
    principal: CommandPrincipal,
    ctx: EffectKindContext,
  ): Promise<SyncWriteTarget>
  /**
   * A HUMAN GATE (POD-6674): the kind's records wait `pending` for a person's `decision`
   * (`records.effect.edit`), checked by {@link onRecord}. `decide` writes it in the edit's unit
   * of work, against the revision the person saw, and answers the record after the write.
   */
  readonly gate?: {
    decide(
      sync: SyncWriteContext,
      record: EffectRow,
      decision: EffectDecision,
      revision: number,
      ctx: EffectKindContext,
    ): Promise<EffectRow>
  }
  /**
   * RECORDS A MACHINE COMMAND SETTLES (POD-8076): the runner never dispatches, recovers or
   * expires one; the command's end settles it.
   */
  settledByCommand?(record: EffectRow): boolean
  /**
   * A cancel of an existing record that the kind answers itself (POD-8076): it writes in the
   * cancel's unit of work and answers the record after it, or refuses. `undefined`: the generic
   * cancel (a pending record ends, a running one is flagged for its run).
   */
  cancel?(
    sync: SyncWriteContext,
    record: EffectRow,
    ctx: EffectKindContext,
  ): Promise<EffectRow | undefined>
  /**
   * Checks that need the parsed input and the target together, at create (in the unit of work,
   * before the record is written). A refusal is the create's answer.
   */
  admit?(
    input: In,
    target: EffectTarget,
    principal: CommandPrincipal,
    ctx: EffectKindContext,
  ): Promise<SyncSubmitRefusal | undefined>
  /**
   * THE MACHINE A SERVER-RUN RECORD WAITS FOR (POD-8365): what a reader of the record shows it
   * waiting for ("Waiting for <machine>"), with that machine's saved online value. A start names
   * it in its input; an issue's work, by the issue's rows. A machine command's record names its
   * machine itself. Absent or `undefined`: none (the line says "the machine").
   */
  machine?(
    input: In,
    record: Pick<EffectRow, 'target' | 'createdBy'>,
    ctx: EffectKindContext,
  ): MachineId | undefined | Promise<MachineId | undefined>
  /**
   * What the feed shows of the input, for a kind declared outside the static table (a test's,
   * `declareEffectKind`, `declared-kinds.ts`). A served kind publishes by its rule (`published-input.ts`).
   */
  publish?(input: In): unknown
}

/** The kinds a process knows, by name: the static table, or a test's own. */
export interface EffectKinds {
  get(kind: string): EffectKind | undefined
}

/** One kind, typed by its input. */
export const defineEffectKind = <In>(kind: EffectKind<In>): EffectKind<In> => kind

/** When a record created at `now` expires unrun: `undefined` for a kind with no deadline. */
export function effectDeadlineAt(now: number, deadlineMs: number | null): number | undefined {
  return deadlineMs === null ? undefined : now + deadlineMs
}
