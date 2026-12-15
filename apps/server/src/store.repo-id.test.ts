import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asIssueId, asMachineId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { deriveRepoId } from './repo-id'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { IssueRow, SessionStore } from './store'
import { openTestStore } from './test-support/open-test-store'
import { storeSql } from './test-support/store-sql'

const AT = '2026-07-01T00:00:00.000Z'

/** The columns of `table`, from each engine's catalogue. */
async function columnsOf(store: SessionStore, table: string): Promise<Set<string>> {
  const raw = storeSql(store)
  const rows = await raw.all<{ name: string }>(
    raw.engine === 'pg'
      ? sql`SELECT column_name AS name FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = ${table}`
      : sql`SELECT name FROM pragma_table_info(${table})`,
  )
  return new Set(rows.map((c) => c.name))
}

function issueRow(over: Partial<IssueRow> = {}): IssueRow {
  return {
    id: asIssueId('iss_x'),
    repoPath: '/r',
    seq: 1,
    title: 'X',
    description: '',
    stage: 'backlog',
    ownerUserId: firstAdminMemberId(),
    visibility: 'personal',
    createdByActor: firstAdminMemberId(),
    createdByOnBehalfOf: firstAdminMemberId(),
    worktreePath: null,
    branch: null,
    parentBranch: 'main',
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
    createdAt: AT,
    updatedAt: AT,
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
    ...over,
  }
}

