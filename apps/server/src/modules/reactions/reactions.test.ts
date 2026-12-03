/**
 * Reactions in the write path (POD-7842; POD-7833 design D2 to D13), over a real store on both
 * engines: a write of a watched record saves its reaction's job row in the write's own
 * transaction; a rollback saves none; a burst coalesces to one row; a change during a run
 * causes exactly one more run; the filter by source and operation; the key rules; the depth
 * brake; a write that changes nothing schedules nothing; the registry's refusals; and the cost:
 * no statement for a commit that touches no watched kind, exactly one otherwise.
 */
import {
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  SESSION_INTERRUPT_KIND,
} from '@podium/model'
import { machineReportKind } from '@podium/protocol/daemon'
import type { AppendedRecordRow } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { composedLedgerOf, composeLedger } from '../../ledger-composition'
import { jobs, offers, sessions } from '../../migrations/schema'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'
import { captureLogs } from '../../test-support/capture-logs'
import { crashBetweenEffectAndFinish, runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { expectReactionsSettle, scheduledReactions } from '../../test-support/reactions'
import {
  countStatements,
  describeGrowth,
  expectConstantStatements,
  measureAtSizes,
  type StatementPin,
} from '../../test-support/statement-count'
import { effectPublication } from '../effects/published-input'
import { createJobKinds, type JobKinds, NO_PAYLOAD } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { createReportKindRegistry, defineReportKind } from '../machine-reports/registry'
import { MachineReportService } from '../machine-reports/service'
import { createReactionRegistry, type ReactionRegistry, type ReactionRunContext } from './define'
import { REACTION_DEPTH_LIMIT, REACTION_LOOP_DELAY_MS } from './depth'
import { scheduleReactions } from './schedule'

const MACHINE = asMachineId('machine-reactions')
const LINKED = 'reaction.test.linked'

let store: SessionStore
let kinds: JobKinds
let registry: ReactionRegistry

const options = (reactions: ReactionRegistry) => ({
  effectExecutors: effectPublication([SESSION_INTERRUPT_KIND]),
  now: Date.now,
  reactions,
})

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'reactions',
    hostname: 'reactions',
    tokenHash: 'token-reactions',
    ownerUserId: firstAdminMemberId(),
  })
  await store.attachChangeLog()
  kinds = createJobKinds(new Map([[LINKED, 'POD-0000']]))
  registry = createReactionRegistry({ jobKinds: kinds })
  composeLedger(store, options(registry))
})

afterEach(async () => {
  await store.close()
})

const sessionRow = (id: string, title = 'A session') => ({
  id: asSessionId(id),
  ownerUserId: asUserId(firstAdminMemberId()),
  agentKind: 'claude-code' as const,
  cwd: '/reactions',
  title,
  name: null,
  originKind: 'spawn' as const,
  conversationId: null,
  resumeKind: null,
  resumeValue: null,
  status: 'exited' as const,
  exitCode: null,
  durableLabel: `podium-${id}`,
  createdAt: '2026-12-01T00:00:00.000Z',
  lastActiveAt: '2026-12-01T00:00:00.000Z',
  lastOutputAt: null,
  lastInputAt: null,
  lastResumedAt: null,
  archived: false,
  workState: null,
  machineId: MACHINE,
})

const writeSession = (id: string, title?: string) =>
  store.sessions.upsertSession(fixtureWriteScope(), sessionRow(id, title))

const scheduled = () => scheduledReactions(store, { kinds })

const done = async () => 'done' as const

