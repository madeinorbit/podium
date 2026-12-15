/**
 * Feed scoping runs a fixed number of statements, whatever the batch size
 * [POD-6149, server-data rule 8]: the prefetch for a change batch reads each
 * table once. Grant edges come from the grants table (POD-6155): one
 * grouped read per resource kind for a batch, never one per subject.
 */

import { asIssueId, asMachineId, asUserId, firstAdminMemberId, issueDepId } from '@podium/model'
import type { EntityRef } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import { makeFeedVisibility } from './feed-visibility'
import type { SessionStore } from './store'
import { openTestStore } from './test-support/open-test-store'
import { testStoreRecords } from './test-support/record-writer'
import { expectConstantStatements, type StatementPin } from './test-support/statement-count'

const owner = asUserId('owner')
const reader = asUserId('reader')

const issueRow = (id: string, seq: number) => ({
  id: asIssueId(id),
  repoPath: '/r',
  seq,
  title: id,
  description: 'desc',
  ownerUserId: owner,
  visibility: 'personal' as const,
  createdByActor: firstAdminMemberId(),
  createdByOnBehalfOf: firstAdminMemberId(),
  stage: 'review',
  worktreePath: null,
  branch: `issue/${id}`,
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
  createdAt: '2026-09-10T00:00:00.000Z',
  updatedAt: '2026-09-10T00:00:00.000Z',
  archived: false,
})

interface Fixture {
  store: SessionStore
  policy: ReturnType<typeof makeFeedVisibility>
  size: number
}

/**
 * Two sets of `size` issues, with the first issue in the second set
 * explicitly shared with the reader.
 */
async function fixture(size: number): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  for (let i = 0; i < size; i++) {
    await store.issues.upsertIssue(fixtureWriteScope(), issueRow(`iss_${i}`, i + 1))
    await store.issues.upsertIssue(fixtureWriteScope(), issueRow(`shared_${i}`, size + i + 1))
  }
  await store.grants.upsert({
    resourceKind: 'issue',
    resourceId: 'shared_0',
    grantee: reader,
    verb: 'read',
    owner,
    visibility: 'personal',
    createdAt: '2026-09-11T00:00:00.000Z',
    actorKind: 'user',
    actorId: owner,
    onBehalfOf: owner,
  })
  const policy = makeFeedVisibility({
    store,
    audiencesFor: (kind, ids) => store.grants.visibilityAudiencesFor(kind, ids),
    authorizationRevision: () => store.grants.visibilityRevision(),
    currentRecords: testStoreRecords(store).build,
  })
  return { store, policy, size }
}

/** A change batch naming `size` rows of every kind the prefetch resolves,
 * plus the one issue shared with the reader. */
const batchRefs = (size: number): EntityRef[] => [
  { entity: 'issueProjection', entityId: 'shared_0' },
  ...Array.from({ length: size }, (_, i): EntityRef[] => [
    { entity: 'issueProjection', entityId: `iss_${i}` },
    { entity: 'session', entityId: `session-${i}` },
    { entity: 'conversation', entityId: `resume-${i}` },
    { entity: 'automation', entityId: `automation-${i}` },
    { entity: 'automationRun', entityId: `run-${i}` },
  ]).flat(),
]

const pin = (
  name: string,
  run: (f: Fixture) => Promise<unknown>,
  check: (result: unknown, f: Fixture) => void,
): StatementPin<Fixture> => ({
  name,
  setup: fixture,
  target: (f) => f.store,
  run,
  check: (result, f) => check(result, f),
  teardown: async (f) => await f.store.close(),
})

