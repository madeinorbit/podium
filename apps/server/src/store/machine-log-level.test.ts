import { asMachineId, type MachineId } from '@podium/model'
import { DAEMON_LOG_LEVEL_SETTING_KEY } from '@podium/protocol/daemon'
import { DEFAULT_DAEMON_LEVEL_TTL_MS, MAX_DAEMON_LEVEL_TTL_MS } from '@podium/runtime/log-forward'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { daemonLogLevelSetting, FleetLogLevelDirector } from '../modules/logs/fleet-director'
import {
  type MachineSettingsLink,
  MachineSettingsRegistry,
  MachineSettingsService,
} from '../modules/machine-settings'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'

const M1 = asMachineId('log-machine-a')
const M2 = asMachineId('log-machine-b')
const SERVER = asMachineId('log-server')
const NOW = Date.parse('2026-12-09T12:00:00Z')
let store: SessionStore

async function enroll(id: MachineId, agentExecution = true) {
  await store.machines.enrollMachine({
    id,
    name: id,
    hostname: 'example-host',
    tokenHash: 'test-token-hash',
    ownerUserId: null,
    podiumManaged: false,
    assignment: { server: !agentExecution, agentExecution },
    assignmentEvidence: { version: 1, source: 'test', requestId: id },
  })
}

beforeEach(async () => {
  store = await openTestStore(':memory:', null)
})
afterEach(async () => {
  await store.close()
})

function settings(connected: boolean, send: MachineSettingsLink['send'] = () => {}) {
  const registry = new MachineSettingsRegistry()
  registry.define(daemonLogLevelSetting)
  return new MachineSettingsService({
    store,
    registry,
    link: { connected: () => connected, supports: () => true, send },
  })
}

function director(settingChanged: (id: MachineId) => Promise<unknown> = async () => {}) {
  return new FleetLogLevelDirector({ store, settingChanged, now: () => NOW })
}

describe('saved daemon log level', () => {
  it('saves every registered agent machine, including offline ones, before sending any change', async () => {
    await enroll(M1)
    await enroll(M2)
    await enroll(SERVER, false)
    await store.machines.setAvailability(M1, {
      epoch: 'test',
      server: false,
      daemon: true,
      supervisor: false,
    })
    // A server connection alone does not mean the daemon is connected.
    await store.machines.setAvailability(M2, {
      epoch: 'test',
      server: true,
      daemon: false,
      supervisor: true,
    })
    // Production capture is armed: these unsynced columns must capture no machine/access row.
    await store.attachChangeLog()
    const before = await store.machines.listMachines()
    const changed = vi.fn(async (_id: MachineId) => {
      // All targets, with the same deadline, are committed before the first delivery starts.
      expect(await store.machines.getLogLevel(M1)).toEqual({
        revision: 1,
        value: { level: 'debug', until: NOW + 60_000 },
      })
      expect(await store.machines.getLogLevel(M2)).toEqual(await store.machines.getLogLevel(M1))
    })
    expect(await director(changed).setLevel({ level: 'debug', ttlMs: 60_000 })).toEqual({
      level: 'debug',
      until: NOW + 60_000,
      daemons: [
        { machineId: M1, name: M1, connected: true },
        { machineId: M2, name: M2, connected: false },
      ],
    })
    expect(changed.mock.calls.map(([id]) => id)).toEqual([M1, M2])
    expect(await store.machines.getLogLevel(SERVER)).toBeUndefined()
    // Neither the value nor its revision appears in a synced machine record.
    expect(await store.machines.listMachines()).toEqual(before)
  })

  it('targets one saved machine; an unknown or revoked machine matches nothing', async () => {
    await enroll(M1)
    await enroll(M2)
    expect(
      (await director().setLevel({ level: 'trace', target: { machineId: M2 } })).daemons,
    ).toEqual([{ machineId: M2, name: M2, connected: false }])
    expect(await store.machines.getLogLevel(M1)).toBeUndefined()
    expect(
      (await director().setLevel({ level: 'debug', target: { machineId: asMachineId('missing') } }))
        .daemons,
    ).toEqual([])
    await store.machines.revokeMachine(M2)
    expect(
      (await director().setLevel({ level: 'debug', target: { machineId: M2 } })).daemons,
    ).toEqual([])
    expect(await store.machines.getLogLevel(M2)).toBeUndefined()
  })

  it('uses the default duration, caps raises, and saves null under a newer revision', async () => {
    await enroll(M1)
    await director().setLevel({ level: 'debug' })
    expect(await store.machines.getLogLevel(M1)).toEqual({
      revision: 1,
      value: { level: 'debug', until: NOW + DEFAULT_DAEMON_LEVEL_TTL_MS },
    })
    await director().setLevel({ level: 'trace', ttlMs: MAX_DAEMON_LEVEL_TTL_MS * 2 })
    expect(await store.machines.getLogLevel(M1)).toEqual({
      revision: 2,
      value: { level: 'trace', until: NOW + MAX_DAEMON_LEVEL_TTL_MS },
    })
    await director().setLevel({ level: null })
    expect(await store.machines.getLogLevel(M1)).toEqual({
      revision: 3,
      value: { level: null, until: NOW + DEFAULT_DAEMON_LEVEL_TTL_MS },
    })
  })

  it('repairs a raise saved offline from the held list on a fresh server service, without a timer', async () => {
    await enroll(M1)
    const away = settings(false)
    await director(
      async (id) => await away.changed('machine', id, DAEMON_LOG_LEVEL_SETTING_KEY),
    ).setLevel({ level: 'debug', ttlMs: 60_000 })
    const send = vi.fn<MachineSettingsLink['send']>()
    const restarted = settings(true, send)
    await restarted.onHeld(M1, { type: 'machineSettingsHeld', complete: true, settings: [] })
    expect(send).toHaveBeenCalledWith(M1, {
      type: 'machineSettingSet',
      scope: 'machine',
      scopeId: M1,
      key: DAEMON_LOG_LEVEL_SETTING_KEY,
      revision: 1,
      value: { level: 'debug', until: NOW + 60_000 },
    })
  })

  it('rolls back every target and sends no change when the transaction fails', async () => {
    await enroll(M1)
    await enroll(M2)
    const write = store.machines.setLogLevels.bind(store.machines)
    const fail = vi.spyOn(store.machines, 'setLogLevels').mockImplementation(async (ids, value) => {
      await write(ids, value)
      throw new Error('transaction failed')
    })
    const changed = vi.fn(async () => {})
    try {
      await expect(director(changed).setLevel({ level: 'debug' })).rejects.toThrow(
        'transaction failed',
      )
    } finally {
      fail.mockRestore()
    }
    expect(await store.machines.getLogLevel(M1)).toBeUndefined()
    expect(await store.machines.getLogLevel(M2)).toBeUndefined()
    expect(changed).not.toHaveBeenCalled()
  })

  it('uses one selection and one write for 1 or 50 machines, and one indexed setting read', async () => {
    await enroll(M1)
    const first = await countStatements(
      store,
      async () => await director().setLevel({ level: 'debug' }),
    )
    for (let i = 0; i < 49; i += 1) await enroll(asMachineId(`log-extra-${i}`))
    const many = await countStatements(
      store,
      async () => await director().setLevel({ level: 'debug' }),
    )
    expect(first.statements).toBe(2)
    expect(many.statements).toBe(first.statements)
    const read = await countStatements(store, async () => await store.machines.getLogLevel(M1))
    expect(read.statements).toBe(1)
  })
})
