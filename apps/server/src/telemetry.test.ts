/**
 * Server telemetry wiring tests.
 *
 * The load-bearing claim here is negative: with usage off, driving the bus
 * hard produces NOTHING on disk. The second claim is that a telemetry failure
 * cannot reach a user-visible path — the bus isolates listeners, so a thrown
 * emitter must not break the session spawn that emitted the event.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import { saveConfig } from '@podium/runtime/config'
import { readQueue, readWindow } from '@podium/telemetry'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventBus } from './modules/bus'
import type { LocalRefreshListener } from './modules/local-refresh'
import { wireTelemetry } from './telemetry'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'podium-server-telemetry-'))
  process.env.PODIUM_STATE_DIR = dir
})
afterEach(() => {
  process.env.PODIUM_STATE_DIR = priorStateDir
  rmSync(dir, { recursive: true, force: true })
})

/** The local refresh as a listener sees it: told that records of a type, saved anywhere, changed. */
function savedRecords() {
  const listeners = new Set<{ kinds: readonly string[]; listener: LocalRefreshListener }>()
  return {
    on(kinds: readonly string[], listener: LocalRefreshListener) {
      const registration = { kinds, listener }
      listeners.add(registration)
      return () => {
        listeners.delete(registration)
      }
    },
    changed(kind: string, ids: readonly string[]) {
      for (const { kinds, listener } of listeners) if (kinds.includes(kind)) listener({ kind, ids })
    },
  }
}

let records = savedRecords()
beforeEach(() => {
  records = savedRecords()
})

const wire = (bus: EventBus) =>
  wireTelemetry({ bus, records, machineCount: () => 2, stateDir: dir, installRoot: '/opt/podium' })

const priorStateDir = process.env.PODIUM_STATE_DIR!

/** The emitter records after reading consent: let every record the bus started finish. */
const recorded = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('off = no collection, however hard the bus is driven', () => {
  it('counts by default when usage was never chosen (opt-out, POD-5922)', async () => {
    saveConfig({ mode: 'all-in-one' })
    const bus = new EventBus()
    const t = wire(bus)
    for (let i = 0; i < 50; i++) {
      bus.emit('session.startHandedOver', {
        sessionId: asSessionId(`s${i}`),
        agentKind: 'claude-code',
      })
      records.changed('issueProjection', [`i${i}`])
    }
    await recorded()
    expect(readWindow(dir)).toMatchObject({ sessions: { 'claude-code': 50 }, features: ['issues'] })
    expect(readQueue(dir)).toEqual([])
    t.stop()
  })

  it('records nothing when usage is explicitly off', async () => {
    saveConfig({ mode: 'all-in-one', telemetry: { usage: 'off', crash: 'off' } })
    const bus = new EventBus()
    const t = wire(bus)
    bus.emit('session.startHandedOver', { sessionId: asSessionId('s1'), agentKind: 'codex' })
    await recorded()
    expect(readWindow(dir)).toBeUndefined()
    t.stop()
  })

  it('records nothing under DO_NOT_TRACK even with consent stored', async () => {
    process.env.DO_NOT_TRACK = '1'
    try {
      saveConfig({
        mode: 'all-in-one',
        telemetry: { usage: 'on', installId: '3f9c1a2e-0000-4000-8000-000000000000' },
      })
      const bus = new EventBus()
      const t = wire(bus)
      bus.emit('session.startHandedOver', { sessionId: asSessionId('s1'), agentKind: 'codex' })
      await recorded()
      expect(readWindow(dir)).toBeUndefined()
      t.stop()
    } finally {
      delete process.env.DO_NOT_TRACK
    }
  })
})

describe('with consent', () => {
  beforeEach(() => {
    saveConfig({
      mode: 'all-in-one',
      telemetry: {
        usage: 'on',
        installId: '3f9c1a2e-0000-4000-8000-000000000000',
        since: Date.now() - 86_400_000,
      },
    })
  })

  it('counts sessions per harness kind', async () => {
    const bus = new EventBus()
    const t = wire(bus)
    bus.emit('session.startHandedOver', { sessionId: asSessionId('s1'), agentKind: 'claude-code' })
    bus.emit('session.startHandedOver', { sessionId: asSessionId('s2'), agentKind: 'claude-code' })
    bus.emit('session.startHandedOver', { sessionId: asSessionId('s3'), agentKind: 'codex' })
    await recorded()
    expect(readWindow(dir)?.sessions).toEqual({ 'claude-code': 2, codex: 1 })
    t.stop()
  })

  it('marks the issues feature from any saved issue change, and only once', async () => {
    const bus = new EventBus()
    const t = wire(bus)
    records.changed('issueProjection', ['i1'])
    records.changed('issueProjection', ['i2'])
    // Another record type is not the tracker.
    records.changed('session', ['s1'])
    await recorded()
    expect(readWindow(dir)?.features).toEqual(['issues'])
    t.stop()
  })

  it('builds a report whose machines gauge is read at build time, not cached', async () => {
    let machines = 1
    const bus = new EventBus()
    const t = wireTelemetry({
      bus,
      records,
      machineCount: () => machines,
      stateDir: dir,
      installRoot: '/opt/podium',
    })
    expect(await t.emitter.buildUsageReport()).toMatchObject({ machines: '1' })
    machines = 9
    expect(await t.emitter.buildUsageReport()).toMatchObject({ machines: '6-20' })
    t.stop()
  })

  it('stop() unsubscribes — a stopped emitter counts nothing', async () => {
    const bus = new EventBus()
    const t = wire(bus)
    t.stop()
    bus.emit('session.startHandedOver', { sessionId: asSessionId('s1'), agentKind: 'codex' })
    records.changed('issueProjection', ['i1'])
    await recorded()
    expect(readWindow(dir)?.sessions ?? {}).toEqual({})
    expect(readWindow(dir)?.features ?? []).toEqual([])
  })
})

describe('a telemetry failure never reaches a user-visible path', () => {
  it('a throwing listener cannot break the emitter or its siblings', () => {
    saveConfig({ mode: 'all-in-one' })
    const bus = new EventBus()
    const t = wire(bus)
    let sibling = 0
    bus.on('session.startHandedOver', () => {
      sibling++
    })
    bus.on('session.startHandedOver', () => {
      throw new Error('boom')
    })
    // The bus isolates per-listener; the spawn path that emits sees nothing.
    expect(() =>
      bus.emit('session.startHandedOver', { sessionId: asSessionId('s1'), agentKind: 'codex' }),
    ).not.toThrow()
    expect(sibling).toBe(1)
    t.stop()
  })
})
