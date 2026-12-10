import { fixtureWriteScope } from '@podium/sync/testing'
import { seedSessionRows } from './test-support/session-row-seed'
/**
 * THE BOOTSTRAP MUST NOT BE QUADRATIC IN THE CORPUS (POD-1614).
 *
 * ---------------------------------------------------------------------------
 * WHAT BROKE, STATED AS A MECHANISM
 * ---------------------------------------------------------------------------
 *
 * `scopeBootstrap` (packages/sync/src/authority/scoping.ts) asks the visibility
 * policy about EVERY ROW of the principal's world, one call per row. The
 * `conversation` arm of the policy `relay.ts` builds answered by loading the
 * WHOLE sessions table and linear-scanning it for a matching `resumeValue`:
 *
 *     const row = this.store.sessions.loadSessions().find(c => c.resumeValue === id)
 *
 * So one bootstrap cost `conversation rows x sessions`. On the live corpus
 * (2019 conversation rows, 1115 sessions) that measured 15.9 s p50 / 21.1 s max
 * in the server's own `feedBootstrap.read` counter — 18.9 s of it accounted for
 * by 2019 calls to `loadSessions()` at 9.34 ms each.
 *
 * The read is SYNCHRONOUS, so that is the event loop blocked whole. Everything
 * the operator saw came off that one wall: `/auth/status` taking 18.5 s, the
 * client's 10 s heartbeat deadline firing and force-closing the socket mid-
 * bootstrap, the reconnect starting a fresh 16-21 s bootstrap, and the app
 * taking ~60 s and two dropped connections to become usable.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS ASSERTS A CALL COUNT AND NOT A DURATION
 * ---------------------------------------------------------------------------
 *
 * A wall-clock bound is the obvious test and the wrong one: this repo's lanes
 * run under load, so a duration assertion measures the host and flakes, and to
 * be reliable it would need a corpus big enough to be slow — which makes the
 * fixture itself expensive. The DEFECT is not "slow", it is "does per-row work
 * that scales with the table". A call count states exactly that and is
 * deterministic at any size.
 *
 * It can say NO: before the fix `loadSessions()` is called once per conversation
 * row, so this reads CONVERSATIONS (24) instead of 0, and the second case's two
 * corpus sizes differ instead of matching.
 */

import { asSessionId, asUserId, firstAdminMemberId, issueDepId } from '@podium/model'
import { asCapabilityRef, asDeviceId, type Principal } from '@podium/protocol'
import { queryAttributionEnabled } from '@podium/runtime/query-attribution'
import type { EntityChangeSpec, Ledger } from '@podium/sync'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import type { SessionStore } from './store'
import { issueRowFixture } from './test-support/issue-row'
import { seedRows } from './test-support/seed-rows'
import { statementBudget } from './test-support/statement-budget'
import type { WriteContexts } from './write-contexts'

const OWNER = firstAdminMemberId()

/** The principal a real connection is served under — `relay.ts` builds this same
 *  shape from the authenticated transport, never from a payload. */
const feedPrincipal: Principal = {
  kind: 'user',
  user: OWNER,
  device: asDeviceId('dev:probe'),
  capability: asCapabilityRef('cap:probe'),
}

/** The registry's own `Ledger` and store — private, so the reach-in is named
 *  once here rather than cast at every call site (as `automation-removal-
 *  scoping.test.ts` does for the same reason). */
const internals = (reg: SessionRegistry) =>
  reg as unknown as { ledger: Ledger; store: SessionStore; writes: WriteContexts }

/**
 * Index `count` conversations and commit them through the Ledger, as the
 * discovery write does: the rows are real, and the commit names their records
 * (compare at save, POD-6770), so the bootstrap, which is built from the
 * tables, has them to ask the policy about. Their ids are the `resumeValue`s
 * the policy will be asked to resolve. Returns how many changes were appended.
 */
