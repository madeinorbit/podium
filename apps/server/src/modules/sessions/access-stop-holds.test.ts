/**
 * THE INPUT HOLDS OF OPEN ACCESS STOPS (POD-7880): a declared cache, filled from the database and
 * kept in line by local refresh. Each case writes through the stop's own functions (as any
 * process would, a background worker included) and reads the cache after the refresh settles.
 * Runs on the engine of the lane (SQLite by default, Postgres in `server-store-pg`).
 */
import {
  asCredentialId,
  asMachineId,
  asSessionId,
  asUserId,
  type CredentialId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import type { SessionRow } from '../../store/types'
import { assignHostMachine } from '../../test-support/host-daemon'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import type { LocalRefreshChange } from '../local-refresh'
import { cancelAccessStops, openAccessStopsOf, orderAccessStop } from './access-stop-command'
import { AccessStopHolds } from './access-stop-holds'

const BOB = asUserId('user:holds-bob')
const KEY = asCredentialId('cred_holds_key')
const OTHER_KEY = asCredentialId('cred_holds_other')
const NOW = Date.parse('2026-12-04T12:00:00.000Z')

let store: SessionStore
let holds: AccessStopHolds
let released: SessionId[]

beforeEach(async () => {
  store = await openTestStore(':memory:')
  // A stop is a command for the session's machine, which must be known.
  await assignHostMachine(store)
  await memberFacts(store).create({
    id: BOB,
    displayName: 'Bob',
    role: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    disabledAt: null,
  })
  // The sessions run on a credential of Bob's (a session's credential must exist).
  await store.credentials.insert({
    id: KEY,
    ownerUserId: BOB,
    type: 'anthropic.api-key',
    label: 'Key',
  })
  released = []
})

afterEach(async () => {
  holds?.stop()
  await store.close()
})

/**
 * The local refresh as the holds hear it, told by the test what changed. That every write of
 * `stopping_json` is a `session` log row, and so reaches a process's holds, is the capture's
 * (the column is one the session record reads); the registry tests (`spawn-credential.test.ts`)
 * and the two-process test (`member-access-follow-up.core-process.bun.test.ts`) run it end to end.
 */
let listeners: ((change: LocalRefreshChange) => unknown)[] = []
const feed = {
  on: (_kinds: readonly string[], listener: (change: LocalRefreshChange) => unknown) => {
    listeners.push(listener)
    return () => {
      listeners = listeners.filter((l) => l !== listener)
    }
  },
}
async function changed(...ids: SessionId[]): Promise<void> {
  for (const listener of listeners) await listener({ kind: 'session', ids })
}

async function start(): Promise<AccessStopHolds> {
  listeners = []
  holds = new AccessStopHolds({ store, released: (id) => released.push(id), feed })
  await holds.start()
  return holds
}

async function session(id: string, owner: UserId = BOB): Promise<SessionId> {
  const sessionId = asSessionId(id)
  await store.transact(
    async () =>
      await upsert({
        id: sessionId,
        ownerUserId: owner,
        agentKind: 'claude-code',
        cwd: `/holds/${id}`,
        title: id,
        name: null,
        nameSource: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        spawnFailure: null,
        durableLabel: `label-${id}`,
        createdAt: '2026-12-04T00:00:00.000Z',
        lastActiveAt: '2026-12-04T00:00:00.000Z',
        geometry: { cols: 80, rows: 24 },
        archived: false,
        workState: null,
        machineId: asMachineId(store.hostMachine!.id),
        lastOutputAt: null,
        lastInputAt: null,
        lastResumedAt: null,
        spawnedBy: null,
        credentialId: KEY,
      }),
  )
  return sessionId
}

const upsert = async (row: SessionRow) => await seedSessionRow(store, fixtureWriteScope(), row)

const target = (sessionId: SessionId) => ({
  sessionId,
  machineId: store.hostMachine!.id,
  durableLabel: `label-${sessionId}`,
})

async function stop(
  sessionId: SessionId,
  why: { member: UserId } | { credential: CredentialId },
  mode: 'now' | 'at-turn-end' = 'at-turn-end',
) {
  await orderAccessStop(
    store,
    target(sessionId),
    { for: why, mode, by: NOW + 60_000 },
    { now: NOW },
  )
}

describe('the holds of open access stops', () => {
  it('loads the stops already open at start', async () => {
    const live = await session('ses_holds_loaded')
    await stop(live, { member: BOB })
    await start()
    expect(holds.holds(live, KEY)).toBe(true)
    expect(holds.stoppingOf(live)).toMatchObject({ when: 'at-turn-end', for: { member: BOB } })
  })

  it('a stop saved after start holds once the refresh settles; a cancel releases it', async () => {
    const live = await session('ses_holds_refresh')
    await start()
    expect(holds.holds(live, KEY)).toBe(false)
    await stop(live, { member: BOB })
    await changed(live)
    expect(holds.holds(live, KEY)).toBe(true)
    await cancelAccessStops(store, target(live), () => true)
    await changed(live)
    expect(holds.holds(live, KEY)).toBe(false)
    expect(released).toEqual([live])
  })

  it('a member stop holds whatever the session runs on; a credential stop only on that credential', async () => {
    const byMember = await session('ses_holds_member')
    const byKey = await session('ses_holds_key')
    await stop(byMember, { member: BOB })
    await stop(byKey, { credential: KEY })
    await start()
    expect(holds.holds(byMember, OTHER_KEY)).toBe(true)
    expect(holds.holds(byMember, null)).toBe(true)
    expect(holds.holds(byKey, KEY)).toBe(true)
    expect(holds.holds(byKey, OTHER_KEY)).toBe(false)
  })

  it('an upgrade to now keeps the hold, on the new command', async () => {
    const live = await session('ses_holds_upgrade')
    await start()
    await stop(live, { member: BOB })
    await changed(live)
    const waiting = holds.stoppingOf(live)?.commandId
    await stop(live, { member: BOB }, 'now')
    await changed(live)
    expect(holds.stoppingOf(live)).toMatchObject({ when: 'now' })
    expect(holds.stoppingOf(live)?.commandId).not.toBe(waiting)
    expect(released).toEqual([])
  })

  it('the end of the stop clears the hold', async () => {
    const live = await session('ses_holds_end')
    await start()
    await stop(live, { member: BOB }, 'now')
    await changed(live)
    const [open] = await openAccessStopsOf(store, target(live))
    await endCommandAsMachine(store, open!.commandId, {
      state: 'succeeded',
      result: { wasRunning: true },
    })
    await changed(live)
    expect(holds.holds(live, KEY)).toBe(false)
  })
})

describe('one open access stop per session, whatever the backlog (POD-7907)', () => {
  // An access stop is a session.park, which a full backlog never refuses: its number is bounded
  // by the session's state. A loop of stops leaves one open command; an upgrade to now cancels
  // the waiting one and saves the new one in the same transaction.
  const openStopsOf = async (sessionId: SessionId) =>
    await store.machineCommands.openAllOfKindInPartition(`session:${sessionId}`, 'session.park')

  it('a loop of stops at the turn end, then now, holds one open command', async () => {
    const live = await session('ses_loop_stops')
    for (let i = 0; i < 25; i++) await stop(live, { member: BOB })
    const [waiting, ...more] = await openStopsOf(live)
    expect(more).toEqual([])
    await stop(live, { member: BOB }, 'now')
    const [now, ...after] = await openStopsOf(live)
    expect(after).toEqual([])
    expect(now!.id).not.toBe(waiting!.id)
    expect((await store.machineCommands.get(waiting!.id))?.state).toBe('cancelled')
    for (let i = 0; i < 25; i++) {
      await stop(live, { member: BOB }, i % 2 === 0 ? 'now' : 'at-turn-end')
      await stop(live, { credential: KEY }, 'now')
    }
    expect((await openStopsOf(live)).map((command) => command.id)).toEqual([now!.id])
  })

  it('the upgrade cancels and saves in one transaction: a failed save keeps the waiting stop', async () => {
    const live = await session('ses_loop_atomic')
    await stop(live, { member: BOB })
    const [waiting] = await openStopsOf(live)
    await expect(
      store.transact(async () => {
        await stop(live, { member: BOB }, 'now')
        throw new Error('the write failed after the upgrade')
      }),
    ).rejects.toThrow('the write failed after the upgrade')
    expect((await openStopsOf(live)).map((command) => command.id)).toEqual([waiting!.id])
    expect((await store.machineCommands.get(waiting!.id))?.state).toBe('waiting')
  })
})

describe("the row's stopping is the open command's exact view", () => {
  const stoppingOf = (sessionId: SessionId) => store.sessions.stoppingOf(sessionId)

  it('saved with the command, replaced by an upgrade, cleared by a cancel', async () => {
    const live = await session('ses_view_cancel')
    await stop(live, { member: BOB })
    const [waiting] = await openAccessStopsOf(store, target(live))
    expect(await stoppingOf(live)).toEqual({
      commandId: waiting!.commandId,
      when: 'at-turn-end',
      by: new Date(NOW + 60_000).toISOString(),
      for: { member: BOB },
    })
    await stop(live, { member: BOB }, 'now')
    const [now] = await openAccessStopsOf(store, target(live))
    expect(await stoppingOf(live)).toEqual({
      commandId: now!.commandId,
      when: 'now',
      for: { member: BOB },
    })
    await cancelAccessStops(store, target(live), () => true)
    expect(await stoppingOf(live)).toBeUndefined()
  })

  it.each([
    'succeeded',
    'cancelled',
  ] as const)('cleared by an end the machine reports: %s', async (state) => {
    const live = await session(`ses_view_${state}`)
    await stop(live, { credential: KEY }, 'now')
    const [open] = await openAccessStopsOf(store, target(live))
    await endCommandAsMachine(store, open!.commandId, {
      state,
      ...(state === 'succeeded' ? { result: { wasRunning: true } } : {}),
    })
    expect(await stoppingOf(live)).toBeUndefined()
  })

  it('a failed end clears it and the stop saved again sets its own', async () => {
    const live = await session('ses_view_failed')
    await stop(live, { member: BOB }, 'now')
    const [first] = await openAccessStopsOf(store, target(live))
    await endCommandAsMachine(store, first!.commandId, {
      state: 'failed',
      reason: 'the end was not confirmed',
      result: { wasRunning: true },
    })
    const [again] = await openAccessStopsOf(store, target(live))
    expect(again!.commandId).not.toBe(first!.commandId)
    expect(await stoppingOf(live)).toMatchObject({
      commandId: again!.commandId,
      when: 'at-turn-end',
    })
  })

  it('a session upsert leaves it as it is', async () => {
    const live = await session('ses_view_upsert')
    await stop(live, { member: BOB })
    const before = await stoppingOf(live)
    const row = await store.sessions.getSession(live)
    await store.transact(async () => await upsert({ ...row!, title: 'renamed' }))
    expect(await stoppingOf(live)).toEqual(before)
  })

  it('a handed-over stop whose cancel was asked for no longer holds, and a new stop may be saved', async () => {
    const live = await session('ses_view_cancel_requested')
    await stop(live, { member: BOB })
    const [open] = await openAccessStopsOf(store, target(live))
    const row = await store.machineCommands.get(open!.commandId)
    await store.transact(
      async () =>
        await store.machineCommands.handOver({
          id: open!.commandId,
          afterSeq: row!.seq - 1,
          epoch: 1,
          bodyJson: row!.bodyJson ?? 'null',
          now: NOW,
        }),
    )
    await cancelAccessStops(store, target(live), () => true)
    expect((await store.machineCommands.get(open!.commandId))?.state).not.toBe('cancelled')
    expect(await openAccessStopsOf(store, target(live))).toEqual([])
    expect(await stoppingOf(live)).toBeUndefined()
    await stop(live, { member: BOB })
    expect(await openAccessStopsOf(store, target(live))).toHaveLength(1)
    expect(await stoppingOf(live)).toMatchObject({ when: 'at-turn-end' })
  })
})
