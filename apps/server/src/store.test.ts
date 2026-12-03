import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asAccountId,
  asCredentialId,
  asIssueId,
  asMachineId,
  asSessionId,
  asThreadId,
  asUserId,
  firstAdminMemberId,
} from '@podium/model'
import { PodiumSettings } from '@podium/runtime'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { DRIZZLE_MIGRATIONS } from './migrations/drizzle-manifest.generated'
import { deriveRepoId } from './repo-id'
import type { SessionRow } from './store'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { storeSql } from './test-support/store-sql'

/** One person's pins by kind, read the way the boot reconcile reads them. */
async function pinsOf(
  repo: {
    allPinsForBootReconcile(): Promise<{ userId: string; kind: string; entityId: string }[]>
  },
  userId: string,
): Promise<{ panels: string[]; worktrees: string[]; repos: string[] }> {
  const pins = (await repo.allPinsForBootReconcile()).filter((p) => p.userId === userId)
  const of = (kind: string) => pins.filter((p) => p.kind === kind).map((p) => p.entityId)
  return { panels: of('panel'), worktrees: of('worktree'), repos: of('repo') }
}

/** One person's tab orders by worktree, read the way the boot reconcile reads them. */
async function tabOrdersOf(
  repo: {
    allTabOrdersForBootReconcile(): Promise<
      { userId: string; entityId: string; sessionIds: string[] }[]
    >
  },
  userId: string,
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const o of await repo.allTabOrdersForBootReconcile()) {
    if (o.userId === userId) out[o.entityId] = o.sessionIds
  }
  return out
}

// POD-518: every mkdtemp in this file is tracked and removed when the file's
// tests finish, so a suite run leaves nothing behind in tmp.
const tmpDirs: string[] = []
function trackTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

async function tmpDbPath(): Promise<string> {
  const dir = trackTmp('podium-store-')
  return join(dir, 'podium.db')
}

describe('SessionStore repos', () => {
  // The transfer's schema stamp and fence are a SQLite file's: hosted Postgres has no transfer
  // (POD-6958 design 2.9).
  it.skipIf(testStoreEngine() === 'pg')(
    'reports the newest migration recorded by a real migrated store',
    async () => {
      const store = await openTestStore(':memory:')
      const expected = DRIZZLE_MIGRATIONS.filter(
        (m) => !m.sql.startsWith('-- after-local-identity-import'),
      )
        .map(({ name }) => name)
        .sort()
        .at(-1)
      expect(await store.schemaVersionForTransfer()).toBe(expected)
      await store.close()
    },
  )

  it('starts empty, adds, dedupes, lists in insertion order, removes', async () => {
    const store = await openTestStore(':memory:')
    expect(await store.repos.listRepoPaths()).toEqual([])
    await store.repos.addRepo('/home/u/b', store.hostMachine!.id)
    await store.repos.addRepo('/home/u/a', store.hostMachine!.id)
    await store.repos.addRepo('/home/u/b', store.hostMachine!.id) // dedupe
    expect(await store.repos.listRepoPaths()).toEqual(['/home/u/b', '/home/u/a'])
    await store.repos.removeRepo('/home/u/b', store.hostMachine!.id)
    expect(await store.repos.listRepoPaths()).toEqual(['/home/u/a'])
    await store.close()
  })

  it.skipIf(testStoreEngine() === 'pg')(
    'rejects SQLite writes while a transfer fence is held, then reopens them',
    async () => {
      const store = await openTestStore(':memory:')
      await store.beginTransferFence()
      await expect(store.repos.addRepo('/home/u/fenced', store.hostMachine!.id)).rejects.toThrow()
      await store.endTransferFence()
      await store.repos.addRepo('/home/u/reopened', store.hostMachine!.id)
      await store.close()
    },
  )

  it('persists repos across instances on the same file', async () => {
    const file = await tmpDbPath()
    const a = await openTestStore(file)
    await a.repos.addRepo('/abs/one', a.hostMachine!.id)
    await a.close()
    const b = await openTestStore(file)
    expect(await b.repos.listRepoPaths()).toEqual(['/abs/one'])
    await b.close()
  })

  it('upgrades a manually-added remote repo when scanner reports a canonical path', async () => {
    const store = await openTestStore(':memory:')
    const machineId = 'm-vmi'
    const path = '/home/till/src/podium'
    const originUrl = 'https://github.com/madeinorbit/podium.git'

    await store.repos.addRepo(`${path}/`, asMachineId(machineId))
    await store.repos.updateRepoOrigin(asMachineId(machineId), path, originUrl)

    expect(await store.repos.listRepos(asMachineId(machineId))).toEqual([
      {
        machineId,
        path,
        originUrl,
        repoId: deriveRepoId({ originUrl, machineId: asMachineId(machineId), path }),
        prefix: expect.any(String),
        defaultParentBranch: null,
      },
    ])
    await store.close()
  })

  it('resolves subpaths under a registered filesystem root repo', async () => {
    const store = await openTestStore(':memory:')
    await store.repos.addRepo('/', store.hostMachine!.id)
    const repoId = (await store.repos.listRepos())[0]?.repoId

    expect(await store.repos.resolveRepoIdForPath('/home/till/src/podium')).toBe(repoId)
    await store.close()
  })

  it('exposes loadSessions() as [] on a fresh db (tables exist)', async () => {
    const store = await openTestStore(':memory:')
    expect(await store.sessions.loadSessions()).toEqual([])
    await store.close()
  })
})

/** One fixture machine. Every durable row names a machine now (POD-318), and these
 *  round-trip fixtures compare row-for-row, so they all have to name the same one. */
const TEST_MACHINE = asMachineId('machine-under-test')

