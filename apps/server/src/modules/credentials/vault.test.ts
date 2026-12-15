import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asUserId, asWorkspaceId, firstAdminMemberId, primeFirstAdminMember } from '@podium/model'
import { fileKeyProvider } from '@podium/runtime/vault-key'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { type CredentialRecord, newCredentialId } from '../../store/credentials'
import { prepared, WORKSPACE, workspaceQueries } from '../../store/executor/sync-drizzle'
import { credentialStorageRows } from '../../test-support/credential-storage-rows'
import { openTestStore } from '../../test-support/open-test-store'
import { countStatements } from '../../test-support/statement-count'
import {
  insertCredentialWithSecret,
  sealCredentialSecret,
  Vault,
  VaultLockedError,
  withSecret,
} from './vault'

/** Obviously fake. Never a real provider key. */
const CANARY = 'FAKE-sk-ant-vault-test-canary-0000'
const OWNER = asUserId('user:owner')

/** A database writer bypasses the repository's guarded secret insert. */
const transplantSecret = prepared((db, t) =>
  db
    .insert(t.credentialSecrets)
    .values({
      workspaceId: WORKSPACE,
      credentialId: sql.placeholder('credentialId'),
      version: 1,
      ciphertext: sql.placeholder('ciphertext'),
      nonce: sql.placeholder('nonce'),
      keyId: sql.placeholder('keyId'),
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    .prepare(),
)

describe('Vault', () => {
  let store: SessionStore | undefined

  afterEach(async () => {
    await store?.close()
    store = undefined
  })

  /** Open (or reopen) the store at `dbPath` with its vault key at `keyPath`. */
  async function openStore(dbPath: string, keyPath: string): Promise<SessionStore> {
    await store?.close()
    store = await openTestStore(dbPath, undefined, { vaultKeyFile: keyPath })
    primeFirstAdminMember(await firstAdminMemberId(store))
    return store
  }

  async function setup(keyPath = join(mkdtempSync(join(tmpdir(), 'vault-')), 'vault.key')) {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'vault-db-')), 'podium.db')
    const s = await openStore(dbPath, keyPath)
    const vault = s.vault
    const credential = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'Work key',
      type: 'anthropic.api-key',
    })
    return {
      store: s,
      vault,
      keyPath,
      dbPath,
      credential,
      deps: { credentials: s.credentials, vault },
    }
  }

  it('opens a sealed secret to the same bytes; the raw rows do not hold it', async () => {
    const { store: s, vault, credential, deps } = await setup()
    expect(vault.state()).toBe('empty')

    expect(await sealCredentialSecret(deps, credential, CANARY, 0)).toBe(1)
    expect(vault.state()).toBe('ready')
    // The stored key id names the key file the first seal created.
    const { statements, result: status } = await countStatements(s, () => vault.status())
    expect(statements).toBe(1)
    expect(status.keyId).toMatch(/^file:[0-9a-f]{16}$/)
    expect(JSON.stringify(await credentialStorageRows(s, 'vaultKey'))).toContain(status.keyId)

    const latest = await s.credentials.latestSecret(credential.id)
    expect(latest?.openable).toBe(true)
    const binding = { credentialId: credential.id, type: credential.type, version: 1 }
    expect(vault.open(binding, latest!.sealed).toString('utf8')).toBe(CANARY)
    expect(await withSecret(deps, credential.id, async (secret) => secret.toString('utf8'))).toBe(
      CANARY,
    )

    // Canary: the search below finds the secret where it is present.
    expect(JSON.stringify({ planted: CANARY })).toContain(CANARY)
    const secrets = JSON.stringify(await credentialStorageRows(s, 'credentialSecrets'))
    expect(secrets).toContain(credential.id)
    expect(secrets).not.toContain(CANARY)
    expect(secrets).not.toContain(Buffer.from(CANARY).toString('base64'))
    expect(JSON.stringify(await credentialStorageRows(s, 'vaultKey'))).not.toContain(CANARY)
  })

  it.each([
    false,
    true,
  ])('borrows a plaintext buffer and wipes it after the callback (throws: %s)', async (throws) => {
    const { deps, credential } = await setup()
    await sealCredentialSecret(deps, credential, CANARY, 0)
    let borrowed: unknown
    const failure = new Error('synthetic callback failure')
    const result = withSecret(deps, credential.id, async (secret) => {
      borrowed = secret
      expect(Buffer.isBuffer(secret)).toBe(true)
      expect(Buffer.from(secret).equals(Buffer.from(CANARY))).toBe(true)
      await Promise.resolve()
      expect(Buffer.from(secret).equals(Buffer.from(CANARY))).toBe(true)
      if (throws) throw failure
      return 42
    })
    if (throws) await expect(result).rejects.toBe(failure)
    else expect(await result).toBe(42)
    expect(Buffer.isBuffer(borrowed)).toBe(true)
    expect((borrowed as Buffer).every((byte) => byte === 0)).toBe(true)
  })

  it('does not open a ciphertext moved to another credential, type or version', async () => {
    const { vault, credential, store: s } = await setup()
    const bound = { credentialId: credential.id, type: credential.type, version: 1 }
    const sealed = await vault.seal(bound, Buffer.from(CANARY))
    expect(vault.open(bound, sealed).toString()).toBe(CANARY)

    const other = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'Other',
      type: 'anthropic.api-key',
    })
    expect(() => vault.open({ ...bound, credentialId: other.id }, sealed)).toThrow()
    expect(() => vault.open({ ...bound, type: 'openai.api-key' }, sealed)).toThrow()
    expect(() => vault.open({ ...bound, version: 2 }, sealed)).toThrow()
  })

  it.each([
    false,
    true,
  ])('refuses a wrapped key and sealed credential row transplanted from another workspace (key rebound: %s)', async (rebound) => {
    const { store: source, credential, deps, keyPath } = await setup()
    await sealCredentialSecret(deps, credential, CANARY, 0)
    const original = await source.credentials.readVaultKey()
    const secret = await source.credentials.latestSecret(credential.id)
    expect(original).not.toBeNull()
    expect(secret).not.toBeNull()
    if (!original || !secret) throw new Error('expected source vault rows')
    expect(await withSecret(deps, credential.id, async (value) => value.toString('utf8'))).toBe(
      CANARY,
    )

    const targetId = asWorkspaceId('ws_transplant_target')
    await source.database.provisionWorkspace(targetId)
    const target = await source.database.workspace(targetId)
    await target.credentials.insert({
      id: credential.id,
      ownerUserId: OWNER,
      label: 'Copied credential',
      type: credential.type,
    })
    const dataKey = source.vault.exportDataKey()
    if (!dataKey) throw new Error('expected a source data key')
    try {
      const wrapped = rebound
        ? await (await fileKeyProvider(keyPath)).wrap(dataKey, targetId)
        : original.wrapped
      await target.credentials.insertVaultKeyIfAbsent(original.keyId, wrapped)
    } finally {
      dataKey.fill(0)
    }
    await transplantSecret(workspaceQueries(source.database.queries, targetId).db).run({
      credentialId: credential.id,
      keyId: secret.sealed.keyId,
      ciphertext: secret.sealed.ciphertext.toString('base64'),
      nonce: secret.sealed.nonce.toString('base64'),
    })
    await target.openVault(keyPath, false)
    const use = vi.fn(async () => 'delivered')
    await expect(withSecret(target, credential.id, use)).rejects.toThrow()
    expect(use).not.toHaveBeenCalled()
    expect(target.vault.state()).toBe(rebound ? 'ready' : 'locked')
  })

  it('creates exactly one data key when two first seals race', async () => {
    const { vault, credential, store: s } = await setup()
    const a = { credentialId: credential.id, type: credential.type, version: 1 }
    const b = { credentialId: credential.id, type: credential.type, version: 2 }
    const [sa, sb] = await Promise.all([
      vault.seal(a, Buffer.from('FAKE-a')),
      vault.seal(b, Buffer.from('FAKE-b')),
    ])
    expect(await credentialStorageRows(s, 'vaultKey')).toHaveLength(1)
    expect(sa.keyId).toBe(sb.keyId)
    expect(vault.open(a, sa).toString()).toBe('FAKE-a')
    expect(vault.open(b, sb).toString()).toBe('FAKE-b')
  })

  it('reloads a newly seen envelope key once, without ever creating one on that path', async () => {
    const { vault, credential, store: s, keyPath } = await setup()
    // Postgres may already have provisioned this shared file for its install vault.
    const keyBefore = existsSync(keyPath) ? readFileSync(keyPath) : null
    const peer = await Vault.open({
      keyPath,
      provider: () => fileKeyProvider(keyPath),
      store: s.credentials,
      workspaceId: s.workspaceId,
    })
    const read = vi.spyOn(s.credentials, 'readVaultKey')
    try {
      await peer.refreshForKey('dk_unknown')
      await peer.refreshForKey('dk_unknown')
      expect(read).toHaveBeenCalledTimes(1)
      expect(existsSync(keyPath) ? readFileSync(keyPath) : null).toEqual(keyBefore)
      expect(peer.state()).toBe('empty')
      const bound = { credentialId: credential.id, type: credential.type, version: 1 }
      const sealed = await vault.seal(bound, Buffer.from(CANARY))
      read.mockClear()
      await Promise.all([peer.refreshForKey(sealed.keyId), peer.refreshForKey(sealed.keyId)])
      expect(peer.open(bound, sealed).toString('utf8')).toBe(CANARY)
      expect(read).toHaveBeenCalledTimes(1)
      await peer.refreshForKey(sealed.keyId)
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      read.mockRestore()
    }
  })

  it('withSecret opens a secret sealed under a data key another process created after this one opened (POD-8106)', async () => {
    const { vault, credential, store: s, keyPath } = await setup()
    // This process opened its vault before the first seal anywhere: it is empty.
    const peer = await Vault.open({
      keyPath,
      provider: () => fileKeyProvider(keyPath),
      store: s.credentials,
      workspaceId: s.workspaceId,
    })
    expect(peer.state()).toBe('empty')
    expect(
      await sealCredentialSecret({ credentials: s.credentials, vault }, credential, CANARY, 0),
    ).toBe(1)
    expect(
      await withSecret({ credentials: s.credentials, vault: peer }, credential.id, async (x) =>
        x.toString('utf8'),
      ),
    ).toBe(CANARY)
  })

  it('rejects a stale seal in SQL and retries under a replacement key wrapped by the same file', async () => {
    const { vault, credential, store: s, keyPath } = await setup()
    const bound = { credentialId: credential.id, type: credential.type, version: 1 }
    const stale = await vault.seal(bound, Buffer.from(CANARY))
    const peer = await Vault.open({
      keyPath,
      provider: () => fileKeyProvider(keyPath),
      store: s.credentials,
      workspaceId: s.workspaceId,
    })
    await peer.reset()
    const fresh = await peer.seal(bound, Buffer.from('fake'))
    expect(vault.canOpen(stale.keyId)).toBe(true)
    const write = await countStatements(s, () => s.credentials.putSecret(credential.id, stale, 0))
    expect(write.result).toBe('stale-key')
    expect(write.statements).toBe(2) // Version read and guarded insert. No separate key read.
    expect(await s.credentials.latestSecret(credential.id)).toBeNull()
    const put = vi.spyOn(s.credentials, 'putSecret')
    try {
      expect(await sealCredentialSecret(s, credential, CANARY, 0)).toBe(1)
      expect(put).toHaveBeenCalledTimes(2)
      expect(put.mock.calls.map(([, sealed]) => sealed.keyId)).toEqual([stale.keyId, fresh.keyId])
      expect(
        await withSecret({ credentials: s.credentials, vault: peer }, credential.id, async (x) =>
          x.toString('utf8'),
        ),
      ).toBe(CANARY)
    } finally {
      put.mockRestore()
    }
  })

  it('stops after two resets and rolls back both first inserts', async () => {
    const { store: s, keyPath } = await setup()
    const peer = await Vault.open({
      keyPath,
      provider: () => fileKeyProvider(keyPath),
      store: s.credentials,
      workspaceId: s.workspaceId,
    })
    const input = {
      id: newCredentialId(),
      ownerUserId: OWNER,
      label: 'New',
      type: 'openai.api-key',
    }
    const save = s.credentials.insertWithSecret.bind(s.credentials)
    const insert = vi
      .spyOn(s.credentials, 'insertWithSecret')
      .mockImplementation(async (record, sealed) => {
        await peer.reset()
        return save(record, sealed)
      })
    try {
      await expect(insertCredentialWithSecret(s, input, CANARY)).rejects.toThrow(/vault was reset/)
      expect(insert).toHaveBeenCalledTimes(2)
      expect(await s.credentials.get(input.id)).toBeUndefined()
      expect(await s.credentials.latestSecret(input.id)).toBeNull()
    } finally {
      insert.mockRestore()
    }
  })

  it('refuses to seal after reset committed while its key reload is still pending', async () => {
    const { vault, credential, store: s } = await setup()
    const bound = { credentialId: credential.id, type: credential.type, version: 1 }
    await vault.seal(bound, Buffer.from(CANARY))
    let release = () => {}
    let reading = () => {}
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const ready = new Promise<void>((resolve) => {
      reading = resolve
    })
    const original = s.credentials.readVaultKey.bind(s.credentials)
    const read = vi.spyOn(s.credentials, 'readVaultKey').mockImplementationOnce(async () => {
      reading()
      await blocked
      return await original()
    })
    const reset = vault.reset()
    try {
      await ready
      await expect(vault.seal(bound, Buffer.from('FAKE-during-reset'))).rejects.toBeInstanceOf(
        VaultLockedError,
      )
    } finally {
      release()
      await reset
      read.mockRestore()
    }
    expect(vault.state()).toBe('empty')
  })

  describe('when the key file is gone', () => {
    async function lockedSetup() {
      const ready = await setup()
      await sealCredentialSecret(ready.deps, ready.credential, CANARY, 0)
      rmSync(ready.keyPath)
      const reopened = await openStore(ready.dbPath, ready.keyPath)
      const vault = reopened.vault
      return {
        ...ready,
        store: reopened,
        vault,
        deps: { credentials: reopened.credentials, vault },
      }
    }

    it('is locked, cannot open, and refuses to seal naming the expected path', async () => {
      const { vault, credential, keyPath, store: s, deps } = await lockedSetup()
      expect(vault.state()).toBe('locked')
      const status = await vault.status()
      expect(status).toMatchObject({ keyPath, state: 'locked' })
      expect(status.problem).toContain(keyPath)

      const latest = await s.credentials.latestSecret(credential.id)
      expect(latest?.openable).toBe(false)
      expect(() =>
        vault.open(
          { credentialId: credential.id, type: credential.type, version: 1 },
          latest!.sealed,
        ),
      ).toThrow(VaultLockedError)
      await expect(
        withSecret(deps, credential.id, async (secret) => secret.toString('utf8')),
      ).rejects.toThrow()

      const another = await s.credentials.insert({
        ownerUserId: OWNER,
        label: 'New',
        type: 'openai.api-key',
      })
      const refusal = await sealCredentialSecret(deps, another, 'FAKE-new', 0).catch(
        (error: unknown) => error,
      )
      expect(refusal).toBeInstanceOf(VaultLockedError)
      expect((refusal as Error).message).toContain(keyPath)
      expect(existsSync(keyPath)).toBe(false)
    })

    it('after a reset, adds new credentials and leaves the old ones needing attention', async () => {
      const { vault, credential, keyPath, store: s, deps } = await lockedSetup()
      expect(await vault.reset()).toEqual([credential.id])
      expect(vault.state()).toBe('empty')
      expect(await s.credentials.latestSecret(credential.id)).toBeNull()
      expect(await s.credentials.get(credential.id)).toMatchObject({
        status: 'attention',
        statusReason: 'vault-reset',
      })

      const fresh: CredentialRecord = await s.credentials.insert({
        ownerUserId: OWNER,
        label: 'Fresh',
        type: 'openai.api-key',
      })
      expect(await sealCredentialSecret(deps, fresh, 'FAKE-fresh', 0)).toBe(1)
      expect(await withSecret(deps, fresh.id, async (secret) => secret.toString('utf8'))).toBe(
        'FAKE-fresh',
      )
      expect(existsSync(keyPath)).toBe(true)
    })

    it('rechecks a locked refusal without a preceding status call', async () => {
      const { vault, store: s, keyPath, credential } = await lockedSetup()
      const peer = await Vault.open({
        keyPath,
        provider: () => fileKeyProvider(keyPath),
        store: s.credentials,
        workspaceId: s.workspaceId,
      })
      await peer.reset()
      expect(vault.state()).toBe('locked')
      expect(await sealCredentialSecret(s, credential, CANARY, 0)).toBe(1)
      expect(await withSecret(s, credential.id, async (x) => x.toString('utf8'))).toBe(CANARY)
    })
  })

  it('is locked, not ready, when the key file is replaced by another key', async () => {
    const { deps, credential, keyPath, dbPath } = await setup()
    await sealCredentialSecret(deps, credential, CANARY, 0)
    writeFileSync(keyPath, `${randomBytes(32).toString('base64')}\n`)
    chmodSync(keyPath, 0o600)
    const before = readFileSync(keyPath)

    const vault = (await openStore(dbPath, keyPath)).vault
    expect(vault.state()).toBe('locked')
    expect((await vault.status()).problem).toContain(keyPath)
    await expect(
      vault.seal(
        { credentialId: credential.id, type: credential.type, version: 2 },
        Buffer.from('x'),
      ),
    ).rejects.toThrow(VaultLockedError)
    expect(readFileSync(keyPath)).toEqual(before)
  })

  it('reports a key file others can read, refuses to seal, and still opens', async () => {
    const keyPath = join(mkdtempSync(join(tmpdir(), 'vault-')), 'vault.key')
    writeFileSync(keyPath, `${randomBytes(32).toString('base64')}\n`)
    chmodSync(keyPath, 0o644)
    const { vault, deps, credential } = await setup(keyPath)
    expect(vault.state()).toBe('empty')
    expect((await vault.status()).problem).toContain(keyPath)
    const refusal = await sealCredentialSecret(deps, credential, 'FAKE-x', 0).catch(
      (error: unknown) => error,
    )
    expect((refusal as Error).message).toContain(keyPath)
  })

  it('withSecret refuses a removed credential and one with no secret', async () => {
    const { deps, credential, store: s } = await setup()
    await expect(withSecret(deps, credential.id, async (x) => x.toString('utf8'))).rejects.toThrow(
      /no stored secret/,
    )
    await sealCredentialSecret(deps, credential, 'FAKE-y', 0)
    await s.credentials.remove(credential.id)
    await expect(withSecret(deps, credential.id, async (x) => x.toString('utf8'))).rejects.toThrow(
      /removed/,
    )
  })
})
