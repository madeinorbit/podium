/**
 * A PERSON'S READ MARK AND SNOOZE, BY ROW (POD-8157, acceptance 2 to 6), on the run's engine.
 *
 * A is a store over the database with its own ledger and no registry (an api process): it
 * writes through `SessionUserState` only. M is a server holding sessions with a fake daemon
 * (the machine process), for the writes the machine process makes. On SQLite A is the file's
 * second writer; on Postgres the same path opens the same database (`openTestStore`).
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { ledgerFor } from '../ledger-composition'
import { SessionUserState } from '../modules/sessions/session-user-state'
import { SessionRegistry } from '../relay'
import type { SessionStore } from '../store'
import { memberFacts } from '../store/fixtures/test-support'
import { attachHostDaemon } from '../test-support/host-daemon'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { seedSessionRow } from '../test-support/session-row-seed'
import { countStatements } from '../test-support/statement-count'

const MACHINE = asMachineId('m-user-state')
const root = mkdtempSync(join(tmpdir(), 'session-user-state-'))
let files = 0
let seeded = 0

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0).reverse()) await store.close()
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** The request's clock: every mark "now" is this time. */
const NOW = '2026-12-10T12:00:00.000Z'
/** The session's `last_active_at`, in its row. */
const LAST_ACTIVE = '2026-12-10T10:00:00.000Z'
const BOB = asUserId('user:bob')

/** The api process: a store over the same database, its own ledger, no registry. */
async function openApi(path: string) {
  const store = await openTestStore(
    path,
    null,
    testStoreEngine() === 'pg' ? {} : { secondWriter: true, migrateAtBoot: false },
  )
  stores.push(store)
  await store.attachChangeLog()
  const ledger = ledgerFor(store, { now: Date.now, effectExecutors: { get: () => undefined } })
  const writer = ledger.writes.system('sessions.lifecycle')
  const userState = new SessionUserState({ store, now: () => Date.parse(NOW) })
  /**
   * How many changes the log appended after `cursor`. A person's rows are not in the change-log
   * observer's view (`per-user-state-not-yours`), so the count is the cursor's: the highest
   * sequence number assigned.
   */
  const appended = async (cursor: number) => (await ledger.ledger.cursor()) - cursor
  return { store, ledger: ledger.ledger, writer, userState, appended }
}

async function world(options: { machine?: boolean } = {}) {
  const path = join(root, `podium-${++files}.db`)
  const store = await openTestStore(path, MACHINE)
  stores.push(store)
  // A second member, seeded before the change log attaches (a store-level fixture).
  await memberFacts(store).create({
    id: BOB,
    displayName: 'Bob',
    role: 'member',
    createdAt: NOW,
    disabledAt: null,
  })
  await store.attachChangeLog()
  const a = await openApi(path)
  let reg: SessionRegistry | undefined
  if (options.machine) {
    reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    await attachHostDaemon(reg, () => {})
  }
  const owner = firstAdminMemberId()
  /** A session row only: no process holds it (parked). */
  const seed = async (who: UserId = owner, lastActiveAt = LAST_ACTIVE): Promise<SessionId> => {
    const id = asSessionId(`sess-user-state-${++seeded}`)
    await a.writer.commit({
      write: async (scope) =>
        await seedSessionRow(a.store, scope, {
          id,
          ownerUserId: who,
          agentKind: 'claude-code',
          cwd: '/user-state',
          title: 'User state',
          name: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'hibernated',
          exitCode: null,
          durableLabel: `podium-${id}`,
          createdAt: '2026-12-01T00:00:00.000Z',
          lastActiveAt,
          lastResumedAt: null,
          archived: false,
          workState: null,
          machineId: MACHINE,
        }),
    })
    return id
  }
  const readAt = async (id: SessionId, who: UserId = owner) =>
    await a.store.sessions.getReadAt(who, id)
  return { store, a, reg, owner, me: { userId: owner }, seed, readAt }
}

