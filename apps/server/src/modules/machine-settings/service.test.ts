/**
 * The server half of settings held by the daemon (POD-7689), against a real store: SQLite here,
 * Postgres under `PODIUM_TEST_STORE_ENGINE=pg`. The daemon link is a fake that records frames.
 *
 * Brief tests 1, 2, 5 (no memory: a second service over the same database answers the same), 6,
 * 7, 8, 9 and 10 on the server side.
 */
import { asMachineId, type MachineId } from '@podium/model'
import {
  MACHINE_SETTINGS_CAPABILITY,
  type MachineSettingHeld,
  type MachineSettingsHeldMessage,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import {
  defineTestSettings,
  TEST_MACHINE_SETTING,
  TEST_SESSION_SETTING,
  writeTestSetting,
  writeTestSettingSessions,
} from '../../test-support/machine-setting-test-keys'
import { openTestStore } from '../../test-support/open-test-store'
import {
  checkMachineSettingValue,
  MachineSettingsRegistry,
  MachineSettingValueError,
} from './registry'
import { type MachineSettingsLink, MachineSettingsService } from './service'

const M1 = asMachineId('machine-settings-m1')

type Frame = Parameters<MachineSettingsLink['send']>[1]

/** A daemon link as the machines service holds it: connected or not, capable or not. */
function fakeLink() {
  const state = { connected: true, capable: true, lose: false }
  const frames: Frame[] = []
  const link: MachineSettingsLink = {
    connected: () => state.connected,
    supports: (_machineId, cap) =>
      state.connected && state.capable && cap === MACHINE_SETTINGS_CAPABILITY,
    send: (_machineId, frame) => {
      if (state.lose) return
      frames.push(frame)
    },
  }
  return { state, frames, link }
}

let store: SessionStore
let registry: MachineSettingsRegistry

beforeEach(async () => {
  store = await openTestStore(':memory:')
  registry = new MachineSettingsRegistry()
  defineTestSettings(registry)
})

afterEach(async () => {
  await store.close()
})

const service = (link: MachineSettingsLink) =>
  new MachineSettingsService({ store, link, registry, now: () => new Date('2026-12-01T12:00:00Z') })

const held = (
  entry: Partial<MachineSettingHeld> & Pick<MachineSettingHeld, 'revision'>,
): MachineSettingHeld => ({
  scope: 'machine',
  scopeId: M1,
  key: TEST_MACHINE_SETTING,
  actedOnRevision: 0,
  ...entry,
})

const list = (
  complete: boolean,
  ...settings: MachineSettingHeld[]
): MachineSettingsHeldMessage => ({
  type: 'machineSettingsHeld',
  complete,
  settings,
})

const stateOf = async (machineId: MachineId, scope: string, scopeId: string, key: string) =>
  await store.machineSettingState.get({ machineId, scope, scopeId, key })

describe('machine settings on the server', () => {
  it('sends a change to a connected daemon and stores the acted-on revision (test 1)', async () => {
    const { frames, link } = fakeLink()
    const settings = service(link)
    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, { revision: 1, value: { minutes: 30 } })

    expect(await settings.changed('machine', M1, TEST_MACHINE_SETTING)).toBe('sent')
    expect(frames).toEqual([
      {
        type: 'machineSettingSet',
        scope: 'machine',
        scopeId: M1,
        key: TEST_MACHINE_SETTING,
        revision: 1,
        value: { minutes: 30 },
      },
    ])
    expect(await stateOf(M1, 'machine', M1, TEST_MACHINE_SETTING)).toMatchObject({
      sentRevision: 1,
      observedRevision: 0,
    })

    frames.length = 0
    await settings.onHeld(
      M1,
      list(false, held({ revision: 1, actedOnRevision: 1, outcome: 'done' })),
    )
    expect(await stateOf(M1, 'machine', M1, TEST_MACHINE_SETTING)).toMatchObject({
      sentRevision: 1,
      observedRevision: 1,
      outcome: 'done',
      reason: null,
      observedAt: '2026-12-01T12:00:00.000Z',
    })
    // Confirmed, and nothing else to send: the daemon holds the newest revision.
    expect(frames).toEqual([
      {
        type: 'machineSettingsConfirm',
        settings: [
          { scope: 'machine', scopeId: M1, key: TEST_MACHINE_SETTING, actedOnRevision: 1 },
        ],
      },
    ])
  })

  it('delivers a change made while disconnected on the next held list (test 2)', async () => {
    const { state, frames, link } = fakeLink()
    const settings = service(link)
    state.connected = false
    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, { revision: 2, value: { minutes: 5 } })
    expect(await settings.changed('machine', M1, TEST_MACHINE_SETTING)).toBe('not-connected')
    expect(frames).toEqual([])

    state.connected = true
    // The daemon connects holding nothing: the setting is missing from its complete list.
    await settings.onHeld(M1, list(true))
    expect(frames).toEqual([
      expect.objectContaining({ type: 'machineSettingSet', revision: 2, value: { minutes: 5 } }),
    ])
  })

  it('repairs a lost send on the next connect, with nothing in memory (tests 5, 9)', async () => {
    const { state, frames, link } = fakeLink()
    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, { revision: 1, value: { minutes: 1 } })
    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, { revision: 2, value: { minutes: 2 } })
    state.lose = true
    expect(await service(link).changed('machine', M1, TEST_MACHINE_SETTING)).toBe('sent')
    expect(frames).toEqual([])
    state.lose = false

    // A different service object (as after a restart, or on another server process) answers the
    // daemon's list from the database alone.
    await service(link).onHeld(
      M1,
      list(true, held({ revision: 1, actedOnRevision: 1, outcome: 'done' })),
    )
    expect(frames.map((frame) => frame.type)).toEqual([
      'machineSettingsConfirm',
      'machineSettingSet',
    ])
    expect(frames[1]).toMatchObject({ revision: 2, value: { minutes: 2 } })

    // A partial list (after an apply) also brings an older held revision up to date.
    frames.length = 0
    await service(link).onHeld(
      M1,
      list(false, held({ revision: 1, actedOnRevision: 1, outcome: 'done' })),
    )
    expect(frames.find((frame) => frame.type === 'machineSettingSet')).toMatchObject({
      revision: 2,
    })
  })

  it('drops what no longer exists (test 6)', async () => {
    const { frames, link } = fakeLink()
    // The machine setting was removed; one session still carries the session setting, the other
    // no longer does.
    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, null)
    await writeTestSetting(store, TEST_SESSION_SETTING, 'sess-live', {
      revision: 3,
      value: { minutes: 60 },
    })
    await writeTestSettingSessions(store, M1, ['sess-live'])
    await store.machineSettingState.recordSent(
      { machineId: M1, scope: 'machine', scopeId: M1, key: TEST_MACHINE_SETTING },
      4,
    )

    await service(link).onHeld(
      M1,
      list(
        true,
        held({ revision: 4, actedOnRevision: 4, outcome: 'done' }),
        held({
          scope: 'session',
          scopeId: 'sess-gone',
          key: TEST_SESSION_SETTING,
          revision: 1,
          actedOnRevision: 1,
          outcome: 'done',
        }),
        held({
          scope: 'session',
          scopeId: 'sess-live',
          key: TEST_SESSION_SETTING,
          revision: 3,
          actedOnRevision: 3,
          outcome: 'done',
        }),
        // A key this server does not define is left alone: another server version may.
        held({ key: 'from-a-newer-server', revision: 9, actedOnRevision: 9, outcome: 'done' }),
      ),
    )
    const drops = frames.filter((frame) => frame.type === 'machineSettingDrop')
    expect(drops).toEqual([
      {
        type: 'machineSettingDrop',
        scope: 'session',
        scopeId: 'sess-gone',
        key: TEST_SESSION_SETTING,
      },
      { type: 'machineSettingDrop', scope: 'machine', scopeId: M1, key: TEST_MACHINE_SETTING },
    ])
    expect(frames.filter((frame) => frame.type === 'machineSettingSet')).toEqual([])
    expect(await stateOf(M1, 'machine', M1, TEST_MACHINE_SETTING)).toBeUndefined()
  })

  it('stores a refusal with its reason (test 7)', async () => {
    const { frames, link } = fakeLink()
    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, { revision: 1, value: { minutes: 0 } })
    await service(link).onHeld(
      M1,
      list(
        false,
        held({
          revision: 1,
          actedOnRevision: 1,
          outcome: 'refused',
          reason: 'sessions are pinned',
        }),
      ),
    )
    expect(await stateOf(M1, 'machine', M1, TEST_MACHINE_SETTING)).toMatchObject({
      observedRevision: 1,
      outcome: 'refused',
      reason: 'sessions are pinned',
    })
    expect(frames).toEqual([expect.objectContaining({ type: 'machineSettingsConfirm' })])
    // An older report never moves the observed revision back.
    await store.machineSettingState.recordObserved(
      { machineId: M1, scope: 'machine', scopeId: M1, key: TEST_MACHINE_SETTING },
      { revision: 3, outcome: 'done' },
      '2026-12-01T12:01:00.000Z',
    )
    await service(link).onHeld(
      M1,
      list(false, held({ revision: 1, actedOnRevision: 1, outcome: 'refused', reason: 'late' })),
    )
    expect(await stateOf(M1, 'machine', M1, TEST_MACHINE_SETTING)).toMatchObject({
      observedRevision: 3,
      outcome: 'done',
    })
  })

  it('sends nothing to a daemon without the capability (test 8)', async () => {
    const { state, frames, link } = fakeLink()
    state.capable = false
    const settings = service(link)
    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, { revision: 1, value: { minutes: 30 } })
    expect(await settings.changed('machine', M1, TEST_MACHINE_SETTING)).toBe('unsupported')
    await settings.onHeld(M1, list(true))
    expect(frames).toEqual([])
    expect(await settings.machineSupportsSettings(M1)).toBe(false)

    state.capable = true
    expect(await settings.machineSupportsSettings(M1)).toBe(true)

    // Offline: the capabilities the daemon offered at its last connect, from the machine record.
    state.connected = false
    expect(await settings.machineSupportsSettings(M1)).toBe(false)
    await store.machines.upsertMachine({
      id: M1,
      name: 'm1',
      hostname: 'm1',
      tokenHash: 'x',
      ownerUserId: null,
    })
    await store.machines.setMachineBuild(
      M1,
      { appVersion: 'dev', wireSchemaDigest: '0', installKind: 'source' },
      [MACHINE_SETTINGS_CAPABILITY],
      '2026-12-01T12:00:00.000Z',
    )
    expect(await settings.machineSupportsSettings(M1)).toBe(true)
  })

  it('refuses a value over 64 KB at the registry (test 10)', async () => {
    const { frames, link } = fakeLink()
    const definition = registry.get(TEST_MACHINE_SETTING)
    if (!definition) throw new Error('test key missing')
    const big = { minutes: 1, note: 'x'.repeat(64 * 1024) }
    expect(() => checkMachineSettingValue(definition, big)).toThrow(MachineSettingValueError)
    expect(() => checkMachineSettingValue(definition, big)).toThrow(/at most 65536 bytes/)
    expect(() => checkMachineSettingValue(definition, { minutes: 'soon' })).toThrow(
      /does not match its schema/,
    )

    await writeTestSetting(store, TEST_MACHINE_SETTING, M1, { revision: 1, value: big })
    await expect(service(link).changed('machine', M1, TEST_MACHINE_SETTING)).rejects.toThrow(
      MachineSettingValueError,
    )
    // On a held list the oversized value is not sent, and nothing else is held up by it.
    await service(link).onHeld(M1, list(true))
    expect(frames).toEqual([])

    expect(() => registry.define({ ...definition, key: 'Not A Key' } as typeof definition)).toThrow(
      /lower-case/,
    )
    expect(() => registry.define(definition)).toThrow(/already defined/)
  })
})
