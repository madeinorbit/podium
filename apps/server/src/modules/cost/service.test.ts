/**
 * The cost read path, against the shapes the real corpus has (POD-1858).
 *
 * Three of the fixtures below are the three rollup shapes the design draws, and
 * they exist because a single "parent plus children" case hides both failures
 * that matter: a task that outspent all its children, and a task whose whole
 * figure IS its children.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { costCohort, taskCostView } from '@podium/client-core/values'
import type { IssueId, MachineId, SessionId, UsageSourceWire } from '@podium/model'
import { asMachineId, asUserId } from '@podium/model'
import { MACHINE_QUERY_REASONS } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { appRouter } from '../../router'
import type { SessionStore } from '../../store'
import { probeStatements, type StatementProbeHolder } from '../../store/executor/statement-probe'
import type { IssueRow, SessionRow } from '../../store/types'
import { openTestStore } from '../../test-support/open-test-store'
import type { Context } from '../../trpc'
import '../machines/small-queries'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { expectConstantStatements, settledCommand } from '../../test-support/statement-count'
import { storeSql } from '../../test-support/store-sql'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { MachineQueryService } from '../machine-queries/service'
import { CostService } from './service'

let store: SessionStore
let service: CostService
let machineId: MachineId
let daemon: ReturnType<typeof daemonHarness>

function daemonHarness() {
  const state = { online: true, capable: true, reply: true }
  const missing = new Map<MachineId, Set<string>>()
  const toMachine = vi.fn((id: MachineId, msg: ControlMessage) => {
    if (msg.type !== 'machineQuery' || !state.reply) return
    queueMicrotask(() =>
      queries.onAnswer(id, {
        type: 'machineQueryAnswer',
        id: msg.id,
        ok: true,
        answer: {
          missingPaths: (msg.request as { paths: string[] }).paths.filter(
            (path) => missing.get(id)?.has(path) ?? !existsOnDisk(path),
          ),
        },
      }),
    )
  })
  const link = {}
  const queries = new MachineQueryService({
    store,
    link: () => (state.online ? link : undefined),
    linkSupports: () => state.capable,
    send: (id, message) => {
      toMachine(id, message)
      return true
    },
    links: { of: async () => undefined, release: async () => {} },
    secretLinkUnsafe: async () => undefined,
  })
  return { state, missing, toMachine, queries }
}

// A REAL directory, because `not-recorded` now means the file is actually gone
// and the simulated daemon stats it. Invented paths would put every session
// in that state and prove nothing about the ones that are merely unread.
const tmpDirs: string[] = []
let CLAUDE_DIR = ''

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})
afterEach(() => vi.restoreAllMocks())

beforeEach(async () => {
  store = await openTestStore(':memory:')
  // Issues are placed on a machine that reported their repo (2b803efb5 refuses
  // implicit placement), so the fixture's repo is reported by the host machine.
  await store.repos.addRepo('/repo', store.hostMachine!.id)
  daemon = daemonHarness()
  service = new CostService(store, daemon.queries)
  machineId = store.hostMachine!.id
  const home = mkdtempSync(join(tmpdir(), 'podium-cost-'))
  tmpDirs.push(home)
  CLAUDE_DIR = join(home, '.claude', 'projects', '-repo')
  mkdirSync(CLAUDE_DIR, { recursive: true })
})

// ── fixtures ────────────────────────────────────────────────────────────────

let seq = 0

async function issue(over: Partial<IssueRow> = {}): Promise<IssueRow> {
  seq += 1
  const row: IssueRow = {
    id: `iss_${seq}` as IssueId,
    ownerUserId: 'user:sole' as IssueRow['ownerUserId'],
    visibility: 'personal',
    createdByActor: 'user:sole',
    createdByOnBehalfOf: null,
    repoPath: '/repo',
    seq,
    title: `Issue ${seq}`,
    description: '',
    stage: 'in_progress',
    worktreePath: null,
    branch: null,
    parentBranch: 'main',
    defaultAgent: 'claude-code',
    defaultModel: 'auto',
    defaultEffort: 'auto',
    priority: 2,
    type: 'task',
    blockedBy: [],
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    ...over,
  } as IssueRow
  await store.issues.upsertIssue(fixtureWriteScope(), row)
  return row
}

async function session(over: Partial<SessionRow> = {}): Promise<SessionRow> {
  seq += 1
  const row: SessionRow = {
    id: `ses_${seq}` as SessionId,
    ownerUserId: 'user:sole' as SessionRow['ownerUserId'],
    agentKind: 'claude-code',
    cwd: '/repo',
    title: `Session ${seq}`,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'claude-code',
    resumeValue: `native-${seq}`,
    status: 'hibernated',
    exitCode: null,
    durableLabel: `d${seq}`,
    createdAt: '2026-08-01T00:00:00.000Z',
    finalActivityAt: '2026-08-01T00:00:00.000Z',
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId,
    ...over,
  }
  await seedSessionRow(store, fixtureWriteScope(), row)
  return row
}

/**
 * A transcript indexed the way the conversation registry indexes one.
 * `onDisk: false` registers the row and leaves no file — a pruned transcript.
 */
async function transcript(
  nativeId: string,
  opts: { parentNativeId?: string; onDisk?: boolean; machineId?: MachineId } = {},
): Promise<string> {
  const dir = opts.parentNativeId ? join(CLAUDE_DIR, opts.parentNativeId, 'subagents') : CLAUDE_DIR
  const path = join(dir, `${nativeId}.jsonl`)
  if (opts.onDisk !== false) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, '{}\n')
  }
  const parentPodiumId = opts.parentNativeId
    ? await store.conversations.registry.podiumId(machineId, opts.parentNativeId)
    : undefined
  await store.conversations.registry.ensure({
    machineId: opts.machineId ?? machineId,
    nativeId,
    providerId: 'claude-code',
    path,
    ...(parentPodiumId ? { parentPodiumId } : {}),
  })
  return path
}