function row(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: asSessionId('id-1'),
    ownerUserId: firstAdminMemberId(),
    agentKind: 'claude-code',
    cwd: '/proj',
    title: 'proj',
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    // The daemon's driver DECISION, durable since POD-2290 round 2 — null here
    // because nothing has reported one for this fixture, which is also what a
    // row written before the column reads as.
    selectedDriverId: null,
    // The OPERATOR's driver request (POD-3102), distinct from the daemon's
    // decision above — always projected; null = nobody asked for a driver, which
    // is also what a row written before the column reads as.
    requestedDriverId: null,
    boundDriverId: null,
    boundDriverCapabilities: null,
    // Whether the launch ever had a conversation (POD-2392): always projected,
    // null = the row makes no claim (which is what a pre-column row reads as).
    conversationBinding: null,
    // OOM attribution is always projected; null means the session did not die
    // from an OOM (or predates the additive column).
    oomKilledAt: null,
    name: null,
    // WHO named the session (#490): always projected; null = nobody named it.
    nameSource: null,
    archived: false,
    workState: null,
    status: 'starting',
    exitCode: null,
    spawnFailure: null,
    durableLabel: 'podium-id-1',
    createdAt: '2026-06-09T00:00:00.000Z',
    lastActiveAt: '2026-06-09T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
    // The machine column is NOT NULL with no default (POD-318), so every row —
    // including this fixture — names the machine it belongs to.
    machineId: TEST_MACHINE,
    // Same for provenance (issue #60): loadSessions always returns it (null = legacy).
    spawnedBy: null,
    // And the headless flag (concierge unification): always present, default false.
    headless: false,
    // And the explicit issue attachment (issue-as-workspace): always present, null = unattached.
    issueId: null,
    // Human-facing nice-name fields (#474): always projected, null = not yet named.
    refIssueId: null,
    refLetter: null,
    refDraft: null,
    // Durable completion metadata drives acknowledgment-gated decay.
    stoppedAt: null,
    stopReason: null,
    // #285 workflow pass-through metadata (#237):
    // always projected, null = none stamped at spawn.
    workflowRunId: null,
    workflowStepId: null,
    // POD-6107: the agent profile a session started from; null = none.
    agentProfileId: null,
    // Issue-lifecycle tombstones are always projected by the repository.
    deletedAt: null,
    // Tombstones record whether an issue cascade or a standalone remove created them.
    deletionSource: null,
    // Provenance lets restore recover cwd-derived sessions that had no explicit issueId.
    deletedByIssueId: null,
    // Stored session facts the record projects (POD-6764): always read back,
    // defaulted when nothing was reported.
    agentState: null,
    // Whether the stored agent state was reported live (POD-7757): always read back.
    agentStateLive: false,
    agentColor: null,
    observedModel: null,
    observedEffort: null,
    // The harness-reported mode and the last launch's terms (POD-6858).
    observedMode: null,
    launchPosture: null,
    handoffTargetMachineId: null,
    ...overrides,
    // The published activity time reads back as the row's own unless a test
    // pins it (POD-6764).
    publishedLastActiveAt:
      overrides.publishedLastActiveAt ?? overrides.lastActiveAt ?? '2026-06-09T00:00:00.000Z',
  }
}

