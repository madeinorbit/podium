import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asRepoId,
  firstAdminMemberId,
  integrationReceiptMatches,
} from '@podium/model'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { SessionStore } from './store'
import type { RootIntegrationReceiptStore } from './store/issue-integration'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { storeSql } from './test-support/store-sql'

const T0 = '2026-08-12T09:00:00.000Z'
const T1 = '2026-08-12T09:01:00.000Z'

/**
 * SQLite's receipt triggers, probed with raw statements: `probe` runs on SQLite only.
 * Postgres has no triggers; its guarded writes carry the rules (`store/immutability-census.test.ts`)
 * and `store/immutability-census.test.ts` proves no definition can break them (POD-6986).
 */
function onSqliteTriggers(probe: () => void): void {
  if (testStoreEngine() === 'sqlite') probe()
}

const base = () => ({
  id: asIssueId('iss_1'),
  repoPath: '/r',
  seq: 1,
  title: 'Fix login',
  description: 'desc',
  ownerUserId: firstAdminMemberId(),
  visibility: 'personal' as const,
  createdByActor: firstAdminMemberId(),
  createdByOnBehalfOf: firstAdminMemberId(),
  stage: 'backlog',
  worktreePath: null,
  branch: null,
  parentBranch: 'main',
  defaultAgent: 'claude-code',
  defaultModel: 'auto',
  defaultEffort: 'auto',
  machineId: asMachineId('machine-1'),
  linearId: null,
  linearIdentifier: null,
  linearUrl: null,
  activityNotes: null,
  notesUpdatedAt: null,
  suggestedStage: null,
  suggestedReason: null,
  blockedBy: [] as string[],
  dependencyNote: null,
  prUrl: null,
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
  pinned: false,
  estimateMin: null,
  needsHuman: false,
  humanQuestion: null,
  createdAt: T0,
  updatedAt: T0,
  archived: false,
})