function source(path: string, over: Partial<UsageSourceWire> = {}): UsageSourceWire {
  const base: UsageSourceWire = {
    path,
    harness: 'claude-code',
    scannedBytes: 4_096,
    firstTsMs: Date.parse('2026-08-20T10:00:00.000Z'),
    lastTsMs: Date.parse('2026-08-20T12:00:00.000Z'),
    models: [
      {
        model: 'claude-opus-5',
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 100_000,
        cacheCreationTokens: 2_000,
        cacheCreation1hTokens: 0,
        messages: 10,
      },
    ],
    windowModels: [],
    ...over,
  }
  // A fixture transcript is inside the window unless a test says otherwise.
  return { ...base, windowModels: over.windowModels ?? base.models }
}

/** The window every fixture harvest is taken over. */
const SINCE = Date.parse('2026-08-18T00:00:00.000Z')

const ingest = async (sources: UsageSourceWire[], sinceMs = SINCE): Promise<number> =>
  // The harvest is one machine's, and the segment lookup is scoped to it: a
  // transcript path is only unique within a host.
  await service.ingest(machineId, sources, sinceMs)

it('cost.tasks isolates two members before totals, rollups and floor metadata are folded', async () => {
  const alice = asUserId('mem_cost_alice')
  const bob = asUserId('mem_cost_bob')
  const shared = await issue()
  const child = await issue({ parentId: shared.id })
  const own = await session({ issueId: shared.id, ownerUserId: alice })
  const other = await session({ issueId: shared.id, ownerUserId: bob })
  const descendant = await session({ issueId: child.id, ownerUserId: bob })
  // Another person's unharvested session must not change Alice's floor either.
  await session({ issueId: shared.id, ownerUserId: bob })
  for (const [row, messages] of [
    [own, 10],
    [other, 90],
    [descendant, 50],
  ] as const) {
    const usage = source(await transcript(row.resumeValue as string, { onDisk: false }))
    usage.models[0]!.messages = messages
    await ingest([usage])
  }
  // An unattributed transcript has no person entitled to its private usage.
  const orphan = source(await transcript('no-session', { onDisk: false }))
  await store.transcriptCosts.record(
    [
      {
        ...orphan,
        models: orphan.models.map((model) => ({
          ...model,
          cacheCreation1hTokens: model.cacheCreation1hTokens ?? 0,
        })),
        windowModels: orphan.windowModels.map((model) => ({
          ...model,
          cacheCreation1hTokens: model.cacheCreation1hTokens ?? 0,
        })),
        machineId,
        nativeId: 'no-session',
        sessionId: null,
        issueId: shared.id,
        windowSinceMs: SINCE + 1,
      },
    ],
    '2099-01-01T00:00:00.000Z',
  )
  const caller = (user: typeof alice, role: 'admin' | 'member') => {
    const principal = userCommandPrincipal(store.workspaceId, user, role)
    return appRouter.createCaller({
      workspace: { id: store.workspaceId, store, services: { costs: service } },
      principal,
      capability: principal.capability,
    } as Context)
  }
  const aliceRows = await caller(alice, 'admin').cost.tasks()
  expect(aliceRows).toHaveLength(1)
  expect(aliceRows[0]).toMatchObject({
    issueId: shared.id,
    messages: 10,
    windowMessages: 10,
    rollupMessages: 10,
    sessionCount: 1,
    uncostedSessionCount: 0,
  })
  expect(Date.parse(aliceRows[0]?.sampledAt ?? '')).toBeLessThan(
    Date.parse('2099-01-01T00:00:00.000Z'),
  )
  const bobRows = await caller(bob, 'member').cost.tasks()
  expect(bobRows).toHaveLength(2)
  expect(bobRows.find((row) => row.issueId === shared.id)).toMatchObject({
    messages: 90,
    rollupMessages: 140,
    sessionCount: 1,
    uncostedSessionCount: 1,
  })
})

it('advances a member’s cost window when their newest session has no task', async () => {
  const ownerUserId = asUserId('mem_cost_alice')
  const task = await issue()
  const costed = await session({ issueId: task.id, ownerUserId })
  await ingest([source(await transcript(costed.resumeValue as string, { onDisk: false }))])
  const unassigned = await session({ ownerUserId })
  await ingest(
    [source(await transcript(unassigned.resumeValue as string, { onDisk: false }))],
    SINCE + 86_400_000,
  )
  const [row] = await service.tasks(ownerUserId)
  expect(row).toMatchObject({ issueId: task.id, messages: 10, windowMessages: 0 })
})

it('keeps the personal cost ranking statement count flat as both members add tasks', async () => {
  const owner = asUserId('mem_cost_alice')
  let seeded = 0
  await expectConstantStatements(
    {
      name: 'personal cost ranking',
      sizes: [5, 50],
      setup: async (size) => {
        while (seeded < size) {
          const task = await issue()
          for (const ownerUserId of [owner, asUserId('mem_cost_bob')]) {
            const ses = await session({ issueId: task.id, ownerUserId })
            await ingest([source(await transcript(ses.resumeValue as string, { onDisk: false }))])
          }
          seeded += 1
        }
        return store
      },
      target: (fixture) => fixture,
      run: async () => await settledCommand(() => service.tasks(owner)),
      check: (result, _fixture, size) => {
        const rows = result as Awaited<ReturnType<CostService['tasks']>>
        expect(rows).toHaveLength(size)
        expect(rows.every((row) => row.messages === 10 && row.sessionCount === 1)).toBe(true)
      },
    },
    7,
  )
})