describe('the write path', () => {
  it("saves a watched record's job row in the write's transaction, naming the change", async () => {
    registry.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    await writeSession('s-1')
    const rows = await scheduled()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      kind: 'reaction.test.saved',
      key: 's-1',
      lane: 'worker',
      workspaceId: store.workspaceId,
      payload: { recordKind: 'session', recordId: 's-1', op: 'upsert', depth: 0 },
    })
    expect(rows[0]?.payload?.seq).toBeGreaterThan(0)
    expect(rows[0]?.dueAt).not.toBeNull()
  })

  it('saves none when the write rolls back', async () => {
    registry.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    const failure = new Error('rolled back')
    await expect(
      store.transact(async () => {
        await writeSession('s-1')
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(await scheduled()).toEqual([])
    expect(await store.sessions.getSession(asSessionId('s-1'))).toBeUndefined()
  })

  it('saves none for a write nested as a savepoint that rolls back, and keeps the rest', async () => {
    registry.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    const failure = new Error('the savepoint rolls back')
    await store.transact(async () => {
      await writeSession('s-outer')
      await expect(
        store.transact(async () => {
          await writeSession('s-inner')
          throw failure
        }),
      ).rejects.toBe(failure)
    })
    expect((await scheduled()).map((row) => row.key)).toEqual(['s-outer'])
    expect(await store.sessions.getSession(asSessionId('s-inner'))).toBeUndefined()
  })

  it('schedules it for every writer, with no call at the write site: a sync command, a server origin, a job', async () => {
    registry.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    const composed = composedLedgerOf(store)
    if (composed === undefined) throw new Error('the store has no ledger composition')
    // A client's sync command, as `sync.submit` runs it.
    await composed.writes
      .sync(asMutationId('m-reactions-1'))
      .commit({ write: async () => await writeSession('s-command') })
    // A declared server origin.
    await composed.writes
      .system('sessions.live')
      .commit({ write: async () => await writeSession('s-origin') })
    // A background job's handler (not a reaction: depth 0).
    kinds.define({
      kind: 'test.writer',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => await ctx.commit(async () => await writeSession('s-job'), 'done'),
    })
    const run = await runJobNow(store.database, kinds, {
      kind: 'test.writer',
      workspace: store.workspaceId,
    })
    expect(run?.outcome).toBe('done')
    const rows = await scheduled()
    expect(rows.map((row) => row.key).sort()).toEqual(['s-command', 's-job', 's-origin'])
    for (const row of rows) {
      expect(row).toMatchObject({ kind: 'reaction.test.saved', payload: { depth: 0 } })
    }
  })

  it('schedules nothing for a kind no reaction watches, nor for a write that changes nothing', async () => {
    registry.define({
      id: 'test.issue',
      description: 'A test.',
      on: { kind: 'issueProjection' },
      run: done,
    })
    await writeSession('s-1')
    expect(await scheduled()).toEqual([])

    registry.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    await writeSession('s-2')
    await expectReactionsSettle(store, { kinds })
    expect(await scheduled()).toEqual([])
    // The same values again: the capture fires on a changed column only, so no log row and no job.
    await writeSession('s-2')
    expect(await scheduled()).toEqual([])
  })

  it('keeps one row for a burst: per record, the newest change; per workspace, one', async () => {
    registry.define({
      id: 'test.record',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    registry.define({
      id: 'test.workspace',
      description: 'A test.',
      on: { kind: 'session' },
      key: 'workspace',
      run: done,
    })
    for (let i = 0; i < 50; i++) await writeSession('s-burst', `title ${i}`)
    await store.sessions.upsertSessions(
      fixtureWriteScope(),
      Array.from({ length: 20 }, (_, i) => sessionRow(`s-many-${i}`)),
    )
    const rows = await scheduled()
    const perRecord = rows.filter((row) => row.kind === 'reaction.test.record')
    const perWorkspace = rows.filter((row) => row.kind === 'reaction.test.workspace')
    expect(perRecord.map((row) => row.key).sort()).toEqual(
      ['s-burst', ...Array.from({ length: 20 }, (_, i) => `s-many-${i}`)].sort(),
    )
    expect(perWorkspace).toHaveLength(1)
    expect(perWorkspace[0]?.key).toBe('')
    // The workspace row names the newest session change, and the record row its own.
    const composed = composedLedgerOf(store)
    if (composed === undefined) throw new Error('the store has no ledger composition')
    const page = await composed.ledger.authority.committedAfter(0, 1_000)
    const sessionChanges = page.changes.filter((change) => change.entity === 'session')
    expect(perWorkspace[0]?.payload?.seq).toBe(sessionChanges.at(-1)?.seq)
    const burst = perRecord.find((row) => row.key === 's-burst')
    const newest = sessionChanges.filter((change) => change.entityId === 's-burst').at(-1)
    expect(burst?.payload?.seq).toBe(newest?.seq)
  })

  it('keeps one row for 200 records with the workspace key, and honours a key function', async () => {
    registry.define({
      id: 'test.workspace',
      description: 'A test.',
      on: { kind: 'session' },
      key: 'workspace',
      run: done,
    })
    registry.define({
      id: 'test.grouped',
      description: 'A test.',
      on: { kind: 'session' },
      key: (change) => `group-${Number(change.recordId.split('-').at(-1)) % 3}`,
      run: done,
    })
    await store.sessions.upsertSessions(
      fixtureWriteScope(),
      Array.from({ length: 200 }, (_, i) => sessionRow(`s-ws-${i}`)),
    )
    const rows = await scheduled()
    expect(
      rows.filter((row) => row.kind === 'reaction.test.workspace').map((row) => row.key),
    ).toEqual([''])
    expect(
      rows
        .filter((row) => row.kind === 'reaction.test.grouped')
        .map((row) => row.key)
        .sort(),
    ).toEqual(['group-0', 'group-1', 'group-2'])
  })

  it('gives a reaction on several record types one key per record of each', async () => {
    registry.define({
      id: 'test.multi',
      description: 'A test.',
      on: [{ kind: 'session' }, { kind: 'machine' }],
      run: done,
    })
    await writeSession('s-1')
    const rows = await scheduled()
    expect(rows.map((row) => row.key)).toContain('session:s-1')
  })

  it('filters by source and operation from the capture detail', async () => {
    registry.define({
      id: 'test.deleted',
      description: 'A test.',
      on: { kind: 'session', sources: [{ table: sessions, ops: ['d'] }] },
      run: done,
    })
    registry.define({
      id: 'test.offers',
      description: 'A test.',
      on: { kind: 'session', sources: [{ table: offers }] },
      run: done,
    })
    registry.define({
      id: 'test.inserted',
      description: 'A test.',
      on: { kind: 'session', sources: [{ table: sessions, ops: ['i'] }] },
      run: done,
    })
    expect([...registry.detailKinds()]).toEqual(['session'])

    await writeSession('s-1')
    expect((await scheduled()).map((row) => row.kind)).toEqual(['reaction.test.inserted'])
    await expectReactionsSettle(store, { kinds })

    // An update of the source, and a change of another source of the same record: not for
    // the insert's reaction; the offers' reaction takes the second.
    await writeSession('s-1', 'renamed')
    expect(await scheduled()).toEqual([])
    await store.sessions.upsertSession(fixtureWriteScope(), {
      ...sessionRow('s-1', 'renamed'),
      status: 'live',
    })
    await expectReactionsSettle(store, { kinds })
    // An offer is written inside its session's commit, as the persist funnel writes it.
    await composedLedgerOf(store)
      ?.writes.system('sessions.live')
      .commit({
        write: async () =>
          await store.sessions.setOffer(fixtureWriteScope(), asSessionId('s-1'), {
            message: 'An offer',
            actions: [{ label: 'Go', prompt: 'go' }],
            createdAt: '2026-12-01T00:00:00.000Z',
          }),
      })
    expect((await scheduled()).map((row) => row.kind)).toEqual(['reaction.test.offers'])
    await expectReactionsSettle(store, { kinds })

    await store.sessions.purgeSession(fixtureWriteScope(), asSessionId('s-1'))
    const rows = await scheduled()
    expect(rows.map((row) => row.kind)).toEqual(['reaction.test.deleted'])
    expect(rows[0]?.payload).toMatchObject({ recordId: 's-1', op: 'remove' })
  })
})

describe('a machine report', () => {
  it("schedules a declared reaction from its apply, in the batch's transaction", async () => {
    registry.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    const REPORT = machineReportKind({
      kind: 'test.session-write',
      form: 'event',
      body: z.object({ sessionId: z.string() }),
    })
    const service = new MachineReportService<unknown>({
      store,
      kinds: createReportKindRegistry<unknown>([
        defineReportKind({
          kind: REPORT,
          subject: 'machine',
          apply: async (body) => await writeSession(body.sessionId),
        }),
      ]),
      ports: {},
      sessions: {
        owned: async () => new Map(),
        hold: async (_load, _write, inTurns, afterTurns) => {
          await afterTurns(await inTurns())
        },
        freshen: () => {},
      },
      send: () => {},
    })
    await service.onState(MACHINE, {
      type: 'machineReportsState',
      waiting: 0,
      databaseId: 'disk-1',
      epoch: 0,
      issued: 0,
      confirmed: 0,
    })
    await service.onBatch(MACHINE, {
      type: 'machineReports',
      epoch: 1,
      items: [{ seq: 1, kind: REPORT.kind, body: { sessionId: 's-reported' } }],
    })
    expect(await store.sessions.getSession(asSessionId('s-reported'))).toBeDefined()
    expect((await scheduled()).map((row) => [row.kind, row.key])).toEqual([
      ['reaction.test.saved', 's-reported'],
    ])
  })
})

describe('the handler', () => {
  it('is given the change, and no module registry on lane worker', async () => {
    const seen: ReactionRunContext[] = []
    registry.define({
      id: 'test.context',
      description: 'A test.',
      on: { kind: 'session' },
      run: async (ctx) => {
        seen.push(ctx)
        return 'done'
      },
    })
    await writeSession('s-1')
    const runs = await expectReactionsSettle(store, { kinds })
    expect(runs.map((run) => run.outcome)).toEqual(['done'])
    expect(seen[0]).toMatchObject({
      kind: 'reaction.test.context',
      key: 's-1',
      recordKind: 'session',
      recordId: 's-1',
      op: 'upsert',
      modules: undefined,
    })
    expect(seen[0]?.store).toBe(store)
    expect(await scheduled()).toEqual([])
  })

  it('runs a flagged reaction on lane machine-link, with the module registry', async () => {
    let modules: unknown
    const reaction = registry.define({
      id: 'test.linked',
      description: 'A test.',
      on: { kind: 'session' },
      needsMachineLink: { removedBy: 'POD-0000' },
      run: async (ctx) => {
        modules = ctx.modules
        return 'done'
      },
    })
    expect(reaction.jobKind.lane).toBe('machine-link')
    await writeSession('s-1')
    expect((await scheduled())[0]?.lane).toBe('machine-link')
    const registryModules = { marker: true } as unknown as RegistryModules
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'machine-link',
      holder: 'reactions-linked',
      workspaceStore: async () => store,
      modules: registryModules,
    })
    try {
      expect((await runner.runNow(LINKED, store.workspaceId, 's-1'))?.outcome).toBe('done')
    } finally {
      await runner.close(0)
    }
    expect(modules).toBe(registryModules)
    // A runner of lane worker never takes it.
    const worker = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'reactions-worker',
      workspaceStore: async () => store,
    })
    try {
      expect(worker.diagnostics().notTakenHere).toContainEqual({
        kind: LINKED,
        reason: expect.stringMatching(/needsMachineLink/),
      })
    } finally {
      await worker.close(0)
    }
  })

  it('refuses a flagged reaction with no allowlist line', () => {
    expect(() =>
      registry.define({
        id: 'test.unlisted',
        description: 'A test.',
        on: { kind: 'session' },
        needsMachineLink: { removedBy: 'POD-0000' },
        run: done,
      }),
    ).toThrow(/has no line in/)
    expect(registry.all().map((reaction) => reaction.id)).not.toContain('test.unlisted')
  })

  it('runs exactly once more for a change made while it ran', async () => {
    let runs = 0
    let entered!: () => void
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    registry.define({
      id: 'test.during',
      description: 'A test.',
      on: { kind: 'session' },
      run: async () => {
        runs += 1
        if (runs === 1) {
          entered()
          await held
        }
        return 'done'
      },
    })
    await writeSession('s-1')
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'reactions-during',
      workspaceStore: async () => store,
    })
    try {
      const first = runner.runNow('reaction.test.during', store.workspaceId, 's-1')
      await inside
      await writeSession('s-1', 'changed during the run')
      release()
      expect((await first)?.outcome).toBe('done')
    } finally {
      await runner.close(0)
    }
    // The change during the run left its reason pending: one more run, then nothing.
    const more = await expectReactionsSettle(store, { kinds })
    expect(more).toHaveLength(1)
    expect(runs).toBe(2)
  })
})