describe('SessionStore sessions', () => {
  it('lists the live sessions on a credential, through its index (credential management Task 13)', async () => {
    const s = await openTestStore(':memory:')
    const credentialId = asCredentialId('cred_00000000-0000-4000-8000-000000006900')
    const other = asCredentialId('cred_00000000-0000-4000-8000-000000006901')
    await s.sessions.upsertSessions(fixtureWriteScope(), [
      row({ id: asSessionId('on-b'), durableLabel: 'podium-on-b', credentialId }),
      row({ id: asSessionId('on-a'), durableLabel: 'podium-on-a', credentialId }),
      row({ id: asSessionId('elsewhere'), durableLabel: 'podium-x', credentialId: other }),
      row({ id: asSessionId('none'), durableLabel: 'podium-none' }),
      row({
        id: asSessionId('gone'),
        durableLabel: 'podium-gone',
        credentialId,
        deletedAt: '2026-06-10T00:00:00.000Z',
      }),
    ])
    expect(await s.sessions.liveSessionIdsOnCredential(credentialId)).toEqual(['on-a', 'on-b'])
    await s.close()
  })

  it('rejects persisting an invalid agentKind (write-side guard against poison rows)', async () => {
    // Strict on write: an agentKind outside the enum (e.g. the 'auto' sentinel) must
    // never reach the table, since it later fails the sessionsChanged zod-parse and
    // blanks every client. Fail loudly at the source instead.
    const s = await openTestStore(':memory:')
    await expect(
      s.sessions.upsertSession(fixtureWriteScope(), row({ agentKind: 'auto' })),
    ).rejects.toThrow(/agentKind/i)
    await s.close()
  })

  it('writes many rows in one upsert exactly as one upsert per row would (POD-6175)', async () => {
    // Control: the one-row upsert, row by row. Three rows pad to a four-row
    // statement, and the existing row checks the rules the set keeps on update:
    // created_at stays, a bound conversation stays bound, login harness stays.
    const existing = row({
      id: asSessionId('b'),
      conversationBinding: 'bound',
      loginHarness: 'claude-code',
    })
    const batch = [
      row({ id: asSessionId('a'), title: 'first', busy: true }),
      row({
        id: asSessionId('b'),
        createdAt: '2026-06-10T00:00:00.000Z',
        conversationBinding: 'never',
        loginHarness: null,
        status: 'live',
        lastHumanInputAt: '2026-06-10T00:00:07.000Z',
      }),
      row({ id: asSessionId('c'), geometry: { cols: 120, rows: 40 } }),
    ]
    const control = await openTestStore(':memory:')
    const candidate = await openTestStore(':memory:')
    for (const store of [control, candidate])
      await store.sessions.upsertSession(fixtureWriteScope(), existing)
    for (const r of batch) await control.sessions.upsertSession(fixtureWriteScope(), r)
    await candidate.sessions.upsertSessions(fixtureWriteScope(), batch)
    const byId = (rows: SessionRow[]) => [...rows].sort((x, y) => x.id.localeCompare(y.id))
    const written = byId(await candidate.sessions.loadSessions())
    expect(written).toEqual(byId(await control.sessions.loadSessions()))
    expect(written.find((r) => r.id === 'b')).toMatchObject({
      createdAt: existing.createdAt,
      conversationBinding: 'bound',
      loginHarness: 'claude-code',
      status: 'live',
      lastHumanInputAt: '2026-06-10T00:00:07.000Z',
    })

    // Every row is checked before the first is written.
    await expect(
      candidate.sessions.upsertSessions(fixtureWriteScope(), [
        row({ id: asSessionId('d') }),
        row({ id: asSessionId('e'), agentKind: 'auto' }),
      ]),
    ).rejects.toThrow(/agentKind/i)
    expect((await candidate.sessions.loadSessions()).map((r) => r.id)).not.toContain('d')
    await control.close()
    await candidate.close()
  })

  it('round-trips optional cumulative compute time and preserves legacy absence', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(fixtureWriteScope(), row({ workingMsTotal: 123_456 }))
    expect((await store.sessions.loadSessions())[0]?.workingMsTotal).toBe(123_456)

    await store.sessions.upsertSession(fixtureWriteScope(), row())
    expect((await store.sessions.loadSessions())[0]).not.toHaveProperty('workingMsTotal')
    await store.close()
  })

  it('upserts, loads, updates in place (preserving created_at), and deletes', async () => {
    const file = await tmpDbPath()
    const a = await openTestStore(file)
    await a.sessions.upsertSession(fixtureWriteScope(), row())
    await a.sessions.upsertSession(
      fixtureWriteScope(),
      row({ status: 'live', title: 'renamed', lastActiveAt: '2026-06-09T00:05:00.000Z' }),
    )
    await a.close()

    const b = await openTestStore(file)
    expect(await b.sessions.loadSessions()).toEqual([
      // The published activity time stays at the first publication until the
      // publish interval has passed (POD-6764).
      row({
        status: 'live',
        title: 'renamed',
        lastActiveAt: '2026-06-09T00:05:00.000Z',
        publishedLastActiveAt: '2026-06-09T00:00:00.000Z',
      }),
    ])
    await b.sessions.purgeSession(fixtureWriteScope(), asSessionId('id-1'))
    expect(await b.sessions.loadSessions()).toEqual([])
    await b.close()
  })

  it('persists a cwd change when an existing session moves machines', async () => {
    const file = await tmpDbPath()
    const source = await openTestStore(file)
    await source.sessions.upsertSession(
      fixtureWriteScope(),
      row({ cwd: '/source/repo/.worktrees/x', machineId: asMachineId('m1') }),
    )
    await source.sessions.upsertSession(
      fixtureWriteScope(),
      row({ cwd: '/target/repo/.worktrees/x', machineId: asMachineId('m2') }),
    )
    await source.close()

    const restarted = await openTestStore(file)
    expect(await restarted.sessions.loadSessions()).toEqual([
      row({ cwd: '/target/repo/.worktrees/x', machineId: asMachineId('m2') }),
    ])
    await restarted.close()
  })

  it('round-trips the last authoritative terminal geometry', async () => {
    const s = await openTestStore(':memory:')
    const resized = row({ geometry: { cols: 173, rows: 47 } })
    await s.sessions.upsertSession(fixtureWriteScope(), resized)
    expect(await s.sessions.loadSessions()).toEqual([resized])
    await s.close()
  })

  it('round-trips who named the session (#490) — and reads a rogue source as nobody', async () => {
    const s = await openTestStore(':memory:')
    // The distinction the agent-title refusal rests on: a name is not enough, the
    // SOURCE has to survive the write → restart → read cycle.
    const user = row({ id: asSessionId('u'), name: 'Merge lock lease expiry', nameSource: 'user' })
    const agent = row({ id: asSessionId('a'), name: 'Session title slot', nameSource: 'agent' })
    await s.sessions.upsertSession(fixtureWriteScope(), user)
    await s.sessions.upsertSession(fixtureWriteScope(), agent)
    // `loadSessions` orders by `created_at ASC, id ASC` (one order on both engines):
    // the two share a created_at, so 'a' comes first.
    expect(await s.sessions.loadSessions()).toEqual([agent, user])

    // A value that is neither must never read back as one that could out-rank the
    // user — an unknown source degrades to "nobody named it".
    await s.sessions.upsertSession(fixtureWriteScope(), {
      ...user,
      nameSource: 'root',
    } as unknown as SessionRow)
    expect((await s.sessions.loadSessions()).find((r) => r.id === 'u')?.nameSource).toBeNull()
    await s.close()
  })

  it('round-trips #285 workflow pass-through metadata verbatim (never interpreted)', async () => {
    const s = await openTestStore(':memory:')
    const r = row({
      workflowRunId: 'run_9',
      workflowStepId: 'step_3',
    })
    await s.sessions.upsertSession(fixtureWriteScope(), r)
    expect(await s.sessions.loadSessions()).toEqual([r])
    await s.close()
  })

  it('round-trips the agent profile a session started from (POD-6107)', async () => {
    const s = await openTestStore(':memory:')
    const r = row({ agentProfileId: 'agp_seed_review' })
    await s.sessions.upsertSession(fixtureWriteScope(), r)
    expect(await s.sessions.loadSessions()).toEqual([r])
    await s.close()
  })

  it('hides issue-deleted session tombstones and restores them as exited records', async () => {
    const store = await openTestStore(':memory:')
    const deletedAt = '2026-07-13T10:00:00.000Z'
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({ issueId: asIssueId('iss_1'), status: 'live' }),
    )

    await store.sessions.softDeleteForIssue(
      fixtureWriteScope(),
      ['id-1'],
      asIssueId('iss_1'),
      deletedAt,
    )
    expect(await store.sessions.loadSessions()).toEqual([])
    // The delete killed the process, so the row records that exit (POD-4634):
    // no daemon agentExit will ever reach a session already out of the map.
    expect(await store.sessions.loadDeletedSessionsForIssue(asIssueId('iss_1'))).toEqual([
      row({
        issueId: asIssueId('iss_1'),
        status: 'exited',
        stoppedAt: deletedAt,
        stopReason: 'forced',
        deletedAt,
        deletionSource: 'issue',
        deletedByIssueId: asIssueId('iss_1'),
      }),
    ])

    await store.sessions.restoreDeletedForIssue(fixtureWriteScope(), asIssueId('iss_1'))
    expect(await store.sessions.loadDeletedSessionsForIssue(asIssueId('iss_1'))).toEqual([])
    expect(await store.sessions.loadSessions()).toEqual([
      row({
        issueId: asIssueId('iss_1'),
        status: 'exited',
        stoppedAt: deletedAt,
        stopReason: 'forced',
      }),
    ])
    await store.close()
  })

  it('records the kill of every running status, and leaves an already-parked row as it stopped (POD-4634)', async () => {
    const store = await openTestStore(':memory:')
    const deletedAt = '2026-07-13T12:00:00.000Z'
    const parkedAt = '2026-07-13T09:00:00.000Z'
    const running = ['starting', 'live'] as const
    for (const [i, status] of running.entries())
      await store.sessions.upsertSession(
        fixtureWriteScope(),
        row({ id: asSessionId(`run-${i}`), durableLabel: `podium-run-${i}`, status }),
      )
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({
        id: asSessionId('parked'),
        durableLabel: 'podium-parked',
        status: 'hibernated',
        stoppedAt: parkedAt,
        stopReason: 'self',
      }),
    )
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({
        id: asSessionId('dead'),
        durableLabel: 'podium-dead',
        status: 'exited',
        exitCode: 3,
        stoppedAt: parkedAt,
        stopReason: 'exited',
      }),
    )

    await store.sessions.softDeleteSessions(
      fixtureWriteScope(),
      ['run-0', 'run-1', 'run-2', 'parked', 'dead'],
      deletedAt,
      'standalone',
    )

    const byId = new Map(
      (await store.sessions.loadDeletedSessions()).map((r) => [r.id as string, r]),
    )
    for (const i of running.keys())
      expect(byId.get(`run-${i}`)).toMatchObject({
        status: 'exited',
        stoppedAt: deletedAt,
        stopReason: 'forced',
        deletedAt,
      })
    expect(byId.get('parked')).toMatchObject({
      status: 'hibernated',
      stoppedAt: parkedAt,
      stopReason: 'self',
      deletedAt,
    })
    expect(byId.get('dead')).toMatchObject({
      status: 'exited',
      exitCode: 3,
      stoppedAt: parkedAt,
      stopReason: 'exited',
      deletedAt,
    })
    await store.close()
  })

  it('keeps standalone session tombstones out of active loads and issue restoration', async () => {
    const store = await openTestStore(':memory:')
    const deletedAt = '2026-07-13T11:00:00.000Z'
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({ issueId: asIssueId('iss_1'), status: 'live' }),
    )
    await store.sessions.addPin(firstAdminMemberId(), 'panel', 'id-1', '2026-11-08T00:00:00.000Z')
    await store.sessions.setDraft(asSessionId('id-1'), 'recoverable input')
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('id-1'),
      null,
    )
    await store.sessions.setTabOrder(firstAdminMemberId(), '/proj', ['id-1'])

    await store.sessions.softDeleteSessions(fixtureWriteScope(), ['id-1'], deletedAt, 'standalone')

    expect(await store.sessions.loadSessions()).toEqual([])
    expect(await store.sessions.loadDeletedSessions()).toEqual([
      row({
        issueId: asIssueId('iss_1'),
        status: 'exited',
        stoppedAt: deletedAt,
        stopReason: 'forced',
        deletedAt,
        deletionSource: 'standalone',
      }),
    ])
    expect(await store.sessions.loadDeletedSessionsForIssue(asIssueId('iss_1'))).toEqual([])
    expect((await pinsOf(store.sessions, firstAdminMemberId())).panels).toEqual(['id-1'])
    expect(await store.sessions.loadDrafts()).toEqual({ 'id-1': 'recoverable input' })
    expect(await store.sessions.listSnoozes(firstAdminMemberId())).toEqual({ 'id-1': null })
    expect(await tabOrdersOf(store.sessions, firstAdminMemberId())).toEqual({
      '/proj': ['id-1'],
    })

    await store.sessions.restoreDeletedForIssue(fixtureWriteScope(), asIssueId('iss_1'))
    expect(await store.sessions.loadSessions()).toEqual([])
    expect(await store.sessions.loadDeletedSessions()).toHaveLength(1)
    await store.close()
  })

  it('round-trips resume metadata', async () => {
    const store = await openTestStore(':memory:')
    const r = row({
      id: asSessionId('id-2'),
      originKind: 'resume',
      conversationId: 'c9',
      resumeKind: 'codex-thread',
      resumeValue: 't9',
      durableLabel: 'podium-id-2',
    })
    await store.sessions.upsertSession(fixtureWriteScope(), r)
    expect(await store.sessions.loadSessions()).toEqual([r])
    await store.close()
  })

  it('round-trips the activity timestamps (output/input/resumed)', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({
        id: asSessionId('s1'),
        durableLabel: 'podium-s1',
        lastOutputAt: '2026-06-29T01:00:00.000Z',
        lastInputAt: '2026-06-29T02:00:00.000Z',
        lastResumedAt: '2026-06-29T03:00:00.000Z',
      }),
    )
    const [r] = await store.sessions.loadSessions()
    expect(r?.lastOutputAt).toBe('2026-06-29T01:00:00.000Z')
    expect(r?.lastInputAt).toBe('2026-06-29T02:00:00.000Z')
    expect(r?.lastResumedAt).toBe('2026-06-29T03:00:00.000Z')
    await store.close()
  })

  it('reads null activity timestamps for a row that never had them', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({ id: asSessionId('s2'), durableLabel: 'podium-s2' }),
    )
    const [r] = await store.sessions.loadSessions()
    expect(r?.lastOutputAt).toBeNull()
    expect(r?.lastInputAt).toBeNull()
    expect(r?.lastResumedAt).toBeNull()
    await store.close()
  })

  it('round-trips spawnedBy provenance (issue #60)', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({ id: asSessionId('s1'), durableLabel: 'podium-s1', spawnedBy: 'issue:iss_9' }),
    )
    expect((await store.sessions.loadSessions())[0]?.spawnedBy).toBe('issue:iss_9')
    await store.close()
  })

  it('round-trips the native login-shell purpose', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({
        id: asSessionId('login-shell'),
        durableLabel: 'podium-login-shell',
        agentKind: 'shell',
        loginHarness: 'codex',
      }),
    )
    expect((await store.sessions.loadSessions())[0]?.loginHarness).toBe('codex')
    await store.close()
  })

  // POD-2392: `conversation_binding` is what lets a dead, ref-less agent be
  // started again instead of only deleted, so its write rules ARE the safety
  // property — a stale writer must not be able to un-prove a conversation, and a
  // row from before the column must not read as proof of anything.
  it('round-trips the conversation-binding claim', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({ id: asSessionId('s1'), durableLabel: 'podium-s1', conversationBinding: 'never' }),
    )
    expect((await store.sessions.loadSessions())[0]?.conversationBinding).toBe('never')
    await store.close()
  })

  it('refuses to walk a bound conversation back to never', async () => {
    const store = await openTestStore(':memory:')
    const base = row({ id: asSessionId('s1'), durableLabel: 'podium-s1' })
    await store.sessions.upsertSession(fixtureWriteScope(), {
      ...base,
      conversationBinding: 'bound',
    })
    // A later writer holding a stale copy of the session — a status flush, a
    // rename, a reattach — persists the whole row, `never` and all.
    await store.sessions.upsertSession(fixtureWriteScope(), {
      ...base,
      conversationBinding: 'never',
    })
    await store.sessions.upsertSession(fixtureWriteScope(), { ...base, conversationBinding: null })
    expect((await store.sessions.loadSessions())[0]?.conversationBinding).toBe('bound')
    await store.close()
  })

  it('reads a rogue conversation-binding value as no claim, not as proof', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({
        id: asSessionId('s1'),
        durableLabel: 'podium-s1',
        // Not in the union: an older/newer writer, or a hand-edited row.
        conversationBinding: 'maybe' as never,
      }),
    )
    expect((await store.sessions.loadSessions())[0]?.conversationBinding).toBeNull()
    await store.close()
  })

  it('reads spawnedBy as null on a legacy row that never had it', async () => {
    const store = await openTestStore(':memory:')
    // A row written without the field (the pre-#60 write shape) reads back null.
    const { spawnedBy: _omit, ...legacy } = row({
      id: asSessionId('s2'),
      durableLabel: 'podium-s2',
    })
    await store.sessions.upsertSession(fixtureWriteScope(), legacy)
    expect((await store.sessions.loadSessions())[0]?.spawnedBy).toBeNull()
    await store.close()
  })

  // Email-style read state (issue #124): read_at persists like the other additive columns.
  // (A separate schema-PRAGMA "column exists" test was dropped as redundant — this
  // round-trip already fails if the column is missing. POD-619.)
  it('round-trips stoppedAt and stopReason', async () => {
    const store = await openTestStore(':memory:')
    const stopped = row({
      stoppedAt: '2026-07-18T12:00:00.000Z',
      stopReason: 'forced',
    })
    await store.sessions.upsertSession(fixtureWriteScope(), stopped)
    expect(await store.sessions.loadSessions()).toEqual([stopped])
    await store.close()
  })

  // POD-6858 Task 11: a server restart keeps the mode the harness reported and
  // what the last launch could not meet, so the notices and the chip survive.
  it('round-trips the harness-reported mode and the launch report', async () => {
    const store = await openTestStore(':memory:')
    const launched = row({
      observedMode: 'default',
      launchPosture: {
        requestedMode: 'auto',
        unmet: [
          { requirement: 'podium-cli', reason: 'this engine takes no allow rule per launch' },
        ],
      },
    })
    await store.sessions.upsertSession(fixtureWriteScope(), launched)
    expect(await store.sessions.loadSessions()).toEqual([launched])
    await store.close()
  })

  // POD-1076: read state is no longer a session COLUMN, so this stopped being a
  // round-trip of the row and became one of the per-user table. The
  // never-opened case is now an ABSENT ROW rather than a null column, which is
  // the single-spelling rule the repository enforces.
  it('round-trips per-user readAt; a session this user never opened has NO row', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({ id: asSessionId('s_read'), durableLabel: 'podium-s_read' }),
    )
    await store.sessions.upsertSession(
      fixtureWriteScope(),
      row({ id: asSessionId('s_unread'), durableLabel: 'podium-s_unread' }),
    )
    await store.sessions.markSessionRead(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s_read'),
      '2026-07-07T00:00:00.000Z',
    )

    expect(await store.sessions.getReadAt(firstAdminMemberId(), asSessionId('s_read'))).toBe(
      '2026-07-07T00:00:00.000Z',
    )
    expect(await store.sessions.getReadAt(firstAdminMemberId(), asSessionId('s_unread'))).toBeNull()
    expect(await store.sessions.listReadAt(firstAdminMemberId())).toEqual({
      s_read: '2026-07-07T00:00:00.000Z',
    })

    // ANOTHER user's slice is empty for the SAME session — the property the
    // re-key exists for. Two users, one session, two answers.
    expect(await store.sessions.getReadAt(asUserId('user:other'), asSessionId('s_read'))).toBeNull()
    expect(await store.sessions.listReadAt(asUserId('user:other'))).toEqual({})

    // markUnread DELETES rather than nulling, so absence keeps its one meaning.
    await store.sessions.markSessionUnread(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s_read'),
    )
    expect(await store.sessions.listReadAt(firstAdminMemberId())).toEqual({})

    // A per-user WRITE with no identity fails CLOSED — it never falls back to an
    // operator. Reads tolerate an unknown user (an empty slice is the truth).
    await expect(
      store.sessions.markSessionRead(
        fixtureWriteScope(),
        asUserId(''),
        asSessionId('s_read'),
        '2026-07-01T00:00:00.000Z',
      ),
    ).rejects.toThrow(/no user id/)
    await store.close()
  })
})