it('does not attribute another machine’s same native id, or ambiguous cross-human reuse, to the viewer', async () => {
  const alice = asUserId('mem_cost_alice')
  const bob = asUserId('mem_cost_bob')
  const nativeId = 'same-native-id'
  await session({ resumeValue: nativeId, ownerUserId: alice })
  await session({
    resumeValue: nativeId,
    ownerUserId: bob,
    machineId: asMachineId('other-machine'),
    createdAt: '2099-01-01T00:00:00.000Z',
  })
  await session({ resumeValue: 'alice-parent', ownerUserId: alice })
  await transcript('alice-parent')
  const path = await transcript(nativeId, { parentNativeId: 'alice-parent' })
  const usage = source(path)
  const bucket = { ...usage.windowModels[0]!, hour: '2026-08-20T10:00:00.000Z' }
  usage.windowBuckets = [bucket]
  const resolved = await service.prepareHarvest(machineId, [usage])
  expect(resolved.bucketsForOwner(alice)).toEqual([bucket])
  expect(resolved.bucketsForOwner(bob)).toEqual([])
  await session({ resumeValue: nativeId, ownerUserId: bob, createdAt: '2099-01-01T00:00:00.000Z' })
  const ambiguous = await service.prepareHarvest(machineId, [usage])
  expect(ambiguous.bucketsForOwner(alice)).toEqual([])
  expect(ambiguous.bucketsForOwner(bob)).toEqual([])
})

const tokensOf = (models: { inputTokens: number; outputTokens: number }[]) =>
  models.reduce((n, m) => n + m.inputTokens + m.outputTokens, 0)

// ── attribution ─────────────────────────────────────────────────────────────

describe('attribution', () => {
  it('resolves a transcript to its session and issue in one pass', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    const path = await transcript(ses.resumeValue as string)

    expect(await ingest([source(path)])).toBe(1)

    const cost = await service.task(task.id)
    expect(cost.state).toBe('costed')
    expect(cost.own.sessionCount).toBe(1)
    expect(cost.own.messages).toBe(10)
    expect(cost.sessions[0]).toMatchObject({ sessionId: ses.id, title: ses.title })
  })

  // The subagent hop. On the real machine these files carried $85 of Claude
  // spend in one 7-day window, and none of it has a session row of its own.
  it('attributes a delegate transcript to the session that spawned it', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    const parentNativeId = ses.resumeValue as string
    await transcript(parentNativeId)
    const child = await transcript('agent-abc123', { parentNativeId })

    await ingest([source(child)])

    const cost = await service.task(task.id)
    expect(cost.own.messages).toBe(10)
    expect(cost.own.sessionCount).toBe(1)
  })

  it('drops a transcript that maps to no conversation at all', async () => {
    const task = await issue()
    await session({ issueId: task.id })
    expect(await ingest([source(join(CLAUDE_DIR, 'nobody-indexed-this.jsonl'))])).toBe(0)
    expect(await store.transcriptCosts.countAll()).toBe(0)
  })

  it('re-ingesting the same walk overwrites rather than accumulating', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    const path = await transcript(ses.resumeValue as string)

    await ingest([source(path)])
    await ingest([source(path)])
    await ingest([source(path)])

    expect(await store.transcriptCosts.countAll()).toBe(1)
    expect((await service.task(task.id)).own.messages).toBe(10)
  })

  it('keeps a session whose transcript is not linked to any issue out of every task', async () => {
    const task = await issue()
    const orphan = await session({ issueId: null })
    const path = await transcript(orphan.resumeValue as string)
    await ingest([source(path)])
    expect((await service.task(task.id)).state).toBe('no-sessions')
    expect(await service.tasks()).toEqual([])
  })
})

// ── rollup ──────────────────────────────────────────────────────────────────

