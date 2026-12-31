/**
 * Golden tests for the issues aggregate, written BEFORE its drizzle conversion
 * [POD-3397, execution method §3 Stage A item 10].
 *
 * WHAT THESE ARE FOR. The coverage census (docs/internal/pod-3244) found one
 * method of `IssuesRepository` that no test executes (`purgeIssueUserState`)
 * and ten that are executed only incidentally, never named by an assertion:
 * `listIssueCwdRows` (since removed), `listIssueAncestorEdges`, `assignRepoIdToIssuesUnder`,
 * `issuesMissingRepoId`, `listAllIssueDeps`,
 * `countIssueComments`, `countIssueCommentsByIssue`, `searchIssueComments` and
 * `deleteIssueMessagesForIssue`. A method in either group has no oracle, so its
 * conversion could change behaviour with the suite still green.
 *
 * THE REVISION PRECONDITION IS PINNED HERE TOO, though `upsertIssue` is
 * well covered: POD-3373 showed the precondition standing in front of a silent
 * data loss, and what the existing tests exercise is the write, not the refusal
 * and its exact triggering condition. A conversion may not weaken it (accept a
 * write it refuses today) or widen it (refuse one it accepts), and neither
 * direction is visible from a test that only writes rows.
 */

import { asIssueId, asMachineId, asUserId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import type { IssueRow } from '../store'
import { type IssueEngineStore, openIssueEngineStore } from '../test-support/issue-store-engine'
import { StaleIssueRevisionError } from './issue-revision'

/**
 * A store whose host machine reports the fixture repo `/r`: an issue row resolves
 * its repo only through a machine that REPORTED the path (2b803efb5). On the test
 * run's engine: a full test store on SQLite, the issue repositories over a Postgres
 * clone on the `server-store-pg` lane (`test-support/issue-store-engine.ts`).
 */
async function openIssueStore(...repos: string[]): Promise<IssueEngineStore> {
  const store = await openIssueEngineStore()
  for (const repo of ['/r', ...repos]) await store.repos.addRepo(repo, store.hostMachine!.id)
  return store
}

/** A timestamp in `toISOString()` form: the Postgres leg refuses any other (design 2.3). */
const AT = '2026-01-01T00:00:00.000Z'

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

async function seed(store: IssueEngineStore, over: Partial<IssueRow> = {}): Promise<IssueRow> {
  const row = issueRow(over)
  await store.issues.upsertIssue(fixtureWriteScope(), row)
  return row
}

/**
 * The parent rows a child-table test needs. Every child table
 * (`issue_labels`, `issue_deps`, `issue_comments`, `issue_messages`) has a
 * foreign key onto `issues`, so a test writing children without them is
 * refused by the schema rather than testing anything.
 */
async function seedIssues(store: IssueEngineStore, ids: readonly string[]): Promise<void> {
  for (const [i, id] of ids.entries()) {
    await seed(store, { id: asIssueId(id), seq: i + 1 })
  }
}

describe('IssuesRepository: the revision precondition (POD-3373)', () => {
  it('bumps the revision on every write that changes the row, starting at 1', async () => {
    const store = await openIssueStore()
    const row = await seed(store, { id: asIssueId('iss_1') })
    // The bump is structural — it happens in the writer, with no cooperation
    // from the caller — and it stamps the caller's row in place.
    expect(row.revision).toBe(1)
    row.title = 'changed'
    await store.issues.upsertIssue(fixtureWriteScope(), row)
    expect(row.revision).toBe(2)
    expect((await store.issues.getIssue('iss_1'))?.revision).toBe(2)
    // A write that changes nothing is skipped and keeps the stored revision
    // (POD-6768), so it can never be a change row of only a new revision.
    await store.issues.upsertIssue(fixtureWriteScope(), row)
    expect(row.revision).toBe(2)
    expect((await store.issues.getIssue('iss_1'))?.revision).toBe(2)
    await store.close()
  })

  it('accepts a write whose expectedRevision matches the stored one', async () => {
    const store = await openIssueStore()
    const row = await seed(store, { id: asIssueId('iss_1') })
    await store.issues.upsertIssue(
      fixtureWriteScope(),
      { ...row, title: 'second' },
      { expectedRevision: 1 },
    )
    expect((await store.issues.getIssue('iss_1'))?.title).toBe('second')
    await store.close()
  })

  it('REFUSES a write whose expectedRevision is behind the stored one, and writes nothing', async () => {
    const store = await openIssueStore()
    const row = await seed(store, { id: asIssueId('iss_1') })
    // Somebody else committed in the gap: the row is now at revision 2 while
    // this caller's draft was cut from 1. Persisting it would write the draft's
    // whole field set back over the winner's columns.
    await store.issues.upsertIssue(fixtureWriteScope(), { ...row, title: 'winner' })

    await expect(
      (async () =>
        await store.issues.upsertIssue(
          fixtureWriteScope(),
          { ...row, title: 'loser' },
          { expectedRevision: 1 },
        ))(),
    ).rejects.toThrow(StaleIssueRevisionError)

    expect((await store.issues.getIssue('iss_1'))?.title).toBe('winner')
    await store.close()
  })

  it('a null expectedRevision means "this row must not exist yet"', async () => {
    const store = await openIssueStore()
    // The spelling matters: null is not "no precondition", it is the
    // precondition for a first write. A conversion that folded null into
    // "unchecked" would let a create silently overwrite a live row.
    await store.issues.upsertIssue(fixtureWriteScope(), issueRow({ id: asIssueId('iss_1') }), {
      expectedRevision: null,
    })
    await expect(
      (async () =>
        await store.issues.upsertIssue(
          fixtureWriteScope(),
          issueRow({ id: asIssueId('iss_1'), title: 'again' }),
          {
            expectedRevision: null,
          },
        ))(),
    ).rejects.toThrow(StaleIssueRevisionError)
    expect((await store.issues.getIssue('iss_1'))?.title).toBe('X')
    await store.close()
  })

  it('omitting the option checks nothing — the precondition is opt-in', async () => {
    const store = await openIssueStore()
    const row = await seed(store, { id: asIssueId('iss_1') })
    await store.issues.upsertIssue(fixtureWriteScope(), {
      ...row,
      revision: 99,
      title: 'stale-copy',
    })
    // The stored revision, not the caller's copy, is what the bump is computed
    // from — so a hand-built or stale `revision` field cannot jump the counter.
    expect((await store.issues.getIssue('iss_1'))?.revision).toBe(2)
    await store.close()
  })

  it('refuses against the STORED revision rather than the one on the caller row', async () => {
    const store = await openIssueStore()
    const row = await seed(store, { id: asIssueId('iss_1') })
    await expect(
      (async () =>
        await store.issues.upsertIssue(
          fixtureWriteScope(),
          { ...row, revision: 5 },
          { expectedRevision: 5 },
        ))(),
    ).rejects.toThrow(StaleIssueRevisionError)
    await store.close()
  })
})

describe('IssuesRepository: the mode: boolean columns (spec rule 28)', () => {
  // `archived`, `needs_human` and `draft` are integer({ mode: 'boolean' }) in
  // schema.ts, so a converted read returns true/false rather than 1/0 and a
  // mapper that compared against 1 would report EVERY row as false. The default
  // value proves nothing — false is what a broken mapper also returns — so each
  // column is asserted in BOTH states.
  it('round-trips archived in both states', async () => {
    const store = await openIssueStore()
    await seed(store, { id: asIssueId('iss_on'), seq: 1, archived: true })
    await seed(store, { id: asIssueId('iss_off'), seq: 2, archived: false })
    expect((await store.issues.getIssue('iss_on'))?.archived).toBe(true)
    expect((await store.issues.getIssue('iss_off'))?.archived).toBe(false)
    await store.close()
  })

  it('round-trips needsHuman in both states', async () => {
    const store = await openIssueStore()
    await seed(store, { id: asIssueId('iss_on'), seq: 1, needsHuman: true })
    await seed(store, { id: asIssueId('iss_off'), seq: 2, needsHuman: false })
    expect((await store.issues.getIssue('iss_on'))?.needsHuman).toBe(true)
    expect((await store.issues.getIssue('iss_off'))?.needsHuman).toBe(false)
    await store.close()
  })

  it('round-trips draft in both states', async () => {
    const store = await openIssueStore()
    await seed(store, { id: asIssueId('iss_on'), seq: 1, draft: true })
    await seed(store, { id: asIssueId('iss_off'), seq: 2, draft: false })
    expect((await store.issues.getIssue('iss_on'))?.draft).toBe(true)
    expect((await store.issues.getIssue('iss_off'))?.draft).toBe(false)
    await store.close()
  })

  it('carries archived through the projection as well as the row map', async () => {
    const store = await openIssueStore()
    // `worktreeOwnerCandidates` reads the column directly rather than through
    // `mapIssueRow`, so it is a second decode site and needs its own true case.
    await seed(store, { id: asIssueId('iss_on'), seq: 1, archived: true, worktreePath: '/wt/on' })
    expect((await store.issues.worktreeOwnerCandidates(['/wt/on']))[0]?.archived).toBe(true)
    await store.close()
  })

  it('round-trips the whole row through a second write', async () => {
    const store = await openIssueStore()
    // The write side matters too: a boolean has to survive being read back and
    // written again, which is what every update path does.
    const row = await seed(store, {
      id: asIssueId('iss_1'),
      archived: true,
      needsHuman: true,
      draft: true,
    })
    const read = await store.issues.getIssue('iss_1')
    if (!read) throw new Error('seeded row missing')
    await store.issues.upsertIssue(fixtureWriteScope(), { ...read, title: 'second' })
    const again = await store.issues.getIssue('iss_1')
    expect({
      archived: again?.archived,
      needsHuman: again?.needsHuman,
      draft: again?.draft,
    }).toEqual({ archived: true, needsHuman: true, draft: true })
    expect(row.id).toBe('iss_1')
    await store.close()
  })
})

describe('IssuesRepository: purgeIssueUserState (no test executes this today)', () => {
  it('drops the rows of every user for one issue and leaves other issues alone', async () => {
    const store = await openIssueStore()
    const other = asUserId('usr_other')
    await store.issues.setIssueUserState(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asIssueId('iss_1'),
      { readAt: AT },
    )
    await store.issues.setIssueUserState(fixtureWriteScope(), other, asIssueId('iss_1'), {
      tuckedAt: AT,
    })
    await store.issues.setIssueUserState(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asIssueId('iss_2'),
      { readAt: AT },
    )

    await store.issues.purgeIssueUserState(asIssueId('iss_1'))

    // The rows follow the USER, so the purge is keyed on the issue alone: both
    // people lose their markers for iss_1 and neither loses iss_2.
    expect(
      await store.issues.getIssueUserState(firstAdminMemberId(), asIssueId('iss_1')),
    ).toBeUndefined()
    expect(await store.issues.getIssueUserState(other, asIssueId('iss_1'))).toBeUndefined()
    // The row also carries the member's personal records (POD-6290, design
    // §4.4), empty here.
    expect(await store.issues.getIssueUserState(firstAdminMemberId(), asIssueId('iss_2'))).toEqual({
      readAt: AT,
      tuckedAt: null,
      joinedAt: null,
      joinedVia: null,
      assignedAt: null,
      assignedBy: null,
      lastSentAt: null,
    })
    await store.close()
  })

  it('is a no-op for an issue nobody has touched', async () => {
    const store = await openIssueStore()
    await store.issues.setIssueUserState(
      fixtureWriteScope(),
      firstAdminMemberId(),
      asIssueId('iss_1'),
      { readAt: AT },
    )
    await store.issues.purgeIssueUserState(asIssueId('iss_untouched'))
    expect(await store.issues.getIssueUserState(firstAdminMemberId(), asIssueId('iss_1'))).toEqual(
      expect.objectContaining({ readAt: AT }),
    )
    await store.close()
  })
})

describe('IssuesRepository: the projections (executed, never named)', () => {
  it('worktreeOwnerCandidates returns the live owners of a folder in repository order', async () => {
    const store = await openIssueStore('/a', '/b')
    await seed(store, { id: asIssueId('iss_b2'), repoPath: '/b', seq: 2, worktreePath: '/wt/b' })
    await seed(store, { id: asIssueId('iss_a1'), repoPath: '/a', seq: 1, worktreePath: '/wt' })
    await seed(store, {
      id: asIssueId('iss_b1'),
      repoPath: '/b',
      seq: 1,
      worktreePath: '/wt/b',
      archived: true,
    })
    await seed(store, {
      id: asIssueId('iss_b3'),
      repoPath: '/b',
      seq: 3,
      worktreePath: '/elsewhere',
    })

    const rows = await store.issues.worktreeOwnerCandidates(['/wt/b/src'])

    expect(rows).toEqual([
      {
        id: 'iss_a1',
        repoPath: '/a',
        seq: 1,
        worktreePath: '/wt',
        archived: false,
        machineId: null,
      },
      {
        id: 'iss_b1',
        repoPath: '/b',
        seq: 1,
        worktreePath: '/wt/b',
        archived: true,
        machineId: null,
      },
      {
        id: 'iss_b2',
        repoPath: '/b',
        seq: 2,
        worktreePath: '/wt/b',
        archived: false,
        machineId: null,
      },
    ])
    await store.close()
  })

  it('worktreeOwnerCandidates leaves soft-deleted rows out', async () => {
    const store = await openIssueStore()
    await seed(store, {
      id: asIssueId('iss_1'),
      worktreePath: '/wt/1',
      deletedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(await store.issues.worktreeOwnerCandidates(['/wt/1'])).toEqual([])
    await store.close()
  })

  it('listIssueAncestorEdges follows only supplied tasks and stops at tombstones', async () => {
    const store = await openIssueStore()
    await seed(store, { id: asIssueId('iss_parent'), seq: 1 })
    await seed(store, {
      id: asIssueId('iss_child'),
      seq: 2,
      parentId: asIssueId('iss_parent'),
      archived: true,
      stage: 'done',
    })
    await seed(store, { id: asIssueId('iss_leaf'), seq: 3, parentId: asIssueId('iss_child') })
    await seed(store, {
      id: asIssueId('iss_gone'),
      seq: 4,
      parentId: asIssueId('iss_parent'),
      deletedAt: '2026-01-01T00:00:00.000Z',
    })
    await seed(store, { id: asIssueId('iss_below'), seq: 5, parentId: asIssueId('iss_gone') })
    await seed(store, { id: asIssueId('iss_unrelated'), seq: 6 })

    const edges = await store.issues.listIssueAncestorEdges([
      asIssueId('iss_leaf'),
      asIssueId('iss_gone'),
      asIssueId('iss_below'),
      asIssueId('iss_missing'),
      asIssueId('iss_leaf'),
    ])

    expect(edges.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'iss_below', parentId: 'iss_gone' },
      { id: 'iss_child', parentId: 'iss_parent' },
      { id: 'iss_leaf', parentId: 'iss_child' },
      { id: 'iss_parent', parentId: null },
    ])
    expect(await store.issues.listIssueAncestorEdges([])).toEqual([])
    await store.close()
  })

  it('listIssueAncestorEdges visits cycles once and deduplicates ancestors across batches', async () => {
    const store = await openIssueStore()
    const root = await seed(store, { id: asIssueId('iss_root'), seq: 1 })
    const child = await seed(store, {
      id: asIssueId('iss_child'),
      seq: 2,
      parentId: root.id,
    })
    await store.issues.upsertIssue(fixtureWriteScope(), { ...root, parentId: child.id })
    const ids = [
      child.id,
      ...Array.from({ length: 499 }, (_, i) => asIssueId(`iss_missing_${i}`)),
      root.id,
    ]
    expect(
      (await store.issues.listIssueAncestorEdges(ids)).sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: child.id, parentId: root.id },
      { id: root.id, parentId: child.id },
    ])
    await store.close()
  })

  it('issuesMissingRepoId counts zero on rows a live writer produced', async () => {
    const store = await openIssueStore()
    await seed(store, { id: asIssueId('iss_1') })
    // `upsertIssue` resolves a repo_id before it inserts, so any non-zero
    // answer means a database from before POD-1360 rather than a live defect.
    expect(await store.issues.issuesMissingRepoId()).toBe(0)
    await store.close()
  })
})

