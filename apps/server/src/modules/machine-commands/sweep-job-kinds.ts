/**
 * THE MACHINE COMMAND SWEEP AS JOBS: THE HANDLERS (POD-7291). What each job does is in
 * `sweep-jobs.ts`. Each run does at most `maxItems` rows per table in ONE short transaction, which also
 * finishes the job: at once again when the batch was full, else at the next due time it reads,
 * or done when there is none. A run needs no machine and no device: it reads and writes the
 * workspace's rows only, and the `onCommandEnded` handlers run in its transaction.
 */
import type { SessionStore } from '../../store'
import { type JobKind, type JobKinds, type JobOutcome, jobKinds } from '../jobs/kinds'
import { purgedCommandFiles } from './command-files'
import { announceEnded, commandEndedContext } from './commands'
import { type MachineCommandKinds, machineCommandKinds } from './kinds'
import {
  MACHINE_COMMAND_EXPIRE_JOB,
  MACHINE_COMMAND_PURGE_JOB,
  MACHINE_COMMAND_RETENTION_MS,
} from './sweep-jobs'

/** Rows one run expires or removes at most: a transaction well inside 25 ms. */
export const MACHINE_COMMAND_SWEEP_BATCH = 100

export interface MachineCommandSweepDeps {
  readonly kinds?: MachineCommandKinds
  readonly now?: () => number
}

/** Expire the waiting commands past `start_by`, a batch, in the current transaction. */
export async function expireDueCommands(
  store: SessionStore,
  maxItems: number,
  deps: MachineCommandSweepDeps = {},
): Promise<JobOutcome> {
  const expired = await store.machineCommands.expireDue((deps.now ?? Date.now)(), maxItems)
  await announceEnded(commandEndedContext(store), expired, deps.kinds ?? machineCommandKinds)
  if (expired.length >= maxItems) return 'more'
  const next = await store.machineCommands.nextStartBy()
  return next === undefined ? 'done' : { again: { at: next } }
}

/** Remove the ended commands past their retention, a batch, in the current transaction. */
export async function purgeEndedCommands(
  store: SessionStore,
  maxItems: number,
  deps: MachineCommandSweepDeps = {},
): Promise<JobOutcome> {
  const cutoff = (deps.now ?? Date.now)() - MACHINE_COMMAND_RETENTION_MS
  const removed = await store.machineCommands.purgeEnded(cutoff, maxItems)
  // A file row a flow never deleted goes with its command (POD-8060), by the command's key.
  if (removed.length > 0) await purgedCommandFiles(store, removed)
  // A move of a session goes with its legs, once it has been ended as long (POD-8072).
  const removedMoves = await store.machineMoves.purgeEnded(cutoff, maxItems)
  if (removed.length >= maxItems || removedMoves >= maxItems) return 'more'
  const oldest = await store.machineCommands.oldestEnded()
  return oldest === undefined ? 'done' : { again: { at: oldest + MACHINE_COMMAND_RETENTION_MS } }
}

/** Declare both kinds with `registry`; tests pass their own registry, command kinds and clock. */
export function defineMachineCommandSweepJobs(
  registry: JobKinds,
  deps: MachineCommandSweepDeps = {},
): { readonly expire: JobKind<undefined>; readonly purge: JobKind<undefined> } {
  const workspaceStore = (store: SessionStore | undefined, kind: string): SessionStore => {
    if (store === undefined) throw new Error(`${kind} is a workspace's job`)
    return store
  }
  return {
    expire: registry.define({
      ...MACHINE_COMMAND_EXPIRE_JOB,
      maxItems: MACHINE_COMMAND_SWEEP_BATCH,
      run: async (ctx) => {
        const store = workspaceStore(ctx.store, ctx.kind)
        return await ctx.commit(
          () => expireDueCommands(store, ctx.maxItems, deps),
          (outcome) => outcome,
        )
      },
    }),
    purge: registry.define({
      ...MACHINE_COMMAND_PURGE_JOB,
      maxItems: MACHINE_COMMAND_SWEEP_BATCH,
      run: async (ctx) => {
        const store = workspaceStore(ctx.store, ctx.kind)
        return await ctx.commit(
          () => purgeEndedCommands(store, ctx.maxItems, deps),
          (outcome) => outcome,
        )
      },
    }),
  }
}

/** The server's two sweep kinds. */
export const MACHINE_COMMAND_SWEEP_JOBS = defineMachineCommandSweepJobs(jobKinds)
