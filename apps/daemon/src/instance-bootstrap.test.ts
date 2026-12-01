import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INSTANCE_UUID_PATTERN, instanceSocketRuntimeDir } from '@podium/runtime/instance'
import {
  DAEMON_DATABASE_FILE,
  daemonDatabasePath,
  readDaemonAppliedMigrations,
} from '@podium/runtime/migration-ledger'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapDaemonInstance } from './instance-bootstrap'

const roots: string[] = []
const savedEnv = { ...process.env }

afterEach(() => {
  for (const key of [
    'PODIUM_INSTANCE',
    'PODIUM_INSTANCE_UUID',
    'PODIUM_SESSION_ID',
    'PODIUM_STATE_DIR',
    'ABDUCO_SOCKET_DIR',
  ]) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('bootstrapDaemonInstance', () => {
  it('preserves instance identity as a deployment partition and scopes durable runtime paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-daemon-instance-'))
    roots.push(root)
    process.env.PODIUM_INSTANCE = 'blue'
    process.env.PODIUM_STATE_DIR = root
    delete process.env.ABDUCO_SOCKET_DIR

    const boot = bootstrapDaemonInstance()
    const socketDir = instanceSocketRuntimeDir('blue', root)

    expect(boot).toMatchObject({
      instanceId: 'blue',
      runtimeDir: join(root, 'runtime'),
      settingsDir: join(root, 'hooks'),
      hookSocketPath: join(root, 'runtime', 'codex-hooks.sock'),
    })
    // THE MARKER IS V2 NOW (`feat(runtime): an instance uuid that a reaper can
    // attribute by`). `instanceId` still names the deployment partition and is
    // still what every path, port and slice name derives from — that is the fact
    // this case is about, and it is unchanged. What v2 adds beside it is a
    // MINTED `instanceUuid`, the ownership token a process census needs to ask
    // "is this stray job mine?" without attributing by name prefix.
    expect(boot.instanceUuid).toBe(process.env.PODIUM_INSTANCE_UUID)
    expect(process.env.PODIUM_SESSION_ID).toBeUndefined()
    boot.releaseGuards()
    //
    // Asserted as an exact key set, not a `toMatchObject`: a marker that grew a
    // third field would be a third identity nobody decided on, and this is the
    // only bootstrap test that reads the file back.
    const marker = JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8'))
    expect(Object.keys(marker).sort()).toEqual(['instanceId', 'instanceUuid', 'version'])
    expect(marker.version).toBe(2)
    expect(marker.instanceId).toBe('blue')
    expect(marker.instanceUuid).toMatch(INSTANCE_UUID_PATTERN)
    expect(process.env.ABDUCO_SOCKET_DIR).toBe(socketDir)
  })

  it("puts the daemon database where an outside reader looks for this instance's (POD-7691)", () => {
    const paths: string[] = []
    for (const id of ['blue', 'green']) {
      const root = mkdtempSync(join(tmpdir(), `podium-daemon-instance-${id}-`))
      roots.push(root)
      process.env.PODIUM_INSTANCE = id
      process.env.PODIUM_STATE_DIR = root
      const boot = bootstrapDaemonInstance()
      boot.releaseGuards()
      // The daemon opens `daemonDatabasePath(runtimeDir)`; the update check reads the default.
      expect(daemonDatabasePath()).toBe(daemonDatabasePath(boot.runtimeDir))
      expect(daemonDatabasePath()).toBe(join(root, 'runtime', DAEMON_DATABASE_FILE))
      expect(readDaemonAppliedMigrations()).toBeUndefined()
      paths.push(daemonDatabasePath())
    }
    expect(new Set(paths).size).toBe(2)
  })

  it('does not create a Unix hook socket path on Windows', () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-daemon-instance-'))
    roots.push(root)
    process.env.PODIUM_INSTANCE = 'default'
    process.env.PODIUM_STATE_DIR = root
    expect(bootstrapDaemonInstance({ platform: 'win32' }).hookSocketPath).toBeUndefined()
  })

  it('fences a concurrent legacy start and commits the admitted UUID once', () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-daemon-legacy-'))
    roots.push(root)
    process.env.PODIUM_INSTANCE = 'blue'
    process.env.PODIUM_STATE_DIR = root
    const path = join(root, 'instance.json')
    const bytes = '{"version":1,"instanceId":"blue"}\n'
    writeFileSync(path, bytes)
    let pid = 101
    const io = {
      pidAlive: () => true,
      bootId: () => 'boot-1',
      startTime: (candidate: number) => String(candidate),
      now: () => 1,
      selfPid: () => pid,
    }
    const options = { acquireGuards: true, guardDir: join(root, 'guards'), guardIo: io }
    const first = bootstrapDaemonInstance(options)
    try {
      expect(readFileSync(path, 'utf8')).toBe(bytes)
      pid = 202
      expect(() => bootstrapDaemonInstance(options)).toThrow(/already holds the state root/)
      expect(readFileSync(path, 'utf8')).toBe(bytes)
      first.commitIdentity()
      const marker = JSON.parse(readFileSync(path, 'utf8'))
      expect(marker).toEqual({ version: 2, instanceId: 'blue', instanceUuid: first.instanceUuid })
      const inode = statSync(path).ino
      first.commitIdentity()
      expect(statSync(path).ino).toBe(inode)
    } finally {
      first.releaseGuards()
    }
    const second = bootstrapDaemonInstance(options)
    try {
      expect(second.instanceUuid).toBe(first.instanceUuid)
      second.commitIdentity()
    } finally {
      second.releaseGuards()
    }
  })

  it('acquires one root/UUID owner and refuses a second daemon', () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-daemon-guards-'))
    roots.push(root)
    process.env.PODIUM_INSTANCE = 'blue'
    process.env.PODIUM_STATE_DIR = root
    let pid = 101
    const io = {
      pidAlive: () => true,
      bootId: () => 'boot-1',
      startTime: (candidate: number) => (candidate === 101 ? '100' : '200'),
      now: () => 1,
      selfPid: () => pid,
    }
    const guardDir = join(root, 'guards')
    const first = bootstrapDaemonInstance({ acquireGuards: true, guardDir, guardIo: io })
    pid = 202
    expect(() => bootstrapDaemonInstance({ acquireGuards: true, guardDir, guardIo: io })).toThrow(
      /already holds the state root|already live on instance uuid/,
    )

    first.releaseGuards()
    const second = bootstrapDaemonInstance({ acquireGuards: true, guardDir, guardIo: io })
    expect(second.instanceUuid).toBe(first.instanceUuid)
    second.releaseGuards()
  })

  it('takes over both guards from an unreaped zombie without releasing its locks first', () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-daemon-zombie-'))
    roots.push(root)
    process.env.PODIUM_INSTANCE = 'blue'
    process.env.PODIUM_STATE_DIR = root
    let pid = 101
    let zombie = false
    const io = {
      pidAlive: () => true,
      processState: (candidate: number) => (candidate === 101 && zombie ? 'Z' : 'S'),
      bootId: () => 'boot-1',
      startTime: (candidate: number) => String(candidate),
      now: () => 1,
      selfPid: () => pid,
    }
    const guardDir = join(root, 'guards')
    const first = bootstrapDaemonInstance({ acquireGuards: true, guardDir, guardIo: io })
    pid = 202
    zombie = true
    const second = bootstrapDaemonInstance({ acquireGuards: true, guardDir, guardIo: io })
    first.releaseGuards()
    expect(JSON.parse(readFileSync(join(root, 'daemon.lock'), 'utf8')).pid).toBe(202)
    expect(JSON.parse(readFileSync(join(guardDir, second.instanceUuid), 'utf8')).pid).toBe(202)
    second.releaseGuards()
  })

  it('moves an overlong Codex hook socket to the bounded instance runtime root', () => {
    const base = mkdtempSync(join(tmpdir(), 'podium-daemon-instance-'))
    roots.push(base)
    const root = join(base, 'x'.repeat(90))
    process.env.PODIUM_INSTANCE = 'blue'
    process.env.PODIUM_STATE_DIR = root
    delete process.env.ABDUCO_SOCKET_DIR

    expect(bootstrapDaemonInstance().hookSocketPath).toBe(
      join(instanceSocketRuntimeDir('blue', root), 'codex-hooks.sock'),
    )
  })

  it('refuses an explicit overlong hook path with the instance and Linux limit', () => {
    const root = mkdtempSync(join(tmpdir(), 'podium-daemon-instance-'))
    roots.push(root)
    process.env.PODIUM_INSTANCE = 'blue'
    process.env.PODIUM_STATE_DIR = root
    expect(() => bootstrapDaemonInstance({ socketPath: `/tmp/${'x'.repeat(104)}` })).toThrow(
      /instance 'blue'.*108 bytes.*107 pathname bytes/,
    )
  })
})
