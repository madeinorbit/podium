import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asUserId, asWorkspaceId } from '@podium/model'
import { sealWithDataKey } from '@podium/runtime/vault-envelope'
import {
  fileKeyProvider,
  isWorkspaceWrappedDataKey,
  type KeyProvider,
} from '@podium/runtime/vault-key'
import { eq, sql } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { withSecret } from '../modules/credentials/vault'
import { VAULT_REWRAP } from '../modules/credentials/vault-rewrap'
import { defineVaultRewrapJob } from '../modules/credentials/vault-rewrap-job'
import { createJobKinds } from '../modules/jobs/kinds'
import type { SessionStore } from '../store'
import { credentialStorageRows } from '../test-support/credential-storage-rows'
import { crashBetweenEffectAndFinish, runJobNow } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { rewrapWorkspaceVaultKey, vaultKeyRotationPage } from './credentials'
import { fleetDb, inWorkspace, prepared, workspaceQueries } from './executor/sync-drizzle'
import { INSTALL_JOB_SCOPE } from './jobs'

const opened: SessionStore[] = []
const directories: string[] = []
const restoreLegacyWrap = prepared((db, t) =>
  db
    .update(t.vaultKey)
    .set({ wrappedDataKey: sql.placeholder('wrapped') })
    .where(inWorkspace(t.vaultKey, eq(t.vaultKey.id, 1)))
    .prepare(),
)
function present<T>(value: T | null | undefined): T {
  expect(value).not.toBeNull()
  if (value === undefined || value === null) throw new Error('expected a stored vault row')
  return value
}
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'vault-key-rotation-'))
  directories.push(directory)
  const path = join(directory, 'podium.db')
  const keyPath = join(directory, 'vault.key')
  const a = randomBytes(32).toString('base64')
  const b = randomBytes(32).toString('base64')
  writeFileSync(keyPath, a, { mode: 0o600 })
  const store = await openTestStore(path, undefined, { vaultKeyFile: keyPath })
  opened.push(store)
  await store.secrets.set(
    'integrations.linearApiKey',
    'FAKE-workspace-rotation',
    '2026-01-01T00:00:00.000Z',
  )
  await store.secrets.identitySigningSecret()
  const rotate = async () => {
    writeFileSync(keyPath, JSON.stringify({ current: b, previous: [a] }))
    return await fileKeyProvider(keyPath, { createIfMissing: false })
  }
  return { store, path, keyPath, a, b, rotate }
}

it('the worker binds legacy workspace keys without rotating the outside key or changing old sealed rows', async () => {
  const { store, path, keyPath } = await fixture()
  const provider = await fileKeyProvider(keyPath)
  const dataKey = present(store.vault.exportDataKey())
  const credential = await store.credentials.insert({
    ownerUserId: asUserId('user:legacy-wrap'),
    label: 'Legacy credential',
    type: 'anthropic.api-key',
  })
  try {
    // Both fields reproduce their pre-upgrade representations, independently of v2 sealing.
    const sealed = sealWithDataKey(
      dataKey,
      { credentialId: credential.id, type: credential.type, version: 1 },
      Buffer.from('FAKE-legacy-workspace-secret'),
    )
    expect(await store.credentials.putSecret(credential.id, sealed, 0)).toBe(1)
    await restoreLegacyWrap(workspaceQueries(store.database.queries, store.workspaceId).db).run({
      wrapped: (await provider.wrap(dataKey)).toString('base64'),
    })
  } finally {
    dataKey.fill(0)
  }
  const original = present(await store.credentials.readVaultKey())
  expect(isWorkspaceWrappedDataKey(original.wrapped)).toBe(false)
  const before = await credentialStorageRows(store, 'credentialSecrets')
  const kinds = createJobKinds()
  defineVaultRewrapJob(kinds)
  await runJobNow(store.database, kinds, { kind: VAULT_REWRAP.kind })
  const upgraded = present(await store.credentials.readVaultKey())
  expect(upgraded.keyId).toBe(original.keyId)
  expect(isWorkspaceWrappedDataKey(upgraded.wrapped)).toBe(true)
  await expect(provider.unwrap(upgraded.wrapped, upgraded.keyId, 'ws_other')).rejects.toThrow()
  expect(await credentialStorageRows(store, 'credentialSecrets')).toEqual(before)
  await runJobNow(store.database, kinds, { kind: VAULT_REWRAP.kind })
  expect(await store.credentials.readVaultKey()).toEqual(upgraded)

  await store.close()
  opened.splice(opened.indexOf(store), 1)
  const reopened = await openTestStore(path, undefined, { vaultKeyFile: keyPath })
  opened.push(reopened)
  expect(await withSecret(reopened, credential.id, async (value) => value.toString('utf8'))).toBe(
    'FAKE-legacy-workspace-secret',
  )
  expect(await reopened.secrets.get('integrations.linearApiKey')).toBe('FAKE-workspace-rotation')
})

