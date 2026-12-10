import { mockGitReadQueries } from '../../test-support/git-queries'
import { clientSessionViews } from '../../test-support/session-views'
/**
 * session/issue stop: park process, free worktree keep branch,
 * resume recreates worktree; unsaved guard + force.
 */

import { asIssueId, asMachineId, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import type { ControlMessage, RuntimeEvent, SessionRunCommandBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { systemPrincipal, userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { RUNTIME_EVENT_LOG_KIND } from '../../store/events'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { endCommandAsMachine, openFreeCommands } from '../../test-support/machine-command-end'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { openParkCommands } from '../../test-support/park-commands'
import {
  completeRun,
  endFirstStart,
  nextRunCommand,
  runCommandsSent,
  runStarted,
  started as startedRun,
} from '../../test-support/session-run'
import { countStatements } from '../../test-support/statement-count'
import { freeWorktreeIfUnused } from '../issues/worktree-free-command'
import { getMachineCommand } from '../machine-commands'
import { SessionDaemonProjection } from './daemon-projection'
import { waitFor } from './oracle-support'

const registries: SessionRegistry[] = []

afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

type RepoOpStub = (
  op: string,
  cwd: string,
  args?: Record<string, string>,
  machineId?: string,
) => Promise<{ ok: boolean; output: string }>

/**
 * `git worktree list --porcelain -z`, as the free path's removal authority reads
 * it (`the daemon’s worktree registry check` → `parseGitWorktreeList`). The fixture has to
 * answer this op: a worktree the registry does not list is refused as "not
 * registered as a linked git worktree", which is the whole point of the check.
 */
const gitWorktreeList = (entries: Array<{ path: string; branch?: string }>): string =>
  entries
    .map((entry) =>
      [
        `worktree ${entry.path}`,
        'HEAD deadbeef',
        entry.branch ? `branch refs/heads/${entry.branch}` : null,
        '',
      ]
        .filter((field) => field !== null)
        .join('\0'),
    )
    .join('\0')

async function makeRegistry(
  statusOutput = '## issue/x\n',
  now?: () => number,
  opts: { runSessionRuns?: false } = {},
): Promise<{
  reg: SessionRegistry
  daemon: ControlMessage[]
  repoOps: { op: string; cwd: string; args?: Record<string, string> }[]
  setRepoOp: (fn: RepoOpStub) => void
}> {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'test-host',
    hostname: 'test-host',
    tokenHash: 'test',
    ownerUserId: await firstAdminMemberId(store),
    assignment: { server: true, agentExecution: true },
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default', now })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  await attachHostDaemon(reg, (m) => daemon.push(m), opts)
  // Every issue in this file lives at `/r`, and an issue's machine must actually
  // host the repo. The fixture states that once rather than each test carrying
  // its own registration.
  await reg.sessionStore.repos.addRepo(
    '/r',
    reg.sessionStore.hostMachine!.id,
    'git@github.com:example/r.git',
  )
  const repoOps: { op: string; cwd: string; args?: Record<string, string> }[] = []
  // Both sessions.rpc.repoOp and issues.deps.repoOp close over the same DaemonRpc
  // instance — stubbing rpc.repoOp covers free/ensure/status for stop.
  const rpc = (
    reg.modules.sessions as unknown as {
      rpc: {
        repoOp: RepoOpStub
        runtimeLifecycle: (
          input: { sessionId: string; verb: 'stop' | 'hibernate' | 'kill' },
          machineId: string,
        ) => Promise<{
          sessionId: string
          result: { ok: true; retirement?: 'confirmed' } | { reason: string }
        }>
      }
    }
  ).rpc
  // The path `status` was last asked about IS the worktree the free path is
  // inspecting — `freeWorktreeKeepBranch` calls `status(worktreePath)` and then
  // `worktreeList(repoPath)` — so the git registry answer is built from it
  // instead of every test restating its own path.
  let inspected: { path: string; branch?: string } | null = null
  const noteInspected = (op: string, cwd: string, output: string): void => {
    if (op !== 'status') return
    const branch = output.match(/^## ([^\s.]+)/)?.[1]
    inspected = { path: cwd, ...(branch ? { branch } : {}) }
  }
  const registryListing = (): { ok: boolean; output: string } => ({
    ok: true,
    output: gitWorktreeList([{ path: '/r', branch: 'main' }, ...(inspected ? [inspected] : [])]),
  })
  const base: RepoOpStub = async (op) => {
    if (op === 'status') return { ok: true, output: statusOutput }
    if (op === 'worktreeAddExisting') return { ok: true, output: 'Preparing worktree' }
    return { ok: true, output: '' }
  }
  let stub: RepoOpStub = base
  // WHO ANSWERS `worktreeList`. It is the fixture, not the individual test: the
  // git worktree registry is infrastructure every free goes through (POD-1344's
  // removal authority), and no test in this file is pinning it. A per-test stub
  // that returns the catch-all empty output would otherwise read as "this path
  // is not a registered linked worktree" and refuse the free before the
  // behaviour under test runs.
  const impl: RepoOpStub = async (op, cwd, args, machineId) => {
    repoOps.push({ op, cwd, ...(args ? { args } : {}) })
    const answer = await stub(op, cwd, args, machineId)
    noteInspected(op, cwd, answer.output)
    if (op === 'worktreeList' && answer.output === '') return registryListing()
    return answer
  }
  mockGitReadQueries(reg, impl)
  rpc.repoOp = (op, cwd, args, machineId) => impl(op, cwd, args, machineId)
  // The fixture reports measured completion and records the lifecycle request.
  rpc.runtimeLifecycle = async (input) => {
    daemon.push({
      type: 'runtimeLifecycleRequest',
      requestId: 'fixture',
      ...input,
    } as ControlMessage)
    return { sessionId: input.sessionId, result: { ok: true, retirement: 'confirmed' } }
  }
  return {
    reg,
    daemon,
    repoOps,
    setRepoOp: (fn) => {
      stub = fn
    },
  }
}

/** The git requests a server-driven free makes; the close makes none of them (POD-7674). */
const GIT_FREE_OPS: ReadonlySet<string> = new Set([
  'status',
  'worktreeList',
  'revListUnreachableCount',
  'worktreeRemove',
])

/** The session's park commands that have not ended (POD-7756): how a stop ends the process. */
const parksOf = (reg: SessionRegistry, sessionId: string) =>
  openParkCommands(reg.sessionStore, asSessionId(sessionId))

async function bindLive(
  reg: SessionRegistry,
  sessionId: string,
  cwd: string,
  resumable = true,
): Promise<void> {
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId: asSessionId(sessionId),
    cmd: 'claude',
    cwd,
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  if (!resumable) return
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'sessionResumeRef',
    sessionId: asSessionId(sessionId),
    resume: { kind: 'claude-session', value: 'native-1' },
  })
}

/**
 * WHAT A STOP AND A QUEUED SEND WRITE ABOUT PARKING (POD-7757): nothing. The server keeps no
 * terminal proof, so neither cancels one; the observer lease row is the fence's alone.
 */
describe('stop and queueText write nothing about a terminal proof (POD-7757)', () => {
  /** The statements that touch a candidate, or write the observer lease. */
  const aboutParking = (byQuery: ReadonlyMap<string, number>): string[] =>
    [...byQuery.keys()].filter(
      (key) =>
        /terminal_candidates/i.test(key) ||
        /^\s*(insert\s+into|update|delete\s+from)\s+"?session_observation_checkpoints"?/i.test(key),
    )

  it('a stop runs no statement about candidates and does not write the lease', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await bindLive(reg, sessionId, '/r')
    const tally = await countStatements(reg.sessionStore, () =>
      reg.modules.issueSessionLifecycle.stopSession({ sessionId }),
    )
    expect(tally.result.ok).toBe(true)
    expect(tally.statements).toBeGreaterThan(0)
    expect(aboutParking(tally.byQuery)).toEqual([])
  })

  it('a queued send runs no statement about candidates and does not write the lease', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await bindLive(reg, sessionId, '/r')
    const tally = await countStatements(reg.sessionStore, () =>
      reg.modules.sessions.queueText({
        writer: reg.modules.sessions.serverWriter,
        sessionId,
        text: 'queued while the agent works',
      }),
    )
    expect(tally.result.ok).toBe(true)
    expect(tally.statements).toBeGreaterThan(0)
    expect(aboutParking(tally.byQuery)).toEqual([])
  })
})

