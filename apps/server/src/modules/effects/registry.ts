/**
 * THE EFFECT EXECUTOR REGISTRY (ADR 12 D5 E2, POD-6357).
 *
 * One registration per effect kind (`issue.merge`, `file.write`, …). A kind
 * supplies everything that differs between effects, and nothing else:
 *
 *  - `input`: the schema of its input, applied when the record is created;
 *  - `target`: the live permission check on what it acts on (ADR 12 D2 step 4),
 *    the same for create, cancel and dismiss;
 *  - `deadlineMs`: how long a record may wait to start before it expires unrun,
 *    or `null`: it waits until it can start (POD-7758);
 *  - `publish`: what of the input the feed carries (default: all of it);
 *  - `run`: the work, once the record is claimed (`running`);
 *  - `recover`: after a crash mid-run, check the world and say what happened.
 *
 * EXECUTOR RULES (ADR 12 D5). A run is keyed by the record's id: an executor
 * that finds its work already done for this id answers `succeeded`. It never
 * writes status itself; it returns an {@link EffectOutcome} and reports progress
 * through `ctx.stage`, and the runner writes both through the Authority with
 * the record id as the causation. A throw means the executor lost track after
 * the effect may have happened, so it reads as `unknown`, never as a retry.
 */

import type { EffectDecision, EffectTarget } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import type { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import type { EffectRow } from '../../store/effects'
import type { SyncWriteContext, SyncWriteTarget } from '../sync-write/registry'

/** How a run ended, as the executor says it. */
export type EffectOutcome =
  | { readonly status: 'succeeded'; readonly result?: unknown }
  | {
      readonly status: 'failed'
      readonly error: { readonly code: string; readonly message: string }
      readonly result?: unknown
    }
  | { readonly status: 'cancelled' }
  | {
      readonly status: 'unknown'
      readonly error?: { readonly code: string; readonly message: string }
    }
  /**
   * The work goes on without this run (POD-6358): an update whose server is
   * restarting under it, or a run aborted because this process is stopping.
   * Nothing is written; the record stays `running`, and the next sweep with no
   * live run hands it to the kind's `recover`.
   */
  | { readonly status: 'running' }

export interface EffectRunContext<In> {
  readonly record: EffectRow
  /** The input, parsed with the kind's schema. */
  readonly input: In
  /**
   * Report progress (`rebasing`, `cloning`); it shows on every device. `result`
   * publishes what is already known of the answer while the run goes on (an
   * update's operation id); absent, the record's result stays as it was.
   */
  stage(stage: string, result?: unknown): Promise<void>
  /** Whether someone has asked to cancel, read now. Check at safe points. */
  cancelRequested(): Promise<boolean>
  /** Aborted when a cancel request commits while this run is live, and on stop. */
  readonly signal: AbortSignal
  /**
   * Aborted only when this process stops its runner (POD-6358): the run is not
   * being cancelled, its process is going away. Work that carries on without
   * the process answers `{ status: 'running' }` and is recovered on the next boot.
   */
  readonly stopped: AbortSignal
}

export interface EffectExecutor<In = unknown> {
  readonly kind: string
  /** Parses the stored input; its own input type is whatever the wire carried. */
  readonly input: z.ZodType<In, z.ZodTypeDef, unknown>
  /** What the kind acts on, checked live; `undefined` refuses. */
  target(target: EffectTarget, principal: CommandPrincipal): Promise<SyncWriteTarget>
  /**
   * Who may act on an EXISTING record (cancel, dismiss, a gated kind's
   * decision), when that turns on the record itself rather than its target: an
   * approval is its person's alone, whoever else may read it (POD-6674).
   * Absent: `target`, asked of the record's target.
   */
  onRecord?(record: EffectRow, principal: CommandPrincipal): Promise<SyncWriteTarget>
  /**
   * A HUMAN GATE (POD-6674): the kind's records wait `pending` for a person's
   * `decision` (`records.effect.edit`), checked by {@link onRecord}. `decide`
   * writes it in the edit's unit of work, against the revision the person saw,
   * and answers the record after the write; a decided or moved record refuses.
   * An approved record is claimed by the trigger like any other.
   */
  readonly gate?: {
    decide(
      ctx: SyncWriteContext,
      record: EffectRow,
      decision: EffectDecision,
      revision: number,
    ): Promise<EffectRow>
  }
  /**
   * RECORDS A MACHINE COMMAND SETTLES (POD-8076): a record of this kind whose work a machine
   * command does, though the record names no machine (an approved operation on a machine, whose
   * command `approval:<id>` the decision stored). The runner never dispatches, recovers or
   * expires one: the command's end settles it, in the transaction that ended the command.
   */
  settledByCommand?(record: EffectRow): boolean
  /**
   * A cancel of an existing record that the kind answers itself (POD-8076): it writes in the
   * cancel's unit of work and answers the record after it, or refuses. `undefined`: the generic
   * cancel (a pending record ends, a running one is flagged for its run).
   */
  cancel?(ctx: SyncWriteContext, record: EffectRow): Promise<EffectRow | undefined>
  /**
   * Checks that need the parsed input and the target together, at create (in
   * the unit of work, before the record is written): that the input addresses
   * the target it names, a rule that reads other rows. A refusal is the
   * create's answer. Absent: nothing beyond `target`.
   */
  admit?(
    input: In,
    target: EffectTarget,
    principal: CommandPrincipal,
  ): Promise<SyncSubmitRefusal | undefined>
  /**
   * How long a record may wait to start. `null`: no deadline, the record waits pending until it
   * can start, however long that is (a start for a machine that is offline, POD-7758).
   */
  readonly deadlineMs: number | null
  /**
   * What the feed carries of the input. Default: the input as given. Called
   * with the STORED input, which the create parsed with {@link input}; a rule
   * a real kind uses lives in `published-input.ts`, so the sync worker, which
   * holds no executor, applies it too.
   */
  publish?(input: In): unknown
  /**
   * Whether the record can start NOW, asked before the claim (POD-6398). False
   * leaves it `pending` and untouched (no attempt counted): the sweep asks
   * again, a `poke` asks at once, and its deadline (if it has one) still expires it unrun. For
   * work that needs something only the world can supply, such as a machine
   * whose daemon is attached. Absent: always ready.
   */
  ready?(record: EffectRow, input: In): boolean | Promise<boolean>
  run(ctx: EffectRunContext<In>): Promise<EffectOutcome>
  /**
   * A record found `running` with no live run (the server stopped mid-run).
   * Check the world: done → `succeeded`, not done and safe to say so → `failed`,
   * cannot tell → `unknown`. Absent: `unknown`.
   */
  recover?(ctx: EffectRunContext<In>): Promise<EffectOutcome>
}

/** When a record created at `now` expires unrun: `undefined` for a kind with no deadline. */
export function effectDeadlineAt(now: number, deadlineMs: number | null): number | undefined {
  return deadlineMs === null ? undefined : now + deadlineMs
}

export class EffectExecutorRegistry {
  private readonly executors = new Map<string, EffectExecutor>()

  register<In>(executor: EffectExecutor<In>): void {
    if (this.executors.has(executor.kind)) {
      throw new Error(`effects: ${executor.kind} is registered twice`)
    }
    if (executor.deadlineMs !== null && !(executor.deadlineMs > 0)) {
      throw new Error(`effects: ${executor.kind} needs a positive deadline or none`)
    }
    this.executors.set(executor.kind, executor as unknown as EffectExecutor)
  }

  get(kind: string): EffectExecutor | undefined {
    return this.executors.get(kind)
  }

  kinds(): string[] {
    return [...this.executors.keys()]
  }

  /**
   * Forget every executor (POD-8102). The registry is the data composition's and outlives a
   * live load; the executors close over that load's modules, so its close empties the registry
   * and the next live load registers its own. Meanwhile the workspace's effects are published.
   */
  clear(): void {
    this.executors.clear()
  }
}