describe('IssuesRepository: assignRepoIdToIssuesUnder (executed, never named)', () => {
  it('stamps the repo id on every issue at or under the path', async () => {
    // `/rootless` is a repo of its own, reported alongside `/root`.
    const store = await openIssueStore('/rootless')
    await store.repos.addRepo('/root', asMachineId('m1'))
    const repoId = await store.repos.resolveRepoIdForPath('/root')
    await seed(store, { id: asIssueId('iss_at'), repoPath: '/root', seq: 1, repoId: null })
    await seed(store, { id: asIssueId('iss_under'), repoPath: '/root/sub', seq: 2, repoId: null })
    await seed(store, { id: asIssueId('iss_sibling'), repoPath: '/rootless', seq: 3, repoId: null })

    await store.issues.assignRepoIdToIssuesUnder(repoId, '/root')

    expect((await store.issues.getIssue('iss_at'))?.repoId).toBe(repoId)
    expect((await store.issues.getIssue('iss_under'))?.repoId).toBe(repoId)
    // `/rootless` merely shares a prefix as TEXT; the match is on a path
    // boundary, so it must not be swept in.
    expect((await store.issues.getIssue('iss_sibling'))?.repoId).not.toBe(repoId)
    await store.close()
  })

  it('renumbers a colliding seq, oldest row keeping its number', async () => {
    const store = await openIssueStore()
    // Two SEPARATE path-keyed buckets, each holding its own seq 1 — the state a
    // repo-identity upgrade merges into one logical repo.
    await store.repos.addRepo('/root', asMachineId('m1'))
    await store.repos.addRepo('/root/clone', asMachineId('m1'))
    const repoId = await store.repos.resolveRepoIdForPath('/root')
    const cloneId = await store.repos.resolveRepoIdForPath('/root/clone')
    expect(cloneId).not.toBe(repoId)
    await seed(store, {
      id: asIssueId('iss_old'),
      repoPath: '/root',
      seq: 1,
      repoId,
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    await seed(store, {
      id: asIssueId('iss_new'),
      repoPath: '/root/clone',
      seq: 1,
      repoId: cloneId,
      createdAt: '2026-01-02T00:00:00.000Z',
    })

    await store.issues.assignRepoIdToIssuesUnder(repoId, '/root')

    // UNIQUE(repo_id, seq) makes this a correctness requirement, not a
    // preference: the incumbent keeps 1 and the newcomer takes the next free.
    expect((await store.issues.getIssue('iss_old'))?.seq).toBe(1)
    expect((await store.issues.getIssue('iss_new'))?.seq).toBe(2)
    expect((await store.issues.getIssue('iss_new'))?.repoId).toBe(repoId)
    await store.close()
  })

  it('renumbers in creation order, so the oldest merged row takes the lower seq', async () => {
    const store = await openIssueStore()
    // THREE buckets, not two: the ordering only decides anything when more than
    // one row is being restamped, and a two-row fixture passes whichever way the
    // rows are walked (the incumbent keeps its number by the holder check, not
    // by the ORDER BY).
    await store.repos.addRepo('/root', asMachineId('m1'))
    await store.repos.addRepo('/root/older', asMachineId('m1'))
    await store.repos.addRepo('/root/newer', asMachineId('m1'))
    const repoId = await store.repos.resolveRepoIdForPath('/root')
    await seed(store, {
      id: asIssueId('iss_incumbent'),
      repoPath: '/root',
      seq: 1,
      repoId,
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    await seed(store, {
      id: asIssueId('iss_older'),
      repoPath: '/root/older',
      seq: 1,
      repoId: await store.repos.resolveRepoIdForPath('/root/older'),
      createdAt: '2026-01-02T00:00:00.000Z',
    })
    await seed(store, {
      id: asIssueId('iss_newer'),
      repoPath: '/root/newer',
      seq: 1,
      repoId: await store.repos.resolveRepoIdForPath('/root/newer'),
      createdAt: '2026-01-03T00:00:00.000Z',
    })

    await store.issues.assignRepoIdToIssuesUnder(repoId, '/root')

    expect((await store.issues.getIssue('iss_incumbent'))?.seq).toBe(1)
    expect((await store.issues.getIssue('iss_older'))?.seq).toBe(2)
    expect((await store.issues.getIssue('iss_newer'))?.seq).toBe(3)
    await store.close()
  })

  it('is a no-op when every issue already carries the id', async () => {
    const store = await openIssueStore()
    await store.repos.addRepo('/root', asMachineId('m1'))
    const repoId = await store.repos.resolveRepoIdForPath('/root')
    await seed(store, { id: asIssueId('iss_1'), repoPath: '/root', seq: 7, repoId })

    await store.issues.assignRepoIdToIssuesUnder(repoId, '/root')

    // The selection excludes rows already on the target id, so a re-run cannot
    // renumber a row against itself.
    expect((await store.issues.getIssue('iss_1'))?.seq).toBe(7)
    await store.close()
  })
})

describe('IssuesRepository: the batched child reads (executed, never named)', () => {
  it('listAllIssueDeps returns every edge in a stable order', async () => {
    const store = await openIssueStore()
    await seedIssues(store, ['iss_a', 'iss_b', 'iss_c'])
    await store.issues.addIssueDep(asIssueId('iss_b'), asIssueId('iss_a'), 'blocked-by')
    await store.issues.addIssueDep(asIssueId('iss_a'), asIssueId('iss_c'), 'related')
    await store.issues.addIssueDep(asIssueId('iss_a'), asIssueId('iss_c'), 'blocked-by')

    // The ledger's full-truth reconcile diffs by id, but the order is what keeps
    // its change log readable and this expectation deterministic (POD-822).
    expect(await store.issues.listAllIssueDeps()).toEqual([
      { fromId: 'iss_a', toId: 'iss_c', type: 'blocked-by' },
      { fromId: 'iss_a', toId: 'iss_c', type: 'related' },
      { fromId: 'iss_b', toId: 'iss_a', type: 'blocked-by' },
    ])
    await store.close()
  })

  it('countIssueComments and countIssueCommentsByIssue agree, and absence reads as zero', async () => {
    const store = await openIssueStore()
    await seedIssues(store, ['iss_1', 'iss_2'])
    for (const [i, issueId] of ['iss_1', 'iss_1', 'iss_2'].entries()) {
      await store.issues.addIssueComment({
        id: `cmt_${i}`,
        issueId: asIssueId(issueId),
        author: 'a',
        body: 'b',
        createdAt: AT,
        actor: null,
        onBehalfOf: null,
      })
    }

    const counts = await store.issues.countIssueCommentsByIssue()

    expect(counts.get('iss_1')).toBe(await store.issues.countIssueComments(asIssueId('iss_1')))
    expect(counts.get('iss_1')).toBe(2)
    // An issue with no comments is ABSENT from the map, and read as 0 by the
    // caller — the grouped read never emits a zero row.
    expect(counts.has('iss_none')).toBe(false)
    expect(await store.issues.countIssueComments(asIssueId('iss_none'))).toBe(0)
    await store.close()
  })

  it('deleteIssueMessagesForIssue removes the mail of that issue only', async () => {
    const store = await openIssueStore()
    await seedIssues(store, ['iss_1', 'iss_2'])
    for (const [i, issueId] of ['iss_1', 'iss_2'].entries()) {
      await store.issues.addIssueMessage({
        id: `msg_${i}`,
        issueId: asIssueId(issueId),
        fromAuthor: 'a',
        body: 'b',
        createdAt: AT,
        status: 'unread',
        claimedBy: null,
        claimedAt: null,
      })
    }

    await store.issues.deleteIssueMessagesForIssue(asIssueId('iss_1'))

    expect(await store.issues.getIssueMessage('msg_0')).toBeNull()
    expect(await store.issues.getIssueMessage('msg_1')).not.toBeNull()
    await store.close()
  })
})

describe('IssuesRepository: searchIssueComments (executed, never named)', () => {
  async function withComments(store: IssueEngineStore, bodies: readonly string[]): Promise<void> {
    await seedIssues(store, ['iss_1'])
    for (const [i, body] of bodies.entries()) {
      await store.issues.addIssueComment({
        id: `cmt_${i}`,
        issueId: asIssueId('iss_1'),
        author: 'a',
        body,
        createdAt: `2026-01-01T00:00:0${i}.000Z`,
        actor: null,
        onBehalfOf: null,
      })
    }
  }

  it('matches a substring anywhere in the body, newest first', async () => {
    const store = await openIssueStore()
    await withComments(store, ['nothing here', 'a needle inside', 'needle at the start'])

    const hits = await store.issues.searchIssueComments('needle')

    expect(hits.map((h) => h.body)).toEqual(['needle at the start', 'a needle inside'])
    await store.close()
  })

  it('treats % and _ in the query as LITERAL characters', async () => {
    const store = await openIssueStore()
    // Unescaped, "100%" would match every comment and "a_c" would match "abc".
    // The escape is the whole reason the query is not passed straight to LIKE.
    await withComments(store, ['done 100% of it', 'plain text', 'abc', 'a_c'])

    expect((await store.issues.searchIssueComments('100%')).map((h) => h.body)).toEqual([
      'done 100% of it',
    ])
    expect((await store.issues.searchIssueComments('a_c')).map((h) => h.body)).toEqual(['a_c'])
    await store.close()
  })

  it('returns nothing for a blank query without touching the database', async () => {
    const store = await openIssueStore()
    await withComments(store, ['anything'])
    expect(await store.issues.searchIssueComments('   ')).toEqual([])
    await store.close()
  })

  it('clamps the limit into 1..200, and a null limit means unbounded', async () => {
    const store = await openIssueStore()
    await withComments(store, ['needle a', 'needle b', 'needle c'])

    expect(await store.issues.searchIssueComments('needle', 2)).toHaveLength(2)
    // Zero and negative clamp UP to one rather than returning nothing, which is
    // what a caller passing a computed remaining-budget of 0 gets today.
    expect(await store.issues.searchIssueComments('needle', 0)).toHaveLength(1)
    expect(await store.issues.searchIssueComments('needle', -5)).toHaveLength(1)
    expect(await store.issues.searchIssueComments('needle', null)).toHaveLength(3)
    await store.close()
  })
})
