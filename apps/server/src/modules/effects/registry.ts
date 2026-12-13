/**
 * THE EFFECT EXECUTOR REGISTRY (ADR 12 D5 E2, POD-6357; the run half since POD-8161).
 *
 * One executor per effect kind (`issue.merge`, `session.launch`, …). The kind's REQUEST half
 * (its schema, who may ask, its deadline) is data, the same in every process (`kinds.ts`); the
 * executor is what only the machine process holds:
 *
 *  - `ready`: whether the record can start now, asked before the claim;
 *  - `run`: the work, once the record is claimed (`running`);
 *  - `recover`: after a crash mid-run, check the world and say what happened.
 *
 * EXECUTOR RULES (ADR 12 D5). A run is keyed by the record's id: an executor that finds its work
 * already done for this id answers `succeeded`. It never writes status itself; it returns an
 * {@link EffectOutcome} and reports progress through `ctx.stage`, and the runner writes both
 * through the Authority with the record id as the causation. A throw means the executor lost
 * track after the effect may have happened, so it reads as `unknown`, never as a retry.
 *
 * Only the live part registers executors (`live/effect-executors.ts`): the registry of a
 * process without the machine role stays empty, and no executor code runs there.
 */

import type { EffectRow } from '../../store/effects'

export { effectDeadlineAt } from './kinds'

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
  /** The kind it runs: a row of the kind table (`kinds.ts`), whose schema parsed the input. */
  readonly kind: string
  /**
   * Whether the record can start NOW, asked before the claim (POD-6398). False leaves it
   * `pending` and untouched (no attempt counted): the sweep asks again, a `poke` asks at once,
   * and its deadline (if it has one) still expires it unrun. For work that needs something only
   * the world can supply, such as a machine whose daemon is attached. Absent: always ready.
   */
  ready?(record: EffectRow, input: In): boolean | Promise<boolean>
  run(ctx: EffectRunContext<In>): Promise<EffectOutcome>
  /**
   * A record found `running` with no live run (the server stopped mid-run). Check the world:
   * done → `succeeded`, not done and safe to say so → `failed`, cannot tell → `unknown`.
   * Absent: `unknown`.
   */
  recover?(ctx: EffectRunContext<In>): Promise<EffectOutcome>
}

export class EffectExecutorRegistry {
  private readonly executors = new Map<string, EffectExecutor>()

  register<In>(executor: EffectExecutor<In>): void {
    if (this.executors.has(executor.kind)) {
      throw new Error(`effects: ${executor.kind} is registered twice`)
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
