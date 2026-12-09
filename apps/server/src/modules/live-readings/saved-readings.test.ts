/**
 * SAVED READINGS: READ, JUDGE, DELIVER (POD-8050, acceptance 7, 8, 9).
 *
 * Over an in-memory repository that counts its calls, so a test can say a link change reads and
 * writes nothing. LIVE needs three things: the session runs, on the machine that reported the
 * value, and that machine is linked. Anything else is LAST KNOWN with the machine's time of the
 * value; a session that does not run reads at rest (not busy, not active). A link change re-sends
 * every held key of that machine once, judged from what it last read: no statement.
 */
import { asMachineId, type MachineId, type SessionId, type SessionStatus } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { TopicReading } from '../../gateway/topic-routing'
import type { SavedSessionActivity, SavedSessionActivityRow } from '../../store/saved-readings'
import type { SavedReadingWakeUpListener } from '../../store/workspace-wake-up'
import { SavedReadings, type SavedReadingsPort } from './saved-readings'

const M1 = asMachineId('m-1')
const M2 = asMachineId('m-2')
const at = (second: number) => `2026-12-09T10:00:${String(second).padStart(2, '0')}.000Z`

const activity = (busy: boolean): SavedSessionActivity => ({
  busy,
  active: true,
  lastInputAt: at(1),
  lastHumanInputAt: at(1),
  lastOutputAt: at(2),
})