/**
 * THE MARK-READ RULE, CASE BY CASE (acceptance 2). The same table ran against the code on the
 * base (e09ae9d290), the session resident with this `lastActiveAt` and the old
 * `SessionStateService.markRead` (report.md): it answered every `expected` below. The new
 * statement reads the activity time from the row's `last_active_at`, which is the value a
 * resident session holds (a durable field, written through its row: POD-7678, POD-8055).
 */
const MARK_READ_RULE: readonly {
  readonly name: string
  readonly previous: string | null
  readonly observedAt?: string
  readonly expected: string
}[] = [
  { name: 'no receipt time, never read: now', previous: null, expected: NOW },
  {
    name: 'a receipt observed before the last activity (the row is newer): the receipt',
    previous: null,
    observedAt: '2026-12-10T09:00:00.000Z',
    expected: '2026-12-10T09:00:00.000Z',
  },
  {
    name: 'a receipt observed at the last activity: now (post-read grace)',
    previous: null,
    observedAt: LAST_ACTIVE,
    expected: NOW,
  },
  {
    name: 'a receipt observed after the last activity: now (post-read grace)',
    previous: null,
    observedAt: '2026-12-10T11:00:00.000Z',
    expected: NOW,
  },
  {
    name: 'a receipt from after now: the receipt',
    previous: null,
    observedAt: '2026-12-10T13:00:00.000Z',
    expected: '2026-12-10T13:00:00.000Z',
  },
  {
    name: 'an older receipt never moves a mark back',
    previous: '2026-12-10T11:30:00.000Z',
    observedAt: '2026-12-10T09:00:00.000Z',
    expected: '2026-12-10T11:30:00.000Z',
  },
  {
    name: 'a newer mark replaces an older one',
    previous: '2026-12-10T11:30:00.000Z',
    expected: NOW,
  },
  { name: 'the same mark again keeps it', previous: NOW, expected: NOW },
]

describe('the mark-read rule reads the activity time from the row (2)', () => {
  it.each(MARK_READ_RULE)('$name', async ({ previous, observedAt, expected }) => {
    const w = await world()
    const id = await w.seed()
    if (previous !== null) {
      await w.a.writer.commit({
        write: async (scope) =>
          await w.a.store.sessions.setLiveReadAt(scope, w.owner, id, previous),
      })
    }
    const cursor = await w.a.ledger.cursor()
    expect(await w.a.userState.markRead(w.a.writer, w.me, id, observedAt)).toBe(true)
    expect(await w.readAt(id)).toBe(expected)
    // A kept mark writes nothing, so no change is logged; a moved one logs one.
    expect(await w.a.appended(cursor)).toBe(previous === expected ? 0 : 1)
  })
})