describe('SessionStore drafts', () => {
  it('round-trips, overwrites, and clears a draft on empty text', async () => {
    const file = await tmpDbPath()
    const a = await openTestStore(file)
    await a.sessions.setDraft(asSessionId('sess'), 'half typed')
    await a.sessions.setDraft(asSessionId('sess'), 'half typed and more') // overwrite, not append
    await a.close()

    const b = await openTestStore(file) // survives a "restart"
    expect(await b.sessions.loadDrafts()).toEqual({ sess: 'half typed and more' })
    await b.sessions.setDraft(asSessionId('sess'), '') // composer cleared on send
    expect(await b.sessions.loadDrafts()).toEqual({})
    await b.close()
  })

  it('exposes draft edit times: setDraft returns the timestamp (undefined on clear) and loadDraftTimes round-trips it', async () => {
    const store = await openTestStore(':memory:')
    const at = await store.sessions.setDraft(asSessionId('sess'), 'typing')
    expect(typeof at).toBe('string')
    expect(await store.sessions.loadDraftTimes()).toEqual({ sess: at })
    expect(await store.sessions.setDraft(asSessionId('sess'), '')).toBeUndefined()
    expect(await store.sessions.loadDraftTimes()).toEqual({})
    await store.close()
  })

  it('drops a session draft when the session is deleted', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(fixtureWriteScope(), row())
    await store.sessions.setDraft(asSessionId('id-1'), 'work in progress')
    await store.sessions.purgeSession(fixtureWriteScope(), asSessionId('id-1'))
    expect(await store.sessions.loadDrafts()).toEqual({})
    await store.close()
  })

  it('ignores a blank session id', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.setDraft(asSessionId('  '), 'orphan')
    expect(await store.sessions.loadDrafts()).toEqual({})
    await store.close()
  })
})