async function seedConversations(reg: SessionRegistry, count: number): Promise<number> {
  const { store, writes } = internals(reg)
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `conv-${i}`,
    agentKind: 'claude-code' as const,
    providerId: 'claude-code-jsonl',
    machineId: store.hostMachine!.id,
  }))
  const committed = await writes.system('conversations.discovery').commit({
    write: async (scope) => {
      await store.conversations.index.upsert(scope, rows)
    },
  })
  return committed.changes.length
}

/** How many times a bootstrap loads the WHOLE sessions table. */
async function loadSessionsCallsDuringBootstrap(reg: SessionRegistry): Promise<number> {
  const { ledger, store } = internals(reg)
  const original = store.sessions.loadSessions.bind(store.sessions)
  let calls = 0
  store.sessions.loadSessions = async () => {
    calls++
    return await original()
  }
  try {
    await ledger.authority.bootstrap(feedPrincipal)
  } finally {
    store.sessions.loadSessions = original
  }
  return calls
}

/**
 * How many times a bootstrap reaches the repository for issues and sessions,
 * split into BATCHED calls and POINT reads.
 *
 * The point-read counters are what state the defect: POD-1732 measured
 * ~3,400 `getIssue` and ~3,000 `findSessionByResumeValue` calls in a single
 * live bootstrap, which was 76% of `feedBootstrap.read` on its own. Counting
 * batches AND points separately is deliberate — a fix that merely memoized
 * would drive points down without ever producing a batch, and this has to tell
 * those two apart.
 */
async function bootstrapRepositoryCalls(reg: SessionRegistry): Promise<{
  batches: number
  pointReads: number
}> {
  const { ledger, store } = internals(reg)
  const originals = {
    getIssue: store.issues.getIssue.bind(store.issues),
    getIssues: store.issues.getIssues.bind(store.issues),
    getSession: store.sessions.getSession.bind(store.sessions),
    getSessions: store.sessions.getSessions.bind(store.sessions),
    findOne: store.sessions.findSessionByResumeValue.bind(store.sessions),
    findMany: store.sessions.findSessionsByResumeValues.bind(store.sessions),
  }
  let batches = 0
  let pointReads = 0
  store.issues.getIssue = async (id) => {
    pointReads++
    return await originals.getIssue(id)
  }
  store.sessions.getSession = async (id) => {
    pointReads++
    return await originals.getSession(id)
  }
  store.sessions.findSessionByResumeValue = async (v) => {
    pointReads++
    return await originals.findOne(v)
  }
  store.issues.getIssues = async (ids) => {
    batches++
    return await originals.getIssues(ids)
  }
  store.sessions.getSessions = async (ids) => {
    batches++
    return await originals.getSessions(ids)
  }
  store.sessions.findSessionsByResumeValues = async (vs) => {
    batches++
    return await originals.findMany(vs)
  }
  try {
    await ledger.authority.bootstrap(feedPrincipal)
  } finally {
    store.issues.getIssue = originals.getIssue
    store.issues.getIssues = originals.getIssues
    store.sessions.getSession = originals.getSession
    store.sessions.getSessions = originals.getSessions
    store.sessions.findSessionByResumeValue = originals.findOne
    store.sessions.findSessionsByResumeValues = originals.findMany
  }
  return { batches, pointReads }
}

