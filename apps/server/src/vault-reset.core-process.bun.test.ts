/** A workspace's vault, and the install's, across independent processes on one database. */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileKeyProvider } from '@podium/runtime/vault-key'
import postgres from 'postgres'
import { startCoreTestCluster } from './test-support/core-test-cluster'

const roles = { 0: 'api', 1: 'worker' }

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a secret sealed after a reset elsewhere opens everywhere`, async () => {
    const cluster = await startCoreTestCluster(engine, { roles })
    try {
      const { memberId } = await cluster.addMember(0, { name: 'vault-member', role: 'member' })
      const old = await cluster.memberCredential(1, memberId)
      const before = await cluster.memberCredentialState(0, old.credentialId)
      expect(before.opens).toBe(true)
      // The outside key file stays the same. B still holds the deleted data key.
      await cluster.client(0).vault.reset.mutate({ confirm: true })
      const fresh = await cluster.memberCredential(1, memberId)
      const saved = await cluster.memberCredentialState(0, fresh.credentialId)
      expect(saved.keyId).not.toBe(before.keyId)
      expect(saved.opens).toBe(true)
      // A fresh process C takes B's slot, with only the stored key to go on.
      await cluster.stop(1)
      await cluster.start(1)
      expect(await cluster.memberCredentialState(1, fresh.credentialId)).toMatchObject({
        keyId: saved.keyId,
        opens: true,
      })
    } finally {
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: a secret sealed in one process opens in another (POD-8454)`, async () => {
    const cluster = await startCoreTestCluster(engine, { roles })
    try {
      // A mints the workspace's tool token key, sealed, under the data key its first seal makes.
      const sealedInA = await cluster.sealedSecretDigests(0)
      // A seals the installation key the migration wrote in plain text (the job's work).
      await cluster.sealInstallSecrets(0)
      const a = await cluster.sealedSecretDigests(0)
      expect(a.toolTokenKey).toBe(sealedInA.toolTokenKey)
      expect(a.sealed).toEqual({ workspace: true, install: true })
      // B opened its vaults before A made either key: it reads them again and opens both.
      expect(await cluster.sealedSecretDigests(1)).toEqual(a)
    } finally {
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: locked ends after a reset elsewhere`, async () => {
    const cluster = await startCoreTestCluster(engine, { roles })
    try {
      const { memberId } = await cluster.addMember(0, { name: 'locked-member', role: 'member' })
      await cluster.memberCredential(0, memberId)
      await cluster.stop(1)
      // B starts with a stored workspace data key its outside key cannot open: the row is
      // wrapped under another key file. (Another key file for B itself no longer starts it at
      // all once the install secrets are sealed under that file's key, POD-8454.)
      const foreign = await fileKeyProvider(join(cluster.root, 'foreign', 'vault.key'))
      const wrapped = (await foreign.wrap(randomBytes(32))).toString('base64')
      if (engine === 'sqlite') {
        const db = new Database(cluster.databaseLocation)
        try {
          db.run('PRAGMA busy_timeout = 5000')
          db.prepare('UPDATE vault_key SET wrapped_data_key = ?').run(wrapped)
        } finally {
          db.close()
        }
      } else {
        const sql = postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
        try {
          await sql.unsafe('UPDATE vault_key SET wrapped_data_key = $1', [wrapped])
        } finally {
          await sql.end()
        }
      }
      await cluster.start(1)
      expect(await cluster.vaultState(1)).toBe('locked')
      await cluster.client(0).vault.reset.mutate({ confirm: true })
      expect(await cluster.vaultState(1)).toBe('empty')
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