// The 'SessionStore schema migration' tests (in-process upgrade of v1/v5 legacy
// databases) were removed with the legacy migration chain: an
// old-format database is upgraded by running a pre-drizzle Podium build first,
// not in-process.

describe('SessionStore pins', () => {
  it('starts empty, adds, dedupes, lists by kind oldest first, and removes', async () => {
    const store = await openTestStore(':memory:')
    expect(await pinsOf(store.sessions, firstAdminMemberId())).toEqual({
      panels: [],
      worktrees: [],
      repos: [],
    })

    await store.sessions.addPin(firstAdminMemberId(), 'repo', '/repo/b', '2026-11-08T00:00:00.000Z')
    await store.sessions.addPin(
      firstAdminMemberId(),
      'worktree',
      '/repo/b-feature',
      '2026-11-08T00:00:00.000Z',
    )
    await store.sessions.addPin(
      firstAdminMemberId(),
      'panel',
      'session-2',
      '2026-11-08T00:00:00.000Z',
    )
    await store.sessions.addPin(firstAdminMemberId(), 'repo', '/repo/a', '2026-11-08T00:00:00.000Z')
    await store.sessions.addPin(firstAdminMemberId(), 'repo', '/repo/b', '2026-11-08T00:00:00.000Z')

    expect(await pinsOf(store.sessions, firstAdminMemberId())).toEqual({
      panels: ['session-2'],
      worktrees: ['/repo/b-feature'],
      // Oldest first; pins made at one instant in key order (POD-7024: the same on both engines).
      repos: ['/repo/a', '/repo/b'],
    })

    await store.sessions.removePin(firstAdminMemberId(), 'repo', '/repo/b')
    expect(await pinsOf(store.sessions, firstAdminMemberId())).toEqual({
      panels: ['session-2'],
      worktrees: ['/repo/b-feature'],
      repos: ['/repo/a'],
    })
    await store.close()
  })

  it('removes a panel pin when the session is deleted', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(fixtureWriteScope(), row({ id: asSessionId('session-1') }))
    await store.sessions.addPin(
      firstAdminMemberId(),
      'panel',
      'session-1',
      '2026-11-08T00:00:00.000Z',
    )

    await store.sessions.purgeSession(fixtureWriteScope(), asSessionId('session-1'))

    expect(await pinsOf(store.sessions, firstAdminMemberId())).toEqual({
      panels: [],
      worktrees: [],
      repos: [],
    })
    await store.close()
  })
})

