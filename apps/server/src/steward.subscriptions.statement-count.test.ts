import { systemPrincipal } from './command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { TEST_MACHINE_ID } from './test-support/machine-id'
/**
 * A steward poll reads only the subscriptions that can match its events
 * [POD-6208, server-data rules 5 and 8]. Subscriptions are never cleaned up,
 * so rows of finished sessions and closed issues pile up; the poll used to read
 * every enabled one and check each in memory, with an issue lookup per
 * relationship row. Here the same poll runs over 5 and over 200 subscriptions
 * that cannot match it, and both the statements it runs and the subscription
 * rows it reads stay the same.
 */

import { asSessionId, type SessionMeta } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { describe, expect, it, vi } from 'vitest'
import { type IssueDeps, IssueService } from './modules/issues/service'
import { issueTestPlumbing } from './modules/issues/service/test-plumbing'
import { type StewardDeps, StewardService } from './steward'
import type { SessionStore, Subscription } from './store'
import { probeStatements } from './store/executor/statement-probe'
import { openTestStore } from './test-support/open-test-store'
import { expectConstantRoundTrips } from './test-support/round-trip-count'
import { seedRows } from './test-support/seed-rows'
import { sessionReadPorts } from './test-support/session-facts'
import { expectConstantStatements, type StatementPin } from './test-support/statement-count'

interface Fixture {
  store: SessionStore
  steward: StewardService
  sendNotice: ReturnType<typeof vi.fn>
}

const subscription = (over: Partial<Subscription>): Subscription => ({
  id: 'sub',
  subscriberKind: 'issue',
  subscriberId: 'iss_p',
  event: 'issue.closed',
  sourceKind: 'relationship',
  sourceRef: 'my-children',
  deliverNudge: true,
  deliverNotify: false,
  origin: 'custom',
  enabled: true,
  createdAt: '2026-07-01T00:00:00.000Z',
  ...over,
})

/** One subscription that can never match the poll, of each kind in turn: an
 *  explicit session or issue source the poll does not name, and relationship
 *  sources whose subscriber (an issue, or a session) is no ancestor of it. */
const stale = (i: number): Subscription => {
  const id = `sub_stale_${String(i).padStart(4, '0')}`
  const createdAt = `2026-07-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`
  switch (i % 4) {
    case 0:
      return subscription({
        id,
        createdAt,
        event: 'session.finished',
        sourceKind: 'session',
        sourceRef: `ses_old_${i}`,
        subscriberId: `iss_old_${i}`,
      })
    case 1:
      return subscription({ id, createdAt, sourceKind: 'issue', sourceRef: `iss_old_${i}` })
    case 2:
      return subscription({ id, createdAt, subscriberId: `iss_old_${i}` })
    default:
      return subscription({
        id,
        createdAt,
        subscriberKind: 'session',
        subscriberId: `ses_old_${i}`,
        sourceRef: 'my-subtree',
      })
  }
}

