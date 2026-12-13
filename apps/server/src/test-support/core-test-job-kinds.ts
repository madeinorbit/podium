/**
 * The job kinds of the core-process tests (POD-7291), defined in every Core and in every
 * background worker child before they start, as a feature would define its own.
 *
 * - `test.job` records each run as a marker row (`test.mark`, key `<job key>|<pid>|<attempt>`),
 *   in the same transaction as its finish. Its payload can make it compute (block its loop),
 *   sleep (honouring the abort signal), or write a session row a device sees.
 * - `test.job` with `log` writes one warning record, `core test job ran`, naming `log` as
 *   `probe` (POD-8104: whose workspace the run's records name).
 * - `test.job` with `ask` asks the machine `test.echo` first (POD-8030), through the run's
 *   `ctx.machineQueries`, and records the echoed text in its marker's key (`<job key>=<text>`).
 * - `test.held` is `test.job` as a held kind with a 30 s hold (POD-8483).
 * - `test.flagged` is flagged `needsMachineLink`; it records its runs the same way. With
 *   `linkAsk` it asks `test.echo` through its run's live modules (`ctx.machine`, POD-8092), so
 *   over this process's own link of the job's workspace, and records `=<echo>@<modules' workspace>`.
 * - The reaction `test.session-saved` (POD-7842), defined only when the cluster asks for it
 *   (`reactions: true`, the environment's {@link CORE_TEST_REACTIONS_ENV}), so no other
 *   core-process test schedules a job per session insert. It runs when a session row is
 *   inserted; for a session whose id starts with `reaction-` it records its run the same way,
 *   with the key `reaction:<session id>`; any other session's run does nothing.
 */
import { createLogger } from '@podium/logger'
import { asMachineId, asSessionId, asUserId } from '@podium/model'
import { MACHINE_QUERY_KINDS, TEST_ECHO_QUERY } from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { z } from 'zod'
import { composedLedgerOf } from '../ledger-composition'
import { sessions } from '../migrations/schema'
import { onMachineTransport } from '../modules/inference/on-machine'
import { defineJobKind, type JobRunContext } from '../modules/jobs/kinds'
import { MACHINE_LINK_ALLOWLIST } from '../modules/jobs/machine-link-allowlist'
import { defineReaction } from '../modules/reactions/define'
import { createCoreTestEffect } from './core-test-effects'
import { codexCall } from './core-test-machine-queries'
import { applyMailMove, MAIL_MOVE_JOB, MailMove } from './mail-move'
import { seedSessionRow } from './session-row-seed'

const log = createLogger('server:core-test-job')

/** The record a `test.job` with `log` writes (POD-8104). */
export const TEST_JOB_LOG_MSG = 'core test job ran'

export const TEST_JOB = 'test.job'
export const TEST_FLAGGED_JOB = 'test.flagged'
export const TEST_MARK = 'test.mark'
export const TEST_REACTION = 'test.session-saved'
/** Set to `1` in a Core (and so in its worker child) whose test reaction is defined. */
export const CORE_TEST_REACTIONS_ENV = 'PODIUM_CORE_TEST_REACTIONS'
/** The prefix of a session id whose insert the test reaction records. */
export const TEST_REACTION_SESSION_PREFIX = 'reaction-'
/** A test job's hold: short, so a takeover after a crash is quick to see. */
export const TEST_JOB_HOLD_MS = 3_000
/**
 * `test.held` (POD-8483): `test.job` as a held kind, whose runner renews its long hold while it
 * runs. A takeover after the hold is then slow to see, so a row handed back at a stop is told
 * apart from one that waited out its hold.
 */
export const TEST_HELD_JOB = 'test.held'
export const TEST_HELD_JOB_HOLD_MS = 30_000

