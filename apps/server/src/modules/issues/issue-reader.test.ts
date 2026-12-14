import { asIssueId, asUserId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeFeedVisibility } from '../../feed-visibility'
import type { IssueRow, SessionStore } from '../../store'
import { withOperation } from '../../store/executor/operation-scope'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreRecords } from '../../test-support/record-writer'
import { DurableIssueAccessIndex } from '../issues/access-index'
import { MemoryVisibilityPolicy } from '../memory/visibility'
import { readIssue, readIssues } from './issue-reader'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})
const alice = asUserId('alice')
const bob = asUserId('bob')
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
    ...over,
  }
}
async function setup() {
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  stores.push(store)
  // An issue row resolves its repo only through a machine that REPORTED it (2b803efb5).
  await store.repos.addRepo('/r', TEST_MACHINE_ID)
  await store.issues.upsertIssue(fixtureWriteScope(), issueRow({ ownerUserId: alice }))
  return { store }
}

// Ownership is immutable on upsert. A delete/recreate is the repository-level
// transition that can actually replace the owner, and must never use stale auth.
async function replaceIssue(store: SessionStore, row: IssueRow) {
  await store.transact(async () => {
    await store.issues.deleteIssue(row.id)
    await store.issues.upsertIssue(fixtureWriteScope(), row)
  })
}

// Expected authorization decisions are explicit.
describe('issue authority', () => {
  // Every member reads every task (design §2.2, POD-6288): the memory search
  // policy and the feed agree, and only the row's existence decides.
  it('admits every member to every existing task, before and after an owner change', async () => {
    const { store } = await setup()
    const access = new DurableIssueAccessIndex(store.issues, store.grants, store.repos)
    const policy = new MemoryVisibilityPolicy(store)
    const feed = makeFeedVisibility({
      store,
      audiencesFor: (kind, ids) => store.grants.visibilityAudiencesFor(kind, ids),
      authorizationRevision: () => store.grants.visibilityRevision(),
      currentRecords: testStoreRecords(store).build,
    })
    const allowed = async (id: typeof alice, issue = 'iss_x') => {
      const memory = await policy.mayRead({ kind: 'user', id }, { class: 'issue', id: issue })
      expect(await feed.mayReadIssue(id, asIssueId(issue))).toBe(memory)
      return memory
    }
    expect(await allowed(alice)).toBe(true)
    expect(await allowed(bob)).toBe(true)
    expect(await allowed(alice, 'absent')).toBe(false)
    expect(await access.has(asIssueId('absent'))).toBe(false)
    await replaceIssue(store, issueRow({ ownerUserId: bob }))
    expect(await allowed(alice)).toBe(true)
    expect(await allowed(bob)).toBe(true)
    // Existing policy does not filter soft deletion at this low-level seam.
    await store.issues.upsertIssue(
      fixtureWriteScope(),
      issueRow({ ownerUserId: bob, deletedAt: '2026-09-11T00:00:00.000Z' }),
    )
    expect(await allowed(alice)).toBe(true)
    await store.issues.deleteIssue('iss_x')
    expect(await allowed(alice)).toBe(false)
    expect(await allowed(bob)).toBe(false)
  })

  it('decides nothing by issue grants: a member reads without one, and no verb changes it', async () => {
    const { store } = await setup()
    const policy = new MemoryVisibilityPolicy(store)
    for (const verb of ['read', 'write', 'manage', 'use'] as const) {
      await store.grants.upsert({
        resourceKind: 'issue',
        resourceId: 'iss_x',
        grantee: bob,
        verb,
        owner: alice,
        visibility: 'personal',
        createdAt: '2026-09-11T00:00:00.000Z',
        actorKind: 'user',
        actorId: alice,
        onBehalfOf: alice,
      })
      expect(await policy.mayRead({ kind: 'user', id: bob }, { class: 'issue', id: 'iss_x' })).toBe(
        true,
      )
      await store.grants.remove('issue', 'iss_x', bob, verb)
    }
    expect(await policy.mayRead({ kind: 'user', id: bob }, { class: 'issue', id: 'iss_x' })).toBe(
      true,
    )
    expect(await policy.mayRead({ kind: 'user', id: bob }, { class: 'issue', id: 'absent' })).toBe(
      false,
    )
  })
})

it('reads the database and returns private copies (POD-6195)', async () => {
  const { store } = await setup()
  const point = vi.spyOn(store.issues, 'loadIssue')
  const batch = vi.spyOn(store.issues, 'loadIssues')
  const row = (await readIssue(store.issues, 'iss_x'))!
  row.ownerUserId = bob
  row.blockedBy.push('mutated')
  expect((await readIssue(store.issues, 'iss_x'))?.ownerUserId).toBe(alice)
  expect((await readIssue(store.issues, 'iss_x'))?.blockedBy).toEqual([])
  expect(await readIssue(store.issues, 'absent')).toBeNull()
  expect([...(await readIssues(store.issues, ['iss_x', 'absent', 'iss_x'])).keys()]).toEqual([
    'iss_x',
  ])
  expect(point).toHaveBeenCalled()
  expect(batch).toHaveBeenCalledOnce()
  await store.issues.upsertIssue(
    fixtureWriteScope(),
    issueRow({ ownerUserId: bob, title: 'direct write' }),
  )
  expect((await readIssue(store.issues, 'iss_x'))?.title).toBe('direct write')
  // The returned durable row preserves the original owner on ordinary upsert.
  expect((await readIssue(store.issues, 'iss_x'))?.ownerUserId).toBe(alice)
})

