/**
 * THE HARNESS'S JOB KINDS AND THEIR LEDGER (POD-8487). Test support only.
 *
 * Defined in a worker-only process of the many-workspace harness when its environment asks
 * (`MANY_WORKSPACES_LEDGER_JOBS=1`, server-root.ts), before the process starts, as a feature
 * defines its own kinds. The pools scenarios (pools.ts) seed rows of these kinds straight into
 * the `jobs` table and read what happened from the database alone:
 *
 * - THE EFFECT. Every run that finishes writes ONE mark row (kind {@link LEDGER_MARK}, an
 *   install-level row that is never due) inside `ctx.commit`, the transaction that also finishes
 *   the job's row. A mark therefore exists exactly when a run's finish committed: two marks for
 *   one due time are a doubled effect. Its key names the kind, the workspace, the job key, the
 *   process, the attempt and a fresh id, so two runs never write the same mark.
 * - THE RUNS. Each claim of a row is recorded by a trigger the scenario installs on `jobs`
 *   (pools.ts, `harness.job_events`): the holder, the attempt and the due time it took. A claim
 *   with no mark is a run that did not finish (it failed, lost its hold or its process died).
 *
 * The kinds:
 * - `harness.once`: run once. `failFirst` makes the first attempt throw (it backs off and runs
 *   again), `sleepMs` waits (ended early by the abort signal), `session` writes a session row
 *   of the job's workspace that client apps see on the feed (POD-8487 scenario a).
 * - `harness.held`: `harness.once` as a held kind (hold {@link LEDGER_HELD_HOLD_MS}, renewed
 *   while it runs). Before its wait it writes a checkpoint mark through `ctx.checkpoint`, which
 *   commits only while the run still owns its hold.
 * - `harness.recurring`: a recurring kind, every {@link LEDGER_RECURRING_EVERY_MS}.
 * - `harness.identity`: lane `identity` (`needsIdentity`): its mark names the workspace of the
 *   identity seam the run was given (`seam=<id>`), which must be the job's own.
 */
import { randomUUID } from 'node:crypto'
import { asMachineId, asSessionId, asUserId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { z } from 'zod'
import { defineJobKind, type JobRunContext } from '../../modules/jobs/kinds'
import { seedSessionRow } from '../session-row-seed'

/** Set to `1` in a worker-only process: the kinds below are defined there. */
export const LEDGER_JOBS_ENV = 'MANY_WORKSPACES_LEDGER_JOBS'

export const LEDGER_ONCE = 'harness.once'
export const LEDGER_HELD = 'harness.held'
export const LEDGER_RECURRING = 'harness.recurring'
export const LEDGER_IDENTITY = 'harness.identity'
/** The effect rows: install-level, never due. */
export const LEDGER_MARK = 'harness.mark'

/** A plain run's hold: long enough for its sleep, short enough to see a takeover. */
export const LEDGER_HOLD_MS = 15_000
/** The held kind's hold; the runner renews it every third of it while the run goes on. */
export const LEDGER_HELD_HOLD_MS = 6_000
export const LEDGER_RECURRING_EVERY_MS = 3_000
/** Never due: a record, not work. */
const NEVER_MS = 365 * 24 * 3_600_000

export const LedgerJobPayload = z
  .object({
    /** The first attempt throws (it backs off, then runs again). */
    failFirst: z.boolean().optional(),
    /** Wait this long before the finish; the abort signal ends the wait. */
    sleepMs: z.number().optional(),
    /** Write this session row of the job's workspace in the finish (a change client apps see). */
    session: z
      .object({ sessionId: z.string(), machineId: z.string(), title: z.string() })
      .optional(),
  })
  .strict()
  .optional()
export type LedgerJobPayload = z.infer<typeof LedgerJobPayload>

/** The key of a mark: `<kind>|<workspace>|<job key>|<pid>|<attempt>|<what>|<id>`. */
export function markKey(
  ctx: Pick<JobRunContext<unknown>, 'kind' | 'workspaceId' | 'key' | 'attempt'>,
  what: string,
) {
  return [
    ctx.kind,
    ctx.workspaceId ?? '',
    ctx.key,
    process.pid,
    ctx.attempt,
    what,
    randomUUID().slice(0, 8),
  ].join('|')
}

/** A mark as {@link markKey} wrote it. */
export interface ParsedMark {
  readonly kind: string
  readonly workspaceId: string
  readonly key: string
  readonly pid: number
  readonly attempt: number
  readonly what: string
}

export function parseMark(key: string): ParsedMark | undefined {
  const parts = key.split('|')
  if (parts.length !== 7) return undefined
  const [kind, workspaceId, jobKey, pid, attempt, what] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ]
  return { kind, workspaceId, key: jobKey, pid: Number(pid), attempt: Number(attempt), what }
}