describe('repo_id schema (v8, #74)', () => {
  it('fresh DB has repo_id columns on repos and issues', async () => {
    const s = await openTestStore(':memory:')
    for (const table of ['repos', 'issues']) {
      const cols = await columnsOf(s, table)
      expect(cols.has('repo_id'), `missing repo_id on ${table}`).toBe(true)
    }
    // The legacy `meta.schema_version` marker (written by migration 002's DML) is
    // NOT carried on a fresh drizzle-built DB — the baseline is
    // DDL only, and nothing at runtime reads that marker. It still appears on
    // pre-drizzle databases healed by the legacy chain (see the backfill test).
    await s.close()
  })

  it('addRepo derives repo_id (origin-based when given, path-fallback otherwise)', async () => {
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/a', asMachineId('m1'), 'https://github.com/o/r')
    await s.repos.addRepo('/b', asMachineId('m1'))
    const rows = await s.repos.listRepos()
    expect(rows.find((r) => r.path === '/a')?.repoId).toBe(
      deriveRepoId({
        originUrl: 'https://github.com/o/r',
        machineId: asMachineId('m1'),
        path: '/a',
      }),
    )
    expect(rows.find((r) => r.path === '/b')?.repoId).toBe(
      deriveRepoId({ machineId: asMachineId('m1'), path: '/b' }),
    )
    await s.close()
  })

  it('two paths with the same origin share one repo_id', async () => {
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/clone/one', asMachineId('m1'), 'git@github.com:o/r.git')
    await s.repos.addRepo('/clone/two', asMachineId('m2'), 'https://github.com/o/r')
    const rows = await s.repos.listRepos()
    expect(rows[0]?.repoId).toBe(rows[1]?.repoId)
    await s.close()
  })

  it('updateRepoOrigin upgrades a path-fallback id (and its issues) but not an origin-derived id', async () => {
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/r', asMachineId('m1')) // no origin → path fallback
    await s.issues.upsertIssue(
      fixtureWriteScope(),
      issueRow({ id: asIssueId('iss_1'), repoPath: '/r' }),
    )
    await s.issues.upsertIssue(
      fixtureWriteScope(),
      issueRow({ id: asIssueId('iss_2'), repoPath: '/r/nested', seq: 2 }),
    )
    await s.issues.upsertIssue(
      fixtureWriteScope(),
      issueRow({
        id: asIssueId('iss_3'),
        repoPath: '/other',
        seq: 3,
        machineId: s.hostMachine!.id,
      }),
    )
    const fallback = deriveRepoId({ machineId: asMachineId('m1'), path: '/r' })
    expect((await s.repos.listRepos())[0]?.repoId).toBe(fallback)
    expect((await s.issues.getIssue('iss_1'))?.repoId).toBe(fallback)

    await s.repos.updateRepoOrigin(asMachineId('m1'), '/r', 'git@github.com:o/r.git')
    const originId = deriveRepoId({
      originUrl: 'git@github.com:o/r.git',
      machineId: asMachineId('m1'),
      path: '/r',
    })
    expect((await s.repos.listRepos())[0]?.repoId).toBe(originId)
    expect((await s.issues.getIssue('iss_1'))?.repoId).toBe(originId)
    expect((await s.issues.getIssue('iss_2'))?.repoId).toBe(originId)
    // untouched: issue outside the repo (path-fallback under THIS host — see above)
    expect((await s.issues.getIssue('iss_3'))?.repoId).toBe(
      deriveRepoId({ machineId: s.hostMachine!.id, path: '/other' }),
    )

    // A later, different origin must NOT rewrite the established identity.
    await s.repos.updateRepoOrigin(asMachineId('m1'), '/r', 'git@github.com:fork/r.git')
    expect((await s.repos.listRepos())[0]?.repoId).toBe(originId)
    expect((await s.repos.listRepos())[0]?.originUrl).toBe('git@github.com:fork/r.git')
    expect((await s.issues.getIssue('iss_1'))?.repoId).toBe(originId)
    await s.close()
  })

  it('updateRepoOrigin surfaces an async identity failure and rolls back the whole upgrade', async () => {
    const s = await openTestStore(':memory:')
    const machineId = asMachineId('m1')
    const failure = new Error('issue identity update failed')
    const assign = s.issues.assignRepoIdToIssuesUnder.bind(s.issues)
    const updater = vi.spyOn(s.issues, 'assignRepoIdToIssuesUnder')
    try {
      await s.repos.addRepo('/r', machineId)
      await s.issues.upsertIssue(fixtureWriteScope(), issueRow())
      const beforeRepos = await s.repos.listRepos()
      const beforeIssue = await s.issues.getIssue('iss_x')
      // The production change-log writer owns the transaction around the repo write.
      s.repos.sessionRecordWrite = async (write) => await s.transact(write)
      updater.mockImplementationOnce(async (repoId, repoPath) => {
        await assign(repoId, repoPath)
        throw failure
      })

      await expect(
        s.repos.updateRepoOrigin(machineId, '/r', 'https://example.test/o/r.git'),
      ).rejects.toBe(failure)

      expect(updater).toHaveBeenCalledOnce()
      expect(await s.repos.listRepos()).toEqual(beforeRepos)
      expect(await s.issues.getIssue('iss_x')).toEqual(beforeIssue)
    } finally {
      updater.mockRestore()
      await s.close()
    }
  })

  it('upsertIssue dual-writes repo_id from the registered repo prefix match', async () => {
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/repo', asMachineId('m1'), 'https://github.com/o/repo')
    await s.issues.upsertIssue(
      fixtureWriteScope(),
      issueRow({ id: asIssueId('iss_1'), repoPath: '/repo' }),
    )
    expect((await s.issues.getIssue('iss_1'))?.repoId).toBe(
      deriveRepoId({
        originUrl: 'https://github.com/o/repo',
        machineId: asMachineId('m1'),
        path: '/repo',
      }),
    )
    await s.close()
  })
})

/**
 * WHAT THE RETIRED UPGRADE LEFT: A REFUSAL (POD-1360, retired at POD-3246).
 *
 * The rewrite that filled `repo_id` on pre-v8 rows is gone. It could go because
 * every writer left derives an id before it inserts and the last one that could
 * not — the legacy `repos.json` import — was itself retired: nothing has written
 * that file since 2026-06-09, ten weeks before the first release.
 *
 * What a database with an unfilled `repo_id` means is unchanged, and it is not
 * cosmetic: `repo_id` is what issues are bucketed and numbered by, so serving one
 * means serving rows that belong to no repo. The boot refuses instead.
 */