describe('rollup', () => {
  /** Give `task` one costed session worth `messages` replies. */
  const cost = async (taskId: IssueId, messages: number): Promise<void> => {
    const ses = await session({ issueId: taskId })
    const path = await transcript(ses.resumeValue as string)
    await ingest([
      source(path, {
        models: [
          {
            model: 'claude-opus-5',
            inputTokens: messages * 100,
            outputTokens: messages * 10,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            cacheCreation1hTokens: 0,
            messages,
          },
        ],
      }),
    ])
  }

  // POD-1402's shape: the epic lead outspent all 32 children put together.
  it('returns own and rollup separately when the parent spent most of it', async () => {
    const epic = await issue()
    await cost(epic.id, 100)
    for (let i = 0; i < 3; i += 1) await cost((await issue({ parentId: epic.id })).id, 10)

    const result = await service.task(epic.id)
    expect(result.own.messages).toBe(100)
    expect(result.rollup.messages).toBe(130)
    expect(result.descendantCount).toBe(3)
  })

  // POD-1484's shape: no sessions of its own. Showing own cost renders it free.
  it('rolls up a parent that has no sessions of its own', async () => {
    const epic = await issue()
    const child = await issue({ parentId: epic.id })
    await cost(child.id, 40)

    const result = await service.task(epic.id)
    expect(result.own).toMatchObject({ messages: 0, sessionCount: 0, models: [] })
    expect(result.rollup.messages).toBe(40)
    expect(result.state).toBe('costed')
  })

  // POD-1574's shape: no children, so own === rollup and no split is drawn.
  it('leaves own equal to rollup for a task with no children', async () => {
    const solo = await issue()
    await cost(solo.id, 25)
    const result = await service.task(solo.id)
    expect(result.own.messages).toBe(25)
    expect(result.rollup.messages).toBe(25)
    expect(result.descendantCount).toBe(0)
  })

  it('reaches grandchildren, and counts every descendant whether it cost anything or not', async () => {
    const epic = await issue()
    const mid = await issue({ parentId: epic.id })
    const leaf = await issue({ parentId: mid.id })
    await issue({ parentId: mid.id }) // a descendant with no sessions at all
    await cost(leaf.id, 7)

    const result = await service.task(epic.id)
    expect(result.rollup.messages).toBe(7)
    expect(result.descendantCount).toBe(3)
  })

  it('includes archived and closed descendants but stops at a deleted intermediate task', async () => {
    const root = await issue()
    const closed = await issue({ parentId: root.id, stage: 'done', archived: true })
    const leaf = await issue({ parentId: closed.id, draft: true })
    const deleted = await issue({ parentId: root.id, deletedAt: '2026-08-23T00:00:00.000Z' })
    const belowDeleted = await issue({ parentId: deleted.id })
    await cost(closed.id, 10)
    await cost(leaf.id, 20)
    await cost(deleted.id, 50)
    await cost(belowDeleted.id, 100)

    expect(await service.task(root.id)).toMatchObject({
      descendantCount: 2,
      rollup: { messages: 30, sessionCount: 2 },
    })
    // The requested root remains in scope even when it is itself a tombstone.
    expect(await service.task(deleted.id)).toMatchObject({
      descendantCount: 1,
      own: { messages: 50 },
      rollup: { messages: 150, sessionCount: 2 },
    })
  })

  it('counts each issue once when parent links cycle back to the requested root', async () => {
    const root = await issue()
    const child = await issue({ parentId: root.id })
    const leaf = await issue({ parentId: child.id })
    await store.issues.upsertIssue(fixtureWriteScope(), { ...root, parentId: leaf.id })
    await cost(root.id, 7)
    await cost(child.id, 11)
    await cost(leaf.id, 13)

    expect(await service.task(root.id)).toMatchObject({
      descendantCount: 2,
      own: { messages: 7 },
      rollup: { messages: 31, sessionCount: 3 },
    })
  })
})

// ── the cold states and the marks ───────────────────────────────────────────