describe('SessionStore snoozes', () => {
  it('starts empty, sets until-next-message (null) and timed, overwrites, and clears', async () => {
    const store = await openTestStore(':memory:')
    expect(await store.sessions.listSnoozes(firstAdminMemberId())).toEqual({})

    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s1'),
      null,
    )
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s2'),
      '2999-01-01T05:00:00.000Z',
    )
    expect(await store.sessions.listSnoozes(firstAdminMemberId(), 0)).toEqual({
      s1: null,
      s2: '2999-01-01T05:00:00.000Z',
    })

    // overwrite s1 with a timed value
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s1'),
      '2999-01-01T05:00:00.000Z',
    )
    expect((await store.sessions.listSnoozes(firstAdminMemberId(), 0)).s1).toBe(
      '2999-01-01T05:00:00.000Z',
    )

    await store.sessions.clearSnooze(fixtureWriteScope(), firstAdminMemberId(), asSessionId('s1'))
    expect(await store.sessions.listSnoozes(firstAdminMemberId(), 0)).toEqual({
      s2: '2999-01-01T05:00:00.000Z',
    })
    await store.close()
  })

  it('lazily drops a timed snooze whose deadline has passed; keeps null forever', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('past'),
      '2000-01-01T00:00:00.000Z',
    )
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('forever'),
      null,
    )
    const now = Date.parse('2026-06-19T00:00:00.000Z')
    expect(await store.sessions.listSnoozes(firstAdminMemberId(), now)).toEqual({ forever: null })
    // the expired row was deleted, not just filtered
    expect(await store.sessions.listSnoozes(firstAdminMemberId(), 0)).toEqual({ forever: null })
    await store.close()
  })

  it('removes a snooze when the session is deleted', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(fixtureWriteScope(), row({ id: asSessionId('s1') }))
    await store.sessions.setSnooze(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asSessionId('s1'),
      null,
    )
    await store.sessions.purgeSession(fixtureWriteScope(), asSessionId('s1'))
    expect(await store.sessions.listSnoozes(firstAdminMemberId(), 0)).toEqual({})
    await store.close()
  })
})

// Agent action offers.
describe('SessionStore offers', () => {
  const OFFER = {
    message: 'Tests are red on main',
    actions: [{ label: 'Fix them', prompt: 'Please fix the failing tests' }],
    createdAt: '2026-07-16T00:00:00.000Z',
  }

  it('starts empty, sets/round-trips an offer, replaces it, and clears', async () => {
    const store = await openTestStore(':memory:')
    expect(await store.sessions.listOffers()).toEqual({})

    await store.sessions.setOffer(fixtureWriteScope(), asSessionId('s1'), OFFER)
    expect(await store.sessions.listOffers()).toEqual({ s1: OFFER })

    // A subsequent offer replaces the previous one.
    const next = { message: 'Ready to land', actions: [], createdAt: '2026-07-01T00:00:02.000Z' }
    await store.sessions.setOffer(fixtureWriteScope(), asSessionId('s1'), next)
    expect(await store.sessions.listOffers()).toEqual({ s1: next })

    await store.sessions.clearOffer(fixtureWriteScope(), asSessionId('s1'))
    expect(await store.sessions.listOffers()).toEqual({})
    await store.close()
  })

  // A json column on Postgres refuses the corrupt text at the write: SQLite only.
  it.skipIf(testStoreEngine() === 'pg')(
    'drops a row with corrupt JSON actions instead of throwing',
    async () => {
      const store = await openTestStore(':memory:')
      await store.sessions.setOffer(fixtureWriteScope(), asSessionId('good'), OFFER)
      // Simulate a corrupt persisted row.
      await storeSql(store).run(
        sql`UPDATE offers SET actions = ${'{not json'} WHERE session_id = ${'good'}`,
      )
      expect(await store.sessions.listOffers()).toEqual({})
      await store.close()
    },
  )

  it('removes an offer when the session is purged', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(fixtureWriteScope(), row({ id: asSessionId('s1') }))
    await store.sessions.setOffer(fixtureWriteScope(), asSessionId('s1'), OFFER)
    await store.sessions.purgeSession(fixtureWriteScope(), asSessionId('s1'))
    expect(await store.sessions.listOffers()).toEqual({})
    await store.close()
  })
})

