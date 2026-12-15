/**
 * The per-user record writes cost a constant number of statements (POD-6673,
 * rule 8 of docs/agents/server-data.md).
 *
 * A pin, a tab order, a preference edit and a read position each run on `sync.submit` against a
 * store that holds `size` other people's pins, orders and preference leaves, and
 * `size` of the caller's own: the write reads and writes its one row, and its
 * change entry is the record it changed, never a scan of the table.
 */

import {
  asUserId,
  firstAdminMemberId,
  pinRowId,
  tabOrderRowId,
  userPreferencesRowId,
} from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { seedRows } from '../../test-support/seed-rows'
import {
  expectArmed,
  expectConstantStatements,
  quietBackgroundWork,
  type StatementPin,
  settledCommand,
} from '../../test-support/statement-count'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'

afterEach(() => disposeOracles())

const ME = firstAdminMemberId()
const AT = '2026-11-08T00:00:00.000Z'
let seq = 0

interface Fixture {
  readonly o: Oracle
  readonly session: string
}

async function fixture(size: number): Promise<Fixture> {
  const o = await makeOracle()
  const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
  // Finish the fixture daemon's run: its unbound-process poll must not land in a write count.
  await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: 'bash',
    cwd: '/p',
    agentKind: 'shell',
    geometry: { cols: 80, rows: 24 },
  })
  await quietBackgroundWork(o.reg)
  for (let i = 0; i < size; i++) {
    const other = asUserId(`user:other-${i}`)
    await seedRows(
      o.store,
      async () => await o.store.sessions.addPin(other, 'repo', `/repo/${i}`, AT),
    )
    await seedRows(
      o.store,
      async () => await o.store.sessions.addPin(ME, 'worktree', `/mine/${i}`, AT),
    )
    await seedRows(
      o.store,
      async () => await o.store.sessions.setTabOrder(other, `/w/${i}`, ['s1']),
    )
    await seedRows(
      o.store,
      async () => await o.store.sessions.setTabOrder(ME, `/mine/${i}`, ['s1']),
    )
    await o.store.settings.applyPreferencePatch(other, { 'sidebar.repoSort': 'custom' }, AT)
  }
  // The setup's own deliveries run before the count, not inside it (POD-7068).
  await o.reg.changeLedger.authority.settled()
  return { o, session: sessionId }
}

/**
 * The operation's own delivery runs inside the count, whole (POD-7068). It trails
 * the commit and the submit does not await it, so a window that ended when the
 * submit returned held as many of its reads as had started by then, a number that
 * moved with the host's speed.
 */
async function delivered<T>(f: Fixture, result: T): Promise<T> {
  await f.o.reg.changeLedger.authority.settled()
  return result
}

const write = (name: string, envelopeOf: (f: Fixture, n: number) => ReturnType<typeof envelope>) =>
  ({
    name,
    setup: fixture,
    target: (f) => f.o.store,
    run: async (f) =>
      await settledCommand(
        async () => await delivered(f, appliedReply(await submit(f.o, envelopeOf(f, ++seq)))),
      ),
    check: (reply) => expect((reply as ReturnType<typeof appliedReply>).replayed).toBe(false),
  }) satisfies StatementPin<Fixture>

const pinCreate = write('records.pin.create', (_f, n) =>
  envelope(
    'records.pin.create',
    {
      id: pinRowId(ME, 'repo', `/new/${n}`),
      fields: { userId: ME, kind: 'repo', entityId: `/new/${n}` },
    },
    `pin-${n}`,
  ),
)

const tabOrderEdit = write('records.tabOrder.edit', (f, n) =>
  envelope(
    'records.tabOrder.edit',
    { id: tabOrderRowId(ME, `/order/${n}`), patch: { sessionIds: [f.session] } },
    `tab-${n}`,
  ),
)

const preferencesEdit = write('records.userPreferences.edit', (_f, n) =>
  envelope(
    'records.userPreferences.edit',
    { id: userPreferencesRowId(ME), patch: { 'roles.coding.model': `model-${n}` } },
    `pref-${n}`,
  ),
)

// Each proposal is ahead of the last, so every run moves the cursor and writes.
// Postgres delivery catches up through a log-tail range read and two additional head checks;
// SQLite delivers inline with one head read. All three differences are fixed at both sizes.
const PG_DELIVERY =
  'Postgres includes its log-tail range read and two extra feed-head checks; SQLite delivers inline.'
const PIN_STATEMENTS = { sqlite: 12, pg: 15, reason: PG_DELIVERY }
const TAB_ORDER_STATEMENTS = { sqlite: 11, pg: 14, reason: PG_DELIVERY }
const PREFERENCE_STATEMENTS = { sqlite: 13, pg: 16, reason: PG_DELIVERY }

describe('statement counts of the per-user record writes', () => {
  it('a pin does not grow with the pins the table holds', async () => {
    // Compare at save (POD-6769): the person's pins are read before the write
    // and again after it, in place of one read of the stored copy.
    // POD-6920: each edit adds its commit's capture mark (+1).
    await expectConstantStatements(pinCreate, PIN_STATEMENTS)
  })

  it('a tab order does not grow with the orders the table holds', async () => {
    // The row service validates the named private session before saving its id:
    // one batched session read, constant at both fixture sizes (10 -> 11).
    await expectConstantStatements(tabOrderEdit, TAB_ORDER_STATEMENTS)
  })

  it('a preference edit does not grow with the preferences the table holds', async () => {
    // POD-7068: its delivery is counted whole; a window that ended when the submit
    // returned could miss the delivery's scoping read of workspace_meta: 16 -> 17.
    // 5309e313d7 (POD-7289): the process-wide settings snapshot is gone, and with
    // it the instance-blob re-read every member's settings.changed ran: 17 -> 16.
    // The current leaf path costs 13: actor, mutation lookup, capture mark,
    // leaf upsert, workspace setting, two preference reads, capture drain,
    // feed head update, change, audit, mutation receipt and delivery head.
    await expectConstantStatements(preferencesEdit, PREFERENCE_STATEMENTS)
  })

  it('is armed: a read per stored pin on the pin path fails it', async () => {
    await expectArmed(pinCreate, PIN_STATEMENTS, (f, size) => {
      const repo = f.o.store.sessions
      const original = repo.pinnedAt.bind(repo)
      repo.pinnedAt = async (user, kind, id) => {
        for (let i = 0; i < size; i++) await original(user, kind, `/absent/${i}`)
        return await original(user, kind, id)
      }
      return () => {
        repo.pinnedAt = original
      }
    })
  })
})