describe('POD-1614 — a bootstrap does not re-read the sessions table per row', () => {
  it('never loads the whole sessions table while scoping conversation rows', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const CONVERSATIONS = 24

    // CONTROL: the rows really landed in the change log, so the bootstrap below
    // has 24 conversation rows to ask the policy about. Without this, a count of
    // 0 would pass just as well against a world that was empty — which is the
    // one way this assertion could be satisfied for the wrong reason.
    expect(await seedConversations(reg, CONVERSATIONS)).toBe(CONVERSATIONS)

    // THE ASSERTION THAT WAS FAILING. Before the fix this was CONVERSATIONS: one
    // full 49-column load of every session, per conversation row.
    expect(await loadSessionsCallsDuringBootstrap(reg)).toBe(0)
  })

  it('costs the same whether the corpus has 8 conversation rows or 64', async () => {
    const small = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await seedConversations(small, 8)
    const large = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await seedConversations(large, 64)

    // The property, stated directly: growing the corpus 8x must not grow the
    // per-row table scans at all. Before the fix these read 8 and 64.
    expect(await loadSessionsCallsDuringBootstrap(large)).toBe(
      await loadSessionsCallsDuringBootstrap(small),
    )
  })
  it('reads only the anchored rows for a delivery, afresh after each append', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const { ledger, store } = internals(reg)
    // Every member reads every task that EXISTS (design §2.2, §4.1; 6d0dc46741
    // retired the owner-or-grant read), so the anchored issues are real rows.
    // Their legacy grants stay: the grant audiences still anchor the rows.
    for (const issueId of ['i1', 'i2']) {
      await store.grants.upsert({
        resourceKind: 'issue',
        resourceId: issueId,
        grantee: OWNER,
        verb: 'read',
        owner: OWNER,
        visibility: 'personal',
        createdAt: '2026-01-01T00:00:00.000Z',
        actorKind: 'user',
        actorId: 'cache-test',
        onBehalfOf: OWNER,
      })
    }
    await seedRows(store, async () => await store.repos.addRepo('/r', store.hostMachine!.id))
    await store.transact(async () => {
      for (const [index, id] of ['i1', 'i2'].entries()) {
        await seedRows(
          store,
          async () =>
            await store.issues.upsertIssue(fixtureWriteScope(), {
              ...issueRowFixture({ id, repoPath: '/r', seq: index + 1, ownerUserId: OWNER }),
              repoId: undefined,
              machineId: store.hostMachine!.id,
              parentId: null,
              worktreePath: null,
            } as never),
        )
      }
    })
    // RE-POINTED, NOT RELAXED [POD-3261]. The conserved quantity this test names
    // is ONE SESSION READ per generation, however many anchored issue refs the
    // batch carries; only the read changed. It was `loadSessions()` — every live
    // row, 49 columns, filtered in memory — and it is now the indexed
    // `issue_id IN (…)` lookup, sized once from the issues that have a
    // visibility audience. `loadSessions` is asserted to be gone from this path
    // as well, so the count below cannot be satisfied by the old read coming
    // back beside the new one.
    const sessionLoads = vi.spyOn(store.sessions, 'findSessionsByIssueIds')
    const wholeTableLoads = vi.spyOn(store.sessions, 'loadSessions')
    const dependencyId = issueDepId('i1', 'i-target', 'blocked-by')
    await store.sync.appendChanges(
      [
        // One normalized record per issue; visibility anchors use that same row.
        { entity: 'issueProjection', entityId: 'i1', op: 'upsert', payload: '{"v":1}' },
        { entity: 'issueProjection', entityId: 'i2', op: 'upsert', payload: '{"v":1}' },
        { entity: 'issueDep', entityId: dependencyId, op: 'upsert', payload: '{"dep":true}' },
      ],
      1000,
    )
    const first = await ledger.authority.changesSince(0, feedPrincipal)
    if (first === null || first.kind !== 'batch') {
      throw new Error('expected the first scoped delivery to be a batch')
    }
    // Before POD-3261 this fixture made 5 latest-state folds (one anchor scan
    // plus current values) and 2 full session loads; until POD-6156 it made one
    // fold of the whole installed world per append, and until POD-6770 one
    // grouped read of the installed copy by key. Now nothing reads the stored
    // copy at all: the subjects' current values are built from the model
    // tables, and the issues' sessions are one indexed read.
    expect(sessionLoads).toHaveBeenCalledTimes(1)
    expect(wholeTableLoads).toHaveBeenCalledTimes(0)
    expect(
      first.changes.filter(
        (change) =>
          change.entity === 'issueProjection' && change.entityId === 'i1' && change.op === 'upsert',
      ),
    ).toHaveLength(2)
    expect(first.changes).toContainEqual(
      expect.objectContaining({
        entity: 'issueProjection',
        entityId: 'i1',
        op: 'upsert',
        value: { v: 1 },
      }),
    )
    expect(first.changes).toContainEqual(
      expect.objectContaining({
        entity: 'issueDep',
        entityId: dependencyId,
        op: 'upsert',
        value: { dep: true },
      }),
    )

    const cursor = await store.sync.maxChangeSeq()
    await store.sync.appendChanges(
      [
        { entity: 'issueProjection', entityId: 'i1', op: 'upsert', payload: '{"v":2}' },
        { entity: 'issueProjection', entityId: 'i1', op: 'upsert', payload: '{"v":2}' },
      ],
      2000,
    )
    const second = await ledger.authority.changesSince(cursor, feedPrincipal)
    if (second === null || second.kind !== 'batch') {
      throw new Error('expected the refreshed scoped delivery to be a batch')
    }
    // Each delivery reads the database afresh, so current values cannot come
    // from the previous delivery.
    expect(sessionLoads).toHaveBeenCalledTimes(2)
    expect(second.changes).toContainEqual(
      expect.objectContaining({
        entity: 'issueProjection',
        entityId: 'i1',
        op: 'upsert',
        value: { v: 2 },
      }),
    )
  })
})

