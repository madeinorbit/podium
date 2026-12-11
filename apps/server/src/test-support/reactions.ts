/**
 * TEST HELPERS FOR REACTIONS (POD-7842; POD-7833 design D11). Every reaction's own test, and
 * every conversion of a listener onto a reaction, uses these: `scheduledReactions` lists the
 * reaction jobs a write saved, and `expectReactionsSettle` runs the due ones until none is due,
 * failing past a bound, so a pair of reactions that set each other off fails the test instead
 * of spinning. The job helpers (`jobs.ts`: `runJobTwice`, `crashBetweenEffectAndFinish`) apply
 * to a reaction's job kind as to any.
 */

import type { JobKinds } from '../modules/jobs/kinds'
import { jobKinds as serverJobKinds } from '../modules/jobs/kinds'
import { JobRunner, type JobRunResult } from '../modules/jobs/runner'
import type { ReactionPayload } from '../modules/reactions/define'
import { isReactionKind } from '../modules/reactions/depth'
import type { SessionStore } from '../store'
import type { JobRow } from '../store/jobs'
import { linkedTo } from './jobs'

/** A reaction job row as stored, with its payload read. */
export interface ScheduledReaction extends JobRow {
  readonly payload: ReactionPayload | undefined
}

/** The reaction job rows of `store`'s workspace, pending or held, by kind then key. */
export async function scheduledReactions(
  store: SessionStore,
  options: { readonly kinds?: JobKinds } = {},
): Promise<ScheduledReaction[]> {
  const kinds = options.kinds ?? serverJobKinds
  const out: ScheduledReaction[] = []
  const names = kinds
    .all()
    .map((kind) => kind.kind)
    .filter(isReactionKind)
    .sort()
  for (const kind of names) {
    for (const row of await store.database.jobs.ofKind(store.workspaceId, kind)) {
      out.push({
        ...row,
        payload:
          row.payloadJson === null ? undefined : (JSON.parse(row.payloadJson) as ReactionPayload),
      })
    }
  }
  return out
}

/**
 * Run the due reaction jobs of `store`'s workspace, on both lanes, until none is due; fail
 * after `maxRuns` runs (default 20). The runs use `store` as their workspace store, so their
 * writes go through its ledger composition. Returns every run, in order.
 */
export async function expectReactionsSettle(
  store: SessionStore,
  options: { readonly maxRuns?: number; readonly kinds?: JobKinds } = {},
): Promise<JobRunResult[]> {
  const maxRuns = options.maxRuns ?? 20
  const kinds = options.kinds ?? serverJobKinds
  const runs: JobRunResult[] = []
  const runners = new Map<'worker' | 'machine-link', JobRunner>()
  const runnerOf = (lane: 'worker' | 'machine-link'): JobRunner => {
    let runner = runners.get(lane)
    if (runner === undefined) {
      runner = new JobRunner({
        database: store.database,
        kinds,
        lane,
        // A machine-link runner serves the workspaces live with a link: this one (POD-8092).
        ...(lane === 'machine-link' ? linkedTo(store.workspaceId) : {}),
        holder: `reactions-settle-${lane}`,
        workspaceStore: async (id) => {
          if (id !== store.workspaceId) throw new Error(`a reaction of another workspace (${id})`)
          return { store, release: () => undefined }
        },
      })
      runners.set(lane, runner)
    }
    return runner
  }
  try {
    for (;;) {
      const due = (await store.database.jobs.due('worker', 1_000))
        .concat(await store.database.jobs.due('machine-link', 1_000))
        .filter((row) => row.workspaceId === store.workspaceId && isReactionKind(row.kind))
      if (due.length === 0) return runs
      for (const row of due) {
        const kind = kinds.get(row.kind)
        if (kind === undefined) throw new Error(`a due reaction of an unknown kind: ${row.kind}`)
        if (runs.length >= maxRuns) {
          throw new Error(
            `reactions did not settle within ${maxRuns} runs; still due: ` +
              due.map((d) => `${d.kind} '${d.key}'`).join(', '),
          )
        }
        // A reaction never needs the identity seam (lane `identity`, POD-7947).
        if (kind.lane === 'identity') throw new Error(`reaction ${row.kind} is on lane identity`)
        const result = await runnerOf(kind.lane).runNow(row.kind, row.workspaceId, row.key)
        if (result !== undefined) runs.push(result)
      }
    }
  } finally {
    await Promise.all([...runners.values()].map((runner) => runner.close(0)))
  }
}
