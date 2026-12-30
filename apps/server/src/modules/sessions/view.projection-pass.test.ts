import { asIssueId, asMachineId, asSessionId, asUserId } from '@podium/model'
import { formatSessionRef } from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

// Resolve profiling before importing the store/driver instrumentation.
const previousProfile = vi.hoisted(() => {
  const previous = process.env.PODIUM_LOOP_PROFILE
  process.env.PODIUM_LOOP_PROFILE = 'attribution'
  return previous
})
afterAll(() => {
  if (previousProfile === undefined) delete process.env.PODIUM_LOOP_PROFILE
  else process.env.PODIUM_LOOP_PROFILE = previousProfile
})

import { queryAttributionSnapshot, resetQueryAttribution } from '@podium/runtime/sqlite'
import { systemPrincipal } from '../../command-principal'
import { harnessCapabilitiesFor } from '../../harness-manifest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { memberFacts } from '../../store/fixtures/test-support'
import { followed } from '../../test-support/followed-fields'
import { openTestStore } from '../../test-support/open-test-store'
import { residentRecords } from '../../test-support/session-records'
import { expectConstantStatements, type StatementPin } from '../../test-support/statement-count'
import { SessionRepository } from './repository'
import { Session } from './session'
import { SessionAuthz } from './session-authz'
import { sessionStatePrincipalFor } from './session-state/registry'
import { type SessionStatePrincipal, SessionStateService } from './session-state/service'
import { SessionUserState } from './session-user-state'
import { SessionView } from './view'

const reader = asUserId('projection-reader')
const principal: SessionStatePrincipal = {
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
  userId: reader,
  humanDirect: true,
  onBehalfOf: reader,
  capability: { workspaceId: SELF_HOSTED_WORKSPACE_ID, role: 'worker', scope: { kind: 'none' } },
}
const machineId = asMachineId('projection-machine')

async function fixture(count: number) {
  const store = await openTestStore(':memory:')
  await store.repos.addRepo('/projection', machineId, undefined, 'PASS')
  await store.issues.upsertIssue(fixtureWriteScope(), {
    id: asIssueId('projection-issue'),
    ownerUserId: reader,
    visibility: 'personal',
    createdByActor: reader,
    createdByOnBehalfOf: reader,
    repoPath: '/projection',
    seq: 1,
    title: 'X',
    description: '',
    stage: 'backlog',
    worktreePath: null,
    branch: null,
    parentBranch: 'dev/mw',
    defaultAgent: 'claude-code',
    defaultModel: 'auto',
    defaultEffort: 'auto',
    linearId: null,
    linearIdentifier: null,
    linearUrl: null,
    activityNotes: null,
    notesUpdatedAt: null,
    suggestedStage: null,
    suggestedReason: null,
    blockedBy: [],
    dependencyNote: null,
    prUrl: null,
    createdAt: '2026-09-11T00:00:00.000Z',
    updatedAt: '2026-09-11T00:00:00.000Z',
    archived: false,
    priority: 2,
    type: 'task',
    assignee: null,
    parentId: null,
    acceptance: null,
    dueAt: null,
    deferUntil: null,
    closedReason: null,
    closedAt: null,
    supersededBy: null,
    duplicateOf: null,
    estimateMin: null,
    needsHuman: false,
    humanQuestion: null,
  })
  const rows = Array.from({ length: count }, (_, i) => {
    const session = new Session({
      sessionId: asSessionId(`projection-${i}`),
      durableLabel: `projection-${i}`,
      agentKind: 'claude-code',
      cwd: `/projection/work-${i}`,
      title: `Session ${i}`,
      origin: { kind: 'spawn' },
      createdAt: '2026-09-10T00:00:00.000Z',
      geometry: { cols: 80, rows: 24 },
      machineId,
      toDaemon: () => {},
      // Sessions are private (POD-6283): the reader sees exactly its own. Every
      // fifth row is another person's, on a task the reader owns, with a legacy
      // read grant to the reader below: neither makes it visible.
      ownerUserId: i % 5 === 4 ? asUserId('other') : reader,
    })
    // Unique absent issues exercise negative caching as the corpus grows.
    const fields = followed(session)
    if (i % 5 === 0) fields.issueId = asIssueId(`missing-${i}`)
    if (i % 5 === 1) {
      fields.refIssueId = asIssueId(`missing-ref-${i}`)
      fields.refLetter = 'a'
    }
    if (i % 5 === 2) fields.refDraft = i + 1
    if (i % 5 === 3) {
      fields.issueId = asIssueId('projection-issue')
      fields.refIssueId = fields.issueId
      fields.refLetter = 'b'
    }
    return session
  })
  for (const [index, row] of rows.entries()) {
    if (index % 5 === 4) {
      followed(row).issueId = asIssueId('projection-issue')
    }
    if (index % 5 === 4)
      await store.grants.upsert({
        resourceKind: 'session',
        resourceId: row.sessionId,
        grantee: reader,
        verb: 'read',
        owner: 'other',
        visibility: 'private',
        createdAt: '2026-09-10T00:00:00.000Z',
        actorKind: 'user',
        actorId: 'other',
        onBehalfOf: null,
      })
    await store.sync.enqueueMessage({
      id: `queue-${row.sessionId}`,
      sessionId: row.sessionId,
      text: 'queued',
      queuedAt: 1,
    })
  }
  await store.sessions.markSessionRead(
    fixtureWriteScope(),
    reader,
    rows[0]!.sessionId,
    '2026-09-11T00:00:00.000Z',
  )
  await store.sessions.setSnooze(fixtureWriteScope(), reader, rows[1]!.sessionId, null)
  const sessions = new Map(rows.map((s) => [s.sessionId, s]))
  const authz = new SessionAuthz({ sessions, store } as never)
  const state = new SessionStateService({
    store,
    getSession: (id: string) => sessions.get(asSessionId(id)),
    sessionOwner: ({
      sessionId,
      memo,
    }: Parameters<ConstructorParameters<typeof SessionStateService>[0]['sessionOwner']>[0]) =>
      authz.sessionOwner(sessionId, memo),
    primeOwnerMemo: (
      memo: Parameters<SessionAuthz['primeOwnerMemo']>[0],
      ids: Parameters<SessionAuthz['primeOwnerMemo']>[1],
    ) => authz.primeOwnerMemo(memo, ids),
  } as never)
  const machines = {
    factsSnapshot: vi.fn(async () => ({
      name: () => 'Build box',
      loginCondition: () => 'logged-out' as const,
    })),
    machineName: async () => 'Build box',
    agentLoginCondition: async () => 'logged-out' as const,
  }
  const userState = new SessionUserState({ store, now: () => Date.now() })
  const view = new SessionView({
    records: residentRecords(sessions),
    store,
    state,
    userState,
  })
  // Reader-scoped calls use their admitted principal; feed projection asks for no person.
  vi.spyOn(store.users, 'earliestAdmin')
  return { store, rows, sessions, authz, state, userState, machines, view }
}