describe('feed scoping: pinned statement counts at 5 and 200 rows per kind', () => {
  it('a change batch prefetch reads each table once', async () => {
    await expectConstantStatements(
      pin(
        'visibility forBatch',
        async (f) => await f.policy.state.forBatch!(batchRefs(f.size)),
        (state, f) => {
          const s = state as Awaited<ReturnType<NonNullable<typeof f.policy.state.forBatch>>>
          expect(s.mayRead(owner, { entity: 'automation', entityId: 'automation-0' })).toBe(false)
          expect(s.mayRead(reader, { entity: 'issueProjection', entityId: 'shared_0' })).toBe(true)
          expect(s.mayRead(reader, { entity: 'issueProjection', entityId: 'iss_0' })).toBe(true)
        },
      ),
      // The current visibility projection needs one grants read, one issues
      // read, two session batches, automations and automation runs. No session
      // satellites are loaded here: six at both 5 and 200 rows on Postgres.
      6,
    )
  })

  it("a write batch's anchors read only the rows the batch names", async () => {
    // A fixed batch over a growing world: the old anchors read every installed
    // row once per append; these read the batch's rows by key (POD-6156).
    const batch: EntityRef[] = [
      { entity: 'issueProjection', entityId: 'iss_0' },
      { entity: 'issueProjection', entityId: 'iss_1' },
      { entity: 'issueProjection', entityId: 'shared_0' },
      { entity: 'session', entityId: 'session-0' },
    ]
    await expectConstantStatements(
      {
        ...pin(
          'anchors for a write batch',
          async (f) => {
            const edges = await f.policy.anchors.visibilityEdges(batch)
            const subjects = edges.flatMap((edge) => edge?.subjects ?? [])
            return { edges, values: await f.policy.anchors.currentValuesOf(subjects) }
          },
          (result) => {
            const { edges, values } = result as {
              edges: Awaited<ReturnType<Fixture['policy']['anchors']['visibilityEdges']>>
              values: readonly unknown[]
            }
            expect(edges[0]?.audience).toEqual([reader])
            expect(edges[0]?.subjects).toEqual([
              { entity: 'issueProjection', entityId: 'iss_0' },
              { entity: 'issueBrief', entityId: 'iss_0' },
              { entity: 'issueDescription', entityId: 'iss_0' },
              { entity: 'issueGitState', entityId: 'iss_0' },
              { entity: 'issueDep', entityId: issueDepId('iss_0', 'shared_0', 'blocked-by') },
              { entity: 'effect', entityId: 'eff-0' },
            ])
            expect(edges[1]).toBeNull()
            expect(edges[3]).toBeNull()
            // The subjects' records as the tables hold them; the issue has no
            // git observation, so that subject has no record.
            expect(values[0]).toMatchObject({ id: 'iss_0' })
            // No brief, so no brief record; the description is its own record.
            expect(values[1]).toBeUndefined()
            expect(values[2]).toEqual({ id: 'iss_0', text: 'desc' })
            expect(values[3]).toBeUndefined()
            expect(values[4]).toMatchObject({
              id: issueDepId('iss_0', 'shared_0', 'blocked-by'),
              fromId: 'iss_0',
              toId: 'shared_0',
            })
          },
        ),
        setup: async (size) => {
          const f = await fixture(size)
          await f.store.grants.upsert({
            resourceKind: 'issue',
            resourceId: 'iss_0',
            grantee: reader,
            verb: 'read',
            owner,
            visibility: 'personal',
            createdAt: '2026-09-11T00:00:00.000Z',
            actorKind: 'user',
            actorId: owner,
            onBehalfOf: owner,
          })
          // An effect record on every issue: the edge reads only the batch's (POD-6401).
          for (let i = 0; i < f.size; i++) {
            await f.store.effects.insert(
              fixtureWriteScope(),
              {
                id: `eff-${i}`,
                kind: 'issue.merge',
                target: { kind: 'issue', id: `iss_${i}` },
                input: {},
                deadlineAt: undefined,
                createdBy: null,
              },
              1_000,
            )
          }
          // A dependency edge on every issue, in the edge table: the anchors
          // list an issue's edges from it (POD-6770).
          for (let i = 0; i < f.size; i++) {
            await f.store.issues.addIssueDep(asIssueId(`iss_${i}`), asIssueId(`shared_${i}`))
          }
          return f
        },
      },
      // Current anchors and record projection use three issue reads, two
      // dependency reads, four panel reads, two effect reads, and one each for
      // labels, git state, grant audiences and sessions: fifteen grouped reads.
      15,
    )
  })
})
