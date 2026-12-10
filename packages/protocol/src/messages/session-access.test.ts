import { describe, expect, it } from 'vitest'
import {
  ACCESS_CARRYING_CONTROL_TYPES,
  ControlMessage,
  carriesAccess,
  carriesSecret,
  SECRET_CARRYING_CONTROL_TYPES,
} from './control.js'
import { DaemonMessage, daemonFrameCarriesSecret, SECRET_CARRYING_DAEMON_TYPES } from './daemon.js'
import { AccessField, CAP_SESSION_ACCESS, SessionAccessRefreshMessage } from './session-access.js'
import { SpawnMessage } from './terminal.js'

const PLANTED = 'sk-test-planted-not-a-real-key'

const envAccess = {
  credentialId: 'cred_00000000-0000-4000-8000-000000000005',
  delivery: { kind: 'env', variable: 'ANTHROPIC_API_KEY', secret: PLANTED },
} as const

/** Every arm of the control union, with the keys of its object shape. */
function controlArms(): { type: string; keys: string[] }[] {
  return armsOf(ControlMessage.options)
}

/** Every arm of the daemon-to-server union, with the keys of its object shape. */
function daemonArms(): { type: string; keys: string[] }[] {
  return armsOf(DaemonMessage.options)
}

function armsOf(options: readonly { shape: unknown }[]): { type: string; keys: string[] }[] {
  return options.map((option) => {
    const shape = option.shape as Record<string, unknown> & { type: { value: string } }
    return { type: shape.type.value, keys: Object.keys(shape) }
  })
}

/** A key that holds a secret: an access or the vault's data key. */
const SECRET_KEYS = ['access', 'vaultDataKey']
/**
 * The generic machine query frames: their body is a secret when the kind is (`login.export`,
 * `login.install`, POD-8027), which no key of the frame's shape shows.
 */
const QUERY_CONTROL_FRAME = 'machineQuery'
const QUERY_DAEMON_FRAME = 'machineQueryAnswer'

describe('AccessField', () => {
  it('round-trips an env delivery and a home delivery', () => {
    expect(AccessField.parse(envAccess)).toEqual(envAccess)
    const home = { credentialId: envAccess.credentialId, delivery: { kind: 'home', homeId: 'h1' } }
    expect(AccessField.parse(home)).toEqual(home)
  })

  it('refuses an env delivery without its secret or variable', () => {
    expect(
      AccessField.safeParse({ ...envAccess, delivery: { kind: 'env', variable: 'X' } }).success,
    ).toBe(false)
    expect(
      AccessField.safeParse({ ...envAccess, delivery: { kind: 'env', secret: PLANTED } }).success,
    ).toBe(false)
  })

  it('names the capability a daemon offers', () => {
    expect(CAP_SESSION_ACCESS).toBe('session.access.v1')
  })
})

describe('messages that carry access', () => {
  it('a spawn frame no longer carries it (POD-7758): the start material does', () => {
    const base = {
      type: 'spawn',
      sessionId: '00000000-0000-4000-8000-000000000001',
      agentKind: 'claude-code',
      cwd: '/w',
      geometry: { cols: 80, rows: 24 },
    }
    expect(SpawnMessage.parse({ ...base, access: envAccess })).not.toHaveProperty('access')
    const material = {
      type: 'sessionStartMaterial',
      requestId: 'r1',
      ok: true,
      access: envAccess,
    }
    expect(ControlMessage.parse(material)).toEqual(material)
  })

  it('sessionAccessRefresh is a control frame', () => {
    const refresh = {
      type: 'sessionAccessRefresh',
      sessionId: '00000000-0000-4000-8000-000000000001',
      access: envAccess,
    }
    expect(SessionAccessRefreshMessage.parse(refresh)).toEqual(refresh)
    expect(ControlMessage.parse(refresh)).toEqual(refresh)
  })

  it('the headless turn request carries access and no longer an env', () => {
    const arm = controlArms().find((a) => a.type === 'runtimeSendRequest')
    expect(arm?.keys).toContain('access')
    expect(arm?.keys).not.toContain('env')
  })

  it('the excluded-from-logging list is exactly the control types whose shape has access', () => {
    const withAccess = controlArms()
      .filter((arm) => arm.keys.includes('access'))
      .map((arm) => arm.type)
      .sort()
    // Canary: the derivation finds the start material, so an empty list would mean something.
    expect(withAccess).toContain('sessionStartMaterial')
    expect(withAccess).not.toContain('spawn')
    expect([...ACCESS_CARRYING_CONTROL_TYPES].sort()).toEqual(withAccess)
    for (const type of withAccess) expect(carriesAccess(type)).toBe(true)
    expect(carriesAccess('kill')).toBe(false)
    expect(carriesAccess('not-a-type')).toBe(false)
  })

  it('the never-logged list is exactly the control types whose shape has access or a vault key, and the machine query', () => {
    const withSecret = [
      ...controlArms()
        .filter((arm) => arm.keys.some((key) => SECRET_KEYS.includes(key)))
        .map((arm) => arm.type),
      QUERY_CONTROL_FRAME,
    ].sort()
    // Canaries: the derivation finds every kind of carrier (a start's secret rides its start
    // material since POD-7758, not the spawn frame).
    expect(withSecret).toContain('sessionStartMaterial')
    expect(withSecret).not.toContain('spawn')
    expect(withSecret).toContain('serverTransferPromoteRequest')
    expect(controlArms().map((arm) => arm.type)).toContain(QUERY_CONTROL_FRAME)
    expect([...SECRET_CARRYING_CONTROL_TYPES].sort()).toEqual(withSecret)
    for (const type of withSecret) expect(carriesSecret(type)).toBe(true)
    expect(carriesSecret('serverTransferAbortRequest')).toBe(false)
    expect(carriesSecret('not-a-type')).toBe(false)
  })

  it('every control type whose shape carries tool mounts is never logged (POD-7776)', () => {
    const withMounts = controlArms()
      .filter((arm) => arm.keys.includes('toolMounts'))
      .map((arm) => arm.type)
      .sort()
    // Only the start material answer carries them: every start, the first included, is a
    // session.run command whose process start the daemon asks the server for (POD-7758).
    expect(withMounts).toEqual(['sessionStartMaterial'])
    for (const type of withMounts) {
      expect(ACCESS_CARRYING_CONTROL_TYPES.has(type as never)).toBe(true)
      expect(carriesSecret(type)).toBe(true)
    }
  })

  it('the daemon frames never logged are exactly those whose shape has a secret key, and the query answer', () => {
    const withSecret = [
      ...daemonArms()
        .filter((arm) => arm.keys.some((key) => SECRET_KEYS.includes(key)))
        .map((arm) => arm.type),
      QUERY_DAEMON_FRAME,
    ].sort()
    // Canary: the query answer is a frame of the union, so the list names a real frame.
    expect(daemonArms().map((arm) => arm.type)).toContain(QUERY_DAEMON_FRAME)
    expect([...SECRET_CARRYING_DAEMON_TYPES].sort()).toEqual(withSecret)
    for (const type of withSecret) expect(daemonFrameCarriesSecret(type)).toBe(true)
    expect(daemonFrameCarriesSecret('machineCommandsReceived')).toBe(false)
    expect(daemonFrameCarriesSecret('not-a-type')).toBe(false)
  })
})
