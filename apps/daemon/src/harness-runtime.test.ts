import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  type HarnessContext,
  harnessChildEnv,
  harnessContext,
  type LoginProbeExec,
  type ProbeExec,
  type ResolvedHarnessInventory,
} from '@podium/harness'
import { testLaunchPosture } from '@podium/harness/driver/testing'
import { managedInstallsReader } from '@podium/harness/inventory'
import { describe, expect, it } from 'vitest'
import { DaemonHarnessRuntime } from './harness-runtime'
import { testHarnessSnapshot } from './test-support/harness-snapshot'

/** A launch's posture without its context (POD-6858). */
function postureOf(context: HarnessContext) {
  const { context: _context, ...posture } = testLaunchPosture(context)
  return posture
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('DaemonHarnessRuntime', () => {
  it('runs at most two sandbox version probes together across inventory waves', async () => {
    const home = mkdtempSync(join(tmpdir(), 'probes-'))
    try {
      const programs = ['claude', 'codex', 'grok', 'pi']
      for (const name of programs) writeFileSync(join(home, name), '', { mode: 0o755 })
      let active = 0
      let peak = 0
      const seen = new Set<string>()
      const runtime = new DaemonHarnessRuntime({
        machineHome: home,
        env: { HOME: home, PATH: home, PODIUM_CLOUD_MACHINE: '1' },
        exec: async ([cmd]) => {
          peak = Math.max(peak, ++active)
          await new Promise<void>((resolve) => setImmediate(resolve))
          active--
          if (cmd) seen.add(cmd)
          return '1.0.0'
        },
      })
      await Promise.all([runtime.current(), runtime.refresh()])
      for (const name of programs) expect(seen.has(join(home, name))).toBe(true)
      expect(peak).toBe(2)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('joins an in-flight inventory wave instead of suppressing its result', async () => {
    const build = deferred<ResolvedHarnessInventory>()
    let builds = 0
    const runtime = new DaemonHarnessRuntime({
      buildSnapshot: async () => {
        builds += 1
        return build.promise
      },
    })

    const initial = runtime.current()
    const periodic = runtime.reprobe()
    const serverRequested = runtime.reprobe()
    expect(periodic).toBe(initial)
    expect(serverRequested).toBe(initial)
    expect(builds).toBe(1)

    const snapshot = testHarnessSnapshot({ 'claude-code': '/home/user/.local/bin/claude' }, 0)
    build.resolve(snapshot)
    await expect(initial).resolves.toBe(snapshot)
    expect(runtime.isCurrent(snapshot)).toBe(true)
  })

  it('discards a generation that finishes after its replacement', async () => {
    const builds = [deferred<ResolvedHarnessInventory>(), deferred<ResolvedHarnessInventory>()]
    const runtime = new DaemonHarnessRuntime({
      buildSnapshot: (generation) => builds[generation]!.promise,
    })
    const oldPending = runtime.current()
    const nextPending = runtime.refresh()
    const next = testHarnessSnapshot({}, 1)
    builds[1]!.resolve(next)
    await expect(nextPending).resolves.toBe(next)
    const old = testHarnessSnapshot({}, 0)
    builds[0]!.resolve(old)
    await expect(oldPending).resolves.toBe(old)
    expect(runtime.isCurrent(old)).toBe(false)
    expect(runtime.isCurrent(next)).toBe(true)
    await expect(runtime.current()).resolves.toBe(next)
  })

  it('launches the exact executable and PATH captured by its context', async () => {
    const snapshot = testHarnessSnapshot({ codex: '/home/user/.brew/bin/codex' }, 4)
    const runtime = new DaemonHarnessRuntime({ buildSnapshot: async () => snapshot })
    const context = harnessContext(await runtime.current(), 'codex', '/home/user')
    const launch = await runtime.launch(context, { cwd: '/repo', posture: postureOf(context) })
    expect(launch.cmd).toBe('/home/user/.brew/bin/codex')
    // The launch spec carries only the adapter's own env (POD-6535: the binder
    // no longer folds the command env in); the child's PATH is the recipe's,
    // built from the same context, as control/session.ts composes it.
    expect(launch.env?.PATH).toBeUndefined()
    const child = harnessChildEnv(context, { wiringEnv: launch.env })
    expect(child.env.PATH?.endsWith(String(snapshot.commandEnvironment.env.PATH))).toBe(true)
  })

  it('launches the session context it is handed even after the inventory refreshes', async () => {
    const selected = testHarnessSnapshot({ codex: '/opt/homebrew/bin/codex' }, 0)
    const refreshed = testHarnessSnapshot({ codex: '/other/codex' }, 1)
    const replacement: ResolvedHarnessInventory = {
      ...refreshed,
      commandEnvironment: {
        ...refreshed.commandEnvironment,
        env: Object.freeze({ ...refreshed.commandEnvironment.env, PATH: '/other:/usr/bin:/bin' }),
      },
    }
    const runtime = new DaemonHarnessRuntime({
      buildSnapshot: async (generation) => (generation === 0 ? selected : replacement),
    })
    const context = harnessContext(await runtime.current(), 'codex', '/home/user')
    await runtime.refresh()
    const launch = await runtime.launch(context, { cwd: '/repo', posture: postureOf(context) })
    expect(launch.cmd).toBe('/opt/homebrew/bin/codex')
    // The env comes from the context too, not the refreshed inventory: the
    // recipe's base layer is the context's env (POD-6535), and the launch spec
    // adds only the adapter's own env on top.
    const child = harnessChildEnv(context, { wiringEnv: launch.env })
    expect(child.env).toMatchObject({ HOME: context.home })
    expect(child.env.PATH?.endsWith(String(selected.commandEnvironment.env.PATH))).toBe(true)
    expect(child.env.PATH).not.toContain('/other')
  })

  it('reprobe reuses the command environment and injectable login runner', async () => {
    const machineHome = mkdtempSync(join(tmpdir(), 'harness-runtime-login-'))
    try {
      const claudePath = join(machineHome, 'claude')
      writeFileSync(claudePath, '')
      chmodSync(claudePath, 0o755)
      const probeEnvironments: Array<Readonly<Record<string, string>>> = []
      const versionExec: ProbeExec = async () => '2.1.50'
      const loginExec: LoginProbeExec = async (_argv, _timeoutMs, env) => {
        probeEnvironments.push(env)
        return {
          stdout: JSON.stringify({ loggedIn: false }),
          stderr: '',
          exitCode: 1,
          timedOut: false,
        }
      }
      const runtime = new DaemonHarnessRuntime({
        machineHome,
        credentialHome: machineHome,
        env: {
          HOME: machineHome,
          PATH: machineHome,
          CLAUDE_CONFIG_DIR: '',
          CLAUDE_SECURESTORAGE_CONFIG_DIR: '/secure/storage',
        },
        exec: versionExec,
        loginExec,
      })

      const first = await runtime.current()
      const second = await runtime.reprobe()
      expect(probeEnvironments).toHaveLength(2)
      // THE REUSE IS THE `toBe` ON THE SNAPSHOT: `reprobe()` threads the previous
      // snapshot's commandEnvironment through instead of resolving the machine's
      // command environment again, and identity is the only thing that says so.
      expect(second.commandEnvironment).toBe(first.commandEnvironment)
      // The probe's env is DERIVED from it, not the same object — `fix(harness):
      // answer login reads for the instance's own home` routes every login read
      // through `harnessLoginReadEnv`, which composes a fresh record (instance
      // HOME forced on, this harness's foreign credentials and inherited parent
      // controls taken out) so the readout names the same account the child will
      // run as. Both probes must still see one env built from the one snapshot.
      expect(probeEnvironments[0]).not.toBe(first.commandEnvironment.env)
      expect(probeEnvironments[0]).toEqual(probeEnvironments[1])
      expect(probeEnvironments[1]).toHaveProperty('CLAUDE_CONFIG_DIR', '')
      expect(probeEnvironments[1]).toHaveProperty(
        'CLAUDE_SECURESTORAGE_CONFIG_DIR',
        '/secure/storage',
      )
    } finally {
      rmSync(machineHome, { recursive: true, force: true })
    }
  })
  it('shows a release another process published in the next wave, without a restart (managed installs §7)', async () => {
    const machineHome = mkdtempSync(join(tmpdir(), 'harness-runtime-managed-'))
    const harnessesDir = join(machineHome, 'state', 'harnesses')
    try {
      const managedPath = join(harnessesDir, 'codex', '1-0.167.2', 'codex')
      const versionExec: ProbeExec = async (argv) => {
        if (argv[0] === managedPath) return 'codex-cli 0.167.2'
        throw new Error(`ENOENT: ${argv[0]}`)
      }
      const runtime = new DaemonHarnessRuntime({
        machineHome,
        credentialHome: machineHome,
        env: { HOME: machineHome, PATH: machineHome },
        exec: versionExec,
        managedInstalls: managedInstallsReader(harnessesDir),
      })
      expect((await runtime.current()).managed?.has('codex')).toBe(false)

      // The CLI's part, in a process of its own: fill a release folder and
      // publish it in the ledger.
      const script = join(machineHome, 'publish.mjs')
      const inventory = resolve(import.meta.dirname, '../../../packages/harness/src/inventory.ts')
      writeFileSync(
        script,
        `import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { InstallLedger, releaseFolderName, writeInstallReceipt } from ${JSON.stringify(inventory)}
const ledger = InstallLedger.open({ harnessesDir: process.argv[2] })
ledger.requestInstall('codex', 'machine-setup')
const result = ledger.acquireInstallLock({ label: 'podium machine setup', autoRenew: false })
const number = ledger.allocateReleaseNumber('codex', result.lock)
const dir = join(process.argv[2], 'codex', releaseFolderName(number, '0.167.2'))
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'codex'), '', { mode: 0o755 })
writeInstallReceipt(dir, {
  format: 1,
  harness: 'codex',
  version: '0.167.2',
  executable: 'codex',
  integrity: { kind: 'none', reason: 'test release' },
  source: 'https://downloads.example.com/codex/0.167.2',
  installedAt: new Date().toISOString(),
})
ledger.publishRelease('codex', number, result.lock)
result.lock.release()
ledger.close()
`,
      )
      const child = spawnSync(
        process.execPath,
        ['--conditions=@podium/source', script, harnessesDir],
        { encoding: 'utf8' },
      )
      expect(child.status, child.stderr).toBe(0)

      const next = await runtime.reprobe()
      expect(next.managed?.get('codex')).toMatchObject({ path: managedPath, release: 1 })
      expect(next.executables.has('codex')).toBe(false)
    } finally {
      rmSync(machineHome, { recursive: true, force: true })
    }
  })
})