describe('SessionStore tab order', () => {
  it('starts empty, upserts per worktree, and clears on an empty list', async () => {
    const store = await openTestStore(':memory:')
    expect(await tabOrdersOf(store.sessions, firstAdminMemberId())).toEqual({})

    await store.sessions.setTabOrder(firstAdminMemberId(), '/repo/a', ['s1', 's2'])
    await store.sessions.setTabOrder(firstAdminMemberId(), '/repo/b', ['s9'])
    await store.sessions.setTabOrder(firstAdminMemberId(), '/repo/a', ['s2', 's1'])
    expect(await tabOrdersOf(store.sessions, firstAdminMemberId())).toEqual({
      '/repo/a': ['s2', 's1'],
      '/repo/b': ['s9'],
    })

    await store.sessions.setTabOrder(firstAdminMemberId(), '/repo/b', [])
    expect(await tabOrdersOf(store.sessions, firstAdminMemberId())).toEqual({
      '/repo/a': ['s2', 's1'],
    })
    await store.close()
  })

  it('rejects an empty worktree path', async () => {
    const store = await openTestStore(':memory:')
    await expect(store.sessions.setTabOrder(firstAdminMemberId(), '  ', ['s1'])).rejects.toThrow(
      'worktree path is empty',
    )
    await store.close()
  })

  it('persists across instances on the same file', async () => {
    const file = await tmpDbPath()
    const a = await openTestStore(file)
    await a.sessions.setTabOrder(firstAdminMemberId(), '/repo/a', ['s2', 's1'])
    await a.close()
    const b = await openTestStore(file)
    expect(await tabOrdersOf(b.sessions, firstAdminMemberId())).toEqual({
      '/repo/a': ['s2', 's1'],
    })
    await b.close()
  })

  it('scrubs a session from every order when it is deleted', async () => {
    const store = await openTestStore(':memory:')
    await store.sessions.upsertSession(fixtureWriteScope(), row({ id: asSessionId('s1') }))
    await store.sessions.setTabOrder(firstAdminMemberId(), '/repo/a', ['s2', 's1'])
    await store.sessions.setTabOrder(firstAdminMemberId(), '/repo/b', ['s1'])

    await store.sessions.purgeSession(fixtureWriteScope(), asSessionId('s1'))

    expect(await tabOrdersOf(store.sessions, firstAdminMemberId())).toEqual({
      '/repo/a': ['s2'],
    })
    await store.close()
  })
})

describe('settings', () => {
  it('returns defaults when nothing was ever saved', async () => {
    const store = await openTestStore(':memory:')
    const s = await store.settings.getSettings()
    expect(s.roles.coding.accountId).toBe('') // '' = the role's default (claude-code)
    expect(s.roles.background.model).toBe('google/gemini-2.5-flash')
    expect(s.hibernation.memoryPct).toBe(80)
    expect(s.hibernation.maxIdleSessions).toBe(8)
    await store.close()
  })

  it('accepts zero as the idle-session target and rejects negative targets', async () => {
    const store = await openTestStore(':memory:')
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({
      ...settings,
      hibernation: { ...settings.hibernation, maxIdleSessions: 0 },
    })
    expect((await store.settings.getSettings()).hibernation.maxIdleSessions).toBe(0)
    expect(() => {
      PodiumSettings.parse({
        ...settings,
        hibernation: { ...settings.hibernation, maxIdleSessions: -1 },
      })
    }).toThrow()
    await store.close()
  })

  it('round-trips an explicit unlimited idle-session target', async () => {
    const file = await tmpDbPath()
    const a = await openTestStore(file)
    const settings = await a.settings.getSettings()
    await a.settings.setSettings({
      ...settings,
      hibernation: { ...settings.hibernation, maxIdleSessions: null },
    })
    await a.close()
    const b = await openTestStore(file)
    expect((await b.settings.getSettings()).hibernation.maxIdleSessions).toBeNull()
    await b.close()
  })

  it('round-trips a saved blob and fills missing keys forward', async () => {
    const file = await tmpDbPath()
    const a = await openTestStore(file)
    const s = await a.settings.getSettings()
    await a.settings.setSettings({
      ...s,
      roles: {
        ...s.roles,
        coding: { ...s.roles.coding, accountId: asAccountId('native:codex'), model: 'gpt-5-codex' },
      },
      hibernation: { ...s.hibernation, memoryPct: 90 },
    })
    await a.close()
    const b = await openTestStore(file)
    const loaded = await b.settings.getSettings()
    expect(loaded.roles.coding.accountId).toBe('native:codex')
    expect(loaded.roles.coding.model).toBe('gpt-5-codex')
    expect(loaded.hibernation.memoryPct).toBe(90)
    // untouched sections keep their defaults
    expect(loaded.notifications.web).toBe(true)
    await b.close()
  })
})

describe('conversation index', () => {
  const conv = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    agentKind: 'claude-code',
    providerId: 'claude-jsonl',
    // The conversations row carries its machine now (no column default to lean on).
    machineId: TEST_MACHINE,
    title: `conv ${id}`,
    projectPath: '/src/app',
    updatedAt: '2026-06-12T08:00:00.000Z',
    ...over,
  })

  it('indexes discovered conversations and finds them by keyword', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('a', { title: 'fix the soft keyboard profiles' }),
      conv('b', { title: 'memory chip breakdown' }),
    ])
    const hits = await store.conversations.index.search({ query: 'keyboard' })
    expect(hits.map((h) => h.id)).toEqual(['a'])
    await store.close()
  })

  it('prefix-matches partial words', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('a', { title: 'podium relay endpoint' }),
    ])
    expect((await store.conversations.index.search({ query: 'rela' })).map((h) => h.id)).toEqual([
      'a',
    ])
    await store.close()
  })

  it('filters by projectPath subtree and browses by recency on empty query', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('old', { updatedAt: '2026-06-01T00:00:00.000Z' }),
      conv('new', { updatedAt: '2026-06-12T00:00:00.000Z' }),
      conv('other', { projectPath: '/src/zzz' }),
    ])
    const hits = await store.conversations.index.search({ projectPath: '/src/app' })
    expect(hits.map((h) => h.id)).toEqual(['new', 'old'])
    await store.close()
  })

  it('excludes subagent (sidechain) conversations from the resume picker', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('top', { title: 'fix the parser' }),
      conv('sub', { title: 'fix the parser subagent', parentConversationId: 'top' }),
    ])
    // Empty-query browse: only the top-level session.
    expect((await store.conversations.index.search({})).map((h) => h.id)).toEqual(['top'])
    // Keyword search: the subagent matches the term but is still filtered out.
    expect((await store.conversations.index.search({ query: 'parser' })).map((h) => h.id)).toEqual([
      'top',
    ])
    await store.close()
  })

  it('orders search results by recency, not relevance (matches claude --resume)', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('older', { title: 'relay endpoint fix', updatedAt: '2026-06-01T00:00:00.000Z' }),
      conv('newer', { title: 'relay endpoint retry', updatedAt: '2026-06-12T00:00:00.000Z' }),
    ])
    // Both match "relay endpoint"; the more recently-active one comes first.
    expect(
      (await store.conversations.index.search({ query: 'relay endpoint' })).map((h) => h.id),
    ).toEqual(['newer', 'older'])
    await store.close()
  })

  it('refuses metadata for an undiscovered conversation without creating a row', async () => {
    const store = await openTestStore(':memory:')
    try {
      await expect(
        store.conversations.index.setMeta(fixtureWriteScope(), 'undiscovered', { name: 'Name' }),
      ).rejects.toThrow('has not been reported by a daemon')
      expect(await store.conversations.index.search({})).toEqual([])
    } finally {
      await store.close()
    }
  })

  it('curation (name/summary) survives re-discovery and is searchable', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [conv('a')])
    await store.conversations.index.setMeta(fixtureWriteScope(), 'a', {
      name: 'Soft keyboard epic',
      summary: 'shipped; awaiting review',
    })
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('a', { title: 'renamed by discovery' }),
    ])
    const [hit] = await store.conversations.index.search({ query: 'epic' })
    expect(hit?.id).toBe('a')
    expect(hit?.name).toBe('Soft keyboard epic')
    expect(hit?.summary).toBe('shipped; awaiting review')
    await store.close()
  })

  it('deleteConversations removes the rows and keeps the FTS index consistent', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('a', { title: 'keep this keyboard one' }),
      conv('b', { title: 'remove this keyboard one' }),
    ])
    // Both match before the delete.
    expect(
      (await store.conversations.index.search({ query: 'keyboard' })).map((h) => h.id).sort(),
    ).toEqual(['a', 'b'])

    expect(
      await store.conversations.index.delete(fixtureWriteScope(), TEST_MACHINE, ['b']),
    ).toEqual(['b'])

    // Browse (empty query, table read) no longer lists the deleted row...
    expect((await store.conversations.index.search({})).map((h) => h.id)).toEqual(['a'])
    // ...and the FTS index dropped it too (the DELETE trigger keeps it in sync),
    // so a keyword search returns only the survivor — no stale match for 'b'.
    expect(
      (await store.conversations.index.search({ query: 'keyboard' })).map((h) => h.id),
    ).toEqual(['a'])
    await store.close()
  })

  it('deleteConversations reaches only rows indexed under the reporting machine (POD-4628)', async () => {
    const store = await openTestStore(':memory:')
    const other = asMachineId('other-machine')
    await store.conversations.index.upsert(fixtureWriteScope(), [
      conv('mine'),
      conv('theirs', { machineId: other }),
    ])
    expect(
      await store.conversations.index.delete(fixtureWriteScope(), TEST_MACHINE, [
        'mine',
        'theirs',
        'unknown',
      ]),
    ).toEqual(['mine'])
    expect((await store.conversations.index.search({})).map((h) => h.id)).toEqual(['theirs'])
    await store.close()
  })

  it('deleteConversations is a no-op on an empty id list', async () => {
    const store = await openTestStore(':memory:')
    await store.conversations.index.upsert(fixtureWriteScope(), [conv('a')])
    expect(await store.conversations.index.delete(fixtureWriteScope(), TEST_MACHINE, [])).toEqual(
      [],
    )
    expect((await store.conversations.index.search({})).map((h) => h.id)).toEqual(['a'])
    await store.close()
  })
})