describe('states', () => {
  it('reads a task with no sessions as no-sessions, never a zero figure', async () => {
    const task = await issue()
    const result = await service.task(task.id)
    expect(result.state).toBe('no-sessions')
    expect(result.rollup).toMatchObject({ models: [], messages: 0, sessionCount: 0 })
  })

  it('reads a session with no transcript row at all as not-recorded', async () => {
    const task = await issue()
    await session({ issueId: task.id }) // no registry row: nothing to read
    expect((await service.task(task.id)).state).toBe('not-recorded')
    expect(daemon.toMachine).not.toHaveBeenCalled()
  })

  it('does not ask a daemon about an empty registered path', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    await store.conversations.registry.ensure({
      machineId,
      nativeId: ses.resumeValue as string,
      providerId: 'claude-code',
      path: '',
    })
    expect((await service.task(task.id)).state).toBe('not-recorded')
    expect(daemon.toMachine).not.toHaveBeenCalled()
  })

  // A registry row naming a path is not evidence the file exists. 165 of the 488
  // transcripts behind sampled tasks on this machine are already pruned, and
  // every one of them read as pending — a slot that will never fill, drawn as
  // one that is about to.
  it.each([
    'host',
    'other',
  ])('reads a pruned transcript on the %s machine as missing', async (location) => {
    const task = await issue()
    const id = location === 'host' ? machineId : asMachineId('other-machine')
    const ses = await session({ issueId: task.id, machineId: id })
    const path = await transcript(ses.resumeValue as string, { onDisk: false, machineId: id })
    expect((await service.task(task.id)).state).toBe('not-recorded')
    expect(daemon.toMachine).toHaveBeenCalledExactlyOnceWith(id, {
      type: 'machineQuery',
      id: expect.any(String),
      kind: 'transcript.paths',
      timeoutMs: 1_000,
      request: { paths: [path] },
    })
  })

  it.each([
    'offline',
    'old',
    'timeout',
  ])('credits a transcript as recorded when its daemon is %s', async (mode) => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    await transcript(ses.resumeValue as string, { onDisk: false })
    if (mode === 'offline') daemon.state.online = false
    if (mode === 'old') daemon.state.capable = false
    if (mode === 'timeout') daemon.state.reply = false
    expect((await service.task(task.id)).state).toBe('pending')
    expect(
      daemon.toMachine.mock.calls.filter(([, message]) => message.type === 'machineQuery'),
    ).toHaveLength(mode === 'timeout' ? 1 : 0)
    if (mode === 'timeout') {
      expect(daemon.toMachine).toHaveBeenLastCalledWith(machineId, {
        type: 'machineQueryCancel',
        id: expect.any(String),
      })
    }
  })

  it.each(MACHINE_QUERY_REASONS)('credits paths on any query refusal: %s', async (reason) => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    await transcript(ses.resumeValue as string, { onDisk: false })
    vi.spyOn(daemon.queries, 'ask').mockRejectedValue(new MachineQueryRefused(reason))
    expect((await service.task(task.id)).state).toBe('pending')
    expect((await service.taskComparison(task.id)).task.state).toBe('pending')
  })

  it('batches distinct paths once per machine and scopes same-path observations by machine', async () => {
    const task = await issue()
    const hostTask = await issue({ parentId: task.id })
    const remoteTask = await issue({ parentId: task.id })
    const remote = asMachineId('other-machine')
    const nativeId = 'same-conversation'
    const path = await transcript(nativeId, { onDisk: false })
    await transcript(nativeId, { onDisk: false, machineId: remote })
    daemon.missing.set(remote, new Set())
    await session({ issueId: hostTask.id, resumeValue: nativeId })
    await session({ issueId: hostTask.id, resumeValue: nativeId })
    await session({ issueId: remoteTask.id, resumeValue: nativeId, machineId: remote })
    const another = await session({ issueId: hostTask.id })
    const anotherPath = await transcript(another.resumeValue as string, { onDisk: false })
    const result = await service.task(task.id)
    expect(result.state).toBe('pending')
    expect((await service.task(hostTask.id)).state).toBe('not-recorded')
    expect((await service.task(remoteTask.id)).state).toBe('pending')
    expect(daemon.toMachine).toHaveBeenCalledTimes(2)
    expect(daemon.toMachine).toHaveBeenCalledWith(machineId, {
      type: 'machineQuery',
      id: expect.any(String),
      kind: 'transcript.paths',
      timeoutMs: 1_000,
      request: { paths: expect.arrayContaining([path, anotherPath]) },
    })
    const hostCall = daemon.toMachine.mock.calls.find(([id]) => id === machineId)?.[1]
    expect(
      hostCall?.type === 'machineQuery' ? (hostCall.request as { paths: string[] }).paths : [],
    ).toHaveLength(2)
    expect(daemon.toMachine).toHaveBeenCalledWith(remote, {
      type: 'machineQuery',
      id: expect.any(String),
      kind: 'transcript.paths',
      timeoutMs: 1_000,
      request: { paths: [path] },
    })
  })

  it('shares concurrent reads and expires transcript presence after 15 seconds', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    const task = await issue()
    const ses = await session({ issueId: task.id })
    const path = await transcript(ses.resumeValue as string)
    expect(
      (await Promise.all([service.task(task.id), service.task(task.id)])).map(
        (result) => result.state,
      ),
    ).toEqual(['pending', 'pending'])
    expect(daemon.toMachine).toHaveBeenCalledTimes(1)
    rmSync(path)
    expect((await service.task(task.id)).state).toBe('pending')
    expect(daemon.toMachine).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(Date.now() + 15_001)
    expect((await service.task(task.id)).state).toBe('not-recorded')
    expect(daemon.toMachine).toHaveBeenCalledTimes(2)
  })

  it.each([
    'offline',
    'old',
  ])('expires a cached missing path before crediting an %s refusal', async (mode) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    const task = await issue()
    const ses = await session({ issueId: task.id })
    await transcript(ses.resumeValue as string, { onDisk: false })
    expect((await service.task(task.id)).state).toBe('not-recorded')
    if (mode === 'offline') daemon.state.online = false
    else daemon.state.capable = false
    expect((await service.task(task.id)).state).toBe('not-recorded')
    clock.mockReturnValue(Date.now() + 15_001)
    expect((await service.task(task.id)).state).toBe('pending')
    expect(daemon.toMachine).toHaveBeenCalledTimes(1)
  })

  it('reads an unread transcript that IS on disk as pending', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    await transcript(ses.resumeValue as string) // indexed, on disk, never ingested
    expect((await service.task(task.id)).state).toBe('pending')
  })

  it('marks a running task provisional', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id, status: 'live' })
    await ingest([source(await transcript(ses.resumeValue as string))])
    expect((await service.task(task.id)).provisional).toBe(true)
  })

  it('marks a Codex task a floor and an all-Claude task not', async () => {
    const claudeTask = await issue()
    const claudeSes = await session({ issueId: claudeTask.id })
    await ingest([source(await transcript(claudeSes.resumeValue as string))])
    expect(await service.task(claudeTask.id)).toMatchObject({
      floor: 'none',
      harnesses: ['claude-code'],
    })

    const codexTask = await issue()
    const codexSes = await session({ issueId: codexTask.id, agentKind: 'codex' })
    await ingest([source(await transcript(codexSes.resumeValue as string), { harness: 'codex' })])
    expect(await service.task(codexTask.id)).toMatchObject({
      floor: 'partial',
      harnesses: ['codex'],
    })
  })

  // The read path's half of the same correction: an unharvested session in scope
  // must raise the floor even when every harness is Claude.
  it('marks an all-Claude task whose second session was never harvested', async () => {
    const task = await issue()
    const harvested = await session({ issueId: task.id })
    await ingest([source(await transcript(harvested.resumeValue as string))])
    // A second session exists, its transcript is on disk, nothing read it.
    const unread = await session({ issueId: task.id })
    await transcript(unread.resumeValue as string)

    const cost = await service.task(task.id)
    expect(cost.harnesses).toEqual(['claude-code'])
    expect(cost.uncostedSessionCount).toBe(1)
    expect(cost.floor).toBe('partial')
  })

  it('leaves a fully harvested all-Claude task unmarked', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    await ingest([source(await transcript(ses.resumeValue as string))])
    const cost = await service.task(task.id)
    expect(cost.uncostedSessionCount).toBe(0)
    expect(cost.floor).toBe('none')
  })

  it('counts an unharvested DESCENDANT session against the rollup floor', async () => {
    const epic = await issue()
    const epicSes = await session({ issueId: epic.id })
    await ingest([source(await transcript(epicSes.resumeValue as string))])
    const child = await issue({ parentId: epic.id })
    const childSes = await session({ issueId: child.id })
    await transcript(childSes.resumeValue as string) // never ingested

    const cost = await service.task(epic.id)
    expect(cost.uncostedSessionCount).toBe(1)
    expect(cost.floor).toBe('partial')
  })

  it('marks a mixed task a floor and names both harnesses', async () => {
    const task = await issue()
    const a = await session({ issueId: task.id })
    const b = await session({ issueId: task.id, agentKind: 'codex' })
    await ingest([
      source(await transcript(a.resumeValue as string)),
      source(await transcript(b.resumeValue as string), { harness: 'codex' }),
    ])
    expect(await service.task(task.id)).toMatchObject({
      floor: 'partial',
      harnesses: ['claude-code', 'codex'],
    })
  })
})