describe('store issues', () => {
  it('round-trips an issue', async () => {
    const s = await openTestStore(':memory:')
    await s.issues.upsertIssue(fixtureWriteScope(), base())
    const got = await s.issues.getIssue('iss_1')
    expect(got?.title).toBe('Fix login')
    expect(got?.worktreePath).toBeNull()
    expect(got?.blockedBy).toEqual([])
    expect(got?.archived).toBe(false)
  })

  it('updates on conflict and preserves JSON blockedBy', async () => {
    const s = await openTestStore(':memory:')
    await s.issues.upsertIssue(fixtureWriteScope(), base())
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      stage: 'planning',
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      blockedBy: ['iss_2'],
    })
    const got = await s.issues.getIssue('iss_1')
    expect(got?.stage).toBe('planning')
    expect(got?.worktreePath).toBe('/r/wt')
    expect(got?.blockedBy).toEqual(['iss_2'])
  })

  it('lists by repo and increments seq per repo_id', async () => {
    const s = await openTestStore(':memory:')
    // A repo path resolves only through a machine that REPORTED it (2b803efb5):
    // the rows' own machine reports both.
    for (const repo of ['/r', '/other']) await s.repos.addRepo(repo, asMachineId('machine-1'))
    const rid = async (p: string) => await s.repos.resolveRepoIdForPath(p)
    expect(await s.issues.nextIssueSeq(await rid('/r'))).toBe(1)
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('a'),
      repoPath: '/r',
      seq: 1,
    })
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('b'),
      repoPath: '/r',
      seq: 2,
    })
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('c'),
      repoPath: '/other',
      seq: 1,
    })
    expect(await s.issues.nextIssueSeq(await rid('/r'))).toBe(3)
    expect(await s.issues.nextIssueSeq(await rid('/other'))).toBe(2)
    expect((await s.issues.listIssueRows('/r')).map((i) => i.id).sort()).toEqual(['a', 'b'])
    expect((await s.issues.listIssueRows()).length).toBe(3)
  })

  it('allocates seq per repo_id — shared across checkout paths of one origin (#140)', async () => {
    const s = await openTestStore(':memory:')
    const repoId = asRepoId('repo_shared_origin')
    // Two checkouts of the SAME repo at DIFFERENT paths (e.g. two machines).
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('a'),
      repoPath: '/home/alice/proj',
      repoId,
      seq: 1,
    })
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('b'),
      repoPath: '/home/bob/proj',
      repoId,
      seq: 2,
    })
    // One repo_id → one sequence; the next number is 3, not a per-path duplicate.
    expect(await s.issues.nextIssueSeq(repoId)).toBe(3)
  })

  it('rejects colliding (repo_id, seq) at the SQL layer — UNIQUE index from migration 005 (#140)', async () => {
    // On this branch collisions are unrepresentable through the facade: migration
    // 005 installed UNIQUE(repo_id, seq), so the upsert itself throws and the #140
    // heal has nothing to do on a live DB.
    const s = await openTestStore(':memory:')
    const repoId = asRepoId('repo_dup')
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('m4'),
      repoPath: '/home/user/p',
      repoId,
      seq: 4,
    })
    await expect(
      s.issues.upsertIssue(fixtureWriteScope(), {
        ...base(),
        id: asIssueId('t4'),
        repoPath: '/home/till/p',
        repoId,
        seq: 4,
      }),
    ).rejects.toThrow()
    expect(await s.issues.renumberCollidingIssueSeqs()).toBe(0)
  })

  it('deletes', async () => {
    const s = await openTestStore(':memory:')
    await s.issues.upsertIssue(fixtureWriteScope(), base())
    await s.issues.deleteIssue('iss_1')
    expect(await s.issues.getIssue('iss_1')).toBeNull()
  })

  it('rejects an invalid stage on write but allows the auto defaultAgent sentinel', async () => {
    const s = await openTestStore(':memory:')
    await expect(
      s.issues.upsertIssue(fixtureWriteScope(), { ...base(), stage: 'bogus' }),
    ).rejects.toThrow(/stage/i)
    // 'auto' is a legal defaultAgent (AgentChoice sentinel) — it must NOT be rejected;
    // it is resolved to a concrete kind only at spawn time.
    await s.issues.upsertIssue(fixtureWriteScope(), { ...base(), defaultAgent: 'auto' })
  })

  it('normalizes a non-array blockedBy to [] on write', async () => {
    const s = await openTestStore(':memory:')
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      blockedBy: 'nope' as unknown as string[],
    })
    expect((await s.issues.getIssue('iss_1'))?.blockedBy).toEqual([])
  })

  // A json column on Postgres refuses non-JSON text, so this corruption exists only on SQLite.
  it.skipIf(testStoreEngine() === 'pg')(
    'tolerates a corrupt blocked_by column instead of crashing the whole load',
    async () => {
      // A row whose blocked_by holds non-JSON (legacy/externally-corrupted data) must
      // NOT throw out of mapIssueRow — that would abort listIssueRows, which runs in
      // IssueService's constructor at boot, crash-looping the server. Quarantine the
      // bad field (blockedBy -> []) and keep the row.
      const s = await openTestStore(':memory:')
      await s.issues.upsertIssue(fixtureWriteScope(), base())
      rawDb(s).prepare('UPDATE issues SET blocked_by = ? WHERE id = ?').run('{not json', 'iss_1')

      await s.issues.listIssueRows()
      expect((await s.issues.getIssue('iss_1'))?.blockedBy).toEqual([])
      expect((await s.issues.listIssueRows()).map((i) => i.id)).toContain('iss_1')
    },
  )

  it('quarantines a non-array blocked_by JSON value', async () => {
    const s = await openTestStore(':memory:')
    await s.issues.upsertIssue(fixtureWriteScope(), base())
    // Valid JSON, wrong shape (an object, not a string[]).
    await storeSql(s).run(sql`UPDATE issues SET blocked_by = ${'{"a":1}'} WHERE id = ${'iss_1'}`)
    expect((await s.issues.getIssue('iss_1'))?.blockedBy).toEqual([])
  })

  // POD-568 — the finished-work projection the auto-hibernate sweep orders by.
  it('names closed issues by stage, close reason and tombstone', async () => {
    const s = await openTestStore(':memory:')
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('open'),
      seq: 1,
      stage: 'in_progress',
    })
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('review'),
      seq: 2,
      stage: 'review',
    })
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('done'),
      seq: 3,
      stage: 'done',
    })
    // Closed for a reason WITHOUT reaching done — the half isIssueClosed exists for.
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('duped'),
      seq: 4,
      stage: 'backlog',
      closedReason: 'duplicate',
    })
    await s.issues.upsertIssue(fixtureWriteScope(), {
      ...base(),
      id: asIssueId('gone'),
      seq: 5,
      stage: 'planning',
    })
    await storeSql(s).run(sql`UPDATE issues SET deleted_at = ${T1} WHERE id = ${'gone'}`)

    expect(
      [
        ...(await s.issues.closedIssueIdsAmong([
          'open',
          'review',
          'done',
          'duped',
          'gone',
          'missing',
        ])),
      ].sort(),
    ).toEqual(['done', 'duped', 'gone'])
    expect([...(await s.issues.closedIssueIdsAmong(['open', 'done']))]).toEqual(['done'])
  })
})

