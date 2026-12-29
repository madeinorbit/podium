/**
 * COLLECTION RULES READ THE VALUE THE RECORD CARRIES (POD-7084).
 *
 * Sessions and issues are written through the store's own write paths,
 * including an observation lease (since POD-7757 the server keeps no copy of the
 * checkpoint, whose turn state POD-7682 had already stopped reading; the row holds
 * the value the daemon reported), and an offer made stale by a later input. Their records are built by the
 * real record builders. Then every declared rule over sessions and issues
 * must answer in SQL (`collection-sql.ts`, on this SQLite schema) exactly
 * what it answers in JavaScript over the built records. "Asking" is pinned on top: it follows the
 * row's own agent state, whatever a checkpoint's turn state says.
 */

import {
  type AgentRuntimeState,
  actorUser,
  asMachineId,
  asSessionId,
  declaredRules,
  firstAdminMemberId,
  type IssueId,
  matchesWhere,
  type RuleArgs,
  type SessionFinalState,
  type SessionId,
} from '@podium/model'
import { collectRecords } from '@podium/sync/record-builders'
import { fixtureWriteScope } from '@podium/sync/testing'
import { getTableName, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sessions } from '../migrations/schema'
import type { SessionStore } from '../store'
import type { SessionRow } from '../store/types'
import { ruleDialectOfStore, runCollectionStatement } from '../test-support/collection-statement'
import { issueRowFixture } from '../test-support/issue-row'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { storeSql } from '../test-support/store-sql'
import { type CollectionKind, collectionFields, collectionQuery } from './collection-sql'
import { policyFor } from './policy'
import { type RecordReads, serverRecordBuilders } from './record-builders'

const NOW = Date.parse('2026-11-17T12:00:00.000Z')
const RECENT_DAYS = policyFor(undefined).recentDays
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString()
const state = (
  phase: AgentRuntimeState['phase'],
  idle?: 'done' | 'question',
): AgentRuntimeState => ({
  phase,
  since: ago(1),
  nativeSubagentCount: 0,
  ...(idle ? { idle: { kind: idle } } : {}),
})

/** A session that stopped while its agent asked for something or had failed (POD-9451). */
const stopped = (state: SessionFinalState['state']): Partial<SessionRow> => ({
  status: 'exited',
  finalState: { state, since: ago(1) },
})

interface Planted {
  readonly id: string
  readonly row?: Partial<SessionRow>
  readonly offerAt?: string
  /** An input the daemon reported after the offer was made (POD-8050: `input_seen_at`). */
  readonly inputAt?: string
  readonly checkpoint?: AgentRuntimeState
}

/** What each session's row says, and what its satellites say over it. */
const PLANTED: readonly Planted[] = [
  ...[
    { name: 'current', eventAt: NOW },
    { name: 'old', eventAt: NOW - (RECENT_DAYS + 1) * 86_400_000 },
    { name: 'cutoff', eventAt: NOW - RECENT_DAYS * 86_400_000 + 120_000 },
  ].flatMap(({ name, eventAt }) =>
    [
      { suffix: 'exact', lag: 0 },
      // A record time behind the last activity: written on events that matter (POD-8055).
      { suffix: 'coarse', lag: 5 * 60_000 },
    ].map(({ suffix, lag }) => ({
      id: `s-recency-${name}-${suffix}`,
      row: { status: 'exited' as const, lastActiveAt: new Date(eventAt - lag).toISOString() },
    })),
  ),
  { id: 's-row-asks', row: { ...stopped('blocked'), issueId: 'iss_a' as IssueId } },
  { id: 's-row-failed', row: stopped('error') },
  // A checkpoint's turn state says nothing (POD-7682).
  { id: 's-checkpoint-asks', checkpoint: state('needs_user') },
  { id: 's-checkpoint-done', row: stopped('blocked'), checkpoint: state('idle', 'done') },
  // Nor does the agent state the row held while it ran (POD-9451).
  { id: 's-ran-asking', row: { agentState: state('needs_user') } },
  { id: 's-offer', row: { issueId: 'iss_a' as IssueId }, offerAt: ago(2), inputAt: ago(3) },
  // A later input makes the offer stale: the record carries none.
  { id: 's-stale-offer', offerAt: ago(2), inputAt: ago(1) },
  {
    id: 's-archived',
    row: { ...stopped('blocked'), archived: true, issueId: 'iss_a' as IssueId },
  },
  {
    id: 's-deleted',
    row: { ...stopped('blocked'), deletedAt: ago(1), deletionSource: 'standalone' },
  },
  {
    id: 's-shell',
    row: { agentKind: 'shell', issueId: 'iss_b' as IssueId, refIssueId: 'iss_a' as IssueId },
  },
]