describe('the repo-identity boot refusal (POD-1360)', () => {
  it('refuses to open a database whose repo rows carry no repo_id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-repo-refusal-'))
    try {
      const file = join(dir, 'podium.db')
      // Plant the legacy row behind the repository, which is the only way to make
      // one: `addRepo` derives an id before it inserts.
      const first = await openTestStore(file)
      await storeSql(first).run(
        sql`INSERT INTO repos (workspace_id, machine_id, path, origin_url, added_at)
            VALUES (${SELF_HOSTED_WORKSPACE_ID}, 'm1', '/legacy', NULL, ${AT})`,
      )
      await first.close()

      await expect(openTestStore(file)).rejects.toThrow(
        /legacy repo identity is unfilled.*repos: 1/s,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses when the unfilled row is an issue rather than a repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-issue-refusal-'))
    try {
      const file = join(dir, 'podium.db')
      const first = await openTestStore(file)
      const admin = firstAdminMemberId()
      await storeSql(first).run(
        sql`INSERT INTO issues (workspace_id, id, owner_user_id, created_by_actor, created_by_on_behalf_of,
              repo_path, seq, title, stage, parent_branch,
              default_agent, created_at, updated_at)
            VALUES (${SELF_HOSTED_WORKSPACE_ID}, 'iss_legacy', ${admin}, ${admin},
                    ${admin}, '/legacy', 1, 'A', 'backlog', 'main',
                    'claude-code', ${AT}, ${AT})`,
      )
      await first.close()

      await expect(openTestStore(file)).rejects.toThrow(
        /legacy repo identity is unfilled.*issues: 1/s,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('opens a database whose rows all carry one — the refusal is not always-on', async () => {
    // The counterfactual for both tests above: the same boot path, on the ordinary
    // state, does not throw. Without it they would pass against a store that
    // refused every database.
    const dir = mkdtempSync(join(tmpdir(), 'podium-repo-refusal-ok-'))
    try {
      const file = join(dir, 'podium.db')
      const first = await openTestStore(file)
      await first.repos.addRepo('/ordinary', first.hostMachine!.id)
      await first.close()

      const second = await openTestStore(file)
      expect(await second.repos.listRepoPaths()).toEqual(['/ordinary'])
      await second.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * A STORED REPO ID IS OPAQUE, AND NOTHING RE-DERIVES IT (POD-318).
 *
 * A `repo_id` is OPAQUE STORED IDENTITY. Issues, locks, prefixes and the session
 * view all key off it, so rewriting one cascades into every referencing row for
 * zero product value — which is why the retired machine-identity upgrade moved
 * `machine_id` and never touched `repo_id`, even though a path-fallback id was
 * derived FROM the machine id it was moving off.
 *
 * These pin the property that made that safe and still governs every reader: a
 * repo that has a row answers with its STORED id, so no reader re-derives to
 * find it, and a repo minted under another machine keeps its id here.
 */
describe('stored repo ids are read, never re-derived', () => {
  it('a registered path resolves to the STORED id, never to a fresh derivation', async () => {
    // The property the design asked to be PROVEN, at the one function every reader
    // goes through: `resolveRepoIdForPath` returns `match?.repoId` for anything a
    // repo row claims, so the derivation below is unreachable for it — and the
    // counterfactual is right there, since deriving the same path under this host
    // gives a DIFFERENT id.
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/legacy', asMachineId('11112222-3333-4444-5555-666677778888'))

    const stored = (await s.repos.listRepos())[0]?.repoId
    expect(await s.repos.resolveRepoIdForPath('/legacy')).toBe(stored)
    expect(await s.repos.resolveRepoIdForPath('/legacy/deep/inside')).toBe(stored)
    expect(deriveRepoId({ machineId: s.hostMachine!.id, path: '/legacy' })).not.toBe(stored)
    // And its issues keep pointing at it.
    await s.issues.upsertIssue(
      fixtureWriteScope(),
      issueRow({ id: asIssueId('iss_1'), repoPath: '/legacy' }),
    )
    expect((await s.issues.getIssue('iss_1'))?.repoId).toBe(stored)
    await s.close()
  })

  it('uses an issue caller machine and refuses an unplaced issue', async () => {
    const s = await openTestStore(':memory:')
    try {
      await expect(
        s.issues.upsertIssue(fixtureWriteScope(), issueRow({ repoPath: '/undiscovered' })),
      ).rejects.toThrow('no reporting machine')
      expect(await s.issues.getIssue('iss_x')).toBeNull()
      const machineId = asMachineId('caller-machine')
      await s.issues.upsertIssue(
        fixtureWriteScope(),
        issueRow({ repoPath: '/undiscovered', machineId }),
      )
      expect((await s.issues.getIssue('iss_x'))?.repoId).toBe(
        deriveRepoId({ machineId, path: '/undiscovered' }),
      )
    } finally {
      await s.close()
    }
  })

  it('refuses an unregistered path unless the caller names its machine', async () => {
    const s = await openTestStore(':memory:')
    try {
      await expect(s.repos.resolveRepoIdForPath('/nowhere')).rejects.toThrow('no reporting machine')
      expect((await s.repos.repoIdResolver())('/nowhere')).toBeNull()
      expect(await s.repos.resolveRepoIdForPath('/nowhere', s.hostMachine!.id)).toBe(
        deriveRepoId({ machineId: s.hostMachine!.id, path: '/nowhere' }),
      )
    } finally {
      await s.close()
    }
  })
})

it.each([
  ['/src/Podium', '/src/Podium/.worktrees/feature', '/src/Podium-other'],
  ['C:\\src\\Podium', 'c:/SRC/podium/.worktrees/feature', 'C:\\src\\Podium-other'],
  [
    '\\\\NAS\\Share\\Podium',
    '\\\\nas\\share/Podium/.worktrees/feature',
    '\\\\NAS\\Share\\Podium-other',
  ],
])('machine paths: registered repo attribution and identity for %s', async (root, child, sibling) => {
  const s = await openTestStore(':memory:')
  const machineId = asMachineId('machine-paths')
  try {
    await s.repos.addRepo(root, machineId)
    const rows = await s.repos.listRepos(machineId)
    expect(rows[0]?.path).toBe(root)
    const id = rows[0]!.repoId
    expect(await s.repos.resolveRepoIdForPath(child, machineId)).toBe(id)
    expect(await s.repos.resolveRepoIdForPath(sibling, machineId)).not.toBe(id)
    expect((await s.repos.repoIdResolver())(child, machineId)).toBe(id)
    expect((await s.repos.issueRepoIdResolver())(child, machineId)).toBe(id)
    await s.repos.addRepo(root.startsWith('\\\\') ? root : root.replaceAll('\\', '/'), machineId)
    expect(await s.repos.listRepos(machineId)).toHaveLength(1)
    await s.repos.updateRepoOrigin(machineId, root, 'https://example.test/org/podium.git')
    expect(await s.repos.resolveRepoIdForPath(child, machineId)).toBe(
      deriveRepoId({ originUrl: 'https://example.test/org/podium.git', machineId, path: root }),
    )
    await s.repos.removeRepo(root, machineId)
    expect(await s.repos.listRepos(machineId)).toHaveLength(0)
  } finally {
    await s.close()
  }
})

it('machine paths: Windows registration and origin refresh preserve the first display spelling', async () => {
  const store = await openTestStore(':memory:')
  const machineId = asMachineId('windows-display')
  const root = String.raw`C:\Src\Podium`
  try {
    await store.repos.addRepo(root, machineId)
    const id = (await store.repos.listRepos(machineId))[0]?.repoId
    await store.repos.addRepo('c:/src/podium', machineId)
    expect(await store.repos.listRepoPaths(machineId)).toEqual([root])
    expect(await store.repos.resolveRepoIdForPath('c:/SRC/podium/src', machineId)).toBe(id)
    await store.repos.updateRepoOrigin(
      machineId,
      'c:/src/podium',
      'https://example.test/o/podium.git',
    )
    expect(await store.repos.listRepoPaths(machineId)).toEqual([root])
    await store.repos.removeRepo('c:/SRC/PODIUM', machineId)
    expect(await store.repos.listRepoPaths(machineId)).toEqual([])
  } finally {
    await store.close()
  }
})