describe('SessionStore superagent threads', () => {
  it('creates a default global thread and scopes messages by thread', async () => {
    const s = await openTestStore(':memory:')
    expect(
      (await s.superagent.listSuperagentThreads(firstAdminMemberId())).some(
        (t) => t.id === 'global',
      ),
    ).toBe(true)
    await s.superagent.appendSuperagentMessage(asThreadId('global'), {
      role: 'user',
      content: 'hi',
    })
    await s.superagent.upsertSuperagentThread({
      ownerUserId: firstAdminMemberId(),
      id: 'btw_x',
      kind: 'btw',
      originSessionId: asSessionId('x'),
    })
    await s.superagent.appendSuperagentMessage(asThreadId('btw_x'), {
      role: 'user',
      content: 'ctx',
    })
    expect((await s.superagent.loadSuperagentMessages('global')).map((m) => m.content)).toEqual([
      'hi',
    ])
    expect((await s.superagent.loadSuperagentMessages('btw_x')).map((m) => m.content)).toEqual([
      'ctx',
    ])
    await s.close()
  })
  it('defaults message ops to the global thread', async () => {
    const s = await openTestStore(':memory:')
    await s.superagent.appendSuperagentMessage(asThreadId('global'), {
      role: 'user',
      content: 'legacy',
    })
    expect((await s.superagent.loadSuperagentMessages()).map((m) => m.content)).toEqual(['legacy'])
    await s.close()
  })
  it('stores and reads a btw watermark', async () => {
    const s = await openTestStore(':memory:')
    await s.superagent.upsertSuperagentThread({
      ownerUserId: firstAdminMemberId(),
      id: 'btw_y',
      kind: 'btw',
      originSessionId: asSessionId('y'),
    })
    await s.superagent.setThreadWatermark('btw_y', 'item-42', '2026-06-16T08:00:00Z')
    const t = await s.superagent.getSuperagentThread('btw_y')
    expect(t?.watermarkItemId).toBe('item-42')
    expect(t?.watermarkTs).toBe('2026-06-16T08:00:00Z')
    await s.close()
  })
  it('clears only the targeted thread', async () => {
    const s = await openTestStore(':memory:')
    await s.superagent.appendSuperagentMessage(asThreadId('global'), { role: 'user', content: 'g' })
    await s.superagent.upsertSuperagentThread({
      ownerUserId: firstAdminMemberId(),
      id: 'btw_z',
      kind: 'btw',
      originSessionId: asSessionId('z'),
    })
    await s.superagent.appendSuperagentMessage(asThreadId('btw_z'), { role: 'user', content: 'z' })
    await s.superagent.clearSuperagentMessages('btw_z')
    expect((await s.superagent.loadSuperagentMessages('global')).length).toBe(1)
    expect((await s.superagent.loadSuperagentMessages('btw_z')).length).toBe(0)
    await s.close()
  })

  // A json column on Postgres refuses the corrupt text at the write: SQLite only.
  it.skipIf(testStoreEngine() === 'pg')(
    'tolerates a corrupt tool_calls column instead of dropping the whole thread',
    async () => {
      // One message with unparseable tool_calls must NOT throw out of the row map and
      // blank the entire thread's history — quarantine that field to undefined, keep
      // the message and the rest of the thread.
      const s = await openTestStore(':memory:')
      await s.superagent.appendSuperagentMessage(asThreadId('global'), {
        role: 'assistant',
        content: 'a',
      })
      await s.superagent.appendSuperagentMessage(asThreadId('global'), {
        role: 'assistant',
        content: 'b',
      })
      await storeSql(s).run(
        sql`UPDATE superagent_messages SET tool_calls = '{bad' WHERE content = 'a'`,
      )

      await s.superagent.loadSuperagentMessages('global')
      const msgs = await s.superagent.loadSuperagentMessages('global')
      expect(msgs.map((m) => m.content)).toEqual(['a', 'b'])
      expect(msgs[0]?.toolCalls).toBeUndefined()
      await s.close()
    },
  )
})