it('the worker rewraps the install and every workspace in bounded resumable pages, including a suspended workspace', async () => {
  const { store, path, keyPath, b, rotate } = await fixture()
  const otherId = asWorkspaceId('ws_rotation_suspended')
  await store.database.provisionWorkspace(otherId)
  const other = await store.database.workspace(otherId)
  await other.secrets.set(
    'integrations.linearApiKey',
    'FAKE-other-workspace',
    '2026-01-01T00:00:00.000Z',
  )
  // The actual credential rows and their sealed bytes must survive unchanged too.
  const credential = await store.credentials.insert({
    ownerUserId: asUserId('user:rotation'),
    label: 'Rotation',
    type: 'anthropic.api-key',
  })
  const sealed = await store.vault.seal(
    { credentialId: credential.id, type: credential.type, version: 1 },
    Buffer.from('FAKE-credential-rotation'),
  )
  await store.credentials.putSecret(credential.id, sealed, 0)
  const before = await credentialStorageRows(store, 'credentialSecrets')
  const installSecret = await store.secrets.identitySigningSecret({ create: false })
  const original = present(await store.credentials.readVaultKey())
  const originalInstall = present(await store.database.installSecrets.keyStore.readVaultKey())
  await store.database.workspaceLifecycle.suspend(otherId, {
    kind: 'billing',
    level: 'suspended',
    reason: 'synthetic rotation test',
    by: 'test',
  })
  const provider = await rotate()
  const kinds = createJobKinds()
  defineVaultRewrapJob(kinds, 1)
  expect(await store.database.jobs.get(INSTALL_JOB_SCOPE, VAULT_REWRAP.kind, '')).toBeDefined()
  const visited: string[] = []
  for (let i = 0; i < 4; i++) {
    const result = await runJobNow(store.database, kinds, { kind: VAULT_REWRAP.kind })
    expect(result?.outcome).toBe('again')
    const job = present(await store.database.jobs.get(INSTALL_JOB_SCOPE, VAULT_REWRAP.kind, ''))
    if (job.payloadJson === null) break
    visited.push(JSON.parse(job.payloadJson).after)
  }
  expect(visited).toHaveLength(2)
  expect(new Set(visited).size).toBe(2)
  const workspaceRow = present(await store.credentials.readVaultKey())
  const otherRow = present(await other.credentials.readVaultKey())
  const installRow = present(await store.database.installSecrets.keyStore.readVaultKey())
  expect(workspaceRow?.keyId).toBe(provider.keyId)
  expect(otherRow?.keyId).toBe(provider.keyId)
  expect(installRow?.keyId).toBe(provider.keyId)
  expect(workspaceRow.wrapped.equals(original.wrapped)).toBe(false)
  expect(installRow.wrapped.equals(originalInstall.wrapped)).toBe(false)
  expect(await credentialStorageRows(store, 'credentialSecrets')).toEqual(before)
  const snapshot = { workspaceRow, otherRow, installRow }
  await runJobNow(store.database, kinds, { kind: VAULT_REWRAP.kind })
  expect({
    workspaceRow: await store.credentials.readVaultKey(),
    otherRow: await other.credentials.readVaultKey(),
    installRow: await store.database.installSecrets.keyStore.readVaultKey(),
  }).toEqual(snapshot)

  // A process which still holds the old wrap refreshes before its next write.
  await store.secrets.set(
    'integrations.linearApiKey',
    'FAKE-after-rotation',
    '2026-01-02T00:00:00.000Z',
  )
  writeFileSync(keyPath, b)
  await store.close()
  opened.splice(opened.indexOf(store), 1)
  const currentOnly = await openTestStore(path, undefined, { vaultKeyFile: keyPath })
  opened.push(currentOnly)
  expect(currentOnly.vault.state()).toBe('ready')
  expect(await currentOnly.secrets.get('integrations.linearApiKey')).toBe('FAKE-after-rotation')
  expect(await currentOnly.secrets.identitySigningSecret({ create: false })).toBe(installSecret)
  expect(
    currentOnly.vault
      .open({ credentialId: credential.id, type: credential.type, version: 1 }, sealed)
      .toString(),
  ).toBe('FAKE-credential-rotation')
  const onlyB = await fileKeyProvider(keyPath)
  expect(await onlyB.unwrap(otherRow.wrapped, otherRow.keyId, otherId)).toHaveLength(32)
})