/** Issue rows: a tree with a grandchild, a closed one, a proposed one, a deleted one. */
const ISSUES = [
  { id: 'iss_a', seq: 1, parentId: null, stage: 'in_progress', updatedAt: ago(1) },
  {
    id: 'iss_b',
    seq: 2,
    parentId: 'iss_a',
    stage: 'done',
    closedReason: 'done',
    updatedAt: ago(20),
  },
  {
    id: 'iss_c',
    seq: 3,
    parentId: 'iss_b',
    stage: 'backlog',
    startedBySession: 's-offer',
    updatedAt: ago(8),
  },
  {
    id: 'iss_d',
    seq: 4,
    parentId: null,
    stage: 'proposed',
    supersededBy: 'iss_a',
    updatedAt: ago(2),
  },
  {
    id: 'iss_e',
    seq: 5,
    parentId: null,
    stage: 'review',
    archived: true,
    duplicateOf: 'iss_b',
    updatedAt: ago(3),
  },
] as const

/** Arguments every declared rule over these types can be answered with. */
const ARGS: readonly RuleArgs[] = [
  {
    recentDays: 7,
    issueId: 'iss_a',
    sessionId: 's-offer',
    id: 's-offer',
    root: 'iss_a',
    stage: 'in_progress',
    priority: 2,
  },
  {
    recentDays: 30,
    issueId: 'iss_b',
    sessionId: 's-shell',
    id: 'iss_c',
    root: 'iss_b',
    stage: 'proposed',
    priority: 1,
  },
]

function sessionRow(
  planted: Planted,
  owner: SessionRow['ownerUserId'],
  machineId: SessionRow['machineId'],
): SessionRow {
  return {
    id: asSessionId(planted.id),
    ownerUserId: owner,
    agentKind: 'codex',
    cwd: '/workspace',
    title: planted.id,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    spawnFailure: null,
    durableLabel: `podium-${planted.id}`,
    createdAt: ago(50),
    lastActiveAt: ago(1),
    geometry: { cols: 120, rows: 40 },
    archived: false,
    workState: null,
    machineId,
    lastResumedAt: null,
    spawnedBy: 'user',
    issueId: null,
    refIssueId: null,
    refLetter: null,
    refDraft: null,
    stoppedAt: null,
    stopReason: null,
    workflowRunId: null,
    workflowStepId: null,
    agentProfileId: null,
    deletedAt: null,
    deletionSource: null,
    deletedByIssueId: null,
    createdBy: { actor: actorUser(owner!), onBehalfOf: owner! },
    ...planted.row,
  }
}

async function plant(store: SessionStore): Promise<void> {
  const owner = await firstAdminMemberId(store)
  for (const issue of ISSUES) {
    await store.issues.upsertIssue(
      fixtureWriteScope(),
      issueRowFixture({ archived: false, closedReason: null, ...issue }),
    )
  }
  for (const planted of PLANTED) {
    const id = asSessionId(planted.id)
    await seedSessionRow(
      store,
      fixtureWriteScope(),
      sessionRow(planted, owner, asMachineId(store.hostMachine!.id)),
    )
    if (planted.offerAt) {
      await store.sessions.setOffer(fixtureWriteScope(), id, {
        message: 'Ready',
        actions: [],
        createdAt: planted.offerAt,
      })
      if (planted.inputAt)
        await store.sessions.markOfferInputSeen(fixtureWriteScope(), id, planted.inputAt)
    }
    if (planted.checkpoint) {
      await store.observationCheckpoints.advanceGeneration(id, 'codex', `thread-${planted.id}`)
    }
  }
}

const KINDS: readonly CollectionKind[] = ['session', 'issueProjection']