export const TestJobPayload = z
  .object({
    /** Keep the loop busy this long before the write. */
    computeMs: z.number().optional(),
    checkoutScan: z.object({ machineId: z.string(), roots: z.array(z.string()) }).optional(),
    /** Save an effect record from inside the worker's real job commit. */
    effectId: z.string().optional(),
    /** Wait this long (ended early by the abort signal) before the write. */
    sleepMs: z.number().optional(),
    /** Change an issue's watched parent branch inside the worker's real commit. */
    issue: z.object({ issueId: z.string(), parentBranch: z.string() }).optional(),
    /** Write this session row (of the job's workspace) with the marker. */
    session: z.object({ sessionId: z.string(), machineId: z.string() }).optional(),
    /** Write one record, {@link TEST_JOB_LOG_MSG}, with this as its `probe` (POD-8104). */
    log: z.string().optional(),
    /** Exercise the process sink's content policy with an actual text field. */
    logText: z.string().optional(),
    /** Ask the machine `test.echo` with this text before the write (POD-8030). */
    ask: z.object({ machineId: z.string(), text: z.string() }).optional(),
    /** As `ask`, through the run's live modules (lane `machine-link`, POD-8092). */
    linkAsk: z.object({ machineId: z.string(), text: z.string() }).optional(),
    /** Podium's own model call on a ChatGPT login, asked as `codex.complete` (POD-8028). */
    codex: z
      .object({ credentialId: z.string(), actingUserId: z.string(), text: z.string() })
      .optional(),
  })
  .strict()
export type TestJobPayload = z.infer<typeof TestJobPayload>

async function run(ctx: JobRunContext<TestJobPayload>) {
  const { computeMs, sleepMs, session, effectId, issue, ask, linkAsk, checkoutScan, codex } =
    ctx.payload
  if (ctx.payload.log !== undefined) {
    // After an await, as a run's later records are: the context must outlive the first slice.
    await Promise.resolve()
    log.warn(TEST_JOB_LOG_MSG, {
      probe: ctx.payload.log,
      ...(ctx.payload.logText === undefined ? {} : { text: ctx.payload.logText }),
    })
  }
  let echoed = ''
  if (linkAsk !== undefined) {
    if (ctx.machine === undefined) throw new Error('the run has no live services')
    const answer = await ctx.machine.live.machineQueries.ask(
      TEST_ECHO_QUERY,
      asMachineId(linkAsk.machineId),
      { text: linkAsk.text },
      { signal: ctx.signal },
    )
    echoed = `=${answer.text}@${ctx.machine.workspaceId}`
  }
  if (codex !== undefined) {
    if (!ctx.machineQueries || !ctx.store) throw new Error('the run has no machine queries')
    const store = ctx.store
    const outcome = await codexCall(
      {
        store,
        onMachine: onMachineTransport({ store, queries: ctx.machineQueries, signal: ctx.signal }),
      },
      codex,
    )
    echoed = `=${outcome.ok ? outcome.text : `refused:${outcome.error}`}`
  }
  if (ask !== undefined) {
    if (ctx.machineQueries === undefined) throw new Error('the run has no machine queries')
    const answer = await ctx.machineQueries.ask(
      TEST_ECHO_QUERY,
      asMachineId(ask.machineId),
      { text: ask.text },
      { signal: ctx.signal },
    )
    echoed = `=${answer.text}`
  }
  if (checkoutScan !== undefined) {
    if (!ctx.machineQueries) throw new Error('the run has no machine queries')
    const result = await ctx.machineQueries.ask(
      MACHINE_QUERY_KINDS.checkoutScan,
      asMachineId(checkoutScan.machineId),
      { roots: checkoutScan.roots, includeHome: false, maxDepth: 0 },
      { signal: ctx.signal },
    )
    echoed = `=${result.repositories.length}`
  }
  if (computeMs !== undefined) {
    const until = performance.now() + computeMs
    while (performance.now() < until) {
      // Compute: the loop of this process does nothing else meanwhile.
    }
  }
  if (sleepMs !== undefined) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, sleepMs)
      ctx.signal.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(ctx.signal.reason)
      })
    })
  }
  return await ctx.commit(async () => {
    if (effectId !== undefined && ctx.store !== undefined)
      await createCoreTestEffect(ctx.store, effectId)
    await ctx.database.jobs.schedule({
      workspace: '',
      kind: TEST_MARK,
      key: `${ctx.key}${echoed}|${process.pid}|${ctx.attempt}`,
      lane: 'worker',
      // Never due: a record, not work.
      delayMs: 365 * 24 * 3_600_000,
      payloadJson: null,
    })
    if (issue !== undefined && ctx.store !== undefined) {
      const store = ctx.store
      const composition = composedLedgerOf(store)
      if (!composition) throw new Error('the worker has no ledger composition')
      await composition.writes.system('issues.server').commit({
        write: async (scope) => {
          const row = await store.issues.getIssueLive(issue.issueId)
          if (!row) throw new Error(`no issue ${issue.issueId}`)
          await store.issues.upsertIssue(scope, { ...row, parentBranch: issue.parentBranch })
        },
      })
    }
    if (session !== undefined && ctx.store !== undefined) {
      const owner = await ctx.store.users.earliestAdmin()
      if (!owner) throw new Error('the workspace has no administrator')
      await seedSessionRow(ctx.store, fixtureWriteScope(), {
        id: asSessionId(session.sessionId),
        ownerUserId: asUserId(owner.id),
        agentKind: 'claude-code',
        cwd: '/core-test',
        title: 'Written by a background job',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'exited',
        exitCode: null,
        durableLabel: `podium-${session.sessionId}`,
        createdAt: '2026-12-01T00:00:00.000Z',
        lastActiveAt: '2026-12-01T00:00:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: asMachineId(session.machineId),
      })
    }
  }, 'done')
}