it('uses constant indexed reads and writes regardless of the number of sealed credentials', async () => {
  const { store, keyPath, a, b, rotate } = await fixture()
  const queries = workspaceQueries(store.database.queries, store.workspaceId)
  const provider = await rotate()
  const page = await countStatements(store, () =>
    vaultKeyRotationPage(fleetDb(store.database.queries), '', 50),
  )
  expect(page.statements).toBe(1)
  const changed = await countStatements(store, () => rewrapWorkspaceVaultKey(queries, provider))
  expect(changed.result).toBe(true)
  expect(changed.statements).toBe(2)
  await store.vault.status()
  for (let i = 0; i < 25; i++) {
    const credential = await store.credentials.insert({
      ownerUserId: asUserId('user:rotation'),
      label: `Synthetic ${i}`,
      type: 'anthropic.api-key',
    })
    const sealed = await store.vault.seal(
      { credentialId: credential.id, type: credential.type, version: 1 },
      Buffer.from('FAKE-scaling-secret'),
    )
    expect(await store.credentials.putSecret(credential.id, sealed, 0)).toBe(1)
  }
  writeFileSync(
    keyPath,
    JSON.stringify({ current: randomBytes(32).toString('base64'), previous: [a, b] }),
  )
  const nextProvider = await fileKeyProvider(keyPath)
  const larger = await countStatements(store, () => rewrapWorkspaceVaultKey(queries, nextProvider))
  expect(larger.result).toBe(true)
  expect(larger.statements).toBe(changed.statements)
  const repeat = await countStatements(store, () => rewrapWorkspaceVaultKey(queries, nextProvider))
  expect(repeat.result).toBe(false)
  expect(repeat.statements).toBe(1)
})

it('resumes safely after rewrapping commits but the page cursor finish crashes', async () => {
  const { store, rotate } = await fixture()
  const provider = await rotate()
  const definition = defineVaultRewrapJob(createJobKinds(), 1)
  const kinds = createJobKinds()
  kinds.define({ ...definition, holdMs: 200 })
  const result = await crashBetweenEffectAndFinish(store.database, kinds, {
    kind: VAULT_REWRAP.kind,
  })
  expect(result?.outcome).toBe('again')
  expect((await store.credentials.readVaultKey())?.keyId).toBe(provider.keyId)
  expect((await store.database.installSecrets.keyStore.readVaultKey())?.keyId).toBe(provider.keyId)
  expect(await store.secrets.get('integrations.linearApiKey')).toBe('FAKE-workspace-rotation')
})

it('keeps wrapped rows intact when an old outside key was removed too soon', async () => {
  const { store, keyPath, b } = await fixture()
  const workspace = await store.credentials.readVaultKey()
  const install = await store.database.installSecrets.keyStore.readVaultKey()
  writeFileSync(keyPath, b)
  const provider = await fileKeyProvider(keyPath)
  await expect(
    rewrapWorkspaceVaultKey(workspaceQueries(store.database.queries, store.workspaceId), provider),
  ).rejects.toMatchObject({ reason: 'unknown-key' })
  await expect(store.database.installSecrets.rewrapVaultKey(provider)).rejects.toMatchObject({
    reason: 'unknown-key',
  })
  expect(await store.credentials.readVaultKey()).toEqual(workspace)
  expect(await store.database.installSecrets.keyStore.readVaultKey()).toEqual(install)
})

it('keeps a competing install rewrap instead of overwriting it with an older snapshot', async () => {
  const { store, keyPath, a, rotate } = await fixture()
  const provider = await rotate()
  writeFileSync(
    keyPath,
    JSON.stringify({ current: randomBytes(32).toString('base64'), previous: [a] }),
  )
  const winner = await fileKeyProvider(keyPath)
  const racing: KeyProvider = {
    keyId: provider.keyId,
    unwrap: (wrapped, keyId, workspaceId) => provider.unwrap(wrapped, keyId, workspaceId),
    wrap: async (dataKey, workspaceId) => {
      expect(await store.database.installSecrets.rewrapVaultKey(winner)).toBe(true)
      return await provider.wrap(dataKey, workspaceId)
    },
  }
  expect(await store.database.installSecrets.rewrapVaultKey(racing)).toBe(false)
  expect((await store.database.installSecrets.keyStore.readVaultKey())?.keyId).toBe(winner.keyId)
})

it('does not resurrect a workspace vault reset while the outside wrap was being prepared', async () => {
  const { store, rotate } = await fixture()
  const provider = await rotate()
  const racing: KeyProvider = {
    keyId: provider.keyId,
    unwrap: (wrapped, keyId, workspaceId) => provider.unwrap(wrapped, keyId, workspaceId),
    wrap: async (dataKey, workspaceId) => {
      await store.vault.reset()
      return await provider.wrap(dataKey, workspaceId)
    },
  }
  expect(
    await rewrapWorkspaceVaultKey(
      workspaceQueries(store.database.queries, store.workspaceId),
      racing,
    ),
  ).toBe(false)
  expect(await store.credentials.readVaultKey()).toBeNull()
})