// ── when the figure was read ────────────────────────────────────────────────

describe('the read-time stamp', () => {
  it('stamps a costed task with the newest harvest behind it', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    const before = new Date().toISOString()
    await ingest([source(await transcript(ses.resumeValue as string))])

    const cost = await service.task(task.id)
    expect(cost.sampledAt).toBeDefined()
    expect(cost.sampledAt! >= before).toBe(true)
    expect((await service.tasks())[0]?.sampledAt).toBe(cost.sampledAt)
  })

  it('takes the newest of the rows under a rollup, not the task own row', async () => {
    const epic = await issue()
    const epicSes = await session({ issueId: epic.id })
    await ingest([source(await transcript(epicSes.resumeValue as string))])
    const ownStamp = (await service.task(epic.id)).sampledAt as string

    const child = await issue({ parentId: epic.id })
    const childSes = await session({ issueId: child.id })
    // A later harvest, explicitly after the first.
    await store.transcriptCosts.record(
      [
        {
          machineId,
          nativeId: childSes.resumeValue as string,
          path: await transcript(childSes.resumeValue as string),
          harness: 'claude-code',
          sessionId: childSes.id,
          issueId: child.id,
          scannedBytes: 1,
          firstTsMs: 1,
          lastTsMs: 2,
          models: [],
          windowModels: [],
          windowSinceMs: SINCE,
        },
      ],
      '2099-01-01T00:00:00.000Z',
    )
    expect((await service.task(epic.id)).sampledAt).toBe('2099-01-01T00:00:00.000Z')
    expect((await service.task(epic.id)).sampledAt).not.toBe(ownStamp)
  })

  // Stamping `now` on a task nothing has been read for would claim we checked
  // something we never looked at — the same class of lie as a confident zero.
  it('leaves a task with nothing behind it unstamped, rather than stamping now', async () => {
    const task = await issue()
    await session({ issueId: task.id })
    const cost = await service.task(task.id)
    expect(cost.state).toBe('not-recorded')
    expect(cost.sampledAt).toBeUndefined()
  })
})

// ── deterministic attribution ───────────────────────────────────────────────

describe('a resume value two sessions share', () => {
  // Five such pairs on this machine, and in the live case one row carries an
  // issue and the other does not — so row order decided whether the transcript
  // was attributed at all.
  it('attributes to the session that names an issue, whatever order rows arrive in', async () => {
    const task = await issue()
    const shared = 'native-shared-1'
    // The unattached row is written FIRST, so a first-row-wins rule picks it.
    await session({ issueId: null, resumeValue: shared, createdAt: '2026-08-01T00:00:00.000Z' })
    const attached = await session({
      issueId: task.id,
      resumeValue: shared,
      createdAt: '2026-08-02T00:00:00.000Z',
    })
    await ingest([source(await transcript(shared))])

    const cost = await service.task(task.id)
    expect(cost.state).toBe('costed')
    expect(cost.own.messages).toBe(10)
    expect(cost.sessions[0]?.sessionId).toBe(attached.id)
  })

  it('prefers the newest row when both name an issue, and counts the cost once', async () => {
    const task = await issue()
    const shared = 'native-shared-2'
    await session({ issueId: task.id, resumeValue: shared, createdAt: '2026-08-01T00:00:00.000Z' })
    const newer = await session({
      issueId: task.id,
      resumeValue: shared,
      createdAt: '2026-08-05T00:00:00.000Z',
    })
    await ingest([source(await transcript(shared))])

    const cost = await service.task(task.id)
    expect(cost.own.messages).toBe(10)
    expect(cost.own.sessionCount).toBe(1)
    expect(cost.sessions[0]?.sessionId).toBe(newer.id)
  })
})

// ── the sheet's table ───────────────────────────────────────────────────────

