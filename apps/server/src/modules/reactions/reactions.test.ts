/**
 * Reactions in the write path (POD-7842; POD-7833 design D2 to D13), over a real store on both
 * engines: a write of a watched record saves its reaction's job row in the write's own
 * transaction; a rollback saves none; a burst coalesces to one row; a change during a run
 * causes exactly one more run; the filter by source and operation; the key rules; the depth
 * brake; a write that changes nothing schedules nothing; the registry's refusals; and the cost:
 * no statement for a commit that touches no watched kind, exactly one otherwise.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  SESSION_INTERRUPT_KIND,
} from '@podium/model'
import { machineReportKind } from '@podium/protocol/daemon'
import type { AppendedRecordRow, CapturedRow } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { composedLedgerOf, composeLedger } from '../../ledger-composition'
import { issues, jobs, offers, repos, sessions } from '../../migrations/schema'
import type { RegistryModules } from '../../relay'
import type { IssueRow, SessionRow, SessionStore } from '../../store'
import { CAPTURE_COLUMNS, type CaptureColumnsSnapshot } from '../../sync/capture-columns'
import { type RecordSources, touchedRecordsWithDetail } from '../../sync/record-sources'
import { captureLogs } from '../../test-support/capture-logs'
import { issueRowFixture } from '../../test-support/issue-row'
import { crashBetweenEffectAndFinish, runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { expectReactionsSettle, scheduledReactions } from '../../test-support/reactions'
import { seedSessionRow, seedSessionRows } from '../../test-support/session-row-seed'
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
import { serverReactions } from './server-reactions'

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

/** A store with the test machine and its change log, its Ledger composed over `reactions`. */
async function openStore(reactions: ReactionRegistry, path = ':memory:'): Promise<SessionStore> {
  const opened = await openTestStore(path)
  await opened.machines.upsertMachine({
    id: MACHINE,
    name: 'reactions',
    hostname: 'reactions',
    tokenHash: 'token-reactions',
    ownerUserId: firstAdminMemberId(),
  })
  await opened.attachChangeLog()
  composeLedger(opened, options(reactions))
  return opened
}

