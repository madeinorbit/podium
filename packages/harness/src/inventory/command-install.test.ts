/**
 * Which install a machine command made (POD-8074): the command id an install writes into its
 * staging marker and its receipt, read back as a daemon restart's check reads it. Each step is
 * held open while the folder is read, so the disk is what a crash at that step leaves.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findCommandInstall, removeCommandStaging, STAGING_COMMAND_FILE } from './command-install.js'
import { InstallLedger } from './install-ledger.js'
import { type InstallReleaseOptions, type InstallStep, installRelease } from './managed-install.js'
import { FakeVendorHost, fakeTarget } from './managed-install.test-support.js'

const KIND = 'claude-code' as const
const COMMAND = 'effect:eff_install_1'

let root: string
let harnessesDir: string
let vendor: FakeVendorHost
let ledger: InstallLedger

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'podium-command-install-'))
  harnessesDir = join(root, 'harnesses')
  vendor = await new FakeVendorHost([{ version: '1.0.0' }]).start()
  ledger = InstallLedger.open({ harnessesDir })
})

afterEach(async () => {
  ledger.close()
  await vendor.stop()
  rmSync(root, { recursive: true, force: true })
})

function install(overrides: Partial<InstallReleaseOptions> = {}) {
  return installRelease(KIND, {
    ledger,
    commandEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(root, 'machine-home') },
    vendorOrigins: vendor.origins,
    target: fakeTarget(),
    probeTimeoutMs: 10_000,
    ...overrides,
  })
}

const kindEntries = () => readdirSync(join(harnessesDir, KIND)).sort()

describe('findCommandInstall', () => {
  it('finds the release a command published, by its receipt, and nothing for another command', async () => {
    const result = await install({ commandId: COMMAND })
    expect(result.outcome).toBe('installed')
    expect(findCommandInstall(KIND, COMMAND, { ledger })).toEqual({
      published: { number: 1, version: '1.0.0' },
      staging: [],
    })
    expect(findCommandInstall(KIND, 'effect:eff_other', { ledger })).toEqual({ staging: [] })
    // The published folder keeps no marker: the receipt names the command.
    expect(existsSync(join(harnessesDir, KIND, '1-1.0.0', STAGING_COMMAND_FILE))).toBe(false)
  })

  it('finds nothing in a harness folder that does not exist', () => {
    expect(findCommandInstall('codex', COMMAND, { harnessesDir })).toEqual({ staging: [] })
  })

  it('keeps the previous release the command published after going back once', async () => {
    await install({ commandId: COMMAND })
    vendor.publish({ version: '1.1.0' })
    await install({ commandId: 'effect:eff_install_2' })
    expect(findCommandInstall(KIND, COMMAND, { ledger })).toEqual({
      published: { number: 1, version: '1.0.0' },
      staging: [],
    })
  })

  // A step held open is the disk a crash at that step leaves.
  it.each([
    ['install', 'staging'],
    ['verify', 'staging'],
    ['receipt', 'staging'],
    ['rename', 'staging'],
    ['publish', 'neither'],
  ] as const satisfies readonly (readonly [InstallStep, string])[])(
    'a restart before %s finds %s',
    async (step, found) => {
      let release: () => void = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let reached: () => void = () => {}
      const atStep = new Promise<void>((resolve) => {
        reached = resolve
      })
      const abort = new AbortController()
      const pending = install({
        commandId: COMMAND,
        signal: abort.signal,
        beforeStep: async (at) => {
          if (at !== step) return
          reached()
          await held
          throw new Error('stopped by the test')
        },
      })
      await atStep
      const trace = findCommandInstall(KIND, COMMAND, { harnessesDir })
      expect(trace.published).toBeUndefined()
      if (found === 'staging') {
        expect(trace.staging).toHaveLength(1)
        expect(trace.staging[0]).toMatch(/\.staging-/)
      } else {
        expect(trace.staging).toEqual([])
      }
      // Another command's restart check does not take this staging folder.
      expect(findCommandInstall(KIND, 'effect:eff_other', { harnessesDir }).staging).toEqual([])
      removeCommandStaging(trace)
      expect(kindEntries().filter((name) => name.startsWith('.staging-'))).toEqual([])
      release()
      expect((await pending).outcome).toBe('failed')
    },
  )
})
