import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openInstallVaultSync, sealInstallValue, writeWrappedInstallDataKey } from './install-vault'
import { openDatabase } from './sqlite'
import {
  fileKeyProvider,
  isVaultKeyFileContents,
  isWorkspaceWrappedDataKey,
  rewrapDataKey,
} from './vault-key'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('upgrades a legacy workspace wrap even when the outside key has not changed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'vault-workspace-wrap-'))
  directories.push(directory)
  const provider = await fileKeyProvider(join(directory, 'vault.key'))
  const dataKey = Buffer.alloc(32, 9)
  const wrapped = await provider.wrap(dataKey)
  const legacy = { keyId: provider.keyId, wrapped }
  const next = await rewrapDataKey(legacy, provider, 'ws_source')
  expect(next).not.toBeNull()
  if (!next) throw new Error('expected a workspace-bound rewrap')
  expect(next.keyId).toBe(legacy.keyId)
  expect(isWorkspaceWrappedDataKey(next.wrapped)).toBe(true)
  expect(await provider.unwrap(next.wrapped, next.keyId, 'ws_source')).toEqual(dataKey)
  expect(await rewrapDataKey(next, provider, 'ws_source')).toBeNull()
  await expect(provider.unwrap(next.wrapped, next.keyId, 'ws_target')).rejects.toThrow()
  await expect(provider.unwrap(next.wrapped, next.keyId)).rejects.toThrow()
  await expect(provider.unwrap(next.wrapped.subarray(1), next.keyId, 'ws_source')).rejects.toThrow()
  const unknown = Buffer.from(next.wrapped)
  unknown[0] = 3
  await expect(provider.unwrap(unknown, next.keyId, 'ws_source')).rejects.toThrow()
})

it('opens an old wrapped data key by its id while new wraps use the current outside key', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'vault-rotation-'))
  directories.push(directory)
  const path = join(directory, 'vault.key')
  const a = randomBytes(32).toString('base64')
  const b = randomBytes(32).toString('base64')
  writeFileSync(path, a, { mode: 0o600 })
  const original = await fileKeyProvider(path, { createIfMissing: false })
  const dataKey = randomBytes(32)
  const wrapped = await original.wrap(dataKey)

  writeFileSync(path, JSON.stringify({ current: b, previous: [a] }))
  const rotating = await fileKeyProvider(path, { createIfMissing: false })
  expect(rotating.keyId).not.toBe(original.keyId)
  expect(await rotating.unwrap(wrapped, original.keyId)).toEqual(dataKey)

  const rewrapped = await rewrapDataKey({ keyId: original.keyId, wrapped }, rotating)
  expect(rewrapped?.keyId).toBe(rotating.keyId)
  if (!rewrapped) throw new Error('the old outside wrap was not replaced')
  writeFileSync(path, b)
  const currentOnly = await fileKeyProvider(path, { createIfMissing: false })
  expect(await currentOnly.unwrap(rewrapped.wrapped, rewrapped.keyId)).toEqual(dataKey)
  expect(await rewrapDataKey(rewrapped, currentOnly)).toBeNull()
  await expect(currentOnly.unwrap(wrapped, original.keyId)).rejects.toThrow()
  // An id is authoritative: do not try other keys when the named key fails.
  await expect(rotating.unwrap(wrapped, rotating.keyId)).rejects.toThrow()
  await expect(rotating.unwrap(wrapped, 'file:unknown')).rejects.toMatchObject({
    reason: 'unknown-key',
  })
})

it('validates every key and rejects ambiguous or malformed rings without revealing their contents', async () => {
  const current = randomBytes(32).toString('base64')
  const previous = randomBytes(32).toString('base64')
  expect(isVaultKeyFileContents(current)).toBe(true)
  expect(isVaultKeyFileContents(JSON.stringify({ current, previous: [previous] }))).toBe(true)
  const directory = mkdtempSync(join(tmpdir(), 'vault-rotation-'))
  directories.push(directory)
  const path = join(directory, 'vault.key')
  for (const contents of [
    '',
    `${current}garbage`,
    JSON.stringify({ current: previous, previous: [previous] }),
    JSON.stringify({ previous: [previous] }),
    JSON.stringify({ current, previous: 'bad' }),
    JSON.stringify({ current, previous: ['short'] }),
    JSON.stringify({ current, typo: previous }),
    `{"current":"${current}","previous":[`,
  ]) {
    expect(isVaultKeyFileContents(contents)).toBe(false)
    writeFileSync(path, contents, { mode: 0o600 })
    const failure = await fileKeyProvider(path).catch((error: unknown) => error)
    expect(failure).toMatchObject({ reason: 'malformed' })
    expect(String(failure)).not.toContain(current)
    expect(String(failure)).not.toContain(previous)
  }
})

it('wipes a temporarily opened data key when rewrapping fails', async () => {
  const plaintext = randomBytes(32)
  await expect(
    rewrapDataKey(
      { keyId: 'old', wrapped: Buffer.alloc(60) },
      {
        keyId: 'new',
        unwrap: async () => plaintext,
        wrap: async () => {
          throw new Error('synthetic wrap failure')
        },
      },
    ),
  ).rejects.toThrow('synthetic wrap failure')
  expect(plaintext.equals(Buffer.alloc(32))).toBe(true)
})

it('opens an install vault through the synchronous codec using the stored outside key id', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'vault-rotation-'))
  directories.push(directory)
  const path = join(directory, 'vault.key')
  const a = randomBytes(32).toString('base64')
  writeFileSync(path, a, { mode: 0o600 })
  const original = await fileKeyProvider(path)
  const dataKey = randomBytes(32)
  const db = openDatabase(':memory:')
  try {
    db.exec(
      'CREATE TABLE install_vault_key (id INTEGER PRIMARY KEY, key_id TEXT, wrapped_data_key TEXT, created_at TEXT)',
    )
    writeWrappedInstallDataKey(db, original.keyId, await original.wrap(dataKey))
    const sealed = sealInstallValue(dataKey, 'synthetic.key', 'FAKE-install-value')
    writeFileSync(
      path,
      JSON.stringify({ current: randomBytes(32).toString('base64'), previous: [a] }),
    )
    expect(openInstallVaultSync(db, path).open('synthetic.key', sealed)).toBe('FAKE-install-value')
  } finally {
    dataKey.fill(0)
    db.close()
  }
})