it("reads a save's own writes inside it, and the commit after it", async () => {
  const { store } = await setup()
  await store.transact(async () => {
    await replaceIssue(store, issueRow({ ownerUserId: bob }))
    expect((await readIssues(store.issues, ['iss_x'])).get('iss_x')?.ownerUserId).toBe(bob)
    await expect(
      store.transact(async () => {
        await replaceIssue(store, issueRow({ ownerUserId: alice }))
        throw new Error('savepoint')
      }),
    ).rejects.toThrow('savepoint')
    expect((await readIssue(store.issues, 'iss_x'))?.ownerUserId).toBe(bob)
  })
  expect((await readIssue(store.issues, 'iss_x'))?.ownerUserId).toBe(bob)
})

it('preserves cwd ordering, archive ambiguity, and lightweight projections', async () => {
  const { store } = await setup()
  await store.issues.upsertIssue(
    fixtureWriteScope(),
    issueRow({ worktreePath: '/r/work', archived: true }),
  )
  await store.issues.upsertIssue(
    fixtureWriteScope(),
    issueRow({
      id: asIssueId('iss_y'),
      seq: 2,
      worktreePath: '/r/work',
      parentId: asIssueId('iss_x'),
      stage: 'done',
    }),
  )
  const access = new DurableIssueAccessIndex(store.issues, store.grants, store.repos)
  const before = {
    parents: await store.issues.listIssueAncestorEdges([asIssueId('iss_y')]),
    closed: await store.issues.closedIssueIdsAmong(['iss_x', 'iss_y']),
    match: await access.issueForCwd('/r/work/sub'),
    sole: await access.soleOwnerForCwd('/r/work/sub'),
  }
  expect(before.closed).toEqual(new Set(['iss_y']))
  // The archived issue is first in repository order, so it owns the folder; it
  // is not a sole owner, and the live one alone is not ambiguous.
  expect(before.match).toBe('iss_x')
  expect(before.sole).toBe('iss_y')
  expect(await store.issues.listIssueAncestorEdges([asIssueId('iss_y')])).toEqual(before.parents)
  expect(await access.issueForCwd('/r/work/sub')).toBe(before.match)
  expect(await access.soleOwnerForCwd('/r/work/sub')).toBe(before.sole)
  expect(await access.isIssueWorktree('/r/work')).toBe(true)
  expect(await access.isIssueWorktree('/r/work/sub')).toBe(false)
})

it('reads each issue once per operation, and again after a write (POD-6158)', async () => {
  const { store } = await setup()
  const reads = vi.spyOn(
    store.issues as unknown as { readIssuesByIds(ids: readonly string[]): Promise<unknown> },
    'readIssuesByIds',
  )
  await withOperation(async () => {
    // Session authorization and the session projection both ask, in one frame.
    expect((await readIssue(store.issues, 'iss_x'))?.ownerUserId).toBe(alice)
    expect((await readIssues(store.issues, ['iss_x'])).get('iss_x')?.ownerUserId).toBe(alice)
    expect((await readIssue(store.issues, 'iss_x'))?.ownerUserId).toBe(alice)
    expect(reads).toHaveBeenCalledOnce()
    await store.issues.upsertIssue(fixtureWriteScope(), issueRow({ title: 'renamed' }))
    expect((await readIssue(store.issues, 'iss_x'))?.title).toBe('renamed')
    expect(reads).toHaveBeenCalledTimes(2)
  })
  // A new operation reads again.
  await withOperation(async () => {
    expect((await readIssue(store.issues, 'iss_x'))?.title).toBe('renamed')
  })
  expect(reads).toHaveBeenCalledTimes(3)
})

it('orders by repo-path bytes like SQL, and batches folder owners identically (POD-5941, POD-6155)', async () => {
  const { store } = await setup()
  // U+FF01 sorts AFTER the surrogate pair of U+1F600 in UTF-16 but BEFORE it in
  // UTF-8 bytes (SQLite BINARY): string comparison would get this pair wrong.
  const repos = ['/r', '/r\u{1F600}', '/r\uFF01', '/a']
  for (const repo of repos.slice(1)) await store.repos.addRepo(repo, TEST_MACHINE_ID)
  let n = 0
  for (const repoPath of [...repos].reverse()) {
    for (const seq of [13, 11, 12]) {
      n += 1
      await store.issues.upsertIssue(
        fixtureWriteScope(),
        issueRow({
          id: asIssueId(`iss_${n}`),
          repoPath,
          seq,
          // Every row shares one worktree so the owner is decided by order alone.
          worktreePath: seq === 12 ? '/w/deep' : '/w',
        }),
      )
    }
  }
  const access = new DurableIssueAccessIndex(store.issues, store.grants, store.repos)
  const cwds = ['/w', '/w/deep/x', '/w/other', '/elsewhere']
  const before = { owners: await Promise.all(cwds.map((cwd) => access.issueForCwd(cwd))) }
  // Ties go to the first row in BINARY repo-path order: '/a', seq 11 / 12.
  expect(before.owners).toEqual(['iss_2', 'iss_3', 'iss_2', null])
  expect(await Promise.all(cwds.map((cwd) => access.issueForCwd(cwd)))).toEqual(before.owners)
  expect([...(await access.issuesForCwds([...cwds, '/w'])).entries()]).toEqual(
    cwds.map((cwd, i) => [cwd, before.owners[i]]),
  )
  expect(await access.issuesForCwds([])).toEqual(new Map())
})