/** Frozen pre-pass wire algorithm: the oracle deliberately performs row reads. */
async function legacyWire(s: Session, f: Awaited<ReturnType<typeof fixture>>) {
  const overlay = await f.userState.overlay(reader, s.sessionId)
  const meta = {
    ...s.toMeta(),
    readAt: overlay.readAt,
    unread: overlay.readAt == null || (s.finalTurnFinishedAt ?? '') > overlay.readAt,
    ...(overlay.snoozedUntil !== undefined ? { snoozedUntil: overlay.snoozedUntil } : {}),
  }
  const queuedMessageCount =
    (await f.store.sync.queuedMessageCounts(s.sessionId)).get(s.sessionId) ?? 0
  const loginCondition = await f.machines.agentLoginCondition()
  const capabilities = harnessCapabilitiesFor(s.agentKind)
  let displayRef: string | undefined
  if (s.refIssueId && s.refLetter) {
    const issue = await f.store.issues.getIssue(s.refIssueId)
    if (issue) {
      const prefix = await f.store.repos.prefixForPath(issue.repoPath)
      if (prefix) displayRef = formatSessionRef({ prefix, seq: issue.seq, letter: s.refLetter })
    }
  } else if (s.refDraft != null) {
    const prefix = await f.store.repos.prefixForPath(s.cwd)
    if (prefix) displayRef = formatSessionRef({ prefix, draft: s.refDraft })
  }
  return {
    ...meta,
    ...(queuedMessageCount > 0 ? { queuedMessageCount } : {}),
    machineName: await f.machines.machineName(),
    ...(loginCondition ? { condition: loginCondition } : {}),
    ...(capabilities
      ? {
          harnessHandoff: capabilities.handoff,
          harnessPromptModeHints: capabilities.promptModeHints,
        }
      : {}),
    ...(s.refIssueId ? { refIssueId: s.refIssueId } : {}),
    ...(s.refLetter ? { refLetter: s.refLetter } : {}),
    ...(s.refDraft != null ? { refDraft: s.refDraft } : {}),
    ...(displayRef ? { displayRef } : {}),
  }
}

