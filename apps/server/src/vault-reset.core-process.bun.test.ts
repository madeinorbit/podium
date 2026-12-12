/** A workspace's vault across independent processes on one database. */
import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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

  test(`${engine}: locked ends after a reset elsewhere`, async () => {
    const cluster = await startCoreTestCluster(engine, { roles })
    try {
      const { memberId } = await cluster.addMember(0, { name: 'locked-member', role: 'member' })
      await cluster.memberCredential(0, memberId)
      await cluster.stop(1)
      // B starts with an outside key that cannot open the stored data key.
      await writeFile(join(cluster.root, 'vault.key'), randomBytes(32).toString('base64'))
      await cluster.start(1)
      expect(await cluster.vaultState(1)).toBe('locked')
      await cluster.client(0).vault.reset.mutate({ confirm: true })
      expect(await cluster.vaultState(1)).toBe('empty')
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