let defined = false

/**
 * Define the test kinds with the server's registries, once per process, and the test reaction
 * when this process's environment asks for it.
 */
export function defineCoreTestJobKinds(): void {
  if (defined) return
  defined = true
  defineJobKind({
    kind: MAIL_MOVE_JOB,
    payload: MailMove,
    maxItems: 1,
    run: async (ctx) =>
      await ctx.commit(async () => {
        if (!ctx.store) throw new Error('mail move job needs a workspace')
        await applyMailMove(ctx.store, ctx.payload)
        await ctx.database.jobs.schedule({
          workspace: '',
          kind: TEST_MARK,
          key: `${ctx.key}|${process.pid}|${ctx.attempt}`,
          lane: 'worker',
          delayMs: 365 * 24 * 3_600_000,
          payloadJson: null,
        })
      }, 'done'),
  })
  defineJobKind({
    kind: TEST_JOB,
    payload: TestJobPayload,
    maxItems: 1,
    holdMs: TEST_JOB_HOLD_MS,
    retry: { limit: 3, baseMs: 200 },
    run,
  })
  defineJobKind({
    kind: TEST_HELD_JOB,
    payload: TestJobPayload,
    maxItems: 1,
    held: true,
    holdMs: TEST_HELD_JOB_HOLD_MS,
    run,
  })
  // A test's flagged kind needs its allowlist line like any other.
  ;(MACHINE_LINK_ALLOWLIST as Map<string, string>).set(TEST_FLAGGED_JOB, 'POD-7291')
  defineJobKind({
    kind: TEST_FLAGGED_JOB,
    payload: TestJobPayload,
    maxItems: 1,
    holdMs: TEST_JOB_HOLD_MS,
    needsMachineLink: { removedBy: 'POD-7291' },
    run,
  })
  if (process.env[CORE_TEST_REACTIONS_ENV] !== '1') return
  defineReaction({
    id: TEST_REACTION,
    description: 'Records each run for a test session that was inserted.',
    on: { kind: 'session', sources: [{ table: sessions, ops: ['i'] }] },
    holdMs: TEST_JOB_HOLD_MS,
    retry: { limit: 3, baseMs: 200 },
    run: async (ctx) => {
      if (!ctx.recordId.startsWith(TEST_REACTION_SESSION_PREFIX)) return 'done'
      return await ctx.commit(async () => {
        await ctx.database.jobs.schedule({
          workspace: '',
          kind: TEST_MARK,
          key: `reaction:${ctx.recordId}|${process.pid}|${ctx.attempt}`,
          lane: 'worker',
          delayMs: 365 * 24 * 3_600_000,
          payloadJson: null,
        })
      }, 'done')
    },
  })
}