describe('POD-1732 — a bootstrap resolves visibility in batches, not per row', () => {
  it('grows its corpus without growing its point-read count', async () => {
    const small = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const large = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })

    // CONTROL, same reason as the POD-1614 case above: prove the rows landed,
    // or a count of 0 passes against an empty world for the wrong reason.
    expect(await seedConversations(small, 8)).toBe(8)
    expect(await seedConversations(large, 64)).toBe(64)

    const a = await bootstrapRepositoryCalls(small)
    const b = await bootstrapRepositoryCalls(large)

    // THE CONSERVED QUANTITY. An 8x corpus must not multiply the reads. Before
    // POD-1732 the point reads scaled with the row count — the live bootstrap
    // did ~3,400 getIssue and ~3,000 findSessionByResumeValue calls — so this
    // read 8-vs-64 instead of matching.
    expect(b.pointReads).toBe(a.pointReads)

    // AND IT MUST BE A BATCH, not a memo. A memoizing fix also flattens the
    // point-read count, so without this a cache would pass a batching test.
    // The prefetch runs once per non-empty set, so the count is bounded and
    // identical at both sizes rather than proportional to either.
    expect(b.batches).toBe(a.batches)
    expect(b.batches).toBeLessThanOrEqual(3)
  })
})

/**
 * THE GRANT READ IS THE ONE THAT WAS LEFT [POD-3261].
 *
 * POD-3870 replaces the former one-query-per-pass grant prefetch with the
 * committed world index. Both point and batch repository reads must stay zero
 * as the corpus and reader counts grow; delivered rows are the positive control.
 */
const OTHER_OWNER = asUserId('usr_someone_else')

/** Issues owned by somebody else and read-granted to OWNER, so every one of
 *  them reaches the grant read. Real rows: the bootstrap is built from the
 *  model tables (POD-6770), so an entry with no row is not in the world. */
async function seedGrantedIssues(reg: SessionRegistry, count: number): Promise<number> {
  const { store } = internals(reg)
  const ids = Array.from({ length: count }, (_, i) => `iss_shared_${i}`)
  await seedRows(store, async () => await store.repos.addRepo('/r', store.hostMachine!.id))
  for (const id of ids) {
    await store.grants.upsert({
      resourceKind: 'issue',
      resourceId: id,
      grantee: OWNER,
      verb: 'read',
      owner: OTHER_OWNER,
      visibility: 'personal',
      createdAt: '2026-01-01T00:00:00.000Z',
      actorKind: 'user',
      actorId: 'grant-batching-probe',
      onBehalfOf: OTHER_OWNER,
    })
  }
  await store.transact(async () => {
    for (const [index, id] of ids.entries()) {
      await seedRows(
        store,
        async () =>
          await store.issues.upsertIssue(fixtureWriteScope(), {
            ...issueRowFixture({ id, repoPath: '/r', seq: index + 1, ownerUserId: OTHER_OWNER }),
            repoId: undefined,
            machineId: store.hostMachine!.id,
            parentId: null,
            worktreePath: null,
          } as never),
      )
    }
  })
  // The feed's head: the load is stamped with it.
  await store.sync.appendChanges(
    [{ entity: 'issueProjection', entityId: ids[0] ?? 'none', op: 'upsert', payload: '{}' }],
    1000,
  )
  return (await store.issues.getIssues(ids)).size
}