describe('tasks()', () => {
  it('rolls up through uncosted closed ancestors and stops at deleted tasks', async () => {
    const root = await issue()
    const mid = await issue({ parentId: root.id, stage: 'done', archived: true })
    const leaf = await issue({ parentId: mid.id, draft: true })
    const deleted = await issue({ parentId: root.id, deletedAt: '2026-08-23T00:00:00.000Z' })
    const belowDeleted = await issue({ parentId: deleted.id })
    for (const target of [root, leaf, deleted, belowDeleted]) {
      const ses = await session({ issueId: target.id })
      await ingest([source(await transcript(ses.resumeValue as string, { onDisk: false }))])
    }

    const rows = await service.tasks()
    expect(rows).toHaveLength(3)
    expect(rows.find((r) => r.issueId === root.id)).toMatchObject({
      messages: 10,
      rollupMessages: 20,
    })
    expect(rows.find((r) => r.issueId === belowDeleted.id)).toMatchObject({
      messages: 10,
      rollupMessages: 10,
    })
    for (const row of rows) {
      expect((await service.task(row.issueId)).rollup.messages).toBe(row.rollupMessages)
    }
  })

  it('counts shared ancestors and cyclic tasks once per costed task', async () => {
    const root = await issue()
    const child = await issue({ parentId: root.id })
    const leaf = await issue({ parentId: child.id })
    await store.issues.upsertIssue(fixtureWriteScope(), { ...root, parentId: leaf.id })
    for (const target of [root, child, leaf]) {
      const ses = await session({ issueId: target.id })
      await ingest([source(await transcript(ses.resumeValue as string, { onDisk: false }))])
    }

    const rows = await service.tasks()
    expect(rows).toHaveLength(3)
    expect(rows.every((row) => row.messages === 10 && row.rollupMessages === 30)).toBe(true)
  })

  it('reads only costed tasks and ancestors beside 12,000 unrelated issue bodies', async () => {
    const root = await issue()
    const mid = await issue({ parentId: root.id })
    const leaf = await issue({ parentId: mid.id })
    for (const target of [root, leaf]) {
      const ses = await session({ issueId: target.id })
      await ingest([source(await transcript(ses.resumeValue as string, { onDisk: false }))])
    }
    const reads: { issues: number; elapsedMs: number }[] = []
    await expectConstantStatements(
      {
        name: 'cost sheet beside unrelated issues',
        sizes: [5, 12_000],
        setup: async (size) => {
          await seedUnrelatedIssues(size)
          return store
        },
        target: (fixture) => fixture,
        run: async () => {
          const read = { issues: 0, elapsedMs: 0 }
          const detach = probeStatements(store as unknown as StatementProbeHolder, (o) => {
            if (/\bissues\b/.test(o.sql)) read.issues += o.rows
          })
          const started = performance.now()
          try {
            return await settledCommand(() => service.tasks())
          } finally {
            read.elapsedMs = performance.now() - started
            detach()
            reads.push(read)
          }
        },
        check: (rows) => {
          expect(rows).toHaveLength(2)
          expect(rows).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ issueId: root.id, messages: 10, rollupMessages: 20 }),
              expect.objectContaining({ issueId: leaf.id, messages: 10, rollupMessages: 10 }),
            ]),
          )
        },
      },
      7,
    )
    console.info('cost-sheet scoped reads', reads)
    // Two costed issue rows plus their three-edge ancestor closure, at both sizes.
    expect(reads.map((read) => read.issues)).toEqual([5, 5])
  })

  // The rate is one property of a task and must read the same in the sheet as
  // in the panel, so the row carries the rollup the panel divides.
  it('carries each task rollup so the sheet can print the panel rate', async () => {
    const epic = await issue()
    const child = await issue({ parentId: epic.id })
    for (const target of [epic, child]) {
      const ses = await session({ issueId: target.id })
      await ingest([source(await transcript(ses.resumeValue as string))])
    }
    const rows = await service.tasks()
    const epicRow = rows.find((r) => r.issueId === epic.id)
    const childRow = rows.find((r) => r.issueId === child.id)
    expect(epicRow?.messages).toBe(10)
    expect(epicRow?.rollupMessages).toBe(20)
    // A leaf's rollup is its own, and it is NOT credited with its parent's.
    expect(childRow?.rollupMessages).toBe(10)
    // The panel and the sheet agree on the same task.
    expect((await service.task(epic.id)).rollup.messages).toBe(epicRow?.rollupMessages)
  })

  // Attributing an ALL-TIME per-task figure against the host's 7-DAY total is
  // how a sheet ends up claiming 123% attributed — measured, on this machine.
  it('reports the window and all-time folds separately', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    await ingest([
      source(await transcript(ses.resumeValue as string), {
        windowModels: [
          {
            model: 'claude-opus-5',
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            cacheCreation1hTokens: 0,
            messages: 2,
          },
        ],
      }),
    ])
    const [row] = await service.tasks()
    expect(row?.messages).toBe(10)
    expect(row?.windowMessages).toBe(2)
  })

  it('reads a row from an older harvest as nothing in the current window', async () => {
    const stale = await issue()
    const staleSes = await session({ issueId: stale.id })
    await ingest(
      [source(await transcript(staleSes.resumeValue as string))],
      SINCE - 7 * 24 * 3_600_000,
    )

    const fresh = await issue()
    const freshSes = await session({ issueId: fresh.id })
    await ingest([source(await transcript(freshSes.resumeValue as string))])

    const rows = await service.tasks()
    const staleRow = rows.find((r) => r.issueId === stale.id)
    const freshRow = rows.find((r) => r.issueId === fresh.id)
    // Both still carry their all-time figure; only the fresh one is in-window.
    expect(staleRow?.messages).toBe(10)
    expect(staleRow?.windowMessages).toBe(0)
    expect(freshRow?.windowMessages).toBe(10)
  })

  it('lists own cost per task, so a parent does not double-count its children', async () => {
    const epic = await issue()
    const child = await issue({ parentId: epic.id })
    for (const target of [epic, child]) {
      const ses = await session({ issueId: target.id })
      await ingest([source(await transcript(ses.resumeValue as string))])
    }
    const rows = await service.tasks()
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.messages === 10)).toBe(true)
    expect(rows.map((r) => r.seq).sort()).toEqual([epic.seq, child.seq].sort())
  })
})

// ── the performance contract ────────────────────────────────────────────────