describe('a crash', () => {
  it("between the handler's outside effect and its finish: it runs again, to the same end state", async () => {
    const effects: number[] = []
    registry.define({
      id: 'test.crash',
      description: 'A test.',
      on: { kind: 'session', sources: [{ table: sessions, ops: ['i'] }] },
      holdMs: 300,
      run: async (ctx) => {
        if (ctx.recordId !== 's-cause') return 'done'
        effects.push(ctx.attempt)
        return await ctx.commit(
          async () => await writeSession('s-effect', `caused by ${ctx.recordId}`),
          'done',
        )
      },
    })
    await writeSession('s-cause')
    const rerun = await crashBetweenEffectAndFinish(store.database, kinds, {
      kind: 'reaction.test.crash',
      workspace: store.workspaceId,
      key: 's-cause',
    })
    expect(rerun?.outcome).toBe('done')
    expect(effects).toEqual([1, 2])
    expect((await store.sessions.getSession(asSessionId('s-effect')))?.title).toBe(
      'caused by s-cause',
    )
    // The crashed run's write rolled back; the rerun's insert scheduled the next reaction once.
    expect((await scheduled()).map((row) => row.key)).toEqual(['s-effect'])
  })
})

describe('the depth brake', () => {
  it('holds back a reaction that keeps setting itself off past the limit, and counts it', async () => {
    let writes = 0
    registry.define({
      id: 'test.loop',
      description: 'A test.',
      on: { kind: 'session' },
      run: async (ctx) =>
        await ctx.commit(async () => {
          writes += 1
          await writeSession(ctx.recordId, `loop ${writes}`)
        }, 'done'),
    })
    await writeSession('s-loop')
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'reactions-loop',
      workspaceStore: async () => store,
    })
    const depths: number[] = []
    try {
      for (let i = 0; i < 20; i++) {
        const row = (await scheduled())[0]
        if (row === undefined) break
        depths.push(row.payload?.depth ?? -1)
        const run = await runner.runNow('reaction.test.loop', store.workspaceId, 's-loop')
        if (run === undefined) break
        expect(run.outcome).toBe('done')
      }
      // Depths 0 to the limit ran at once; the next one is saved, due ten minutes later.
      expect(depths.slice(0, REACTION_DEPTH_LIMIT + 1)).toEqual(
        Array.from({ length: REACTION_DEPTH_LIMIT + 1 }, (_, i) => i),
      )
      const braked = (await scheduled())[0]
      expect(braked?.payload?.depth).toBe(REACTION_DEPTH_LIMIT + 1)
      const now = Date.now()
      expect(braked?.dueAt).toBeGreaterThan(now + REACTION_LOOP_DELAY_MS - 60_000)
      expect(runner.diagnostics().kinds['reaction.test.loop']?.loopBraked).toBe(1)
    } finally {
      await runner.close(0)
    }
  })

  it('slows two reactions that set each other off, logs both, counts it; the same value stops by itself', async () => {
    const pingPong = (id: string, from: string, to: string, value: (seq: number) => string) =>
      registry.define({
        id,
        description: 'A test.',
        on: { kind: 'session' },
        run: async (ctx) =>
          ctx.recordId !== from
            ? 'done'
            : await ctx.commit(async () => await writeSession(to, value(ctx.seq)), 'done'),
      })
    pingPong('test.ping', 's-ping', 's-pong', (seq) => `ping ${seq}`)
    pingPong('test.pong', 's-pong', 's-ping', (seq) => `pong ${seq}`)
    const logs = captureLogs()
    try {
      await writeSession('s-ping')
      const runs = await expectReactionsSettle(store, { kinds, maxRuns: 60 })
      // The chain is held back past the limit: the next run is saved, due ten minutes later.
      const held = await scheduled()
      expect(held.length).toBeGreaterThan(0)
      for (const row of held) {
        expect(row.payload?.depth).toBe(REACTION_DEPTH_LIMIT + 1)
        expect(row.dueAt).toBeGreaterThan(Date.now() + REACTION_LOOP_DELAY_MS - 60_000)
      }
      expect(runs.reduce((sum, run) => sum + (run.loopBraked ?? 0), 0)).toBeGreaterThan(0)
      const braked = logs.at('error').filter((record) => record.ns === 'server:reactions')
      expect(braked).toHaveLength(1)
      const named = `${String(braked[0]?.running)} ${String(braked[0]?.scheduled)}`
      expect(named).toContain('reaction.test.ping')
      expect(named).toContain('reaction.test.pong')
    } finally {
      logs.restore()
    }
  })

  it('lets two reactions that write the same value settle with no brake', async () => {
    const same = (id: string, from: string, to: string) =>
      registry.define({
        id,
        description: 'A test.',
        on: { kind: 'session' },
        run: async (ctx) =>
          ctx.recordId !== from
            ? 'done'
            : await ctx.commit(async () => await writeSession(to, 'the same'), 'done'),
      })
    same('test.same-a', 's-a', 's-b')
    same('test.same-b', 's-b', 's-a')
    const logs = captureLogs()
    try {
      await writeSession('s-a')
      const runs = await expectReactionsSettle(store, { kinds })
      expect(runs.every((run) => (run.loopBraked ?? 0) === 0)).toBe(true)
      expect(await scheduled()).toEqual([])
      expect(logs.at('error')).toEqual([])
    } finally {
      logs.restore()
    }
  })

  it('fails expectReactionsSettle past its bound', async () => {
    registry.define({
      id: 'test.loop',
      description: 'A test.',
      on: { kind: 'session' },
      run: async (ctx) =>
        await ctx.commit(async () => await writeSession(ctx.recordId, `loop ${ctx.seq}`), 'done'),
    })
    await writeSession('s-loop')
    await expect(expectReactionsSettle(store, { kinds, maxRuns: 5 })).rejects.toThrow(
      /did not settle within 5 runs/,
    )
  })
})