function statementCount() {
  return [...queryAttributionSnapshot().values()].reduce((sum, cost) => sum + cost.count, 0)
}

describe('one projection pass', () => {
  it('never reads prefixes, personal overlays or machines for a feed projection', async () => {
    const f = await fixture(5)
    try {
      const prefixes = vi.spyOn(f.store.repos, 'prefixResolver')
      const overlays = vi.spyOn(f.userState, 'overlaySnapshot')
      const machines = vi.spyOn(f.store.machines, 'listMachines')
      const pass = await f.view.buildProjectionPass(f.rows)
      const rows = f.rows.map((row) => f.view.wire(row, pass))
      expect(prefixes).not.toHaveBeenCalled()
      expect(overlays).not.toHaveBeenCalled()
      expect(machines).not.toHaveBeenCalled()
      expect(f.machines.factsSnapshot).not.toHaveBeenCalled()
      expect(f.store.users.earliestAdmin).not.toHaveBeenCalled()
      expect(rows.every((row) => row.queuedMessageCount === 1)).toBe(true)
      expect(rows[3]).toMatchObject({ refSeq: 1, refLetter: 'b' })
      expect(rows[3]?.refRepoId).toBeTruthy()
    } finally {
      await f.store.close()
    }
  })

  it('characterizes visibility without revalidating an already-admitted principal', async () => {
    const f = await fixture(5)
    try {
      // The five rows cover missing issue fallback, direct grantee, no-issue
      // owner, issue owner (different from session owner), and unrelated reader.
      // Account status and actor kind are admission concerns: this API consumes
      // an admitted principal and historically consults neither user rows nor roles.
      // The reader's member row, through the two-engine member fixture (the one member
      // writer underneath): active, later disabled.
      const members = memberFacts(f.store)
      await members.create({
        id: reader,
        displayName: 'Reader',
        role: 'member',
        createdAt: '2026-09-10T00:00:00.000Z',
        disabledAt: null,
      })
      expect(await f.store.users.get(reader)).toBeDefined()
      expect(
        await Promise.all(f.rows.map((s) => f.state.canReadSession(principal, s.sessionId))),
      ).toEqual([true, true, true, true, false])
      await members.disable(reader)
      expect(await f.store.users.get(reader)).toBeUndefined()
      // A previously admitted principal keeps this method's historical outcome.
      // The transport admission layer, not this visibility method, rejects it.
      expect(
        await Promise.all(f.rows.map((s) => f.state.canReadSession(principal, s.sessionId))),
      ).toEqual([true, true, true, true, false])
      expect(() =>
        sessionStatePrincipalFor(systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'characterization')),
      ).toThrow('system principal has no per-user session state')
      const member = {
        ...principal,
        userId: asUserId('unrelated'),
        capability: {
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          role: 'worker',
          scope: { kind: 'subtree', rootId: asIssueId('projection-issue') },
        },
      } as SessionStatePrincipal
      expect(
        await Promise.all(f.rows.map((s) => f.state.canReadSession(member, s.sessionId))),
      ).toEqual([false, false, false, false, false])
      const operator = {
        ...principal,
        userId: asUserId('unrelated'),
        capability: {
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          role: 'admin',
          scope: { kind: 'all' },
        },
      } as SessionStatePrincipal
      // The admin scope reaches nobody else's session (POD-6283).
      expect(
        await Promise.all(f.rows.map((s) => f.state.canReadSession(operator, s.sessionId))),
      ).toEqual([false, false, false, false, false])
      expect(await f.state.canReadSession(operator, asSessionId('absent'))).toBe(false)
    } finally {
      await f.store.close()
    }
  })

  it('preserves session facts while retiring exactly the seven joined fields', async () => {
    const f = await fixture(10)
    try {
      const expected = []
      for (const s of f.rows)
        if (await f.state.canReadSession(principal, s.sessionId))
          expected.push(await legacyWire(s, f))
      // Keep the before algorithm as an oracle for all facts that remain.
      const actual = (await f.view.list(principal, 'rpc')).map((row) => {
        const legacy = { ...row }
        delete legacy.refRepoId
        delete legacy.refSeq
        delete legacy.handoffTargetMachineId
        return legacy
      })
      const retired = [
        'readAt',
        'unread',
        'snoozedUntil',
        'displayRef',
        'machineName',
        'condition',
        'handoffTarget',
      ]
      expect(actual).toEqual(
        expected.map((row) =>
          Object.fromEntries(Object.entries(row).filter(([key]) => !retired.includes(key))),
        ),
      )
      for (const row of actual) for (const key of retired) expect(row).not.toHaveProperty(key)
      expect(expected).toHaveLength(8)
      expect(expected.some((s) => s.displayRef)).toBe(true)
      expect(expected.some((s) => s.snoozedUntil === null)).toBe(true)
    } finally {
      await f.store.close()
    }
  })

  it('reads no statement for 200 resident visibility candidates and none for primed ownership', async () => {
    const f = await fixture(200)
    try {
      resetQueryAttribution()
      await f.store.sync.queuedMessageCounts(asSessionId('calibration-only'))
      const recordingsPerStatement = statementCount()
      expect([1, 2]).toContain(recordingsPerStatement)
      const sessionReads = vi.spyOn(f.store.sessions, 'loadSession')
      const userReads = vi.spyOn(f.store.users, 'get')
      resetQueryAttribution()
      const visible = await f.state.visibleSessions(
        principal,
        f.rows.map((s) => s.sessionId),
      )
      const count = statementCount() / recordingsPerStatement
      process.stdout.write(`visibility 200: ${count} physical statements\n`)
      expect(visible.size).toBe(160)
      // Resident sessions carry their owner; nothing else is read (POD-6283).
      expect(count).toBe(0)
      expect(sessionReads).not.toHaveBeenCalled()
      expect(userReads).not.toHaveBeenCalled()

      // These registry sessions have no attached live process. Ownership reads
      // the registry, and its issue/grant inputs come from the enclosing pass.
      const pass = await f.view.buildProjectionPass(f.rows)
      resetQueryAttribution()
      expect(await f.authz.sessionOwner(f.rows[3]!.sessionId, pass)).toEqual({ owner: reader })
      expect(statementCount()).toBe(0)
      expect(sessionReads).not.toHaveBeenCalled()
      process.stdout.write('registered non-live ownership: 0 physical statements\n')
      resetQueryAttribution()
      expect(await f.state.visibleSessions(principal, [], pass)).toEqual(new Set())
      expect(statementCount()).toBe(0)
    } finally {
      await f.store.close()
    }
  })

  it('has a constant statement budget for 5, 50 and 200 sessions', async () => {
    const counts = []
    for (const size of [5, 50, 200]) {
      const f = await fixture(size)
      try {
        resetQueryAttribution()
        await f.store.sync.queuedMessageCounts(asSessionId('calibration-only'))
        const recordingsPerStatement = statementCount()
        expect([1, 2]).toContain(recordingsPerStatement)
        resetQueryAttribution()
        const result = await f.view.list(principal, 'rpc')
        counts.push(statementCount() / recordingsPerStatement)
        process.stdout.write(`projection ${size}: ${counts.at(-1)} physical statements\n`)
        expect(result).toHaveLength((size * 4) / 5)
        expect(f.machines.factsSnapshot).not.toHaveBeenCalled()
      } finally {
        await f.store.close()
      }
    }
    // Five physical reads: issues, queue counts and draft times (POD-8045: the draft time
    // is the table's, not a session field), and the repo registry's two tables, read once
    // per pass since no read is held between operations (POD-8378: 3 -> 5); no grant read
    // (sessions are private, POD-6283) and no personal overlays. Calibration accounts for
    // POD-3852 double recording.
    expect(counts[0]).toBe(5)
    expect(counts).toEqual([counts[0], counts[0], counts[0]])
  })

  it('has the same constant read budget for a broadcast slice of 5, 50 and 200 dirty sessions', async () => {
    const sizes = [5, 50, 200] as const
    const counts: number[] = []
    for (const size of sizes) {
      const f = await fixture(size)
      const repo = new SessionRepository({
        sessions: f.sessions,
        store: f.store,
        view: f.view,
        now: () => Date.now(),
        runScheduledBroadcast: async () => {},
        // A change-log commit (POD-6920): it runs the write and reports one
        // session change per dirty row, which the slice persists in one write.
        writers: ((ledger) => ({ live: ledger, boot: ledger }))({
          commit: async ({ write }: { write: (scope: unknown) => Promise<unknown> }) => ({
            result: await write(fixtureWriteScope()),
            changes: f.rows.map((row, i) => ({
              entity: 'session',
              entityId: row.sessionId,
              op: 'upsert',
              value: {},
              seq: i + 1,
            })),
          }),
        }),
      } as never)
      try {
        for (const s of f.rows) repo.markVolatileSessionDirty(s.sessionId)
        resetQueryAttribution()
        await f.store.sync.queuedMessageCounts(asSessionId('calibration-only'))
        const recordingsPerStatement = statementCount()
        expect([1, 2]).toContain(recordingsPerStatement)
        resetQueryAttribution()
        const result = await repo.drainVolatileCaptureSlice({ maxItems: size, maxCpuMs: Infinity })
        counts.push(statementCount() / recordingsPerStatement)
        process.stdout.write(`broadcast ${size}: ${counts.at(-1)} physical read statements\n`)
        expect(result.changes).toHaveLength(size)
        expect(result.remaining).toBe(0)
        expect(f.store.users.earliestAdmin).not.toHaveBeenCalled()
        expect(f.machines.factsSnapshot).not.toHaveBeenCalled()
      } finally {
        await f.store.close()
      }
    }
    // Repo registry is warm from fixture creation. No grant read (sessions are
    // private, POD-6283) and no personal overlays. Calibration accounts for
    // POD-3852 double recording. Since POD-6920 the change-log commit builds
    // the session records (the fake commit here builds none), so the issue
    // and queue-count reads left this slice. Since POD-8153 a session row is
    // written by itself (insert, or its changed columns), and since POD-9451 a write
    // that says the status first reads whether it is a stop: two per dirty session, and
    // nothing beside them grows.
    const reads = counts.map((count, index) => count - 2 * sizes[index]!)
    expect(reads[0]).toBeLessThanOrEqual(1)
    expect(reads).toEqual([reads[0], reads[0], reads[0]])
  })

  it('restricts queue counts to the requested set without a per-id parameter limit', async () => {
    const f = await fixture(5)
    try {
      const ids = [
        f.rows[0]!.sessionId,
        ...Array.from({ length: 1200 }, (_, i) => asSessionId(`absent-${i}`)),
      ]
      expect(await f.store.sync.queuedMessageCounts(ids)).toEqual(
        new Map([[f.rows[0]!.sessionId, 1]]),
      )
      expect(await f.store.sync.queuedMessageCounts([])).toEqual(new Map())
    } finally {
      await f.store.close()
    }
  })

  it('does no IO once a pass has been built', async () => {
    const f = await fixture(5)
    try {
      const pass = await f.view.buildProjectionPass(f.rows)
      resetQueryAttribution()
      f.rows.map((s) => f.view.wire(s, pass))
      expect(statementCount()).toBe(0)
      expect(f.machines.factsSnapshot).not.toHaveBeenCalled()
    } finally {
      await f.store.close()
    }
  })

  // POD-8045: the pass reads the draft times from the table, one statement: 2 -> 3.
  describe('pinned statement counts at 5 and 200 sessions [POD-6149]', () => {
    type Fixture = Awaited<ReturnType<typeof fixture>>
    const pin = (
      name: string,
      run: (f: Fixture) => Promise<unknown>,
      check: (result: unknown, size: number) => void,
    ): StatementPin<Fixture> => ({
      name,
      setup: fixture,
      target: (f) => f.store,
      run,
      check: (result, _f, size) => check(result, size),
      teardown: async (f) => await f.store.close(),
    })

    // POD-8378: each pass also reads the repo registry once (repos, repo_prefixes): 3 -> 5.
    it('list: issues, queue counts and draft times', async () => {
      await expectConstantStatements(
        pin(
          'SessionView.list',
          (f) => f.view.list(principal, 'rpc'),
          (rows, size) => expect(rows).toHaveLength((size * 4) / 5),
        ),
        5,
      )
    })

    it('byIds over every session: the same three reads', async () => {
      await expectConstantStatements(
        pin(
          'SessionView.byIds',
          (f) =>
            f.view.byIds(
              f.rows.map((s) => s.sessionId),
              principal,
            ),
          (rows, size) => expect(rows).toHaveLength((size * 4) / 5),
        ),
        5,
      )
    })

    it('listForIssue: the same three reads', async () => {
      await expectConstantStatements(
        pin(
          'SessionView.listForIssue',
          (f) => f.view.listForIssue(null, asIssueId('projection-issue'), principal),
          (rows, size) => expect(rows).toHaveLength(size / 5),
        ),
        5,
      )
    })

    it('byId: one session costs the same whatever the fleet size', async () => {
      await expectConstantStatements(
        pin(
          'SessionView.byId',
          (f) => f.view.byId(f.rows[3]!.sessionId, principal),
          (row) => expect(row).toMatchObject({ refSeq: 1, refLetter: 'b', queuedMessageCount: 1 }),
        ),
        5,
      )
    })
  })
})