describe('stopSession', () => {
  // POD-7682: the daemon owns the state and reports it whole (`sessionAgentState`); the live and
  // bootstrap variants of the old state event are one report now.
  it.each([
    'hibernated',
    'exited',
  ] as const)('POD-4992: drops a terminal state reported hours after stop of a %s child, cheaply', async (status) => {
    let clock = Date.parse('2026-09-30T01:40:00.000Z')
    const { reg, daemon } = await makeRegistry('## issue/x\n', () => clock)
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r', status === 'hibernated')
    const at = '2026-09-30T01:40:00.000Z'
    const report = (state: Record<string, unknown>) =>
      reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId: asSessionId(sessionId),
        state: { since: at, workingMsTotal: 0, nativeSubagentCount: 0, ...state } as never,
      })
    await report({ phase: 'working', turnStartedAt: at })
    expect((await reg.modules.sessions.sessionById(sessionId))?.agentState?.phase).toBe('working')
    clock = Date.parse('2026-09-30T02:30:00.000Z')
    expect((await reg.modules.issueSessionLifecycle.stopSession({ sessionId })).ok).toBe(true)
    const parked = await reg.modules.sessions.sessionById(sessionId)
    expect(parked?.status).toBe(status)
    expect(parked?.stoppedAt).toBeTruthy()
    const phases = await reg.sessionStore.events.listEventsSince(0, { kinds: ['session.phase'] })
    const effects = vi.fn()
    reg.bus.on('session.stateChanged', effects)

    reg.modules.sessions.residency.sweep()
    expect(reg.modules.sessions.sessions.has(sessionId)).toBe(false)
    const materialize = vi.spyOn(reg.modules.sessions.residency, 'acquire')
    const readOffers = vi.spyOn(reg.sessionStore.sessions, 'offersOf')

    // The provider's timestamp is old; receipt and notification creation are fresh.
    clock = Date.parse('2026-09-30T15:14:56.000Z')
    const idle = { phase: 'idle', idle: { kind: 'done' } }
    const saved = () => daemon.filter((msg) => msg.type === 'machineReportsSaved').length
    const savedBefore = saved()
    await report(idle)
    // Repeated late reports stay on the cheap path: no session is restored for them.
    for (let i = 0; i < 20; i++) await report(idle)
    expect(materialize).not.toHaveBeenCalled()
    expect(readOffers).not.toHaveBeenCalled()
    expect(reg.modules.sessions.sessions.has(sessionId)).toBe(false)
    expect(effects).not.toHaveBeenCalled()
    expect(await reg.sessionStore.events.listEventsSince(0, { kinds: ['session.phase'] })).toEqual(
      phases,
    )
    expect(await reg.modules.sessions.sessionById(sessionId)).toMatchObject({
      status,
      stoppedAt: parked?.stoppedAt,
      agentState: parked?.agentState,
    })
    // Saved, so the daemon's report store does not send them again forever.
    expect(saved() - savedBefore).toBe(21)
  })

  it('POD-6713: admits late evidence but never restores a parked session for runtime replays or rejections', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    const item: RuntimeEvent = {
      t: 'item',
      item: {
        kind: 'complete',
        item: {
          id: 'before-stop',
          role: 'assistant',
          text: 'Before stop',
          ts: '2026-09-30T01:40:00.000Z',
        },
      },
      at: '2026-09-30T01:40:00.000Z',
      provenance: 'live',
      cursor: { segmentId: 'parked-replay', components: { seq: 1 } },
      observerGeneration: 1,
      turnEpoch: 0,
    }
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'before-stop',
      event: item,
    })
    expect((await reg.modules.issueSessionLifecycle.stopSession({ sessionId })).ok).toBe(true)
    reg.modules.sessions.residency.sweep()
    expect(reg.modules.sessions.sessions.has(sessionId)).toBe(false)
    const checkpoint = await reg.sessionStore.events.runtimeEventCheckpoint(sessionId)
    const materialize = vi.spyOn(reg.modules.sessions.residency, 'acquire')
    const recordFine = vi.spyOn(reg.modules.sessions.runtimeEventGate, 'record')
    const readFine = vi.spyOn(reg.sessionStore.sessions, 'loadSession')
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeFineEvent',
      sessionId,
      event: { ...item, item: { kind: 'delta', itemId: 'preview', textDelta: 'late fragment' } },
    })
    expect(recordFine).not.toHaveBeenCalled()
    expect(readFine).not.toHaveBeenCalled()
    recordFine.mockRestore()
    readFine.mockRestore()

    for (let i = 0; i < 20; i++) {
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId: `duplicate-${i}`,
        event: item,
      })
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId: `stale-${i}`,
        event: { ...item, observerGeneration: 3 },
      })
    }
    expect(materialize).not.toHaveBeenCalled()
    expect(reg.modules.sessions.sessions.has(sessionId)).toBe(false)
    expect(await reg.sessionStore.events.runtimeEventCheckpoint(sessionId)).toEqual(checkpoint)
    expect(await reg.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(1)
    expect(
      daemon.filter(
        (msg) => msg.type === 'runtimeEventAck' && msg.deliveryId.startsWith('duplicate-'),
      ),
    ).toHaveLength(20)
    expect(daemon).toContainEqual({
      type: 'runtimeEventAck',
      deliveryId: 'duplicate-19',
      outcome: 'committed',
    })
    expect(daemon).toContainEqual({
      type: 'runtimeEventAck',
      deliveryId: 'stale-19',
      outcome: 'rejected',
      rejectionReason: 'observer-generation-jump',
    })

    // Transcript and process evidence that really is new still commits after
    // parking. Its replay then stays on the no-materialization path.
    const lateItem: RuntimeEvent = {
      ...item,
      cursor: { segmentId: 'parked-replay', components: { seq: 2 } },
      item: {
        kind: 'complete',
        item: { id: 'after-stop', role: 'assistant', text: 'Late evidence', ts: item.at },
      },
    }
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'late-item',
      event: lateItem,
    })
    expect(daemon).toContainEqual({
      type: 'runtimeEventAck',
      deliveryId: 'late-item',
      outcome: 'committed',
    })
    expect(await reg.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    expect(materialize).toHaveBeenCalled()
    materialize.mockClear()
    reg.modules.sessions.residency.sweep()
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'late-item-replay',
      event: lateItem,
    })
    expect(materialize).not.toHaveBeenCalled()
    const transcript = await reg.modules.rpc.readTranscript(
      { sessionId, direction: 'before', limit: 10 },
      { kind: 'user', id: await firstAdminMemberId(reg.sessionStore) },
    )
    expect(transcript.items.map((entry) => entry.text)).toContain('Late evidence')
    expect((await reg.modules.sessions.sessionById(sessionId))?.status).toBe('hibernated')

    // A real late exit is retained as evidence. Once committed, replaying it
    // cannot restore a hibernated runtime just to stop its absent output.
    const exit: RuntimeEvent = {
      t: 'process',
      ev: { ev: 'exited', code: 0, signal: null, classification: 'clean' },
      at: item.at,
      provenance: 'live',
      cursor: { segmentId: 'parked-replay', components: { seq: 3 } },
      observerGeneration: 1,
      turnEpoch: 0,
    }
    reg.modules.sessions.residency.sweep()
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'late-exit',
      event: exit,
    })
    expect(daemon).toContainEqual({
      type: 'runtimeEventAck',
      deliveryId: 'late-exit',
      outcome: 'committed',
    })
    expect(await reg.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(3)
    expect((await reg.modules.sessions.sessionById(sessionId))?.status).toBe('hibernated')
    materialize.mockClear()
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'late-exit-replay',
      event: exit,
    })
    expect(materialize).not.toHaveBeenCalled()
    expect(daemon).toContainEqual({
      type: 'runtimeEventAck',
      deliveryId: 'late-exit-replay',
      outcome: 'committed',
    })

    // Simulate a crash after a metadata event committed but before its
    // projection. A duplicate delivery must recover that pending effect even
    // when the affected session has already been evicted.
    reg.modules.sessions.residency.sweep()
    const head = await reg.sessionStore.events.runtimeEventCheckpoint(sessionId)
    if (!head) throw new Error('missing runtime checkpoint')
    const pending: RuntimeEvent = {
      ...item,
      t: 'metadata',
      change: { kind: 'context', source: 'transcript', percent: 61 },
      cursor: { segmentId: 'parked-replay', components: { seq: 4 } },
    }
    // The title is a machine report (POD-8002); context is the metadata left on this stream.
    const projected = vi.spyOn(SessionDaemonProjection.prototype, 'metadata')
    await reg.sessionStore.events.appendEvent({
      kind: RUNTIME_EVENT_LOG_KIND,
      ts: pending.at,
      subject: sessionId,
      payload: pending,
    })
    await reg.sessionStore.events.saveRuntimeEventCheckpoint({ ...head, cursor: pending.cursor })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'recover-projection',
      event: lateItem,
    })
    await reg.modules.sessions.runtimeEventGate.replayBoardProjection()
    expect(projected).toHaveBeenCalledWith(sessionId, pending.change)
    projected.mockRestore()
    expect(daemon).toContainEqual({
      type: 'runtimeEventAck',
      deliveryId: 'recover-projection',
      outcome: 'committed',
    })
    materialize.mockClear()
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'recovered-replay',
      event: lateItem,
    })
    expect(materialize).not.toHaveBeenCalled()
  })

  // POD-7682: the race is now between the daemon's state report and the stop for the session's
  // write turn (a state change event no longer reaches the runtime gate's checkpoint read).
  it('POD-4992: drops a state report when stop takes the session write first', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: { phase: 'working', since: '2026-09-30T01:40:00.000Z', nativeSubagentCount: 0 },
    })
    await reg.modules.sessions.residency.acquire(sessionId, 'test')
    // Hold the stop's park write (the row leaving live) inside its write turn.
    const rows = reg.sessionStore.sessions
    const update = rows.updateColumns.bind(rows)
    let entered!: () => void
    let release!: () => void
    const parking = new Promise<void>((resolve) => {
      entered = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = false
    vi.spyOn(rows, 'updateColumns').mockImplementation(async (scope, id, columns, condition) => {
      if (!held && id === sessionId && columns.status !== undefined && columns.status !== 'live') {
        held = true
        entered()
        await released
      }
      return await update(scope, id, columns, condition)
    })
    const effects = vi.fn()
    reg.bus.on('session.stateChanged', effects)
    const stopping = reg.modules.issueSessionLifecycle.stopSession({ sessionId })
    await parking
    // The session still reads live: the report passes its first check and waits for the turn.
    const pending = reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
      sessionId,
      state: {
        phase: 'idle',
        since: '2026-09-30T01:41:00.000Z',
        nativeSubagentCount: 0,
        idle: { kind: 'done' },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    release()
    expect((await stopping).ok).toBe(true)
    await pending
    expect(effects).not.toHaveBeenCalled()
    expect((await reg.modules.sessions.sessionById(sessionId))?.agentState?.phase).toBe('working')
  })

  it('parks a live session, frees the issue worktree, keeps the branch', async () => {
    const { reg, daemon, repoOps } = await makeRegistry()
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Stop target',
        startNow: false,
      },
    )
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/issue-1-stop-target',
      branch: 'issue/1-stop-target',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/.worktrees/issue-1-stop-target',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r/.worktrees/issue-1-stop-target')
    expect((await clientSessionViews(reg))[0]?.status).toBe('live')
    await reg.modules.sessions.markSessionRead(
      reg.modules.sessions.serverWriter,
      firstAdminMemberId(),
      sessionId,
    )
    expect((await clientSessionViews(reg))[0]?.unread).toBe(false)

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId })
    expect(r.ok).toBe(true)
    expect(r.worktreeFreed).toBe(true)
    const meta = (await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)
    expect(meta?.status).toBe('hibernated')
    expect(meta?.stoppedAt).toBeTruthy()
    // A plain (no --force) operator stop is an orderly park — never 'forced'.
    expect(meta?.stopReason).toBe('parent')
    expect(meta?.readAt).toBeNull()
    expect(meta?.unread).toBe(true)
    expect(meta?.resume).toEqual({ kind: 'claude-session', value: 'native-1' })
    // Row kept (not deleted).
    expect(meta).toBeTruthy()
    // One park command stored for the machine; nothing sent to end the process.
    expect(await parksOf(reg, sessionId)).toHaveLength(1)
    expect(
      daemon.some((m) => m.type === 'runtimeLifecycleRequest' && m.sessionId === sessionId),
    ).toBe(false)
    // A stop is no delete: no `session.remove` (POD-8066).
    expect(
      await reg.sessionStore.machineCommands.openAllOfKindInPartition(
        `session:${sessionId}`,
        'session.remove',
      ),
    ).toEqual([])
    // Worktree removed, branch still on issue.
    expect(repoOps.some((c) => c.op === 'worktreeRemove')).toBe(true)
    const after = await reg.modules.issues.reports.getMeta(issue.id)
    expect(after?.worktreePath).toBeNull()
    expect(after?.branch).toBe('issue/1-stop-target')
  })

  it('POD-7756: a stop with a worktree to free stores its park command only after the free step', async () => {
    const { reg, setRepoOp } = await makeRegistry()
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      { repoPath: '/r', title: 'Free first', startNow: false },
    )
    const wt = '/r/.worktrees/issue-1-free-first'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/1-free-first',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: wt,
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, wt)
    // What was stored when the worktree was removed: the row parked, no park command yet.
    const atRemove: { parks: number; status?: string }[] = []
    setRepoOp(async (op) => {
      if (op === 'status') return { ok: true, output: '## issue/1-free-first\n' }
      if (op === 'worktreeRemove') {
        atRemove.push({
          parks: (await parksOf(reg, sessionId)).length,
          status: (await reg.sessionStore.sessions.getSession(asSessionId(sessionId)))?.status,
        })
      }
      return { ok: true, output: '' }
    })

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId })

    expect(r).toMatchObject({ ok: true, worktreeFreed: true })
    expect(atRemove).toEqual([{ parks: 0, status: 'hibernated' }])
    expect(await parksOf(reg, sessionId)).toHaveLength(1)
  })

  it('POD-7756: a stop is one stored park command, not a stop request and a kill', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    const rpc = (
      reg.modules.sessions as unknown as {
        rpc: { runtimeLifecycle: (input: never, machineId: never) => Promise<never> }
      }
    ).rpc
    const lifecycle = vi.spyOn(rpc, 'runtimeLifecycle')

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId })
    // Ordered, not confirmed: the answer does not wait for the machine.
    expect(r).toMatchObject({ ok: true })
    expect(lifecycle).not.toHaveBeenCalled()
    expect(daemon.some((m) => m.type === 'kill' && m.sessionId === sessionId)).toBe(false)
    expect(await parksOf(reg, sessionId)).toHaveLength(1)
  })

  it('refuses the stop when the durable parking write fails before killing the process', async () => {
    const { reg, daemon } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    // The stop's own row write fails (POD-7757: it writes nothing else about the session).
    const failure = new Error('parking row write failed')
    vi.spyOn(reg.sessionStore.sessions, 'updateColumns').mockImplementation(async () => {
      throw failure
    })

    await expect(reg.modules.issueSessionLifecycle.stopSession({ sessionId })).rejects.toBe(failure)
    // The park command was part of the failed write: none was stored.
    expect(await parksOf(reg, sessionId)).toHaveLength(0)
    expect(
      daemon.some((m) => m.type === 'runtimeLifecycleRequest' && m.sessionId === sessionId),
    ).toBe(false)
    expect((await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)?.status).toBe(
      'live',
    )
  })

  it('refuses stop when the working tree is dirty without --force', async () => {
    const { reg, setRepoOp } = await makeRegistry()
    setRepoOp(async (op) => {
      if (op === 'status') return { ok: true, output: '## issue/2-dirty\n M dirty.ts\n' }
      return { ok: true, output: '' }
    })
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Dirty stop',
        startNow: false,
      },
    )
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/issue-2-dirty',
      branch: 'issue/2-dirty',
    })

    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/.worktrees/issue-2-dirty',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r/.worktrees/issue-2-dirty')

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId })
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/unsaved changes/)
    expect(r.reason).toMatch(/dirty\.ts/)
    // Still live — not parked.
    expect((await clientSessionViews(reg))[0]?.status).toBe('live')
    // Branch and worktree unchanged.
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBe(
      '/r/.worktrees/issue-2-dirty',
    )
  })

  it('--force stops and frees even with dirty tree', async () => {
    const { reg, setRepoOp } = await makeRegistry()
    setRepoOp(async (op, _cwd, args) => {
      if (op === 'status') return { ok: true, output: '## issue/3-force\n M dirty.ts\n' }
      if (op === 'worktreeRemove') {
        expect(args?.force).toBe('1')
        return { ok: true, output: '' }
      }
      return { ok: true, output: '' }
    })
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Force stop',
        startNow: false,
      },
    )
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/issue-3-force',
      branch: 'issue/3-force',
    })

    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r/.worktrees/issue-3-force',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r/.worktrees/issue-3-force')

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId, force: true })
    expect(r.ok).toBe(true)
    expect(r.worktreeFreed).toBe(true)
    expect((await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)?.stopReason).toBe(
      'forced',
    )
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.branch).toBe('issue/3-force')
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBeNull()
  })

  it('self-stop holds the park until finalizeDeferredStopKill (after-reply)', async () => {
    const { reg } = await makeRegistry()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/w')

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId, selfStop: true })
    expect(r.ok).toBe(true)
    expect(r.deferredKill).toBe(true)
    expect((await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)?.stopReason).toBe(
      'self',
    )
    // No timer — the park is not stored until the relay replies.
    expect(await parksOf(reg, sessionId)).toHaveLength(0)
    await reg.modules.sessions.finalizeDeferredStopKill(sessionId)
    expect(await parksOf(reg, sessionId)).toHaveLength(1)
  })

  it('does not free the worktree while a sibling session is still live', async () => {
    const { reg, repoOps } = await makeRegistry()
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Shared wt',
        startNow: false,
      },
    )
    const wt = '/r/.worktrees/issue-4-shared'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/4-shared',
    })
    const a = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: issue.id,
        }),
      )
    ).sessionId
    await runStarted(reg, a)
    const b = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: issue.id,
        }),
      )
    ).sessionId
    await runStarted(reg, b)
    await bindLive(reg, a, wt)
    await bindLive(reg, b, wt)

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId: a })
    expect(r.ok).toBe(true)
    expect(r.worktreeFreed).toBe(false)
    expect(repoOps.some((c) => c.op === 'worktreeRemove')).toBe(false)
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBe(wt)
  })

  it('does not free when a live session of ANOTHER issue shares the cwd', async () => {
    const { reg, repoOps } = await makeRegistry()
    const a = await reg.modules.issues.crud.create(reg.modules.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Owner issue',
      startNow: false,
    })
    const b = await reg.modules.issues.crud.create(reg.modules.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Squatter issue',
      startNow: false,
    })
    const wt = '/r/.worktrees/issue-cross-share'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, a.id, {
      worktreePath: wt,
      branch: 'issue/a-owner',
    })
    // B is a different issue but its session runs inside A's worktree.
    const owner = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: a.id,
        }),
      )
    ).sessionId
    await runStarted(reg, owner)
    const squatter = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: b.id,
        }),
      )
    ).sessionId
    await runStarted(reg, squatter)
    await bindLive(reg, owner, wt)
    await bindLive(reg, squatter, wt)

    const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId: owner })
    expect(r.ok).toBe(true)
    expect(r.worktreeFreed).toBe(false)
    expect(repoOps.some((c) => c.op === 'worktreeRemove')).toBe(false)
    expect((await reg.modules.issues.reports.getMeta(a.id))?.worktreePath).toBe(wt)
  })

  it('freeWorktreeKeepBranch passes issue.machineId on status and remove', async () => {
    const { reg, setRepoOp } = await makeRegistry()
    const seen: { op: string; machineId?: string }[] = []
    setRepoOp(async (op, _cwd, _args, machineId) => {
      seen.push({ op, machineId })
      if (op === 'status') return { ok: true, output: '## issue/x\n' }
      return { ok: true, output: '' }
    })
    // The remote machine has to EXIST and run a daemon, because homing an issue
    // on it is now guarded (POD-2700): an issue's machine is where its worktree
    // lives, so a row that runs no Podium daemon can never be one. Registering it
    // is also what this test always meant — it is about routing git ops to
    // another machine, and a machine id nothing has ever paired is not that.
    await reg.sessionStore.machines.upsertMachine({
      id: 'machine-remote',
      name: 'machine-remote',
      hostname: 'machine-remote',
      tokenHash: 'h',
      ownerUserId: null,
    })
    await reg.sessionStore.machines.addMachineComponent('machine-remote', 'daemon')
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Remote free',
        startNow: false,
      },
    )
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/issue-remote',
      branch: 'issue/remote',
      machineId: asMachineId('machine-remote'),
    })
    const freed = await reg.modules.issues.gitWorkflow.freeWorktreeKeepBranch(
      issue.id,
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'stop'),
    )
    expect(freed.ok).toBe(true)
    expect(seen.find((s) => s.op === 'status')?.machineId).toBe('machine-remote')
    expect(seen.find((s) => s.op === 'worktreeRemove')?.machineId).toBe('machine-remote')
  })

  it('freeWorktreeKeepBranch stamps the caller principal on the audit comment (POD-1344)', async () => {
    const { reg, setRepoOp } = await makeRegistry()
    setRepoOp(async (op) => {
      if (op === 'status') return { ok: true, output: '## issue/x\n' }
      return { ok: true, output: '' }
    })
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Attributed free',
        startNow: false,
      },
    )
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/.worktrees/issue-attr',
      branch: 'issue/attr',
    })
    const alice = asUserId('user:alice')
    const freed = await reg.modules.issues.gitWorkflow.freeWorktreeKeepBranch(
      issue.id,
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, alice, 'member'),
    )
    expect(freed.ok).toBe(true)
    // Actor lives on the store row (public comments() wire omits attribution fields).
    const audit = (await reg.sessionStore.issues.listIssueComments(issue.id)).find(
      (c) => c.author === 'system:stop',
    )
    expect(audit?.actor).toBe(alice)
    expect(audit?.onBehalfOf).toBe(alice)
  })

  it('stopSession threads principal into the free-worktree audit comment (POD-1344)', async () => {
    // Direct freeWorktreeKeepBranch tests can pass a principal without exercising
    // the lifecycle stop path. Mutant that always stamps systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'stop')
    // in lifecycle stayed green against the direct-call test — this one pins the
    // stopSession → freeWorktreeKeepBranch thread.
    const { reg, setRepoOp } = await makeRegistry()
    setRepoOp(async (op) => {
      if (op === 'status') return { ok: true, output: '## issue/x\n' }
      return { ok: true, output: '' }
    })
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Stop attributes',
        startNow: false,
      },
    )
    const wt = '/r/.worktrees/issue-stop-attr'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/stop-attr',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: wt,
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, wt)
    const alice = asUserId('user:alice')
    const r = await reg.modules.issueSessionLifecycle.stopSession({
      sessionId,
      principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, alice, 'member'),
    })
    expect(r.ok).toBe(true)
    expect(r.worktreeFreed).toBe(true)
    const audit = (await reg.sessionStore.issues.listIssueComments(issue.id)).find(
      (c) => c.author === 'system:stop',
    )
    expect(audit?.actor).toBe(alice)
    expect(audit?.onBehalfOf).toBe(alice)
  })

  // A resume's work folder is made by the daemon (POD-7680): the server puts the plan in the
  // `session.run` command at the hand-over, sends no Git, and writes what the daemon reports.
  const runOf = (daemon: ControlMessage[], sessionId: string) =>
    runCommandsSent(daemon, sessionId).at(-1)?.body as SessionRunCommandBody | undefined
  const started = (daemon: ControlMessage[]) =>
    waitFor(() => daemon.some((m) => m.type === 'spawn'), 'the daemon to start the session')

  it('resurrect plans a freed worktree from the preserved branch, and the daemon starts in it', async () => {
    const { reg, daemon, repoOps } = await makeRegistry()
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Resume recreate',
        startNow: false,
      },
    )
    const wt = '/r/.worktrees/issue-5-resume'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/5-resume',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: wt,
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, wt)
    await reg.modules.issueSessionLifecycle.stopSession({ sessionId })
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBeNull()

    daemon.length = 0
    repoOps.length = 0
    const woke = await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })
    expect(woke).toMatchObject({ ok: true, requested: true })
    await started(daemon)
    expect(runOf(daemon, sessionId)?.setup?.workFolder).toMatchObject({
      repoPath: '/r',
      path: wt,
      branch: 'issue/5-resume',
    })
    expect(repoOps).toEqual([])
    expect(daemon.find((m) => m.type === 'spawn')).toMatchObject({
      type: 'spawn',
      sessionId,
      cwd: wt,
      resume: { kind: 'claude-session', value: 'native-1' },
    })
    await bindLive(reg, sessionId, wt)
    await waitFor(
      async () => (await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath === wt,
      'the run to write the folder',
    )
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.branch).toBe('issue/5-resume')
  })

  it('writes the fallback branch the daemon resumed on, with the resume comment', async () => {
    const { reg, daemon } = await makeRegistry(undefined, undefined, { runSessionRuns: false })
    const writer = reg.modules.issues.reports.store.serverWriter
    const issue = await reg.modules.issues.crud.create(writer, {
      repoPath: '/r',
      title: 'Missing branch',
      parentBranch: 'dev',
      startNow: false,
    })
    const originalBranch = 'issue/1-missing-branch'
    const originalPath = '/r/.worktrees/issue-1-missing-branch'
    const fallbackBranch = 'resume/issue/1-missing-branch'
    const fallbackPath = '/r/.worktrees/resume-issue-1-missing-branch'
    await reg.modules.issues.crud.update(writer, issue.id, {
      worktreePath: originalPath,
      branch: originalBranch,
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: originalPath,
      issueId: issue.id,
    })
    // The fixture runs no commands here: the first start is answered by hand.
    await nextRunCommand(daemon, sessionId)
    await bindLive(reg, sessionId, originalPath)
    await endFirstStart(reg, reg.sessionStore.hostMachine!.id, daemon, sessionId)
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })

    daemon.length = 0
    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
      requested: true,
    })
    const command = await nextRunCommand(daemon, sessionId)
    expect((command.body as SessionRunCommandBody).setup?.workFolder?.fallback).toEqual({
      branch: fallbackBranch,
      path: fallbackPath,
      startPoints: ['refs/heads/dev', 'HEAD'],
    })
    const run = await completeRun(reg, reg.sessionStore.hostMachine!.id, daemon, command, {
      workFolder: {
        path: fallbackPath,
        branch: fallbackBranch,
        created: true,
        requestedBranch: originalBranch,
        fallbackReason: `Branch '${originalBranch}' was unavailable`,
      },
    })
    expect(run.start).toMatchObject({
      sessionId,
      cwd: fallbackPath,
      resume: { kind: 'claude-session', value: 'native-1' },
    })
    await waitFor(
      async () => (await reg.modules.issues.reports.get(issue.id))?.branch === fallbackBranch,
      'the run to write the fallback branch',
    )
    expect(await reg.modules.issues.reports.get(issue.id)).toMatchObject({
      branch: fallbackBranch,
      worktreePath: fallbackPath,
      parentBranch: 'dev',
    })
    const note = (await reg.sessionStore.issues.listIssueComments(issue.id)).find(
      (comment) => comment.author === 'system:resume',
    )
    expect(note?.body).toContain(fallbackBranch)
  })

  it('resurrects an issue session that never owned a dedicated worktree', async () => {
    const { reg, daemon } = await makeRegistry()
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Repository root session',
        startNow: false,
      },
    )
    expect(await reg.modules.issues.reports.getMeta(issue.id)).toMatchObject({
      worktreePath: null,
      branch: null,
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, '/r')
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })

    daemon.length = 0
    const woke = await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })
    expect(woke).toMatchObject({ ok: true, requested: true })
    await started(daemon)
    expect(runOf(daemon, sessionId)?.setup?.workFolder).toBeUndefined()
    expect(daemon.find((message) => message.type === 'spawn')).toMatchObject({
      type: 'spawn',
      sessionId,
      cwd: '/r',
      resume: { kind: 'claude-session', value: 'native-1' },
    })
  })
})