describe('a parked session: no materialize (3)', () => {
  it('marks read, snoozes and unsnoozes by row: an owner read and a write each', async () => {
    const w = await world({ machine: true })
    const id = await w.seed()
    const sessions = w.reg!.modules.sessions
    expect(sessions.sessions.has(id)).toBe(false)
    const counted = await countStatements(w.a.store, async () => {
      await w.a.userState.markRead(w.a.writer, w.me, id)
      await w.a.userState.setSnooze(w.a.writer, w.me, id, null)
      await w.a.userState.clearSnooze(w.a.writer, w.me, id)
    })
    const ran = (match: (key: string) => boolean) =>
      [...counted.byQuery].filter(([key]) => match(key)).reduce((sum, [, n]) => sum + n, 0)
    console.info(
      `POD-8157 parked read+snooze+unsnooze: ${counted.statements} statements\n${[
        ...counted.byQuery,
      ]
        .map(([key, n]) => `  ${n}  ${key}`)
        .join('\n')}`,
    )
    // Each write reads the session's owner, nothing else of the row, before it writes; then one
    // statement on the person's rows, and one change. Nothing writes the session row. The rest
    // is the commit's own work for any per-person row (capture drain, the person's record, which
    // reads the members and which sessions exist, the feed head, the snooze's deadline job) and a
    // background read of workspace settings, so the total is printed, not pinned.
    const captured = (statement: string) => new RegExp(`^(with "__capture_w" as \\()?${statement}`)
    expect(ran((key) => key.startsWith('select "owner_user_id" from "sessions"'))).toBe(3)
    expect(
      ran((key) => captured('(insert into|delete from) "(session_user_state|snoozes)"').test(key)),
    ).toBe(3)
    expect(ran((key) => key.startsWith('insert into "changes"'))).toBe(3)
    expect(ran((key) => captured('(update|insert into|delete from) "sessions"').test(key))).toBe(0)
    expect(await w.readAt(id)).toBe(NOW)
    expect(await w.a.store.sessions.listSnoozes(w.owner)).toEqual({})

    // The machine process's entry points for the same writes no longer lease the session: a
    // lease is what restored a parked session into memory for them.
    const leases = vi.spyOn(sessions.residency, 'withSession')
    await sessions.markSessionUnread(sessions.serverWriter, w.owner, id)
    await sessions.markSessionRead(sessions.serverWriter, w.owner, id)
    await sessions.setSnooze(sessions.serverWriter, { userId: w.owner, sessionId: id, until: null })
    await sessions.clearSnooze(sessions.serverWriter, w.owner, id)
    expect(leases).not.toHaveBeenCalled()
    expect(sessions.sessions.has(id)).toBe(false)
    expect(await w.readAt(id)).not.toBeNull()
  })
})

describe('new output on M re-arms unread while A marks read (4)', () => {
  it('A then M: the session is unread', async () => {
    const w = await world({ machine: true })
    const id = await w.seed()
    await w.a.userState.markRead(w.a.writer, w.me, id)
    await w.reg!.modules.sessions.userState.rearmUnreadForAll(
      w.reg!.modules.sessions.serverWriter,
      id,
    )
    expect(await w.readAt(id)).toBeNull()
  })

  it('M then A: the session is read', async () => {
    const w = await world({ machine: true })
    const id = await w.seed()
    await w.a.writer.commit({
      write: async (scope) =>
        await w.a.store.sessions.setLiveReadAt(scope, w.owner, id, '2026-12-10T08:00:00.000Z'),
    })
    await w.reg!.modules.sessions.userState.rearmUnreadForAll(
      w.reg!.modules.sessions.serverWriter,
      id,
    )
    await w.a.userState.markRead(w.a.writer, w.me, id)
    expect(await w.readAt(id)).toBe(NOW)
  })

  it('at the same moment: no error, and one of the two serial orders', async () => {
    const w = await world({ machine: true })
    for (let round = 0; round < 8; round++) {
      const id = await w.seed()
      await w.a.writer.commit({
        write: async (scope) =>
          await w.a.store.sessions.setLiveReadAt(scope, w.owner, id, '2026-12-10T08:00:00.000Z'),
      })
      await Promise.all([
        w.a.userState.markRead(w.a.writer, w.me, id),
        w.reg!.modules.sessions.userState.rearmUnreadForAll(
          w.reg!.modules.sessions.serverWriter,
          id,
        ),
      ])
      // A after M: read now. M after A: unread. Never the old mark.
      expect([NOW, null]).toContain(await w.readAt(id))
    }
  })
})