describe('collection rules over the server tables', () => {
  let store: SessionStore
  const built = new Map<CollectionKind, Readonly<Record<string, unknown>>[]>()

  beforeAll(async () => {
    store = await openTestStore(':memory:')
    await plant(store)
    const reads = {
      store,
      effectExecutors: { get: () => undefined },
      now: () => NOW,
    } as unknown as RecordReads
    for (const kind of KINDS) {
      const records = await collectRecords(serverRecordBuilders().streamAll(reads, kind))
      built.set(
        kind,
        records.map(({ value }) => value as Record<string, unknown>),
      )
    }
  })

  afterAll(async () => {
    await store?.close()
  })

  const keyOf = (kind: CollectionKind, value: Readonly<Record<string, unknown>>) =>
    String(kind === 'session' ? value['sessionId'] : value['id'])

  function jsAnswer(
    kind: CollectionKind,
    where: Parameters<typeof matchesWhere>[0],
    args: RuleArgs,
  ): string[] {
    const values = built.get(kind)!
    const parents = new Map(
      values.map((v) => [keyOf(kind, v), v['parentId'] as string | undefined]),
    )
    return values
      .filter((value) =>
        matchesWhere(where, value, {
          now: NOW,
          args,
          parentOf: (id) => parents.get(id),
          idOf: (v) => keyOf(kind, v),
        }),
      )
      .map((value) => keyOf(kind, value))
      .sort()
  }

  // On the run's engine, in its dialect (POD-7118).
  async function sqlAnswer(
    kind: CollectionKind,
    where: Parameters<typeof matchesWhere>[0],
    args: RuleArgs,
  ): Promise<string[]> {
    const query = collectionQuery(kind, where, args, NOW, ruleDialectOfStore(store))
    return (await runCollectionStatement<{ id: string }>(store, query)).map((r) => r.id).sort()
  }

  it('builds the planted records, without the deleted session', () => {
    expect(
      built
        .get('session')!
        .map((v) => keyOf('session', v))
        .sort(),
    ).toEqual(
      PLANTED.filter((p) => p.id !== 's-deleted')
        .map((p) => p.id)
        .sort(),
    )
    expect(built.get('issueProjection')!.length).toBe(ISSUES.length)
  })

  it('maps every field a declared rule reads', () => {
    for (const rule of declaredRules()) {
      if (!(KINDS as readonly string[]).includes(rule.of)) continue
      expect(
        () => collectionQuery(rule.of as CollectionKind, rule.where, ARGS[0]!, NOW),
        rule.id,
      ).not.toThrow()
    }
    expect(collectionFields('session')).toContain('finalState')
  })

  for (const id of ['session.recent', 'session.noIssue']) {
    it(`${id}: a five-minute gap preserves current activity and old history at the default days window (POD-8051)`, async () => {
      const rule = declaredRules().find((rule) => rule.id === id)!
      const selected = await sqlAnswer('session', rule.where, { recentDays: RECENT_DAYS })
      for (const suffix of ['exact', 'coarse']) {
        expect(selected).toContain(`s-recency-current-${suffix}`)
        expect(selected).not.toContain(`s-recency-old-${suffix}`)
      }
    })

    it(`${id}: the exact days cutoff can distinguish a five-minute-old value (POD-8051)`, async () => {
      // The window's unit does not round the cutoff. This is the boundary exception reported
      // to POD-7368; a final value released at stop removes that lag for ended sessions.
      const rule = declaredRules().find((rule) => rule.id === id)!
      const selected = await sqlAnswer('session', rule.where, { recentDays: RECENT_DAYS })
      expect(selected).toContain('s-recency-cutoff-exact')
      expect(selected).not.toContain('s-recency-cutoff-coarse')
    })
  }

  for (const rule of declaredRules().filter((r) => (KINDS as readonly string[]).includes(r.of))) {
    for (const [at, args] of ARGS.entries()) {
      it(`${rule.id} (arguments ${at + 1}) answers as its records do`, async () => {
        const kind = rule.of as CollectionKind
        expect(await sqlAnswer(kind, rule.where, args)).toEqual(jsAnswer(kind, rule.where, args))
      })
    }
  }

  it('reads asking from the final state and the offer, and drops a stale offer', async () => {
    const asking = declaredRules().find((rule) => rule.id === 'session.asking')!
    const want = ['s-checkpoint-done', 's-offer', 's-row-asks', 's-row-failed']
    expect(jsAnswer('session', asking.where, {})).toEqual(want)
    expect(await sqlAnswer('session', asking.where, {})).toEqual(want)
  })

  it("answers blocked exactly as the row's own final state says", async () => {
    const raw = storeSql(store)
    const state =
      raw.engine === 'pg'
        ? sql`(${sql.identifier(sessions.finalStateJson.name)} ->> 'state')`
        : sql`json_extract(${sql.identifier(sessions.finalStateJson.name)}, '$.state')`
    const notArchived =
      raw.engine === 'pg'
        ? sql`NOT ${sql.identifier(sessions.archived.name)}`
        : sql`${sql.identifier(sessions.archived.name)} = 0`
    const rowOnly = await raw.all<{ id: SessionId }>(
      sql`SELECT ${sql.identifier(sessions.id.name)} AS id FROM ${sql.identifier(getTableName(sessions))} WHERE ${state} = 'blocked' AND ${sql.identifier(sessions.deletedAt.name)} IS NULL AND ${notArchived}`,
    )
    expect(rowOnly.map((r) => r.id).sort()).toEqual(['s-checkpoint-done', 's-row-asks'])
  })
})