async function setup(size: number): Promise<Fixture> {
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  await store.repos.addRepo('/r', store.hostMachine!.id)
  await store.events.setStewardState('cursor', '0')
  const sessions: SessionMeta[] = []
  const settings = normalizeSettings({
    steward: { enabled: true },
    gitWorkflow: { defaultParentBranch: '', autoRebaseBeforeMerge: true },
    sessionDefaults: { agent: 'claude-code' },
  })
  let clockMs = Date.parse('2026-07-02T00:00:00.000Z')
  const now = () => new Date(clockMs++).toISOString()
  const issueDeps: IssueDeps = {
    resolveMachine: async () => TEST_MACHINE_ID,
    store,
    ...sessionReadPorts(() => sessions),
    getSettings: async () => settings,
    spawnSession: vi.fn(async () => ({
      sessionId: asSessionId('s1'),
      machine: 'machine-under-test',
    })),
    readRepo: vi.fn(async () => ({ ok: true, output: '' })),
    ...issueTestPlumbing(undefined, { store }),
    now,
  }
  const issues = await IssueService.create(issueDeps)
  const sendNotice = vi.fn()
  const deps: StewardDeps = {
    principal: systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'steward'),
    writer: issues.reports.store.serverWriter,
    store: store.events,
    facts: store.notificationFacts,
    messages: store.messages,
    issues,
    readRunningFacts: async () => sessionReadPorts(() => sessions).residentRunningFacts(),
    readSessionFactsByIds: async (ids) =>
      await sessionReadPorts(() => sessions).readSessionFactsByIds(ids),
    sessionById: async (sessionId) => sessions.find((s) => s.sessionId === sessionId),
    sendNotice,
    getSettings: async () => settings,
    now,
  }
  const epic = await issues.crud.create(issues.reports.store.serverWriter, {
    repoPath: '/r',
    title: 'Epic',
    startNow: false,
  })
  await issues.crud.update(issues.reports.store.serverWriter, epic.id, {
    worktreePath: '/r/.worktrees/epic',
  })
  const child = await issues.crud.create(issues.reports.store.serverWriter, {
    repoPath: '/r',
    title: 'Child',
    parentId: epic.id,
    startNow: false,
  })
  sessions.push({
    sessionId: asSessionId('psess'),
    agentKind: 'claude-code',
    cwd: '/r/.worktrees/epic',
    status: 'live',
    issueId: epic.id,
  } as never)
  // The one subscription the poll matches: the epic watches its children close.
  await seedRows(store, () =>
    store.events.addSubscription(subscription({ id: 'sub_match', subscriberId: epic.id })),
  )
  await seedRows(store, async () => {
    for (let i = 0; i < size; i++) await store.events.addSubscription(stale(i))
  })
  const steward = new StewardService(deps)
  // Consume the set-up events, so the measured poll holds only the close.
  await steward.tick()
  await issues.crud.close(issues.reports.store.serverWriter, child.id)
  sendNotice.mockClear()
  return { store, steward, sendNotice }
}

const pin: StatementPin<Fixture> = {
  name: 'steward poll with stored subscriptions',
  setup,
  target: (f) => f.store,
  run: async (f) => await f.steward.tick(),
  check: (_result, f) => {
    const texts = f.sendNotice.mock.calls.map((call) => String(call[1]))
    expect(texts.filter((text) => text.startsWith('Subscription: issue.closed'))).toHaveLength(1)
  },
  teardown: async (f) => await f.store.close(),
}

/** The subscription rows one poll reads, at a given number of stale rows. */
async function subscriptionRowsRead(size: number): Promise<number> {
  const f = await setup(size)
  let rows = 0
  const detach = probeStatements(f.store as never, (observation) => {
    if (/from "subscriptions"/i.test(observation.sql)) rows += observation.rows
  })
  try {
    await f.steward.tick()
  } finally {
    detach()
    await f.store.close()
  }
  return rows
}

describe('steward subscription matching (POD-6208)', () => {
  it('runs a fixed number of statements, however many subscriptions cannot match', async () => {
    // POD-6218: each earliest-admin lookup is one statement (the row), not two: 62 -> 59.
    // POD-6769: the poll's issue writes build the issue and its personal
    // records before and after (compare at save): +9 with the body headers
    // (POD-6767). The base ran 75 against its pin of 59 at ef26e79e4e.
    // POD-6920: derived change capture. No build before the write; each
    // commit drains its capture (one statement) and builds the records the
    // write reached, after it: 83 at 9e858cc535 -> 77.
    // POD-6934: re-measured on integrate/6253-sync-log 46735ff09a and on the merge: 77 -> 76.
    // POD-8378: one poll is one operation; its per-operation memos (the repo registry among
    // them) read once per poll: 76 -> 74.
    await expectConstantStatements(pin, 74)
  })

  // ROUND TRIPS ON HOSTED POSTGRES [POD-6992, POD-6958 design 2.11]: the driver calls that
  // wait for the server, counted by the Postgres driver's pipelining (BEGIN with the first
  // statement or with the workspace lock, one per statement, one per COMMIT). About 2.6 ms
  // each on hosted Postgres; docs/measurements/pod-6958-hosted-round-trips.md.
  it('makes a fixed number of round trips', async () => {
    // POD-7030: independent report joins share batches; all 76 statements remain.
    // POD-8378: the same two statements, one round trip each: 53 -> 51.
    await expectConstantRoundTrips(pin, 51)
  }, 60_000)

  it('reads the same subscription rows, however many cannot match', async () => {
    const [small, large] = [await subscriptionRowsRead(5), await subscriptionRowsRead(200)]
    expect(large, `subscription rows read: ${small} at 5 stale rows, ${large} at 200`).toBe(small)
  })
})