describe('issue integration receipt store', () => {
  it('persists typed root integration receipts as immutable pre-admission proof', async () => {
    const file = join(
      mkdtempSync(join(tmpdir(), 'podium-root-integration-')),
      'issue-integration.db',
    )
    const childA = {
      issueId: asIssueId('iss_child_a'),
      approvedHeadSha: 'sha-a',
    }
    const childB = {
      issueId: asIssueId('iss_child_b'),
      approvedHeadSha: 'sha-b',
    }
    const receipt = {
      rootIssueId: asIssueId('iss_1'),
      approvedHeadSha: 'integrated-root-head',
      descendants: [childB, childA],
    }
    const canonical = { ...receipt, descendants: [childA, childB] }
    const s = await openTestStore(file)
    await s.issues.upsertIssue(fixtureWriteScope(), base())

    expect(await s.issueIntegration.recordRootIntegrationReceipt(receipt)).toEqual(canonical)
    expect(await s.issueIntegration.recordRootIntegrationReceipt(canonical)).toEqual(canonical)
    expect(
      await s.issueIntegration.rootIntegrationReceipt(receipt.rootIssueId, receipt.approvedHeadSha),
    ).toEqual(canonical)
    expect(
      await s.issueIntegration.rootIntegrationReceipt(receipt.rootIssueId, 'other-head'),
    ).toBeNull()
    await expect(
      s.issueIntegration.recordRootIntegrationReceipt({
        ...receipt,
        descendants: [childA],
      }),
    ).rejects.toThrow(/different descendants/)
    onSqliteTriggers(() =>
      expect(() =>
        rawDb(s)
          .prepare('UPDATE root_integration_receipts SET descendants = ? WHERE root_issue_id = ?')
          .run('[]', receipt.rootIssueId),
      ).toThrow(/root integration receipt is immutable/),
    )
    onSqliteTriggers(() =>
      expect(() =>
        rawDb(s)
          .prepare('DELETE FROM root_integration_receipts WHERE root_issue_id = ?')
          .run(receipt.rootIssueId),
      ).toThrow(/root integration receipt is immutable/),
    )

    await s.close()
    const restarted = await openTestStore(file)
    expect(
      await restarted.issueIntegration.rootIntegrationReceipt(
        receipt.rootIssueId,
        receipt.approvedHeadSha,
      ),
    ).toEqual(canonical)
    await restarted.close()
  })

  it('exposes exact current proof through the typed admission retrieval port', async () => {
    const s = await openTestStore(':memory:')
    const rootIssueId = asIssueId('iss_1')
    const childA = {
      issueId: asIssueId('iss_child_a'),
      approvedHeadSha: 'sha-a',
    }
    const childB = {
      issueId: asIssueId('iss_child_b'),
      approvedHeadSha: 'sha-b',
    }
    await s.issues.upsertIssue(fixtureWriteScope(), base())
    await s.issueIntegration.recordRootIntegrationReceipt({
      rootIssueId,
      approvedHeadSha: 'integrated-root-head',
      descendants: [childA, childB],
    })

    const admissionProofs: RootIntegrationReceiptStore = s.issueIntegration
    const current = await admissionProofs.rootIntegrationReceipt(
      rootIssueId,
      'integrated-root-head',
    )
    expect(current).not.toBeNull()
    if (!current) throw new Error('expected typed integration proof')
    expect(
      integrationReceiptMatches(current, {
        issueId: rootIssueId,
        approvedHeadSha: 'integrated-root-head',
        descendantManifest: [childB, childA],
      }),
    ).toBe(true)
    expect(
      integrationReceiptMatches(current, {
        issueId: rootIssueId,
        approvedHeadSha: 'integrated-root-head',
        descendantManifest: [childA],
      }),
    ).toBe(false)
  })
})

/** White-box seam: the store's own SQLite connection, for the trigger probes and the corrupt row. */
function rawDb(s: SessionStore): SqlDatabase {
  return (s as unknown as { db: SqlDatabase }).db
}
