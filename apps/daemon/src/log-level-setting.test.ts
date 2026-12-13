import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSinks, resetLevels } from '@podium/logger'
import {
  DAEMON_LOG_LEVEL_SETTING_KEY,
  type DaemonLogLevelSettingValue,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { installDaemonLogForwarding } from '@podium/runtime/log-forward'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDaemonDatabase } from './db'
import { registerLogLevelSetting } from './log-level-setting'
import { createDaemonSettings } from './settings'

const NOW = Date.parse('2026-12-09T12:00:00Z')
const cleanups: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  clearSinks()
  resetLevels()
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  clearSinks()
  resetLevels()
  vi.useRealTimers()
})

function temp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function guard() {
  const held = acquireStateRootLock({
    stateDir: temp('log-level-state-'),
    instanceUuid: randomUUID(),
  })
  cleanups.push(() => held.release())
  return held
}
function daemon(dir: string, held: InstanceGuardHandle, up = true) {
  const database = openDaemonDatabase({ dir, guard: held })
  const sent: DaemonMessage[] = []
  const link = { up }
  const forwarding = installDaemonLogForwarding({
    boot: 'info',
    coResident: true,
    batchSize: 1,
    send: () => link.up,
  })
  const settings = createDaemonSettings({
    database,
    canSend: () => link.up,
    send: (msg) => sent.push(msg),
  })
  const unregister = registerLogLevelSetting({ settings, machineId: () => 'm1', forwarding })
  settings.start()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    unregister()
    settings.close()
    forwarding.dispose()
    database.close()
  }
  cleanups.push(close)
  return { settings, forwarding, sent, link, close }
}
const frame = (revision: number, value: DaemonLogLevelSettingValue) =>
  ({
    type: 'machineSettingSet',
    scope: 'machine',
    scopeId: 'm1',
    key: DAEMON_LOG_LEVEL_SETTING_KEY,
    revision,
    value,
  }) as const

async function set(
  d: ReturnType<typeof daemon>,
  revision: number,
  value: DaemonLogLevelSettingValue,
) {
  d.settings.receive(frame(revision, value))
  await d.settings.idle()
}

describe('expiring daemon log-level setting', () => {
  it('a connected raise ends exactly at until; null resets immediately and cancels its timer', async () => {
    const d = daemon(temp('log-level-db-'), guard())
    expect(d.forwarding.status()).toMatchObject({ raised: false, level: 'info', expiresAt: null })
    expect(vi.getTimerCount()).toBe(0)
    await set(d, 1, { level: 'debug', until: NOW + 60_000 })
    expect(d.settings.currentSetting('machine', 'm1', DAEMON_LOG_LEVEL_SETTING_KEY)).toMatchObject({
      revision: 1,
      actedOnRevision: 1,
      outcome: 'done',
      value: { level: 'debug', until: NOW + 60_000 },
    })
    expect(d.forwarding.status()).toMatchObject({
      raised: true,
      level: 'debug',
      expiresAt: NOW + 60_000,
    })
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(59_999)
    expect(d.forwarding.status().raised).toBe(true)
    vi.advanceTimersByTime(1)
    expect(d.forwarding.status()).toMatchObject({ raised: false, level: 'info', expiresAt: null })
    expect(vi.getTimerCount()).toBe(0)
    await set(d, 2, { level: 'trace', until: NOW + 120_000 })
    await set(d, 3, { level: null, until: NOW + 120_000 })
    expect(d.forwarding.status()).toMatchObject({ raised: false, level: 'info', expiresAt: null })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reconnects with the remaining time only, and ignores expired values without raising', async () => {
    const d = daemon(temp('log-level-db-'), guard())
    // The setting was saved on the server while this machine was away.
    vi.advanceTimersByTime(40_000)
    await set(d, 1, { level: 'debug', until: NOW + 60_000 })
    expect(d.forwarding.status().expiresAt).toBe(NOW + 60_000)
    vi.advanceTimersByTime(20_000)
    expect(d.forwarding.status().raised).toBe(false)
    await set(d, 2, { level: 'trace', until: NOW + 60_000 })
    expect(d.forwarding.status()).toMatchObject({ raised: false, level: 'info', expiresAt: null })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    true,
    false,
  ])('restart inside a raise restores an already acted-on value, link up=%s', async (up) => {
    const dir = temp('log-level-db-')
    const held = guard()
    const before = daemon(dir, held)
    await set(before, 1, { level: 'debug', until: NOW + 60_000 })
    before.close()
    vi.advanceTimersByTime(40_000)
    const after = daemon(dir, held, up)
    await after.settings.idle()
    expect(after.forwarding.status()).toMatchObject({
      level: 'debug',
      raised: true,
      expiresAt: NOW + 60_000,
    })
    vi.advanceTimersByTime(20_000)
    expect(after.forwarding.status()).toMatchObject({
      level: 'info',
      raised: false,
      expiresAt: null,
    })
  })

  it.each([true, false])('restart after until keeps the default, link up=%s', async (up) => {
    const dir = temp('log-level-db-')
    const held = guard()
    const before = daemon(dir, held)
    await set(before, 1, { level: 'debug', until: NOW + 60_000 })
    before.close()
    vi.advanceTimersByTime(60_000)
    const after = daemon(dir, held, up)
    await after.settings.idle()
    expect(after.forwarding.status()).toMatchObject({
      level: 'info',
      raised: false,
      expiresAt: null,
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('losing the link never postpones expiry and a drop restores the default', async () => {
    const d = daemon(temp('log-level-db-'), guard())
    await set(d, 1, { level: 'debug', until: NOW + 60_000 })
    d.link.up = false
    vi.advanceTimersByTime(60_000)
    expect(d.forwarding.status()).toMatchObject({ level: 'info', raised: false })
    await set(d, 2, { level: 'trace', until: NOW + 120_000 })
    d.settings.receive({
      type: 'machineSettingDrop',
      scope: 'machine',
      scopeId: 'm1',
      key: DAEMON_LOG_LEVEL_SETTING_KEY,
    })
    await Promise.resolve()
    expect(d.forwarding.status()).toMatchObject({ level: 'info', raised: false, expiresAt: null })
    expect(vi.getTimerCount()).toBe(0)
  })
})
