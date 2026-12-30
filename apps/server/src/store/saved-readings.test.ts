/**
 * THE SAVED-READINGS REPOSITORY (POD-8050), on the run's engine: SQLite on the store lane,
 * Postgres on `server-store-pg`.
 *
 * A save is one upsert that answers whether it wrote: a new row, a later value of the same
 * machine, or any value of another machine. An older or repeated value of the same machine
 * writes nothing, so a late report and a batch two processes both apply save once. A saved
 * value is outside the change log: a thousand saves append no change. A read is one statement
 * that carries the session row; a stop keeps the value and the hard delete takes it.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  SessionAgentStateLive,
  type SessionId,
  savedOfAgentState,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { SavedReadings } from '../modules/live-readings'
import { storedCondition } from '../modules/sessions/live-topics'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { countStatements } from '../test-support/statement-count'
import type { SavedSessionActivity } from './saved-readings'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) await store.close()
})

async function open(path = ':memory:'): Promise<SessionStore> {
  const store = await openTestStore(path)
  stores.push(store)
  return store
}

const at = (second: number) => `2026-12-09T10:00:${String(second).padStart(2, '0')}.000Z`
const M1 = asMachineId('saved-machine-1')
const M2 = asMachineId('saved-machine-2')

const value = (busy: boolean, second = 1): SavedSessionActivity => ({
  busy,
  active: true,
  lastInputAt: at(second),
  lastHumanInputAt: null,
  lastOutputAt: null,
  activityAt: null,
  submittedAt: null,
  personSubmittedAt: null,
})

async function sessionRow(
  store: SessionStore,
  id: string,
  machineId: MachineId = M1,
  agentKind: 'shell' | 'claude-code' = 'shell',
) {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(id),
    ownerUserId: asUserId('user-test-owner'),
    agentKind,
    cwd: '/w',
    title: id,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: at(0),
    finalActivityAt: at(0),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId,
  })
  return asSessionId(id)
}

describe('saving a session activity', () => {
  it('writes a new value, a later one and another machine’s, and nothing older or repeated', async () => {
    const store = await open()
    const id = await sessionRow(store, 's-save')
    const repo = store.savedReadings
    expect(await repo.saveSessionActivity(id, value(true), at(5), M1)).toBe(true)
    // Repeated, and older: the row keeps the value of at(5).
    expect(await repo.saveSessionActivity(id, value(true), at(5), M1)).toBe(false)
    expect(await repo.saveSessionActivity(id, value(false), at(4), M1)).toBe(false)
    expect((await repo.sessionActivities([id])).get(id)).toMatchObject({
      value: { busy: true },
      observedAt: at(5),
      machineId: M1,
    })
    const first = (await repo.sessionActivities([id])).get(id)!.savedAt
    // Later: written, with a new database time.
    expect(await repo.saveSessionActivity(id, value(false, 6), at(6), M1)).toBe(true)
    const later = (await repo.sessionActivities([id])).get(id)!
    expect(later).toMatchObject({ value: { busy: false, lastInputAt: at(6) }, observedAt: at(6) })
    expect(later.savedAt).toBeGreaterThanOrEqual(first)
    // Another machine (the session moved): written whatever its clock says.
    expect(await repo.saveSessionActivity(id, value(true, 2), at(2), M2)).toBe(true)
    expect((await repo.sessionActivities([id])).get(id)).toMatchObject({
      value: { busy: true },
      observedAt: at(2),
      machineId: M2,
    })
  })

  it('(2) a thousand saves append no change to the change log', async () => {
    const store = await open()
    const id = await sessionRow(store, 's-quiet')
    await store.attachChangeLog()
    const from = (await store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0
    const start = Date.parse(at(0))
    for (let n = 1; n <= 1_000; n++) {
      const observedAt = new Date(start + n).toISOString()
      expect(
        await store.savedReadings.saveSessionActivity(id, value(n % 2 === 0), observedAt, M1),
      ).toBe(true)
    }
    expect(await store.sync.changesSince(from, 10_000)).toEqual([])
  })

  it('(5) the same value saved by two stores on one database is written once', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'saved-readings-')), 'store.db')
    const a = await open(path)
    const id = await sessionRow(a, 's-twice')
    const b = await open(path)
    const wrote = await Promise.all([
      a.savedReadings.saveSessionActivity(id, value(true), at(7), M1),
      b.savedReadings.saveSessionActivity(id, value(true), at(7), M1),
    ])
    expect(wrote.filter(Boolean)).toHaveLength(1)
    expect((await b.savedReadings.sessionActivities([id])).get(id)?.observedAt).toBe(at(7))
  })
})

describe('reading saved activity', () => {
  it('reads any number of sessions in one statement, with each session row', async () => {
    const store = await open()
    const ids: SessionId[] = []
    for (let n = 0; n < 20; n++) {
      const id = await sessionRow(store, `s-read-${n}`)
      ids.push(id)
      await store.savedReadings.saveSessionActivity(id, value(n % 2 === 0), at(n + 1), M1)
    }
    const missing = asSessionId('s-never-saved')
    const { result, statements } = await countStatements(store, () =>
      store.savedReadings.sessionActivities([...ids, missing]),
    )
    expect(statements).toBe(1)
    expect(result.size).toBe(20)
    expect(result.has(missing)).toBe(false)
    expect(result.get(ids[0]!)).toMatchObject({
      session: { status: 'live', machineId: M1, deleted: false },
    })
  })

  it('a stopped session keeps its value; the hard delete takes it', async () => {
    const store = await open()
    const id = await sessionRow(store, 's-kept')
    await store.savedReadings.saveSessionActivity(id, value(true), at(3), M1)
    const row = (await store.sessions.getSession(id))!
    await seedSessionRow(store, fixtureWriteScope(), {
      ...row,
      status: 'exited',
      exitCode: 0,
    })
    expect((await store.savedReadings.sessionActivities([id])).get(id)).toMatchObject({
      value: { busy: true },
      session: { status: 'exited' },
    })
    await store.sessions.purgeSession(fixtureWriteScope(), id)
    expect(await store.savedReadings.sessionActivities([id])).toEqual(new Map())
  })
})

describe('reading the running set for the activity feed (POD-8049)', () => {
  it('reads both saved values in one statement, keeping request content off the feed', async () => {
    const store = await open()
    const id = await sessionRow(store, 's-agent', M1, 'claude-code')
    const shell = await sessionRow(store, 's-shell')
    const starting = await sessionRow(store, 's-starting', M1, 'claude-code')
    await store.sessions.updateColumns(fixtureWriteScope(), starting, { status: 'starting' })
    const blocked = savedOfAgentState(
      {
        state: 'blocked',
        since: at(1),
        need: { kind: 'permission', summary: 'Private request' },
        turnStartedAt: at(0),
        workingMsTotal: 42,
      },
      at(1),
    )
    const repo = store.savedReadings
    await repo.saveSessionActivity(id, { ...value(true), activityAt: at(5) }, at(5), M1)
    await repo.saveSessionActivity(shell, value(true), at(4), M1)
    await repo.saveSessionAgentState(id, blocked, at(1), M1)
    await store.machineLinks.hold(M1, 'another-process', 'unix:/other.sock', Date.parse(at(0)))
    const readings = new SavedReadings({
      repository: repo,
      links: { linkedHere: () => false, holder: 'this-process' },
      publish: () => {},
    })
    const states = await repo.sessionAgentStates([id, starting])
    expect(states.get(id)?.value.contentJson).toContain('Private request')
    const { statements, result } = await countStatements(store, () =>
      readings.readRunningActivity(),
    )
    expect(statements).toBe(1)
    const byId = new Map(result.map((entry) => [entry.sessionId, entry]))
    expect(byId.get(id)).toEqual({
      sessionId: id,
      machineId: M1,
      activityAt: at(5),
      busy: true,
      live: true,
      agent: SessionAgentStateLive.parse(blocked),
      savedAt: states.get(id)?.savedAt,
    })
    expect(byId.get(shell)).toMatchObject({ busy: true, live: true, agent: null })
    expect(byId.get(starting)).toMatchObject({
      activityAt: null,
      busy: false,
      live: true,
      agent: { state: 'unknown' },
      savedAt: states.get(starting)?.savedAt,
    })

    // Both readings belong to M1. M2 is linked but has not reported anything yet.
    await store.sessions.updateColumns(fixtureWriteScope(), id, { machineId: M2 })
    await store.machineLinks.release(M1, 'another-process')
    await store.machineLinks.hold(M2, 'another-process', 'unix:/other.sock', Date.parse(at(0)))
    expect((await readings.readRunningActivity([id]))[0]).toMatchObject({
      live: false,
      agent: { state: 'unknown' },
    })
    // Fresh activity makes the entry live, without reviving the old agent's request.
    await repo.saveSessionActivity(id, { ...value(false), activityAt: at(2) }, at(2), M2)
    const named = await countStatements(store, () => readings.readRunningActivity([id, starting]))
    expect(named.statements).toBe(1)
    const moved = named.result.find((entry) => entry.sessionId === id)
    expect(moved).toMatchObject({
      live: true,
      busy: false,
      activityAt: at(2),
      agent: { state: 'unknown', needKind: null, turnStartedAt: at(0), workingMsTotal: 42 },
      savedAt: (await repo.sessionActivities([id])).get(id)?.savedAt,
    })
    expect(moved?.agent).toEqual(SessionAgentStateLive.parse(moved?.agent))
    expect(named.result.find((entry) => entry.sessionId === starting)).toMatchObject({
      live: false,
      agent: { state: 'unknown' },
    })
  })

  it('reads every running session in one statement, with its saved value and its machine link', async () => {
    const store = await open()
    const saved = await sessionRow(store, 's-run-saved')
    const moved = await sessionRow(store, 's-run-moved', M2)
    const unsaved = await sessionRow(store, 's-run-unsaved')
    const stopped = await sessionRow(store, 's-run-stopped')
    await store.savedReadings.saveSessionActivity(
      saved,
      { ...value(true), activityAt: at(9) },
      at(9),
      M1,
    )
    // Saved by M1, but the session runs on M2 now: not live.
    await store.savedReadings.saveSessionActivity(moved, value(true), at(8), M1)
    await store.savedReadings.saveSessionActivity(stopped, value(true), at(8), M1)
    const row = (await store.sessions.getSession(stopped))!
    await seedSessionRow(store, fixtureWriteScope(), { ...row, status: 'exited', exitCode: 0 })
    // Another process holds M1's link.
    await store.machineLinks.hold(M1, 'another-process', 'unix:/other.sock', Date.parse(at(0)))
    const readings = new SavedReadings({
      repository: store.savedReadings,
      links: { linkedHere: () => false, holder: 'this-process' },
      publish: () => {},
    })
    const { result, statements } = await countStatements(store, () =>
      readings.readRunningActivity(),
    )
    expect(statements).toBe(1)
    const byId = new Map(result.map((entry) => [entry.sessionId, entry]))
    expect([...byId.keys()].sort()).toEqual([moved, saved, unsaved].sort())
    expect(byId.get(saved)).toMatchObject({
      machineId: M1,
      activityAt: at(9),
      busy: true,
      live: true,
    })
    expect(byId.get(saved)?.savedAt).toEqual(expect.any(Number))
    expect(byId.get(moved)).toMatchObject({ machineId: M2, busy: true, live: false })
    expect(byId.get(unsaved)).toMatchObject({
      activityAt: null,
      busy: false,
      live: false,
      savedAt: undefined,
    })
    // By ids: only those named, still one statement.
    const named = await countStatements(store, () =>
      readings.readRunningActivity([saved, stopped, 's-never' as SessionId]),
    )
    expect(named.statements).toBe(1)
    expect(named.result.map((entry) => entry.sessionId)).toEqual([saved])
    // The link gone, the same value reads last known.
    await store.machineLinks.release(M1, 'another-process')
    expect((await readings.readRunningActivity([saved]))[0]?.live).toBe(false)
  })
})

describe('the cost of the feed’s and the sample’s reads (POD-8049, for the report)', () => {
  it('times the running-set read over 222 sessions and the sample’s read of 50', async () => {
    const store = await open()
    const ids: SessionId[] = []
    for (let n = 0; n < 222; n++) {
      const id = await sessionRow(store, `s-cost-${n}`)
      ids.push(id)
      await store.savedReadings.saveSessionActivity(id, value(n % 2 === 0), at(1), M1)
    }
    const readings = new SavedReadings({
      repository: store.savedReadings,
      links: { linkedHere: () => true, holder: undefined },
      publish: () => {},
    })
    const time = async (run: () => Promise<unknown>) => {
      await run()
      const start = performance.now()
      for (let n = 0; n < 20; n++) await run()
      return (performance.now() - start) / 20
    }
    const whole = await time(() => readings.readRunningActivity())
    const byIds = await time(() => readings.readRunningActivity(ids.slice(0, 50)))
    const sample = await time(() =>
      readings.readSavedReadings('session.activity', ids.slice(0, 50)),
    )
    const one = await countStatements(store, () =>
      readings.readSavedReadings('session.activity', ids.slice(0, 50)),
    )
    expect(one.statements).toBe(1)
    console.log(
      `[POD-8049] ${process.env.PODIUM_TEST_STORE_ENGINE ?? 'store'}: running set of 222 ${whole.toFixed(2)} ms, ` +
        `50 by id ${byIds.toFixed(2)} ms, the sample's read of 50 ${sample.toFixed(2)} ms (1 statement)`,
    )
  })
})

describe('saved context use', () => {
  it('writes no change-log entries with capture armed; duplicate and late saves do nothing', async () => {
    const store = await open()
    const id = await sessionRow(store, 'context-no-churn')
    await store.attachChangeLog()
    const position = (await store.sync.changesSince(0, 10000)).at(-1)?.seq ?? 0
    const value = { usedTokens: 90000, capacityTokens: 100000, percent: 90, measuredAt: at(1) }
    expect(await store.savedReadings.saveSessionContextUse(id, value, at(2), M1)).toBe(true)
    expect(await store.savedReadings.saveSessionContextUse(id, value, at(2), M1)).toBe(false)
    expect(await store.savedReadings.saveSessionContextUse(id, value, at(1), M1)).toBe(false)
    expect(
      await store.savedReadings.saveSessionContextUse(
        id,
        { ...value, usedTokens: 1000, percent: 1 },
        at(3),
        M1,
      ),
    ).toBe(true)
    expect((await store.savedReadings.sessionContextUses([id])).get(id)?.value.percent).toBe(1)
    expect(await store.sync.changesSince(position, 10000)).toEqual([])
  })

  it('keeps parked measurements last known and takes the saved row with the deleted session', async () => {
    const store = await open()
    const id = await sessionRow(store, 'context-rest')
    const value = { usedTokens: null, capacityTokens: null, percent: 42, measuredAt: at(1) }
    await store.savedReadings.saveSessionContextUse(id, value, at(2), M1)
    const readings = new SavedReadings({
      repository: store.savedReadings,
      links: { linkedHere: () => true, holder: undefined },
      publish: () => {},
    })
    const row = (await store.sessions.loadSession(id))!
    await seedSessionRow(store, fixtureWriteScope(), { ...row, status: 'hibernated' })
    expect(await readings.readSavedReading('session.contextUse', id)).toEqual({
      state: 'lastKnown',
      value,
      observedAt: at(2),
    })
    expect(
      storedCondition({ geometry: null, status: 'hibernated', exitCode: null, contextUse: value }),
    ).toEqual({ requestsGated: 0, contextUsagePercent: 42 })
    await store.sessions.purgeSession(fixtureWriteScope(), id)
    expect(await store.savedReadings.sessionContextUses([id])).toEqual(new Map())
    expect(await readings.readSavedReading('session.contextUse', id)).toBeUndefined()
  })
})