beforeEach(async () => {
  kinds = createJobKinds(new Map([[LINKED, 'POD-0000']]))
  registry = createReactionRegistry({ jobKinds: kinds })
  store = await openStore(registry)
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
  seedSessionRow(store, fixtureWriteScope(), sessionRow(id, title))

const scheduled = () => scheduledReactions(store, { kinds })

const done = async () => 'done' as const

describe('the write path', () => {
  it('filters a reaction with the current built record without another database read', async () => {
    registry.define({
      id: 'test.eligible',
      description: 'Only stopped sessions owe this reaction.',
      on: { kind: 'session' },
      when: (change) => (change.value as { status?: string } | undefined)?.status === 'exited',
      run: done,
    })
    await seedSessionRow(store, fixtureWriteScope(), {
      ...sessionRow('eligible'),
      status: 'live',
    })
    expect(await scheduled()).toEqual([])
    await writeSession('eligible')
    expect(await scheduled()).toMatchObject([{ kind: 'reaction.test.eligible', key: 'eligible' }])
    // Eligibility input is transient, not a second copy in the job's payload.
    expect((await scheduled())[0]?.payload).not.toHaveProperty('value')
  })

  it('creates no housekeeping reactions for open work, and keeps close, stop and first-read deadlines', async () => {
    await store.close()
    store = await openStore(serverReactions)
    const composition = composedLedgerOf(store)
    if (!composition) throw new Error('test store needs its ledger')
    const commit = async (write: () => Promise<void>) =>
      await composition.writes.system('boot.reconcile').commit({ write })
    const owner = asUserId(firstAdminMemberId())
    const issueId = asIssueId('eligible-issue')
    const sessionId = asSessionId('eligible-session')
    const issue = {
      ...issueRowFixture({
        id: issueId,
        repoPath: '/reactions',
        ownerUserId: owner,
        createdByActor: owner,
        createdByOnBehalfOf: owner,
      }),
      repoId: undefined,
      machineId: MACHINE,
      stage: 'in_progress' as const,
      parentId: null,
      worktreePath: null,
      branch: null,
    }
    const housekeeping = async () =>
      (await scheduledReactions(store))
        .map((row) => row.kind)
        .filter((kind) => kind.startsWith('reaction.housekeeping.'))
    await commit(async () => {
      await seedSessionRow(store, fixtureWriteScope(), {
        ...sessionRow(sessionId),
        status: 'live',
      })
      await store.issues.upsertIssue(fixtureWriteScope(), issue)
      await store.issues.setIssueUserState(fixtureWriteScope(), owner, issueId, {
        joinedAt: new Date().toISOString(),
        joinedVia: 'start',
      })
    })
    expect(await housekeeping()).toEqual([])
    const stoppedAt = new Date().toISOString()
    await commit(async () => {
      await seedSessionRow(store, fixtureWriteScope(), {
        ...sessionRow(sessionId),
        stoppedAt,
      })
      await store.issues.upsertIssue(fixtureWriteScope(), {
        ...issue,
        stage: 'done',
        closedAt: stoppedAt,
      })
    })
    expect(await housekeeping()).toEqual(
      expect.arrayContaining([
        'reaction.housekeeping.session-deadline',
        'reaction.housekeeping.issueProjection-deadline',
      ]),
    )
    await commit(async () => {
      await store.sessions.markSessionRead(fixtureWriteScope(), owner, sessionId, stoppedAt)
      await store.issues.setIssueUserState(fixtureWriteScope(), owner, issueId, {
        readAt: stoppedAt,
      })
    })
    expect(await housekeeping()).toEqual(
      expect.arrayContaining([
        'reaction.housekeeping.sessionUserState-deadline',
        'reaction.housekeeping.issueUserState-deadline',
      ]),
    )
  })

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
    await seedSessionRows(
      store,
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
    await seedSessionRows(
      store,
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
    await seedSessionRow(store, fixtureWriteScope(), {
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

describe('column filters (POD-7844)', () => {
  let named: CaptureColumnsSnapshot
  /** Every captured row the commits drained, as the drain handed them on. */
  let captured: CapturedRow[]
  /** Per `scheduleMany` call (one per commit that scheduled any): the job kinds it saved. */
  let saved: string[][]

  /**
   * Open the store again after `define` declared its reactions, as a server start does: the
   * reactions are known before the store opens, so the SQLite triggers are installed with
   * their named columns and every Postgres statement is built with them.
   */
  const restart = async (define: (reactions: ReactionRegistry) => void, path?: string) => {
    await store.close()
    registry = createReactionRegistry({ jobKinds: kinds })
    define(registry)
    store = await openStore(registry, path)
    watch()
  }

  const watch = () => {
    captured = []
    saved = []
    const drain = store.sync.drainCapture.bind(store.sync)
    store.sync.drainCapture = async (after) => {
      const rows = await drain(after)
      captured.push(...rows)
      return rows
    }
    const jobsRepo = store.database.jobs
    const scheduleMany = jobsRepo.scheduleMany.bind(jobsRepo)
    jobsRepo.scheduleMany = async (rows) => {
      saved.push(rows.map((row) => row.kind).sort())
      return await scheduleMany(rows)
    }
  }

  /** The `changed` of each update of the session table's own source since the last call. */
  const sessionUpdates = () => {
    const out = captured
      .filter((row) => row.kind === 'session' && row.source === 0 && row.op === 'u')
      .map((row) => row.changed)
    captured = []
    return out
  }

  /** The job kinds each commit since the last call saved. */
  const commits = () => {
    const out = saved
    saved = []
    return out
  }

  const upsert = async (id: string, over: Partial<SessionRow> = {}) =>
    await seedSessionRow(store, fixtureWriteScope(), { ...sessionRow(id), ...over })

  beforeEach(() => {
    named = CAPTURE_COLUMNS.snapshot()
    // This registry tests its own column declarations, independently of server reactions.
    CAPTURE_COLUMNS.restore(new Map())
  })
  afterEach(() => {
    CAPTURE_COLUMNS.restore(named)
  })

  it('captures which named columns an update changed, and schedules by them', async () => {
    await restart((reactions) => {
      reactions.define({
        id: 'test.titled',
        description: 'A test.',
        on: {
          kind: 'session',
          sources: [{ table: sessions, columns: [sessions.title, sessions.status] }],
        },
        run: done,
      })
      reactions.define({
        id: 'test.retitled',
        description: 'A test.',
        on: {
          kind: 'session',
          sources: [{ table: sessions, ops: ['u'], columns: [sessions.title] }],
        },
        run: done,
      })
    })
    expect(CAPTURE_COLUMNS.named('session', 0)).toEqual(['status', 'title'])

    // An insert counts as every column changed: for the reaction whose ops take it.
    await upsert('s-1')
    expect(sessionUpdates()).toEqual([])
    expect(commits()).toEqual([['reaction.test.titled']])
    await expectReactionsSettle(store, { kinds })

    // One named column changed: captured by its name, both reactions take it.
    await upsert('s-1', { title: 'Renamed' })
    expect(sessionUpdates()).toEqual([['title']])
    expect(commits()).toEqual([['reaction.test.retitled', 'reaction.test.titled']])
    await expectReactionsSettle(store, { kinds })

    // The other named column: only the reaction naming it.
    await upsert('s-1', { title: 'Renamed', status: 'live' })
    expect(sessionUpdates()).toEqual([['status']])
    expect(commits()).toEqual([['reaction.test.titled']])
    await expectReactionsSettle(store, { kinds })

    // Another column the record reads: captured, with no named column changed; nothing runs.
    await upsert('s-1', { title: 'Renamed', status: 'live', name: 'A name' })
    expect(sessionUpdates()).toEqual([[]])
    expect(commits()).toEqual([])

    // Two named columns at once.
    await upsert('s-1', { title: 'Again', status: 'exited', name: 'A name' })
    expect(sessionUpdates()).toEqual([['status', 'title']])
    expect(commits()).toEqual([['reaction.test.retitled', 'reaction.test.titled']])
    await expectReactionsSettle(store, { kinds })

    // A delete counts as every column changed: for the reaction whose ops take it.
    await store.sessions.purgeSession(fixtureWriteScope(), asSessionId('s-1'))
    expect(commits()).toEqual([['reaction.test.titled']])
  })

  it('compares a JSON column as the changed flags do: as its text', async () => {
    await restart((reactions) => {
      reactions.define({
        id: 'test.auth',
        description: 'A test.',
        on: { kind: 'session', sources: [{ table: sessions, columns: [sessions.effectiveAuth] }] },
        run: done,
      })
    })
    await upsert('s-1', { effectiveAuth: { method: 'api-key' } })
    await expectReactionsSettle(store, { kinds })
    commits()
    sessionUpdates()

    await upsert('s-1', { effectiveAuth: { method: 'token' } })
    expect(sessionUpdates()).toEqual([['effective_auth']])
    expect(commits()).toEqual([['reaction.test.auth']])
    await expectReactionsSettle(store, { kinds })

    // The same document again: no change, so no capture at all.
    await upsert('s-1', { effectiveAuth: { method: 'token' } })
    expect(sessionUpdates()).toEqual([])
    // Another column: captured, the document unchanged.
    await upsert('s-1', { effectiveAuth: { method: 'token' }, title: 'Renamed' })
    expect(sessionUpdates()).toEqual([[]])
    expect(commits()).toEqual([])
  })

  it('compares a timestamp column as the changed flags do: as an instant', async () => {
    await restart((reactions) => {
      reactions.define({
        id: 'test.resumed',
        description: 'A test.',
        on: { kind: 'session', sources: [{ table: sessions, columns: [sessions.lastResumedAt] }] },
        run: done,
      })
    })
    await upsert('s-1')
    await expectReactionsSettle(store, { kinds })
    commits()
    sessionUpdates()

    await upsert('s-1', { lastResumedAt: '2026-12-02T00:00:00.000Z' })
    expect(sessionUpdates()).toEqual([['last_resumed_at']])
    expect(commits()).toEqual([['reaction.test.resumed']])
    await expectReactionsSettle(store, { kinds })

    await upsert('s-1', { lastResumedAt: '2026-12-03T10:20:30.456Z' })
    expect(sessionUpdates()).toEqual([['last_resumed_at']])
    expect(commits()).toEqual([['reaction.test.resumed']])
    await expectReactionsSettle(store, { kinds })

    await upsert('s-1', { lastResumedAt: '2026-12-03T10:20:30.456Z', title: 'Renamed' })
    expect(sessionUpdates()).toEqual([[]])
    expect(commits()).toEqual([])
  })

  it('gives every record a joined row feeds that row’s detail', async () => {
    await restart((reactions) => {
      reactions.define({
        id: 'test.origin',
        description: 'A test.',
        on: { kind: 'session', sources: [{ table: repos, columns: [repos.originUrl] }] },
        run: done,
      })
      reactions.define({
        id: 'test.repo-name',
        description: 'A test.',
        on: { kind: 'session', sources: [{ table: repos, ops: ['u'], columns: [repos.repoName] }] },
        run: done,
      })
    })
    // Three sessions under one repository's path, and a fourth elsewhere.
    for (const id of ['s-1', 's-2', 's-3']) await upsert(id)
    await upsert('s-4', { cwd: '/elsewhere' })
    await store.repos.addRepo('/reactions', MACHINE)
    await expectReactionsSettle(store, { kinds })
    commits()

    await store.repos.updateRepoOrigin(MACHINE, '/reactions', 'https://example.com/a.git')
    const repoUpdates = captured.filter(
      (row) => row.kind === 'session' && row.op === 'u' && row.changed !== undefined,
    )
    expect(repoUpdates.map((row) => row.changed)).toEqual([['origin_url']])
    const rows = await scheduled()
    expect(rows.map((row) => `${row.kind} ${row.key}`).sort()).toEqual([
      'reaction.test.origin s-1',
      'reaction.test.origin s-2',
      'reaction.test.origin s-3',
    ])
  })

  it('costs a session write and an issue write no statement, beyond one when it schedules', async () => {
    await restart((reactions) => {
      reactions.define({
        id: 'test.titled',
        description: 'A test.',
        on: {
          kind: 'session',
          sources: [{ table: sessions, ops: ['u'], columns: [sessions.title] }],
        },
        run: done,
      })
      reactions.define({
        id: 'test.issue-titled',
        description: 'A test.',
        on: {
          kind: 'issueProjection',
          sources: [{ table: issues, ops: ['u'], columns: [issues.title] }],
        },
        run: done,
      })
    })
    const filtered = registry
    const none = createReactionRegistry({ jobKinds: createJobKinds() })
    let batch = 0
    /** A pin of one update of `size` records: `over` changes the named column or another. */
    const pin = (
      reactions: ReactionRegistry,
      name: string,
      write: (ids: readonly string[], round: 'warm' | 'counted') => Promise<void>,
    ): StatementPin<{ ids: string[] }> => ({
      name,
      setup: async (size) => {
        composeLedger(store, options(reactions))
        batch += 1
        const ids = Array.from({ length: size }, (_, i) => `pin-${batch}-${i}`)
        // Write the rows and warm the update's shapes of this size, outside the count.
        await write(ids, 'warm')
        return { ids }
      },
      target: () => store,
      run: async ({ ids }) => await write(ids, 'counted'),
    })
    const sessionWrite =
      (column: 'title' | 'name') => async (ids: readonly string[], round: 'warm' | 'counted') => {
        const value = round === 'warm' ? 'before' : 'after'
        if (round === 'warm') {
          await seedSessionRows(
            store,
            fixtureWriteScope(),
            ids.map((id) => sessionRow(id)),
          )
        }
        await seedSessionRows(
          store,
          fixtureWriteScope(),
          ids.map((id) => ({ ...sessionRow(id), [column]: value })),
        )
      }
    const issueWrite =
      (column: 'title' | 'description') =>
      async (ids: readonly string[], round: 'warm' | 'counted') => {
        const owner = firstAdminMemberId()
        const row = (id: string, seq: number, value?: string): IssueRow =>
          ({
            ...issueRowFixture({
              id,
              repoPath: '/reactions',
              seq,
              ownerUserId: owner,
              createdByActor: owner,
              createdByOnBehalfOf: owner,
              ...(value === undefined ? {} : { [column]: value }),
            }),
            repoId: undefined,
            machineId: MACHINE,
            stage: 'backlog',
            parentId: null,
            worktreePath: null,
            branch: null,
            revision: undefined,
          }) as IssueRow
        const commit = async (value?: string) =>
          await composedLedgerOf(store)
            ?.writes.system('boot.reconcile')
            .commit({
              write: async () => {
                for (const [i, id] of ids.entries()) {
                  await store.issues.upsertIssue(
                    fixtureWriteScope(),
                    row(id, batch * 1000 + i, value),
                  )
                }
              },
            })
        if (round === 'warm') await commit()
        await commit(round === 'warm' ? 'before' : 'after')
      }
    const counts = async (
      reactions: ReactionRegistry,
      name: string,
      write: Parameters<typeof pin>[2],
    ) => {
      const measured = await measureAtSizes(pin(reactions, name, write))
      const tallies = [measured.small, measured.large]
      /** The statements whose text starts with `head`, at each size. */
      const share = (head: string) =>
        tallies.map((tally) =>
          [...tally.byQuery]
            .filter(([key]) => key.startsWith(head))
            .reduce((sum, [, count]) => sum + count, 0),
        )
      return {
        at: tallies.map((tally) => tally.statements),
        scheduled: share('insert into "jobs"'),
        drained: share('delete from "sync_capture"'),
        detail: describeGrowth(measured.small, measured.large),
      }
    }
    for (const [what, matching, other] of [
      ['session', sessionWrite('title'), sessionWrite('name')],
      ['issue', issueWrite('title'), issueWrite('description')],
    ] as const) {
      const before = await counts(none, `${what}: no reactions`, matching)
      const beforeOther = await counts(none, `${what}: no reactions, another column`, other)
      const missed = await counts(filtered, `${what}: another column changed`, other)
      const taken = await counts(filtered, `${what}: the named column changed`, matching)
      const report = `${what} no reactions ${before.at}:\n${before.detail}\nfiltered, taken ${taken.at}:\n${taken.detail}\nfiltered, another column ${missed.at}:\n${missed.detail}`
      // The capture writes `changed` inside the statements it already makes: one drain, and one
      // scheduling statement when the named column changed, none when another did.
      for (const measured of [before, beforeOther, missed, taken]) {
        expect(measured.drained, report).toEqual([1, 1])
      }
      expect(missed.scheduled, report).toEqual([0, 0])
      expect(taken.scheduled, report).toEqual([1, 1])
      // The whole commit. An issue commit's reads vary with the operation's memos (the grant
      // reads), so its whole count is compared by the shares above; a session commit's is
      // stable and compared whole.
      if (what === 'session') {
        expect(missed.at, report).toEqual(beforeOther.at)
        expect(taken.at, report).toEqual(before.at.map((n) => n + 1))
      }
    }
  })

  it.runIf(testStoreEngine() === 'sqlite')(
    'creates the triggers from the reactions at every start: a reopened store captures by the new set',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'podium-reactions-'))
      const path = join(dir, 'store.db')
      try {
        await restart((reactions) => {
          reactions.define({
            id: 'test.titled',
            description: 'A test.',
            on: { kind: 'session', sources: [{ table: sessions, columns: [sessions.title] }] },
            run: done,
          })
        }, path)
        await upsert('s-1')
        await upsert('s-1', { title: 'Renamed', name: 'A name' })
        expect(sessionUpdates()).toEqual([['title']])

        // The next start declares another set: its triggers capture by it.
        CAPTURE_COLUMNS.restore(new Map())
        await restart((reactions) => {
          reactions.define({
            id: 'test.named',
            description: 'A test.',
            on: { kind: 'session', sources: [{ table: sessions, columns: [sessions.name] }] },
            run: done,
          })
        }, path)
        await upsert('s-1', { title: 'Again', name: 'Another name' })
        expect(sessionUpdates()).toEqual([['name']])

        // And with none, the triggers are the ones before any reaction named a column.
        CAPTURE_COLUMNS.restore(new Map())
        await restart(() => {}, path)
        await upsert('s-1', { title: 'Third', name: 'Third name' })
        expect(sessionUpdates()).toEqual([undefined])
      } finally {
        await store.close()
        store = await openStore(registry)
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
})

describe('the capture detail of a joined source (POD-7844)', () => {
  it('gives every record a row feeds that row’s changed columns, and merges them per record', async () => {
    // One source whose rows each feed several records, as a join does.
    const feeds: Record<string, string[]> = { r1: ['a', 'b', 'c'], r2: ['c', 'd'], r3: ['d'] }
    let mappings = 0
    const sources = {
      session: [
        {
          ids: async (changes: readonly { new: readonly unknown[] | null }[]) => {
            mappings += 1
            return changes.flatMap((change) => feeds[String(change.new?.[0])] ?? [])
          },
        },
      ],
    } as unknown as RecordSources
    const row = (id: number, key: string, changed?: readonly string[]): CapturedRow => ({
      id,
      kind: 'session',
      source: 0,
      op: 'u',
      oldKey: [key],
      newKey: [key],
      ...(changed === undefined ? {} : { changed }),
    })
    const { ids, detail } = await touchedRecordsWithDetail(
      [row(1, 'r1', ['origin_url']), row(2, 'r2', []), row(3, 'r3')],
      {} as never,
      new Set(['session']),
      undefined,
      sources,
    )
    expect(ids.get('session')).toEqual(['a', 'b', 'c', 'd'])
    // One mapping per distinct changed set (and one for the rows that did not say).
    expect(mappings).toBe(3)
    const of = (id: string) => detail.get('session')?.get(id)
    for (const id of ['a', 'b', 'c']) {
      expect(of(id)).toEqual([{ source: 0, op: 'u', changed: ['origin_url'] }])
    }
    // A row that did not say which columns changed: any may have.
    expect(of('d')).toEqual([{ source: 0, op: 'u' }])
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
    const registryModules = {
      marker: true,
      workspaceId: store.workspaceId,
    } as unknown as RegistryModules
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'machine-link',
      workspace: store.workspaceId,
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
  it('refuses a duplicate id, a kind that is not synced, a table that is not a source', () => {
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
  })

  it('refuses a column the source does not read, naming it, and a column filter that takes no update', () => {
    const named = CAPTURE_COLUMNS.snapshot()
    try {
      // `asks_user` is a column of the sessions table the session record does not read.
      expect(() =>
        registry.define({
          id: 'test.unread',
          description: 'A test.',
          on: {
            kind: 'session',
            sources: [{ table: sessions, columns: [sessions.title, sessions.asksUser] }],
          },
          run: done,
        }),
      ).toThrow(
        "reaction 'test.unread': column 'asks_user' is not a column 'session' reads of 'sessions'",
      )
      // A column of another table.
      expect(() =>
        registry.define({
          id: 'test.elsewhere',
          description: 'A test.',
          on: { kind: 'session', sources: [{ table: sessions, columns: [offers.message] }] },
          run: done,
        }),
      ).toThrow(/column 'message' is not a column 'session' reads of 'sessions'/)
      expect(() =>
        registry.define({
          id: 'test.inserts',
          description: 'A test.',
          on: {
            kind: 'session',
            sources: [{ table: sessions, ops: ['i'], columns: [sessions.title] }],
          },
          run: done,
        }),
      ).toThrow(/needs its ops to take updates/)
      expect(() =>
        registry.define({
          id: 'test.empty',
          description: 'A test.',
          on: { kind: 'session', sources: [{ table: sessions, columns: [] }] },
          run: done,
        }),
      ).toThrow(/an empty column list on 'sessions'/)
      // A refused reaction names no column in the capture.
      expect(CAPTURE_COLUMNS.named('session', 0)).toEqual(named.get('session\u00000'))
    } finally {
      CAPTURE_COLUMNS.restore(named)
    }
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
        await seedSessionRows(
          store,
          fixtureWriteScope(),
          ids.map((id) => sessionRow(`${id}-warm`)),
        )
        return { ids }
      },
      target: () => store,
      run: async ({ ids }) =>
        await seedSessionRows(
          store,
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
        seedSessionRows(
          store,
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