describe('stopIssue', () => {
  it('POD-7674: the close parks the closer’s session without asking the machine, then frees the worktree with one command once the park ended', async () => {
    const { reg, repoOps } = await makeRegistry()
    const store = reg.sessionStore
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      { repoPath: '/r', title: 'Close target', startNow: false },
    )
    const wt = '/r/.worktrees/issue-close-target'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/close-target',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: wt,
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, wt)
    repoOps.length = 0

    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      stage: 'done',
    })

    await vi.waitFor(async () => {
      expect((await clientSessionViews(reg)).find((s) => s.sessionId === sessionId)?.status).toBe(
        'hibernated',
      )
      expect(await parksOf(reg, sessionId)).toHaveLength(1)
    })
    // The close asked the machine nothing; the session's park is still open, so no free yet.
    expect(repoOps.filter((call) => GIT_FREE_OPS.has(call.op))).toEqual([])
    expect(await openFreeCommands(store)).toEqual([])

    const [park] = await parksOf(reg, sessionId)
    await endCommandAsMachine(store, park!, { state: 'succeeded', result: { wasRunning: true } })
    await vi.waitFor(async () => expect(await openFreeCommands(store)).toHaveLength(1))
    const [freeId] = await openFreeCommands(store)
    const free = await store.machineCommands.get(freeId!)
    expect(free?.partition).toBe(`worktree:${wt}`)
    expect(JSON.parse(free!.bodyJson!)).toEqual({
      issueId: issue.id,
      repoPath: '/r',
      worktreePath: wt,
      branch: 'issue/close-target',
      sessionIds: [sessionId],
    })

    await endCommandAsMachine(store, freeId!, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/close-target' },
    })
    expect(await reg.modules.issues.reports.getMeta(issue.id)).toMatchObject({
      worktreePath: null,
      branch: 'issue/close-target',
    })
    const audit = (await store.issues.listIssueComments(issue.id)).find((c) =>
      c.body.includes('freed worktree'),
    )
    expect(audit?.author).toBe('system:issue-close')
    expect(audit?.body).toBe(
      `issue-close: freed worktree ${wt}; branch 'issue/close-target' kept for resume/inspect`,
    )
    expect(repoOps.filter((call) => GIT_FREE_OPS.has(call.op))).toEqual([])
  })

  it('POD-7674: unsaved changes no longer keep the closer’s sessions running', async () => {
    const { reg, repoOps } = await makeRegistry('## issue/x\n M dirty.ts\n')
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      { repoPath: '/r', title: 'Dirty close', startNow: false },
    )
    const wt = '/r/.worktrees/issue-dirty-close'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/dirty-close',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: wt,
      issueId: issue.id,
    })
    await runStarted(reg, sessionId)
    await bindLive(reg, sessionId, wt)
    repoOps.length = 0

    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      stage: 'done',
    })
    await vi.waitFor(async () => expect(await parksOf(reg, sessionId)).toHaveLength(1))
    expect(repoOps.filter((call) => GIT_FREE_OPS.has(call.op))).toEqual([])

    // The machine keeps the dirty worktree; the server only logs it and keeps the path.
    const [park] = await parksOf(reg, sessionId)
    await endCommandAsMachine(reg.sessionStore, park!, {
      state: 'succeeded',
      result: { wasRunning: true },
    })
    await vi.waitFor(async () => expect(await openFreeCommands(reg.sessionStore)).toHaveLength(1))
    const [freeId] = await openFreeCommands(reg.sessionStore)
    await endCommandAsMachine(reg.sessionStore, freeId!, {
      state: 'succeeded',
      result: { outcome: 'kept-dirty', changes: [' M dirty.ts'] },
    })
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBe(wt)
    expect(await openFreeCommands(reg.sessionStore)).toEqual([])
  })

  it('POD-7674: a close with no running session stores the free at once; gone clears the path, a reopen cancels', async () => {
    const { reg } = await makeRegistry()
    const store = reg.sessionStore
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      { repoPath: '/r', title: 'Parked close target', startNow: false },
    )
    const wt = '/r/.worktrees/issue-parked-close-target'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/parked-close-target',
    })
    const close = async () =>
      await reg.modules.issues.crud.update(
        reg.modules.issues.reports.store.serverWriter,
        issue.id,
        {
          stage: 'done',
        },
      )
    const reopen = async () =>
      await reg.modules.issues.crud.update(
        reg.modules.issues.reports.store.serverWriter,
        issue.id,
        {
          stage: 'in_progress',
        },
      )

    await close()
    await vi.waitFor(async () => expect(await openFreeCommands(store)).toHaveLength(1))
    // A reopen cancels the free in its own transaction. Handed over already, it ends `cancelled`
    // once the test daemon answers the cancel, as a real daemon does for a command it has not run.
    const [first] = await openFreeCommands(store)
    await reopen()
    expect(await getMachineCommand(store, first!)).toSatisfy(
      (free: { state: string; cancelRequested: boolean } | undefined) =>
        free?.state === 'cancelled' || free?.cancelRequested === true,
    )
    await vi.waitFor(async () => expect(await openFreeCommands(store)).toEqual([]))
    expect((await store.machineCommands.get(first!))?.state).toBe('cancelled')
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBe(wt)

    // Closed again: one free, and a second close cleanup stores no second one.
    await close()
    await vi.waitFor(async () => expect(await openFreeCommands(store)).toHaveLength(1))
    const [second] = await openFreeCommands(store)
    await endCommandAsMachine(store, second!, { state: 'succeeded', result: { outcome: 'gone' } })
    expect(await reg.modules.issues.reports.getMeta(issue.id)).toMatchObject({
      worktreePath: null,
      branch: 'issue/parked-close-target',
    })
    // `gone` writes no comment: nothing was removed.
    expect(
      (await store.issues.listIssueComments(issue.id)).some((c) =>
        c.body.includes('freed worktree'),
      ),
    ).toBe(false)
  })

  it('POD-7674: another member’s running session keeps the worktree; its end report frees it', async () => {
    const { reg } = await makeRegistry()
    const store = reg.sessionStore
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      { repoPath: '/r', title: 'Shared close', startNow: false },
    )
    const wt = '/r/.worktrees/issue-shared-close'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/shared-close',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: wt,
      issueId: issue.id,
    })
    await bindLive(reg, sessionId, wt)
    // Somebody else closes it: their close stops their own sessions, and this one keeps running.
    await reg.modules.issues.crud.update(
      reg.modules.issues.reports.store.serverWriter,
      issue.id,
      { stage: 'done' },
      { caller: asUserId('usr_somebody_else') },
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await openFreeCommands(store)).toEqual([])

    // The machine reports the session's end: nothing uses the worktree any more.
    await reportToServer(reg, store.hostMachine!.id, 'sessionEnded', {
      sessionId: asSessionId(sessionId),
      end: { kind: 'exited', code: 0 },
    } as never)
    await vi.waitFor(async () => expect(await openFreeCommands(store)).toHaveLength(1))
    expect(await parksOf(reg, sessionId)).toEqual([])

    // A session started in the worktree cancels the free first.
    const [freeId] = await openFreeCommands(store)
    await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: wt })
    await vi.waitFor(async () =>
      expect((await store.machineCommands.get(freeId!))?.state).toBe('cancelled'),
    )
  })

  it('POD-7674: a wake cancels the stored free in its own transaction, and no free is stored while its run is open', async () => {
    const { reg, daemon } = await makeRegistry(undefined, undefined, { runSessionRuns: false })
    const store = reg.sessionStore
    const writer = reg.modules.issues.reports.store.serverWriter
    const issue = await reg.modules.issues.crud.create(writer, {
      repoPath: '/r',
      title: 'Wake races free',
      startNow: false,
    })
    const wt = '/r/.worktrees/issue-wake-races-free'
    await reg.modules.issues.crud.update(writer, issue.id, {
      worktreePath: wt,
      branch: 'issue/wake-races-free',
    })
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: wt,
      issueId: issue.id,
    })
    await bindLive(reg, sessionId, wt)
    // The daemon ends the first start once the session is bound (POD-7758).
    await endFirstStart(reg, reg.sessionStore.hostMachine!.id, daemon, sessionId)
    expect(await reg.modules.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
    const [park] = await parksOf(reg, sessionId)
    await endCommandAsMachine(store, park!, { state: 'succeeded', result: { wasRunning: true } })

    // Closed with its session parked: the free is stored at once and names that session.
    await reg.modules.issues.crud.update(writer, issue.id, { stage: 'done' })
    await vi.waitFor(async () => expect(await openFreeCommands(store)).toHaveLength(1))
    const [freeId] = await openFreeCommands(store)
    expect(JSON.parse((await store.machineCommands.get(freeId!))!.bodyJson!).sessionIds).toEqual([
      sessionId,
    ])

    // The test daemon was handed the free (it runs no command of that kind).
    const freeFrame = await vi.waitFor(() => {
      const frame = daemon.find((m) => m.type === 'machineCommand' && m.id === freeId)
      expect(frame).toBeTruthy()
      return frame as { epoch: number; id: string }
    })

    // The wake stores its run and asks for the free's cancel in one transaction.
    daemon.length = 0
    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
      requested: true,
    })
    // The run command is stored a moment after the request returns; the cancel went with it.
    const command = await nextRunCommand(daemon, sessionId)
    expect(await getMachineCommand(store, freeId!)).toMatchObject({ cancelRequested: true })
    await vi.waitFor(() =>
      expect(daemon).toContainEqual(
        expect.objectContaining({ type: 'machineCommandCancel', id: freeId }),
      ),
    )
    // The machine ends the free it had not run `cancelled` at the cancel.
    await reportToServer(reg, store.hostMachine!.id, 'machineCommandResult', {
      epoch: freeFrame.epoch,
      id: freeId,
      state: 'cancelled',
    } as never)
    await vi.waitFor(async () =>
      expect((await store.machineCommands.get(freeId!))?.state).toBe('cancelled'),
    )
    expect(await openFreeCommands(store)).toEqual([])

    // While the run is open, "free if unused" stores nothing.
    expect(['in-use', 'starting']).toContain(await freeWorktreeIfUnused(store, issue.id))
    expect(await openFreeCommands(store)).toEqual([])

    // The run fails before the agent started: the session is gone again and the free is asked
    // for once more.
    await completeRun(reg, store.hostMachine!.id, daemon, command, {
      fail: { step: 'work-folder', reason: 'worktree recreate failed: fatal: disk full' },
    })
    await vi.waitFor(async () => expect(await openFreeCommands(store)).toHaveLength(1))
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBe(wt)

    // A free the machine skipped for a run that ended meanwhile asks again after its end.
    const [again] = await openFreeCommands(store)
    await endCommandAsMachine(store, again!, {
      state: 'skipped',
      reason: `session ${sessionId} is being started in the worktree`,
    })
    await vi.waitFor(async () => {
      const open = await openFreeCommands(store)
      expect(open).toHaveLength(1)
      expect(open[0]).not.toBe(again)
    })
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBe(wt)
  })

  it('POD-7674: a free the machine refused or that failed changes nothing on the issue', async () => {
    const { reg } = await makeRegistry()
    const store = reg.sessionStore
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      { repoPath: '/r', title: 'Refused free', startNow: false },
    )
    const wt = '/r/.worktrees/issue-refused-free'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
    })
    for (const ending of [
      { state: 'succeeded', result: { outcome: 'refused', reason: 'refusing removal: primary' } },
      { state: 'succeeded', result: { outcome: 'in-use' } },
      { state: 'failed', reason: 'worktree remove failed: locked' },
    ] as const) {
      await reg.modules.issues.crud.update(
        reg.modules.issues.reports.store.serverWriter,
        issue.id,
        {
          stage: 'done',
        },
      )
      await vi.waitFor(async () => expect(await openFreeCommands(store)).toHaveLength(1))
      const [freeId] = await openFreeCommands(store)
      await endCommandAsMachine(store, freeId!, ending)
      expect(await reg.modules.issues.reports.getMeta(issue.id)).toMatchObject({
        worktreePath: wt,
        branch: null,
      })
      await reg.modules.issues.crud.update(
        reg.modules.issues.reports.store.serverWriter,
        issue.id,
        {
          stage: 'in_progress',
        },
      )
    }
  })

  it('stops every member session then frees the worktree', async () => {
    const { reg, daemon } = await makeRegistry()
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Issue stop',
        startNow: false,
      },
    )
    const wt = '/r/.worktrees/issue-6-all'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/6-all',
    })
    const a = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: issue.id,
        }),
      )
    ).sessionId
    await runStarted(reg, a)
    const b = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: issue.id,
        }),
      )
    ).sessionId
    await runStarted(reg, b)
    await bindLive(reg, a, wt)
    await bindLive(reg, b, wt)

    const r = await reg.modules.issueSessionLifecycle.stopIssue({ issueId: issue.id })
    expect(r.ok).toBe(true)
    expect(r.stopped.sort()).toEqual([a, b].sort())
    expect(r.worktreeFreed).toBe(true)
    for (const id of [a, b]) {
      expect((await clientSessionViews(reg)).find((s) => s.sessionId === id)?.status).toBe(
        'hibernated',
      )
    }
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.worktreePath).toBeNull()
    expect((await reg.modules.issues.reports.getMeta(issue.id))?.branch).toBe('issue/6-all')
    // Two sessions, two park commands (POD-7756); no stop request and no kill frame.
    for (const id of [a, b]) expect(await parksOf(reg, id)).toHaveLength(1)
    expect(
      daemon.filter(
        (m) =>
          (m.type === 'kill' || m.type === 'runtimeLifecycleRequest') &&
          (m.sessionId === a || m.sessionId === b),
      ),
    ).toEqual([])
  })

  it('resolves a human ref/seq before matching members (POD-985 regression)', async () => {
    const { reg } = await makeRegistry()
    const issue = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Issue stop by ref',
        startNow: false,
      },
    )
    const wt = '/r/.worktrees/issue-7-ref'
    await reg.modules.issues.crud.update(reg.modules.issues.reports.store.serverWriter, issue.id, {
      worktreePath: wt,
      branch: 'issue/7-ref',
    })
    const a = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: issue.id,
        }),
      )
    ).sessionId
    await runStarted(reg, a)
    const b = (
      await startedRun(
        reg,
        reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: wt,
          issueId: issue.id,
        }),
      )
    ).sessionId
    await runStarted(reg, b)
    await bindLive(reg, a, wt)
    await bindLive(reg, b, wt)

    // The CLI passes the ref verbatim (resolution is server-side); before the fix,
    // stopIssue compared the raw ref against stored internal ids and stopped 0.
    const r = await reg.modules.issueSessionLifecycle.stopIssue({
      issueId: asIssueId(String(issue.seq)),
    })
    expect(r.ok).toBe(true)
    expect(r.stopped.sort()).toEqual([a, b].sort())
    expect(r.worktreeFreed).toBe(true)
  })
})