/** Wait until the authority has delivered every captured batch. Its broadcast
 *  prepares each batch (reading that batch's grant edges) on a promise tail
 *  after the capture returns; a probe opened before it settles counts those
 *  reads as the measured operation's. */
async function publicationSettled(reg: SessionRegistry): Promise<void> {
  const authority = internals(reg).ledger.authority as unknown as { broadcastTail: Promise<void> }
  await new Promise((resolve) => setTimeout(resolve, 0))
  await authority.broadcastTail
}

/** Count the entire async pass, keeping the probes installed until delivery finishes. */
async function grantReadsDuring(
  reg: SessionRegistry,
  run: () => Promise<unknown>,
): Promise<{
  points: number
  batches: number
  /** Grouped reads per resource kind. */
  byKind: Map<string, number>
}> {
  const { store } = internals(reg)
  const one = store.grants.listForResource.bind(store.grants)
  const many = store.grants.listForResources.bind(store.grants)
  const grouped = store.grants.loadForResourcesOfKinds.bind(store.grants)
  let points = 0
  let batches = 0
  const byKind = new Map<string, number>()
  store.grants.listForResource = async (kind, id) => {
    points++
    return await one(kind, id)
  }
  store.grants.listForResources = async (kind, ids) => {
    batches++
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
    return await many(kind, ids)
  }
  // The feed's own pass asks through the operation loader (POD-6217).
  store.grants.loadForResourcesOfKinds = async (resources) => {
    batches++
    for (const kind of Object.keys(resources)) byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
    return await grouped(resources)
  }
  try {
    await run()
  } finally {
    store.grants.listForResource = one
    store.grants.listForResources = many
    store.grants.loadForResourcesOfKinds = grouped
  }
  return { points, batches, byKind }
}