describe('the task-detail path never walks the disk', () => {
  it('reads only the requested subtree beside 12,000 unrelated issue bodies', async () => {
    const root = await issue()
    const mid = await issue({ parentId: root.id })
    const leaf = await issue({ parentId: mid.id })
    for (const target of [root, leaf]) {
      const ses = await session({ issueId: target.id })
      await ingest([source(await transcript(ses.resumeValue as string, { onDisk: false }))])
    }
    const reads: { issues: number; rows: number; elapsedMs: number }[] = []
    await expectConstantStatements(
      {
        name: 'one task cost beside unrelated issues',
        sizes: [5, 12_000],
        setup: async (size) => {
          await seedUnrelatedIssues(size)
          return store
        },
        target: (fixture) => fixture,
        run: async () => {
          const read = { issues: 0, rows: 0, elapsedMs: 0 }
          const detach = probeStatements(store as unknown as StatementProbeHolder, (o) => {
            read.rows += o.rows
            if (/\bissues\b/.test(o.sql)) read.issues += o.rows
          })
          const started = performance.now()
          try {
            return await service.task(root.id)
          } finally {
            read.elapsedMs = performance.now() - started
            detach()
            reads.push(read)
          }
        },
        check: (result) => {
          expect(result).toMatchObject({
            descendantCount: 2,
            own: { messages: 10, sessionCount: 1 },
            rollup: { messages: 20, sessionCount: 2 },
          })
        },
      },
      3,
    )
    console.info('task-cost scoped reads', reads)
    expect(reads.map((read) => read.issues)).toEqual([3, 3])
    expect(reads.map((read) => read.rows)).toEqual([7, 7])
  })

  /**
   * Measured before this work: a live scan is 856ms for ONE task and 69.9s for
   * all of them. The read below cannot do either, and this is how you can tell:
   * every stored path points at a file that DOES NOT EXIST, and the figure comes
   * back in full anyway. A read that consulted a transcript would return the
   * cold state instead — or throw.
   */
  it('answers in full from stored rows when the transcript is gone', async () => {
    const task = await issue()
    const ses = await session({ issueId: task.id })
    const path = await transcript(ses.resumeValue as string, { onDisk: false })
    await ingest([source(path)])

    expect(existsOnDisk(path)).toBe(false)
    const result = await service.task(task.id)
    // The file it was read from no longer exists and the money is still here:
    // the figure comes from the stored fold, not from a walk of the disk.
    expect(result.state).toBe('costed')
    expect(tokensOf(result.own.models)).toBe(1_500)
  })

  it('stays flat as the corpus grows — 400 transcripts across 200 tasks', async () => {
    const epic = await issue()
    for (let i = 0; i < 200; i += 1) {
      const child = await issue({ parentId: epic.id })
      for (let t = 0; t < 2; t += 1) {
        const ses = await session({ issueId: child.id })
        await ingest([source(await transcript(ses.resumeValue as string))])
      }
    }
    const started = performance.now()
    const result = await service.task(epic.id)
    const elapsedMs = performance.now() - started

    expect(result.rollup.sessionCount).toBe(400)
    expect(result.descendantCount).toBe(200)
    // Two orders of magnitude under the 856ms ONE task used to cost.
    expect(elapsedMs).toBeLessThan(250)
  })
})

/** A disposable ~49 MB corpus, without thousands of fixture upserts. */
async function seedUnrelatedIssues(size: number): Promise<void> {
  const unrelated = await issue()
  await storeSql(store).run(sql`
    WITH RECURSIVE n(i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${size}
    )
    INSERT INTO issues (workspace_id, id, owner_user_id, created_by_actor,
      repo_path, seq, title, description, stage, default_agent, created_at,
      updated_at, parent_id)
    SELECT workspace_id, ${`${unrelated.id}-`} || CAST(n.i AS TEXT), owner_user_id,
      created_by_actor, repo_path, n.i, 'Unrelated task', ${'x'.repeat(4_096)},
      stage, default_agent, created_at, updated_at, id
    FROM issues CROSS JOIN n
    WHERE workspace_id = ${store.workspaceId} AND id = ${unrelated.id}
  `)
}

function existsOnDisk(path: string): boolean {
  try {
    // biome-ignore lint/correctness/noNodejsModules: a test asserting the read
    // path does not touch disk has to be the one thing that does.
    return require('node:fs').existsSync(path) as boolean
  } catch {
    return false
  }
}

describe('addressed task comparison', () => {
  it('matches the old task and corpus answers without reading full corpus rows', async () => {
    const root = await issue()
    const child = await issue({ parentId: root.id, stage: 'done', archived: true })
    const deleted = await issue({ deletedAt: '2026-08-23T00:00:00.000Z' })
    const small = await issue()
    for (const [task, messages] of [
      [child, 25],
      [deleted, 400],
      [small, 20],
    ] as const) {
      const ses = await session({ issueId: task.id })
      const path = await transcript(ses.resumeValue as string)
      const usage = source(path)
      usage.models[0]!.messages = messages
      // The window does not define the comparison: all-time models do.
      await ingest([{ ...usage, windowModels: [] }])
    }
    const oldTask = await service.task(root.id)
    const oldRows = await service.tasks()
    expect(costCohort(oldRows).taskCount).toBe(1)
    const corpus = vi.spyOn(store.transcriptCosts, 'allAttributed')
    const cohort = vi.spyOn(store.transcriptCosts, 'ownCohortTotals')
    const sessions = vi.spyOn(store.sessions, 'findSessionsByIssueIds')
    const answer = await service.taskComparison(root.id)
    expect(answer.task).toEqual(oldTask)
    expect(answer.cohort).toEqual(costCohort(oldRows))
    expect(taskCostView(answer.task, answer.cohort)).toEqual(
      taskCostView(oldTask, costCohort(oldRows)),
    )
    expect(corpus).not.toHaveBeenCalled()
    expect(cohort).toHaveBeenCalledTimes(1)
    expect(sessions).toHaveBeenCalledTimes(1)
    expect(sessions).toHaveBeenCalledWith(expect.arrayContaining([root.id, child.id]))
    expect(sessions.mock.calls[0]![0]).toHaveLength(2)
    expect(Object.keys(answer)).toEqual(['task', 'cohort'])
    expect(await service.taskComparison(child.id, false)).toMatchObject({
      task: { sessions: [] },
      cohort: answer.cohort,
    })
  })

  it('returns an empty comparison for an empty corpus', async () => {
    const root = await issue()
    expect(await service.taskComparison(root.id)).toMatchObject({
      task: { state: 'no-sessions', own: { messages: 0 } },
      cohort: { medianUsdPerReply: null, taskCount: 0 },
    })
  })
})
