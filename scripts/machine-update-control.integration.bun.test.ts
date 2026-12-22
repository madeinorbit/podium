import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { UpdateGrantMessage } from '@podium/protocol'
import { MachineUpdateExecutor } from '../packages/runtime/src/machine-update'
import {
  MachineUpdateControlError,
  requestMachineUpdate,
  startMachineUpdateControl,
} from '../packages/runtime/src/machine-update-control'

const roots: string[] = []
const grant: UpdateGrantMessage = {
  type: 'updateGrant',
  grantId: 'after-temp-cleanup',
  issuedAt: 1,
  target: { version: '2.0.0', critical: false, artifacts: {} },
}

function setup(deep = false) {
  const root = mkdtempSync(join(tmpdir(), 'mu-control-'))
  roots.push(root)
  const runtimeDir = join(root, ...(deep ? ['state'.repeat(30)] : []), 'runtime')
  const executor = new MachineUpdateExecutor({
    runtimeDir,
    adapter: {
      runningVersion: () => '1.0.0',
      prepare: async () => ({ digest: 'exact' }),
      activate: async () => {},
      discard: async () => {},
      restart: async () => {},
    },
    report: () => {},
  })
  return { runtimeDir, executor }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('persistent supervisor update control', () => {
  it('accepts an update after the old temporary socket directory is cleared', async () => {
    const { runtimeDir, executor } = setup()
    const control = await startMachineUpdateControl(runtimeDir, executor)
    const descriptor = join(runtimeDir, 'machine-update-control.json')
    try {
      const { socketPath } = JSON.parse(readFileSync(descriptor, 'utf8'))
      expect(dirname(socketPath)).toBe(join(runtimeDir, 'updates'))
      expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700)
      expect(statSync(socketPath).mode & 0o777).toBe(0o600)
      const key = createHash('sha256').update(runtimeDir).digest('hex').slice(0, 20)
      rmSync(join(tmpdir(), `podium-update-${process.getuid?.() ?? 'user'}-${key}`), {
        recursive: true,
        force: true,
      })
      expect(await requestMachineUpdate(runtimeDir, '/prepare', grant)).toEqual({ accepted: true })
      await executor.confirmBoot(true)
      expect(executor.snapshot()?.phase).toBe('prepared')
      expect((await requestMachineUpdate(runtimeDir, '/status')) as object).toMatchObject({
        grant: { grantId: grant.grantId },
        phase: 'prepared',
      })
    } finally {
      await control.close()
    }
    expect(existsSync(descriptor)).toBe(false)
    expect(existsSync(runtimeDir)).toBe(true)
  })

  it('replaces a stale update socket file a killed parent left behind', async () => {
    const { runtimeDir, executor } = setup()
    const socketPath = join(runtimeDir, 'updates', `${process.pid}.sock`)
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
    writeFileSync(socketPath, '')
    const control = await startMachineUpdateControl(runtimeDir, executor)
    try {
      expect(
        JSON.parse(readFileSync(join(runtimeDir, 'machine-update-control.json'), 'utf8'))
          .socketPath,
      ).toBe(socketPath)
      expect(await requestMachineUpdate(runtimeDir, '/status')).toBeNull()
    } finally {
      await control.close()
    }
  })

  it('refuses to steal a live update socket listener', async () => {
    const { runtimeDir, executor } = setup()
    const first = await startMachineUpdateControl(runtimeDir, executor)
    try {
      await expect(startMachineUpdateControl(runtimeDir, executor)).rejects.toMatchObject({
        code: 'EADDRINUSE',
      })
      expect(await requestMachineUpdate(runtimeDir, '/status')).toBeNull()
    } finally {
      await first.close()
    }
  })

  it.each([
    1, 3,
  ])('listens although a leaving parent removes the directory %i times', async (times) => {
    const { runtimeDir, executor } = setup()
    const directory = join(runtimeDir, 'updates')
    // The parent this one takes over from closes its own control at the same moment, and removes
    // the directory when it finds it empty (POD-9194).
    let left: number = times
    const leave = () => {
      if (left === 0 || !existsSync(directory)) return
      try {
        rmdirSync(directory)
        left -= 1
      } catch {}
    }
    const starting = startMachineUpdateControl(runtimeDir, executor)
    leave()
    const leaving = setInterval(leave, 0)
    try {
      const control = await starting
      try {
        expect(left).toBeLessThan(times)
        expect(await requestMachineUpdate(runtimeDir, '/status')).toBeNull()
      } finally {
        await control.close()
      }
    } finally {
      clearInterval(leaving)
    }
  })

  it('gives up its socket when it cannot publish it, so the next try can listen', async () => {
    const { runtimeDir, executor } = setup()
    const descriptor = join(runtimeDir, 'machine-update-control.json')
    mkdirSync(descriptor, { recursive: true })
    await expect(startMachineUpdateControl(runtimeDir, executor)).rejects.toThrow()
    rmdirSync(descriptor)
    const control = await startMachineUpdateControl(runtimeDir, executor)
    try {
      expect(await requestMachineUpdate(runtimeDir, '/status')).toBeNull()
    } finally {
      await control.close()
    }
  })

  it('keeps deep state roots reachable through a short persistent socket path', async () => {
    const { runtimeDir, executor } = setup(true)
    const control = await startMachineUpdateControl(runtimeDir, executor)
    const { socketPath } = JSON.parse(
      readFileSync(join(runtimeDir, 'machine-update-control.json'), 'utf8'),
    )
    try {
      expect(socketPath.startsWith(join(homedir(), '.cache', 'podium-update-'))).toBe(true)
      expect(Buffer.byteLength(socketPath)).toBeLessThan(process.platform === 'darwin' ? 104 : 108)
      expect(await requestMachineUpdate(runtimeDir, '/status')).toBeNull()
    } finally {
      await control.close()
    }
    expect(existsSync(dirname(socketPath))).toBe(false)
  })

  it('preserves a missing socket as a control transport failure', async () => {
    const { runtimeDir, executor } = setup()
    const control = await startMachineUpdateControl(runtimeDir, executor)
    try {
      const { socketPath } = JSON.parse(
        readFileSync(join(runtimeDir, 'machine-update-control.json'), 'utf8'),
      )
      rmSync(dirname(socketPath), { recursive: true })
      const error = await requestMachineUpdate(runtimeDir, '/prepare', grant).catch(
        (error) => error,
      )
      expect(error).toBeInstanceOf(MachineUpdateControlError)
      expect(error).toMatchObject({
        reasonCode: 'supervisor-control-unavailable',
        message: expect.stringContaining(socketPath),
        cause: { code: 'ENOENT' },
      })
      expect(executor.snapshot()).toBeUndefined()
    } finally {
      await control.close()
    }
  })
})

it('preserves a missing endpoint descriptor as a distinct control failure', async () => {
  const { runtimeDir } = setup()
  const error = await requestMachineUpdate(runtimeDir, '/status').catch((error) => error)
  expect(error).toBeInstanceOf(MachineUpdateControlError)
  expect(error).toMatchObject({
    reasonCode: 'supervisor-control-endpoint-missing',
    cause: { code: 'ENOENT' },
  })
})