// POD-3870 served these reads from the world index's grants copy; POD-6155
// removed the copy. A pass now reads the edges it needs in one grouped query
// per resource kind, so the count stays fixed however many rows are shared.
describe('POD-6155 — feed passes read grants in one grouped query', () => {
  it('reads shared corpus grants in one query, however large the corpus', async () => {
    const small = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const large = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })

    // CONTROL. Without it a fixed count passes just as well against a world with
    // no shared rows in it, which is the one way this could be satisfied for the
    // wrong reason.
    expect(await seedGrantedIssues(small, 4)).toBe(4)
    expect(await seedGrantedIssues(large, 32)).toBe(32)
    await publicationSettled(small)
    await publicationSettled(large)

    const a = await grantReadsDuring(small, () =>
      internals(small).ledger.authority.bootstrap(feedPrincipal),
    )
    const b = await grantReadsDuring(large, () =>
      internals(large).ledger.authority.bootstrap(feedPrincipal),
    )

    // No point read, and the same grouped reads at either size, never one per
    // shared row. Tasks are shared (POD-6288: every member reads every task),
    // so a bootstrap reads no issue grant at all.
    expect(a.points).toBe(0)
    expect(b.points).toBe(0)
    expect(a.byKind.get('issue')).toBeUndefined()
    expect(b.byKind).toEqual(a.byKind)

    // AND THE ANSWER IS UNCHANGED — the rows the grant admits are still in the
    // world. A prefetch that returned nothing would satisfy every count above.
    const world = await internals(large).ledger.authority.bootstrap(feedPrincipal)
    expect(world.changes.filter((change) => change.entity === 'issueProjection')).toHaveLength(32)
  })

  it('reads no session grant for a batch across subscribed principals (POD-6283)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const { ledger, store } = internals(reg)
    // Session subjects do not trigger the issue-anchor rescope threshold (32).
    // Seed only grants, so no earlier feed delivery can reach these subscribers.
    for (let i = 0; i < 50; i++) {
      await store.grants.upsert({
        resourceKind: 'session',
        resourceId: `shared_${i}`,
        grantee: OWNER,
        verb: 'read',
        owner: OTHER_OWNER,
        visibility: 'personal',
        createdAt: '2026-09-11T00:00:00Z',
        actorKind: 'user',
        actorId: OTHER_OWNER,
        onBehalfOf: OTHER_OWNER,
      })
    }

    const delivered: number[] = []
    const payloads: unknown[] = []
    let finishDelivery!: () => void
    const delivery = new Promise<void>((resolve) => {
      finishDelivery = resolve
    })
    const onDelivery = (subscriber: number, batch: unknown) => {
      payloads.push(batch)
      delivered.push(subscriber)
      if (delivered.length === 10) finishDelivery()
    }
    const unsubscribe = Array.from({ length: 10 }, (_, i) =>
      ledger.authority.subscribe(
        {
          ...feedPrincipal,
          device: asDeviceId(`dev:budget-${i}`),
          capability: asCapabilityRef(`cap:budget-${i}`),
        },
        (batch) => onDelivery(i, batch),
      ),
    )
    try {
      const publish = () =>
        grantReadsDuring(reg, async () => {
          const ids = Array.from({ length: 50 }, (_, i) => asSessionId(`shared_${i}`))
          await internals(reg)
            .writes.system('conversations.discovery')
            .commit({
              write: async (scope) =>
                await seedSessionRows(
                  store,
                  scope,
                  ids.map((id) => ({
                    id,
                    ownerUserId: OTHER_OWNER,
                    agentKind: 'codex',
                    cwd: '/repo',
                    title: id,
                    name: null,
                    originKind: 'spawn',
                    conversationId: null,
                    resumeKind: null,
                    resumeValue: null,
                    status: 'exited',
                    exitCode: 0,
                    durableLabel: id,
                    createdAt: '2026-11-11T00:00:00.000Z',
                    lastActiveAt: '2026-11-11T00:00:00.000Z',
                    lastOutputAt: null,
                    lastInputAt: null,
                    lastResumedAt: null,
                    machineId: store.hostMachine!.id,
                    headless: false,
                    issueId: null,
                    archived: false,
                    workState: null,
                  })),
                ),
            })
          await delivery
        })
      // Attribution must be enabled before import. The focused acceptance run
      // enables it; ordinary suite runs retain the repository-call guard.
      const budget = queryAttributionEnabled ? await statementBudget(publish) : null
      const reads = budget?.result ?? (await publish())
      if (budget) {
        expect(budget.statements).toBeGreaterThan(0)
        // Sessions are private: their visibility is their owner, so the 50
        // legacy session grants seeded above are never read.
        const grantReads = [...budget.byQuery].filter(([sql]) => /\bgrants\b/i.test(sql))
        expect(grantReads.reduce((sum, [, n]) => sum + n, 0)).toBe(0)
      }
      expect(delivered).toEqual(Array.from({ length: 10 }, (_, i) => i))
      // Every subscriber is answered, and none receives a session it was only
      // granted: a legacy session grant admits nobody.
      for (const batch of payloads) {
        expect(batch).toEqual(expect.objectContaining({ kind: 'batch' }))
        expect(
          ((batch as { changes?: { entity: string }[] }).changes ?? []).filter(
            (change) => change.entity === 'session',
          ),
        ).toEqual([])
      }
      expect(reads.points).toBe(0)
      expect(reads.batches).toBe(0)
    } finally {
      for (const off of unsubscribe) off()
    }
  })
})