describe('a deleted session answers absent from the statement (5)', () => {
  it('every method refuses, writes no row and logs no change', async () => {
    const w = await world()
    const id = await w.seed()
    await w.a.writer.commit({
      write: async (scope) => {
        await w.a.store.sessions.setLiveReadAt(scope, w.owner, id, '2026-12-10T08:00:00.000Z')
        await w.a.store.sessions.softDeleteSessions(scope, [id], NOW, 'standalone')
      },
    })
    const cursor = await w.a.ledger.cursor()
    const { userState, writer } = w.a
    expect(await userState.markRead(writer, w.me, id)).toBe(false)
    expect(await userState.markUnread(writer, w.me, id)).toBe(false)
    expect(await userState.setReadAt(writer, w.me, id, NOW)).toBe(false)
    expect(await userState.setSnooze(writer, w.me, id, null)).toBe(false)
    expect(await userState.clearSnooze(writer, w.me, id)).toBe(false)
    expect(await userState.clearUserState(writer, w.me, id)).toBe(false)
    expect(await userState.readOverlay(w.me, id)).toEqual({ kind: 'absent' })
    expect(await userState.mayRead(w.me, id)).toBe(false)
    expect(await w.a.appended(cursor)).toBe(0)
    expect(await w.a.store.sessions.listSnoozes(w.owner)).toEqual({})
  })

  it('the statement itself refuses a session deleted after the check', async () => {
    const w = await world()
    const id = await w.seed()
    await w.a.writer.commit({
      write: async (scope) =>
        await w.a.store.sessions.softDeleteSessions(scope, [id], NOW, 'standalone'),
    })
    // The write statements alone, as a write that passed its check before the delete runs them.
    const { result } = await w.a.writer.commit({
      write: async (scope) => ({
        read: await w.a.store.sessions.markReadByRule(scope, w.owner, id, {
          observedAt: NOW,
          graceAt: null,
        }),
        exact: await w.a.store.sessions.setLiveReadAt(scope, w.owner, id, NOW),
        snooze: await w.a.store.sessions.setLiveSnooze(scope, w.owner, id, null, NOW),
      }),
    })
    expect(result).toEqual({ read: undefined, exact: false, snooze: false })
    expect(await w.readAt(id)).toBeNull()
  })

  it('a session that was never there answers the same', async () => {
    const w = await world()
    const absent = asSessionId('sess-user-state-never')
    expect(await w.a.userState.markRead(w.a.writer, w.me, absent)).toBe(false)
    expect(await w.a.userState.setSnooze(w.a.writer, w.me, absent, null)).toBe(false)
    expect(await w.a.userState.readOverlay(w.me, absent)).toEqual({ kind: 'absent' })
  })
})

describe('the snooze lapse is the lazy delete on read, in an api process (6)', () => {
  it("deletes the reader's lapsed snooze through the change log and leaves another person's", async () => {
    const w = await world()
    const mine = await w.seed()
    const bobs = await w.seed(BOB)
    const lapsed = '2026-01-01T00:00:00.000Z'
    await w.a.writer.commit({
      write: async (scope) => {
        await w.a.store.sessions.setLiveSnooze(scope, w.owner, mine, lapsed, lapsed)
        await w.a.store.sessions.setLiveSnooze(scope, BOB, bobs, lapsed, lapsed)
      },
    })
    const cursor = await w.a.ledger.cursor()
    expect(await w.a.userState.listSnoozes(w.me)).toEqual({})
    expect(await w.a.appended(cursor)).toBe(1)
    expect((await w.a.store.sessions.userStateOf(w.owner, [mine])).get(mine)).toEqual({
      readAt: null,
    })
    expect(await w.a.store.sessions.hasAnySnooze(mine)).toBe(false)
    // Bob's snooze has lapsed too, but it is Bob's to lapse: the row is still there.
    expect(await w.a.store.sessions.hasAnySnooze(bobs)).toBe(true)
  })
})

describe('who may write', () => {
  it("another person's session is refused: sessions are private", async () => {
    const w = await world()
    const bobs = await w.seed(BOB)
    expect(await w.a.userState.markRead(w.a.writer, w.me, bobs)).toBe(false)
    expect(await w.a.userState.markRead(w.a.writer, { userId: BOB }, bobs)).toBe(true)
    expect(await w.readAt(bobs, BOB)).toBe(NOW)
    expect(await w.readAt(bobs)).toBeNull()
  })
})