/** The workspace wake-up's `saved-reading` signal, shared by the processes of a test. */
function signalBus() {
  const listeners = new Set<SavedReadingWakeUpListener>()
  const announced: string[][] = []
  return {
    announced,
    listeners,
    /** Deliver to every listener, as the transport does after the publishing tick. */
    wake: (names: readonly string[] | undefined) => {
      for (const listener of [...listeners]) listener(names)
    },
    port: {
      announce: (names: readonly string[]) => {
        announced.push([...names])
      },
      listen: (listener: SavedReadingWakeUpListener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
  }
}

interface World {
  rows: Map<string, Omit<SavedSessionActivityRow, 'session'>>
  sessions: Map<string, { status: SessionStatus; machineId: MachineId; deleted: boolean }>
  linked: Set<MachineId>
}

/** An in-memory repository: rows, session rows, and a count of every call. */
function world(
  options: {
    shared?: World
    signal?: ReturnType<typeof signalBus>['port']
    /** Awaited after a read took its rows: a read that resolves late. */
    readGate?: () => Promise<void>
  } = {},
) {
  const rows = options.shared?.rows ?? new Map<string, Omit<SavedSessionActivityRow, 'session'>>()
  const sessions =
    options.shared?.sessions ??
    new Map<string, { status: SessionStatus; machineId: MachineId; deleted: boolean }>()
  const calls = { saves: 0, reads: 0, linkReads: 0 }
  const linked = options.shared?.linked ?? new Set<MachineId>()
  const repository: SavedReadingsPort = {
    saveSessionActivity: async (sessionId, value, observedAt, machineId) => {
      calls.saves++
      const row = rows.get(sessionId)
      if (row && row.machineId === machineId && row.observedAt >= observedAt) return false
      rows.set(sessionId, { sessionId, value, observedAt, machineId, savedAt: Date.now() })
      return true
    },
    sessionActivities: async (ids) => {
      calls.reads++
      const out = new Map<SessionId, SavedSessionActivityRow>()
      for (const id of ids) {
        const row = rows.get(id)
        if (row) out.set(id, { ...row, session: sessions.get(id) })
      }
      await options.readGate?.()
      return out
    },
  }
  const sent: Array<{ id: string; value: TopicReading | undefined }> = []
  const readings = new SavedReadings({
    repository,
    links: {
      linked: async (ids) => {
        calls.linkReads++
        return new Set(ids.filter((id) => linked.has(id)))
      },
    },
    publish: (_topic, id, value) => sent.push({ id, value }),
    defer: (fn) => queueMicrotask(fn),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  const session = (id: string, machineId: MachineId, status: SessionStatus = 'live') =>
    sessions.set(id, { status, machineId, deleted: false })
  const save = (id: string, busy: boolean, observedAt: string, machineId: MachineId = M1) =>
    readings.saveReading('session.activity', id, activity(busy), observedAt, machineId)
  return { readings, rows, sessions, calls, linked, sent, session, save }
}

describe('judging a saved reading', () => {
  it('is live while the session runs on the reporting machine and that machine is linked', async () => {
    const w = world()
    w.session('s', M1)
    await w.save('s', true, at(3))
    w.linked.add(M1)
    expect(await w.readings.readSavedReading('session.activity', 's')).toEqual({
      state: 'live',
      value: activity(true),
      observedAt: at(3),
    })
  })

  it('(7, 9) reads last known when the machine is not linked: after a restart, or offline while busy', async () => {
    const w = world()
    w.session('s', M1)
    await w.save('s', true, at(3))
    // A server that just started: no machine is linked yet. The value is the last one known,
    // busy included, with the machine's time of it.
    expect(await w.readings.readSavedReading('session.activity', 's')).toEqual({
      state: 'lastKnown',
      value: activity(true),
      observedAt: at(3),
    })
  })

  it('reads last known when the session runs on another machine than the one that reported', async () => {
    const w = world()
    w.session('s', M2)
    await w.save('s', true, at(3), M1)
    w.linked.add(M1)
    w.linked.add(M2)
    expect(await w.readings.readSavedReading('session.activity', 's')).toMatchObject({
      state: 'lastKnown',
    })
  })

  it('a session that does not run reads at rest: not busy, not active, its times kept', async () => {
    const w = world()
    w.session('s', M1, 'hibernated')
    await w.save('s', true, at(3))
    w.linked.add(M1)
    expect(await w.readings.readSavedReading('session.activity', 's')).toEqual({
      state: 'lastKnown',
      value: { ...activity(true), busy: false, active: false },
      observedAt: at(3),
    })
    // No link is read for a session that cannot be live.
    expect(w.calls.linkReads).toBe(0)
  })

  it('never observed, a deleted session and a session that is gone read as nothing', async () => {
    const w = world()
    expect(await w.readings.readSavedReading('session.activity', 'none')).toBeUndefined()
    w.sessions.set('deleted', { status: 'live', machineId: M1, deleted: true })
    await w.save('deleted', true, at(3))
    expect(await w.readings.readSavedReading('session.activity', 'deleted')).toBeUndefined()
    await w.save('gone', true, at(3))
    expect(await w.readings.readSavedReading('session.activity', 'gone')).toBeUndefined()
  })

  it('reads many records with one read and one link read', async () => {
    const w = world()
    const ids = Array.from({ length: 40 }, (_, n) => `s-${n}`)
    for (const id of ids) {
      w.session(id, M1)
      await w.save(id, false, at(3))
    }
    w.linked.add(M1)
    const read = await w.readings.readSavedReadings('session.activity', ids)
    expect(read.size).toBe(40)
    expect([w.calls.reads, w.calls.linkReads]).toEqual([1, 1])
  })
})

describe('delivering saved readings', () => {
  it('answers the subscribes of one turn with one read', async () => {
    const w = world()
    const ids = Array.from({ length: 25 }, (_, n) => `s-${n}`)
    for (const id of ids) {
      w.session(id, M1)
      await w.save(id, n(id) % 2 === 0, at(3))
    }
    w.linked.add(M1)
    const producer = w.readings.producer('session.activity')
    for (const id of ids) producer.start(id)
    const snapshots = await Promise.all(ids.map((id) => producer.snapshot(id)))
    expect(w.calls.reads).toBe(1)
    expect(snapshots[0]).toMatchObject({ state: 'live', observedAt: at(3) })
    // The topic carries the declared live schema: the saved-only field stays on the server.
    expect((snapshots[0] as TopicReading).payload).not.toHaveProperty('lastHumanInputAt')
  })

  it('sends a changed value to a held key, and nothing for a key nobody holds', async () => {
    const w = world()
    w.session('s', M1)
    w.session('t', M1)
    w.linked.add(M1)
    const producer = w.readings.producer('session.activity')
    producer.start('s')
    await producer.snapshot('s')
    await w.save('s', true, at(4))
    await w.readings.changed('session.activity', 's')
    expect(w.sent).toEqual([{ id: 's', value: expect.objectContaining({ state: 'live' }) }])
    const reads = w.calls.reads
    await w.save('t', true, at(4))
    await w.readings.changed('session.activity', 't')
    expect(w.calls.reads).toBe(reads)
    expect(w.sent).toHaveLength(1)
  })

  it('(8) a link down and up sends each held key of that machine once each way, with no read or write', async () => {
    const w = world()
    for (const id of ['a', 'b', 'c']) {
      w.session(id, M1)
      await w.save(id, true, at(5))
    }
    w.session('other', M2)
    await w.save('other', true, at(5), M2)
    w.linked.add(M1)
    w.linked.add(M2)
    const producer = w.readings.producer('session.activity')
    for (const id of ['a', 'b', 'c', 'other']) producer.start(id)
    await Promise.all(['a', 'b', 'c', 'other'].map((id) => producer.snapshot(id)))
    const before = { ...w.calls }

    w.readings.machineLinkChanged(M1, false)
    expect(w.sent.map(({ id, value }) => [id, value?.state])).toEqual([
      ['a', 'lastKnown'],
      ['b', 'lastKnown'],
      ['c', 'lastKnown'],
    ])
    // The same news again changes nothing.
    w.readings.machineLinkChanged(M1, false)
    expect(w.sent).toHaveLength(3)
    w.readings.machineLinkChanged(M1, true)
    expect(w.sent.slice(3).map(({ id, value }) => [id, value?.state])).toEqual([
      ['a', 'live'],
      ['b', 'live'],
      ['c', 'live'],
    ])
    expect(w.sent.slice(3).map(({ value }) => value?.observedAt)).toEqual([at(5), at(5), at(5)])
    expect(w.calls).toEqual(before)
  })

  it('a key that is no longer held is not sent on a link change', async () => {
    const w = world()
    w.session('s', M1)
    await w.save('s', true, at(5))
    w.linked.add(M1)
    const producer = w.readings.producer('session.activity')
    producer.start('s')
    await producer.snapshot('s')
    producer.stop('s')
    w.readings.machineLinkChanged(M1, false)
    expect(w.sent).toEqual([])
  })
})

function n(id: string): number {
  return Number(id.split('-')[1])
}

describe('the saved-reading signal between processes', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('(12) a value saved in one process reaches the watcher of another, once', async () => {
    const bus = signalBus()
    const a = world({ signal: bus.port })
    const b = world({ shared: a, signal: bus.port })
    a.session('s', M1)
    await a.save('s', true, at(3))
    // Only a process that holds a key listens.
    expect(bus.listeners.size).toBe(0)
    const producer = b.readings.producer('session.activity')
    producer.start('s')
    expect(await producer.snapshot('s')).toMatchObject({ state: 'lastKnown', observedAt: at(3) })
    expect(bus.listeners.size).toBe(1)

    await a.save('s', false, at(4))
    await a.readings.changed('session.activity', 's')
    // The writer names the value and reads nothing itself.
    expect(bus.announced).toEqual([['session.activity s']])
    expect(a.calls.reads).toBe(0)
    bus.wake(bus.announced.at(-1))
    await settle()
    expect(
      b.sent.map(({ value }) => [value?.observedAt, (value?.payload as { busy: boolean }).busy]),
    ).toEqual([[at(4), false]])

    // The same name again, or a reconnect: one read each, no frame (nothing changed).
    const reads = b.calls.reads
    bus.wake(['session.activity s'])
    await settle()
    bus.wake(undefined)
    await settle()
    expect(b.calls.reads).toBe(reads + 2)
    expect(b.sent).toHaveLength(1)

    // A name the process does not hold costs nothing.
    bus.wake(['session.activity other', 'not-a-name'])
    await settle()
    expect(b.calls.reads).toBe(reads + 2)

    producer.stop('s')
    expect(bus.listeners.size).toBe(0)
  })

  it('a read that resolves after a later one is not sent', async () => {
    const bus = signalBus()
    let release: (() => void) | undefined
    let gated = false
    const shared = world()
    const b = world({
      shared,
      signal: bus.port,
      readGate: () => {
        if (!gated) return Promise.resolve()
        return new Promise<void>((resolve) => {
          release = resolve
        })
      },
    })
    shared.session('s', M1)
    await shared.save('s', true, at(3))
    const producer = b.readings.producer('session.activity')
    producer.start('s')
    await producer.snapshot('s')

    // The first read sees at(4) but is held; the second sees at(5) and is sent first.
    await shared.save('s', false, at(4))
    gated = true
    bus.wake(['session.activity s'])
    gated = false
    await shared.save('s', true, at(5))
    bus.wake(['session.activity s'])
    await settle()
    release?.()
    await settle()
    expect(b.sent.map(({ value }) => value?.observedAt)).toEqual([at(5)])
  })

  it("another machine's value is sent whatever its time", async () => {
    const bus = signalBus()
    const shared = world()
    const b = world({ shared, signal: bus.port })
    shared.session('s', M2)
    await shared.save('s', true, at(5), M1)
    const producer = b.readings.producer('session.activity')
    producer.start('s')
    await producer.snapshot('s')
    await shared.save('s', false, at(3), M2)
    bus.wake(['session.activity s'])
    await settle()
    expect(b.sent.map(({ value }) => value?.observedAt)).toEqual([at(3)])
  })
})