describe('the registry', () => {
  it('refuses a duplicate id, a kind that is not synced, a table that is not a source, and columns', () => {
    registry.define({ id: 'test.one', description: 'A test.', on: { kind: 'session' }, run: done })
    expect(() =>
      registry.define({
        id: 'test.one',
        description: 'A test.',
        on: { kind: 'session' },
        run: done,
      }),
    ).toThrow(/defined twice/)
    expect(() =>
      registry.define({
        id: 'test.nokind',
        description: 'A test.',
        on: { kind: 'notAKind' as never },
        run: done,
      }),
    ).toThrow(/not a synced record type/)
    expect(() =>
      registry.define({
        id: 'test.notsource',
        description: 'A test.',
        on: { kind: 'session', sources: [{ table: jobs }] },
        run: done,
      }),
    ).toThrow(/table 'jobs' is not a source of 'session'/)
    expect(() =>
      registry.define({
        id: 'test.columns',
        description: 'A test.',
        on: { kind: 'session', sources: [{ table: sessions, columns: [sessions.title] }] },
        run: done,
      }),
    ).toThrow('column filters need POD-7844')
  })
})

describe('the cost', () => {
  const rowsOf = (n: number): AppendedRecordRow[] =>
    Array.from({ length: n }, (_, i) => ({
      entity: 'session',
      entityId: `s-${i}`,
      op: 'upsert',
      seq: i + 1,
    }))

  it('schedules any number of rows in one statement, and none for a kind no reaction watches', async () => {
    registry.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    await expectConstantStatements(
      {
        name: 'reaction scheduling',
        setup: async (size) => ({ rows: rowsOf(size) }),
        target: () => store,
        run: async ({ rows }) => await scheduleReactions(store, registry, rows),
        check: (result, _fixture, size) => expect(result).toBe(size),
      },
      1,
    )
    const quiet = await countStatements(store, () =>
      scheduleReactions(
        store,
        registry,
        rowsOf(200).map((row) => ({ ...row, entity: 'issueProjection' as const })),
      ),
    )
    expect(quiet.statements).toBe(0)
  })

  it('pins a whole commit at 5 and 200 records: unwatched as before, watched exactly one more, armed', async () => {
    let batch = 0
    const commitPin = (
      reactions: ReactionRegistry,
      name: string,
    ): StatementPin<{ ids: string[] }> => ({
      name,
      setup: async (size) => {
        composeLedger(store, options(reactions))
        batch += 1
        const ids = Array.from({ length: size }, (_, i) => `s-pin-${batch}-${i}`)
        // Warm the statement shapes of this size, outside the count.
        await store.sessions.upsertSessions(
          fixtureWriteScope(),
          ids.map((id) => sessionRow(`${id}-warm`)),
        )
        return { ids }
      },
      target: () => store,
      run: async ({ ids }) =>
        await store.sessions.upsertSessions(
          fixtureWriteScope(),
          ids.map((id) => sessionRow(id)),
        ),
    })
    const none = createReactionRegistry({ jobKinds: createJobKinds() })
    const unrelated = createReactionRegistry({ jobKinds: createJobKinds() })
    unrelated.define({
      id: 'test.other',
      description: 'A test.',
      on: { kind: 'machine' },
      run: done,
    })
    const watching = createReactionRegistry({ jobKinds: createJobKinds() })
    watching.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })

    // The same commit at both sizes under each registry. The commit's own reads may grow with
    // the size (staging reads in chunks), so each registry is compared with no reactions at
    // the same size; the reaction's own statement is pinned constant above.
    const counts = async (reactions: ReactionRegistry, name: string) => {
      const measured = await measureAtSizes(commitPin(reactions, name))
      return {
        at: [measured.small.statements, measured.large.statements],
        detail: describeGrowth(measured.small, measured.large),
      }
    }
    const before = await counts(none, 'a commit with no reactions')
    const quiet = await counts(unrelated, 'a commit touching no watched kind')
    const watched = await counts(watching, 'a commit touching a watched kind')
    const report = `no reactions ${before.at}:\n${before.detail}\nunrelated ${quiet.at}:\n${quiet.detail}\nwatched ${watched.at}:\n${watched.detail}`
    expect(quiet.at, report).toEqual(before.at)
    expect(watched.at, report).toEqual(before.at.map((n) => n + 1))
    // Armed: one schedule statement per record, planted on the scheduler's own path, is seen.
    const jobsRepo = store.database.jobs
    const original = jobsRepo.scheduleMany.bind(jobsRepo)
    jobsRepo.scheduleMany = async (rows) => {
      for (const row of rows) await original([row])
    }
    try {
      const planted = await counts(watching, 'a commit touching a watched kind, planted')
      const [small = 0, large = 0] = before.at
      expect(planted.at, planted.detail).toEqual([small + 5, large + 200])
    } finally {
      jobsRepo.scheduleMany = original
    }
  })

  it('adds exactly one statement to a commit that touches a watched kind, none otherwise', async () => {
    const write = async (prefix: string) =>
      await countStatements(store, () =>
        store.sessions.upsertSessions(
          fixtureWriteScope(),
          Array.from({ length: 5 }, (_, i) => sessionRow(`${prefix}-${i}`)),
        ),
      )
    // Warm the shapes, so no first-use statement is counted.
    await write('warm')
    const without = await write('without')
    const watching = createReactionRegistry({ jobKinds: createJobKinds() })
    watching.define({
      id: 'test.saved',
      description: 'A test.',
      on: { kind: 'session' },
      run: done,
    })
    const unrelated = createReactionRegistry({ jobKinds: createJobKinds() })
    unrelated.define({
      id: 'test.other',
      description: 'A test.',
      on: { kind: 'machine' },
      run: done,
    })
    composeLedger(store, options(unrelated))
    expect((await write('unrelated')).statements).toBe(without.statements)
    composeLedger(store, options(watching))
    expect((await write('watched')).statements).toBe(without.statements + 1)
  })
})