function scheduleMark(ctx: JobRunContext<unknown>, what: string) {
  return ctx.database.jobs.schedule({
    workspace: '',
    kind: LEDGER_MARK,
    key: markKey(ctx, what),
    lane: 'worker',
    delayMs: NEVER_MS,
    payloadJson: null,
  })
}

function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

async function run(ctx: JobRunContext<LedgerJobPayload>, checkpoint: boolean) {
  const payload = ctx.payload ?? {}
  if (payload.failFirst === true && ctx.attempt === 1) {
    throw new Error('harness: the first attempt fails')
  }
  if (checkpoint) await ctx.checkpoint(async () => await scheduleMark(ctx, 'checkpoint'))
  if (payload.sleepMs !== undefined) await waitFor(payload.sleepMs, ctx.signal)
  return await ctx.commit(async () => {
    const session = payload.session
    if (session !== undefined && ctx.store !== undefined) {
      const owner = await ctx.store.users.earliestAdmin()
      if (!owner) throw new Error('the workspace has no administrator')
      await seedSessionRow(ctx.store, fixtureWriteScope(), {
        id: asSessionId(session.sessionId),
        ownerUserId: asUserId(owner.id),
        agentKind: 'shell',
        cwd: '/harness',
        title: session.title,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'exited',
        exitCode: null,
        durableLabel: `podium-${session.sessionId}`,
        createdAt: new Date().toISOString(),
        finalActivityAt: new Date().toISOString(),
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: asMachineId(session.machineId),
      })
    }
    await scheduleMark(ctx, 'done')
  }, 'done')
}

let defined = false

/** Define the harness kinds once per process. */
export function defineLedgerJobKinds(): void {
  if (defined) return
  defined = true
  const retry = { limit: 5, baseMs: 200, maxMs: 2_000 }
  defineJobKind({
    kind: LEDGER_ONCE,
    payload: LedgerJobPayload,
    maxItems: 1,
    holdMs: LEDGER_HOLD_MS,
    retry,
    run: (ctx) => run(ctx, false),
  })
  defineJobKind({
    kind: LEDGER_HELD,
    payload: LedgerJobPayload,
    maxItems: 1,
    held: true,
    holdMs: LEDGER_HELD_HOLD_MS,
    retry,
    run: (ctx) => run(ctx, true),
  })
  defineJobKind({
    kind: LEDGER_RECURRING,
    payload: LedgerJobPayload,
    maxItems: 1,
    holdMs: LEDGER_HOLD_MS,
    recurring: { everyMs: LEDGER_RECURRING_EVERY_MS },
    run: (ctx) => run(ctx, false),
  })
  defineJobKind({
    kind: LEDGER_IDENTITY,
    payload: LedgerJobPayload,
    maxItems: 1,
    holdMs: LEDGER_HOLD_MS,
    needsIdentity: true,
    retry,
    run: async (ctx) => {
      if (!ctx.identity) throw new Error('the identity run has no identity seam')
      const seam = ctx.identity.workspaceId
      return await ctx.commit(async () => await scheduleMark(ctx, `seam=${seam}`), 'done')
    },
  })
}
