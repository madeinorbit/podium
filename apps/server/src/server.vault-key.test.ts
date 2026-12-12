/**
 * Self-hosted starts whatever state its vault key is in (POD-6889); hosted
 * requires its provisioned shared key before any role starts (POD-8407).
 */

import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { firstAdminMemberId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BACKGROUND_WORKER_MODE_ENV,
  backgroundWorkerCommand,
  startBackgroundWorker,
} from './background-worker'
import { sealCredentialSecret, VaultLockedError, withSecret } from './modules/credentials/vault'
import { startServer } from './server'
import { startServerProcess } from './server-process'
import { SYNC_CHILD_MODE_ENV, syncChildCommand } from './sync-child'
import { installSetupEnrollmentParent } from './test-support/setup-enrollment-parent'

const priorStateDir = process.env.PODIUM_STATE_DIR!
const priorKeyFile = process.env.PODIUM_VAULT_KEY_FILE

interface Readiness {
  dataPlane: string
}

describe('booting with a vault key that cannot be used', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    process.env.PODIUM_STATE_DIR = priorStateDir
    if (priorKeyFile === undefined) delete process.env.PODIUM_VAULT_KEY_FILE
    else process.env.PODIUM_VAULT_KEY_FILE = priorKeyFile
  })

  function prepare(): { stateDir: string; keyPath: string } {
    const stateDir = mkdtempSync(join(tmpdir(), 'podium-vault-boot-'))
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({ configVersion: 2, mode: 'all-in-one' }),
    )
    const keyDir = mkdtempSync(join(tmpdir(), 'podium-vault-key-'))
    const keyPath = join(keyDir, 'podium', 'vault.key')
    process.env.PODIUM_STATE_DIR = stateDir
    process.env.PODIUM_VAULT_KEY_FILE = keyPath
    const parent = installSetupEnrollmentParent(stateDir)
    cleanups.push(() => {
      parent.dispose()
      rmSync(stateDir, { recursive: true, force: true })
      rmSync(keyDir, { recursive: true, force: true })
    })
    return { stateDir, keyPath }
  }

  async function boot() {
    const handle = await startServer({
      apiAndMachineInOneProcessForTests: true,
      skipSyncWorkerForTests: true,
      port: 0,
    })
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      await handle.close()
    }
    cleanups.push(close)
    const readiness = (await (
      await fetch(`http://127.0.0.1:${handle.port}/readiness`)
    ).json()) as Readiness
    return { store: handle.registry.sessionStore, readiness, close }
  }

  it.each([
    'api',
    'machine',
    'worker',
    'sync',
  ] as const)('refuses a hosted %s process without its shared key before opening the database', async (role) => {
    const { stateDir, keyPath } = prepare()
    const starting = startServerProcess({ mode: 'hosted', roles: [role], port: 0 }).then(
      (handle) => {
        cleanups.push(() => handle.close())
        return handle
      },
    )
    await expect(starting).rejects.toMatchObject({
      name: 'VaultKeyError',
      reason: 'missing',
      path: keyPath,
      message: expect.stringContaining('PODIUM_VAULT_KEY_FILE'),
    })
    expect(existsSync(join(keyPath, '..'))).toBe(false)
    expect(existsSync(join(stateDir, 'podium.db'))).toBe(false)
  })

  it('refuses a hosted background worker without its shared key', async () => {
    const { stateDir, keyPath } = prepare()
    const starting = startBackgroundWorker({
      mode: 'hosted',
      location: join(stateDir, 'podium.db'),
      hostMachine: null,
      secondWriter: false,
      effectKinds: [],
    }).then((handle) => {
      cleanups.push(() => handle.close())
      return handle
    })
    await expect(starting).rejects.toMatchObject({
      reason: 'missing',
      message: expect.stringContaining('PODIUM_VAULT_KEY_FILE'),
    })
    expect(existsSync(keyPath)).toBe(false)
    expect(existsSync(join(stateDir, 'podium.db'))).toBe(false)
  })

  it('carries hosted mode to supervised worker and Sync commands', () => {
    const worker = backgroundWorkerCommand({
      location: ':memory:',
      hostMachine: null,
      mode: 'hosted',
    })
    expect(worker.env?.[BACKGROUND_WORKER_MODE_ENV]).toBe('hosted')
    expect(syncChildCommand({ mode: 'hosted' }).env?.[SYNC_CHILD_MODE_ENV]).toBe('hosted')
  })

  it('starts hosted with a provisioned shared key and preserves its bytes', async () => {
    const { keyPath } = prepare()
    mkdirSync(join(keyPath, '..'), { recursive: true })
    writeFileSync(keyPath, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 })
    const original = readFileSync(keyPath)

    const handle = await startServer({ mode: 'hosted', roles: ['api'], port: 0 })
    cleanups.push(() => handle.close())
    expect((await fetch(`http://127.0.0.1:${handle.port}/readiness`)).status).toBe(200)
    expect(readFileSync(keyPath)).toEqual(original)
  })

  it('starts self-hosted on first run and creates a usable key', async () => {
    const { keyPath } = prepare()
    expect(existsSync(keyPath)).toBe(false)
    const { store, readiness } = await boot()
    expect(readiness.dataPlane).toBe('available')
    const credential = await store.credentials.insert({
      ownerUserId: await firstAdminMemberId(store),
      label: 'First run',
      type: 'anthropic.api-key',
    })
    await sealCredentialSecret(store, credential, 'FAKE-sk-first-run', 0)
    expect(existsSync(keyPath)).toBe(true)
    expect(await withSecret(store, credential.id, async (secret) => secret)).toBe(
      'FAKE-sk-first-run',
    )
  })

  it('starts with a key file others can read, and names the file', async () => {
    const { keyPath } = prepare()
    mkdirSync(join(keyPath, '..'), { recursive: true })
    writeFileSync(keyPath, `${randomBytes(32).toString('base64')}\n`)
    chmodSync(keyPath, 0o644)

    const { store, readiness } = await boot()
    expect(readiness.dataPlane).toBe('available')
    const status = await store.vault.status()
    expect(status).toMatchObject({ keyPath, state: 'empty' })
    expect(status.problem).toContain(keyPath)
    expect(status.problem).toContain('chmod 600')
  })

  it('starts locked when the key file is gone, and creates no new key', async () => {
    const { keyPath } = prepare()
    const first = await boot()
    const admin = await firstAdminMemberId(first.store)
    const stored = await first.store.credentials.insert({
      ownerUserId: admin,
      label: 'Stored',
      type: 'anthropic.api-key',
    })
    expect(await sealCredentialSecret(first.store, stored, 'FAKE-sk-boot-0001', 0)).toBe(1)
    await first.close()
    rmSync(keyPath)

    const { store, readiness } = await boot()
    expect(readiness.dataPlane).toBe('available')
    expect(store.vault.state()).toBe('locked')
    expect((await store.vault.status()).problem).toContain(keyPath)
    expect((await store.credentials.latestSecret(stored.id))?.openable).toBe(false)
    await expect(withSecret(store, stored.id, async (s) => s)).rejects.toThrow(/needs attention/)

    const another = await store.credentials.insert({
      ownerUserId: admin,
      label: 'New',
      type: 'openai.api-key',
    })
    const refusal = await sealCredentialSecret(store, another, 'FAKE-sk-boot-0002', 0).catch(
      (error: unknown) => error,
    )
    expect(refusal).toBeInstanceOf(VaultLockedError)
    expect((refusal as Error).message).toContain(keyPath)
    expect(existsSync(keyPath)).toBe(false)
  })
})
