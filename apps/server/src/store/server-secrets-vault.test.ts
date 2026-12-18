import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, createRingBufferSink } from '@podium/logger'
import { asSessionId, firstAdminMemberId, primeFirstAdminMember } from '@podium/model'
import { INSTALLATION_PRIVATE_KEY } from '@podium/runtime/installation-identity'
import { openDatabase } from '@podium/runtime/sqlite'
import {
  installSecretsAt,
  mintUpdateSigningKey,
  readOrCreateUpdateSigningKey,
  type UpdateSigningKey,
} from '@podium/runtime/update-signing-key'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SECRETS_SEAL } from '../modules/credentials/secrets-seal'
import { defineSecretsSealJob } from '../modules/credentials/secrets-seal-job'
import { VaultLockedError } from '../modules/credentials/vault'
import { createJobKinds } from '../modules/jobs/kinds'
import { SessionToolTokens } from '../modules/sessions/session-tool-tokens'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { type ServerMode, serverCapabilities } from '../server-mode'
import type { SessionStore } from '../store'
import { runJobNow } from '../test-support/jobs'
import { openTestStore, testStoreLocation } from '../test-support/open-test-store'
import { connectPgTest, testStoreEngine } from '../test-support/pg-test-database'
import { INSTALL_JOB_SCOPE } from './jobs'
import {
  SEALED_INSTALL_SECRET_KEYS,
  SEALED_WORKSPACE_SECRET_KEYS,
  SealedSecretUnavailableError,
} from './server-secrets'

/** Obviously fake values. */
const LINEAR = 'FAKE-lin_api_vault_canary_0001'
const OLD_STAMP = '2026-01-02T03:04:05.000Z'

describe('the Linear secret in the vault', () => {
  const open: SessionStore[] = []

  afterEach(async () => {
    for (const store of open.splice(0)) await store.close()
  })

  function place() {
    const dir = mkdtempSync(join(tmpdir(), 'secrets-vault-'))
    return { dbPath: join(dir, 'podium.db'), keyPath: join(dir, 'config', 'vault.key') }
  }

  async function openAt(dbPath: string, keyPath: string): Promise<SessionStore> {
    const store = await openTestStore(dbPath, undefined, { vaultKeyFile: keyPath })
    primeFirstAdminMember(await firstAdminMemberId(store))
    open.push(store)
    return store
  }

  async function close(store: SessionStore): Promise<void> {
    open.splice(open.indexOf(store), 1)
    await store.close()
  }

  async function rawSecrets(
    dbPath: string,
  ): Promise<{ key: string; value: string; updated_at: string }[]> {
    if (testStoreEngine() === 'pg') {
      const sql = connectPgTest(await testStoreLocation(dbPath), 1)
      try {
        return await sql.unsafe<{ key: string; value: string; updated_at: string }>(
          'SELECT key, value, updated_at FROM workspace_secrets WHERE workspace_id = $1',
          [SELF_HOSTED_WORKSPACE_ID],
        )
      } finally {
        await sql.close()
      }
    }
    const db = openDatabase(dbPath)
    try {
      return db.prepare('SELECT key, value, updated_at FROM workspace_secrets').all() as {
        key: string
        value: string
        updated_at: string
      }[]
    } finally {
      db.close()
    }
  }

  function plantPlain(dbPath: string, key: string, value: string): void {
    const db = openDatabase(dbPath)
    try {
      db.prepare(
        `INSERT OR REPLACE INTO workspace_secrets (workspace_id, key, value, updated_at) VALUES ('${SELF_HOSTED_WORKSPACE_ID}', ?, ?, ?)`,
      ).run(key, value, OLD_STAMP)
    } finally {
      db.close()
    }
  }

  // The old plaintext key import belongs only to upgraded SQLite files (design 2.9).
  it.skipIf(testStoreEngine() === 'pg')(
    'seals plain values at start; reads return the original values',
    async () => {
      const { dbPath, keyPath } = place()
      await close(await openAt(dbPath, keyPath))
      plantPlain(dbPath, 'integrations.linearApiKey', LINEAR)
      plantPlain(dbPath, 'apiKeys.openai', 'FAKE-sk-plain-openai')
      // Canary: the search finds the planted values before the start that seals them.
      expect(JSON.stringify(await rawSecrets(dbPath))).toContain(LINEAR)

      const store = await openAt(dbPath, keyPath)
      expect(await store.secrets.get('integrations.linearApiKey')).toBe(LINEAR)
      await close(store)

      const raw = await rawSecrets(dbPath)
      const text = JSON.stringify(raw)
      expect(text).not.toContain(LINEAR)
      expect(text).not.toContain(Buffer.from(LINEAR).toString('base64'))
      const byKey = new Map(raw.map((r) => [r.key, r]))
      expect(byKey.get('integrations.linearApiKey')?.value).toMatch(/^vault:v1:/)
      expect(byKey.get('integrations.linearApiKey')?.updated_at).toBe(OLD_STAMP)
      // A provider key is not a sealed server secret: it becomes a credential, and
      // its old row goes once the credential reads back (Task 21).
      expect(byKey.has('apiKeys.openai')).toBe(false)
      expect(text).not.toContain('FAKE-sk-plain-openai')

      // A second start changes nothing and still reads the same values.
      const again = await openAt(dbPath, keyPath)
      expect(await again.secrets.get('integrations.linearApiKey')).toBe(LINEAR)
      expect(await rawSecrets(dbPath)).toEqual(raw)
    },
  )

  it('seals a value written through set and does not keep it in plain text', async () => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath)
    await store.secrets.set('integrations.linearApiKey', LINEAR, new Date().toISOString())
    expect(await store.secrets.get('integrations.linearApiKey')).toBe(LINEAR)
    expect(JSON.stringify(await rawSecrets(dbPath))).not.toContain(LINEAR)
    await store.secrets.set('integrations.linearApiKey', '', new Date().toISOString())
    expect(await store.secrets.get('integrations.linearApiKey')).toBeUndefined()
  })

  it.each([
    false,
    true,
  ])('wipes a workspace secret buffer after decoding (throws: %s)', async (throws) => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath)
    await store.secrets.set('integrations.linearApiKey', LINEAR, OLD_STAMP)
    const original = store.vault.open.bind(store.vault)
    const open = vi.spyOn(store.vault, 'open')
    open.mockImplementation((...args) => {
      const plaintext = original(...args)
      if (throws) {
        vi.spyOn(plaintext, 'toString').mockImplementation(() => {
          throw new Error('synthetic decoding failure')
        })
      }
      return plaintext
    })
    try {
      expect(await store.secrets.get('integrations.linearApiKey')).toBe(throws ? undefined : LINEAR)
      expect(open).toHaveBeenCalledTimes(1)
      const plaintext = open.mock.results[0]!.value as Buffer
      expect(plaintext.every((byte) => byte === 0)).toBe(true)
    } finally {
      open.mockRestore()
    }
  })

  it('a sealed value reads as absent while the vault is locked, and a write is refused', async () => {
    const { dbPath, keyPath } = place()
    const first = await openAt(dbPath, keyPath)
    await first.secrets.set('integrations.linearApiKey', LINEAR, OLD_STAMP)
    await close(first)
    const before = await rawSecrets(dbPath)
    rmSync(keyPath)

    const store = await openAt(dbPath, keyPath)
    expect(store.vault.state()).toBe('locked')
    expect(await store.secrets.get('integrations.linearApiKey')).toBeUndefined()
    expect(
      (await store.secrets.presence()).find((p) => p.key === 'integrations.linearApiKey')?.present,
    ).toBe(true)
    const refusal = await store.secrets
      .set('integrations.linearApiKey', LINEAR, OLD_STAMP)
      .catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(VaultLockedError)
    expect((refusal as Error).message).toContain(keyPath)
    expect(existsSync(keyPath)).toBe(false)
    await close(store)
    expect(await rawSecrets(dbPath)).toEqual(before)
  })

  it('re-seals a server secret after another process deletes the data key', async () => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath)
    await store.secrets.set('integrations.linearApiKey', LINEAR, OLD_STAMP)
    await store.credentials.deleteVaultKeyAndSecrets('vault-reset')
    await store.secrets.set('integrations.linearApiKey', 'FAKE-replacement', OLD_STAMP)
    await close(store)
    const again = await openAt(dbPath, keyPath)
    expect(await again.secrets.get('integrations.linearApiKey')).toBe('FAKE-replacement')
  })

  it('a vault reset deletes the sealed server secrets', async () => {
    const { dbPath, keyPath } = place()
    const first = await openAt(dbPath, keyPath)
    await first.secrets.set('integrations.linearApiKey', LINEAR, OLD_STAMP)
    await close(first)
    rmSync(keyPath)
    const store = await openAt(dbPath, keyPath)
    await store.vault.reset()
    expect(
      (await store.secrets.presence()).find((p) => p.key === 'integrations.linearApiKey')?.present,
    ).toBe(false)
    await store.secrets.set('integrations.linearApiKey', LINEAR, OLD_STAMP)
    expect(await store.secrets.get('integrations.linearApiKey')).toBe(LINEAR)
  })
})

describe('the remaining plaintext secrets sealed (POD-8454)', () => {
  const open: SessionStore[] = []
  const directories: string[] = []
  const kinds = createJobKinds()
  defineSecretsSealJob(kinds)

  afterEach(async () => {
    for (const store of open.splice(0)) await store.close()
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function place() {
    const dir = mkdtempSync(join(tmpdir(), 'secrets-sealed-'))
    directories.push(dir)
    return { dbPath: join(dir, 'podium.db'), keyPath: join(dir, 'config', 'vault.key') }
  }

  async function openAt(
    dbPath: string,
    keyPath: string,
    mode: ServerMode = 'self-hosted',
  ): Promise<SessionStore> {
    const store = await openTestStore(dbPath, undefined, {
      vaultKeyFile: keyPath,
      capabilities: serverCapabilities({ mode }),
    })
    primeFirstAdminMember(await firstAdminMemberId(store))
    open.push(store)
    return store
  }

  async function close(store: SessionStore): Promise<void> {
    open.splice(open.indexOf(store), 1)
    await store.close()
  }

  type Row = { key: string; value: string }

  /** Every row of a secrets table, raw, on either engine. */
  async function rows(
    dbPath: string,
    table: 'workspace_secrets' | 'server_secrets',
  ): Promise<Row[]> {
    if (testStoreEngine() === 'pg') {
      const sql = connectPgTest(await testStoreLocation(dbPath), 1)
      try {
        return await sql.unsafe<Row>(`SELECT key, value FROM ${table} ORDER BY key`)
      } finally {
        await sql.close()
      }
    }
    const db = openDatabase(dbPath)
    try {
      return db.prepare(`SELECT key, value FROM ${table} ORDER BY key`).all() as Row[]
    } finally {
      db.close()
    }
  }

  /** Write rows raw, as a version before the seal left them: plain text. */
  async function plant(
    dbPath: string,
    table: 'workspace_secrets' | 'server_secrets',
    values: Record<string, string>,
  ): Promise<void> {
    const workspace = table === 'workspace_secrets'
    const columns = workspace ? 'workspace_id, key, value, updated_at' : 'key, value, updated_at'
    const target = workspace ? '(workspace_id, key)' : '(key)'
    if (testStoreEngine() === 'pg') {
      const sql = connectPgTest(await testStoreLocation(dbPath), 1)
      try {
        for (const [key, value] of Object.entries(values)) {
          const params = workspace
            ? [SELF_HOSTED_WORKSPACE_ID, key, value, OLD_STAMP]
            : [key, value, OLD_STAMP]
          const marks = params.map((_, i) => `$${i + 1}`).join(', ')
          await sql.unsafe(
            `INSERT INTO ${table} (${columns}) VALUES (${marks}) ON CONFLICT ${target} DO UPDATE SET value = excluded.value`,
            params,
          )
        }
      } finally {
        await sql.close()
      }
      return
    }
    const db = openDatabase(dbPath)
    try {
      for (const [key, value] of Object.entries(values)) {
        const params = workspace
          ? [SELF_HOSTED_WORKSPACE_ID, key, value, OLD_STAMP]
          : [key, value, OLD_STAMP]
        db.prepare(
          `INSERT INTO ${table} (${columns}) VALUES (${params.map(() => '?').join(', ')}) ON CONFLICT ${target} DO UPDATE SET value = excluded.value`,
        ).run(...params)
      }
    } finally {
      db.close()
    }
  }

  /** The update signing key as its server reads it: through the install vault. */
  async function updateKey(
    store: SessionStore,
    dbPath: string,
    keyPath: string,
  ): Promise<UpdateSigningKey> {
    if (testStoreEngine() === 'pg')
      return await store.database.updateSigningKey({ allowCreate: false })
    const db = openDatabase(dbPath)
    try {
      return readOrCreateUpdateSigningKey(db, {
        allowCreate: false,
        secrets: installSecretsAt(keyPath),
      })
    } finally {
      db.close()
    }
  }

  async function runSealJobs(store: SessionStore): Promise<void> {
    await runJobNow(store.database, kinds, {
      kind: SECRETS_SEAL.kind,
      workspace: SELF_HOSTED_WORKSPACE_ID,
    })
    await runJobNow(store.database, kinds, { kind: SECRETS_SEAL.kind })
  }

  const workspacePlain = {
    'settings.fingerprintKey': 'a1'.repeat(32),
    'sessionTools.tokenKey': 'b2'.repeat(32),
    'machineUploads.tokenKey': 'c3'.repeat(32),
    'integrations.linearApiKey': LINEAR,
  }
  const installPlain = {
    [INSTALLATION_PRIVATE_KEY]: 'FAKE-installation-private-key',
    'updates.signingKey': 'FAKE-update-signing-key',
    'identity.signingSecret': 'FAKE-identity-signing-secret',
  }
  const invalidRows: {
    kind: string
    workspaceValues: Record<string, string>
    installValues: Record<string, string>
  }[] = [
    { kind: 'plaintext', workspaceValues: workspacePlain, installValues: installPlain },
    {
      kind: 'malformed envelopes',
      workspaceValues: Object.fromEntries(
        SEALED_WORKSPACE_SECRET_KEYS.map((key) => [key, `vault:v1:FAKE-malformed-${key}`]),
      ),
      installValues: Object.fromEntries(
        SEALED_INSTALL_SECRET_KEYS.map((key) => [key, `vault:v1:FAKE-malformed-${key}`]),
      ),
    },
  ]

  it('hosted first writes are sealed and still read after reopening', async () => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath, 'hosted')
    const identity = await store.database.installationIdentity()
    const signingSecret = await store.secrets.identitySigningSecret()
    const fingerprint = await store.secrets.fingerprintKey()
    const tokenKey = await store.secrets.sessionToolTokenKey()
    const uploadKey = await store.secrets.machineUploadTokenKey()
    await store.secrets.set('integrations.linearApiKey', LINEAR, OLD_STAMP)
    const workspaceRows = await rows(dbPath, 'workspace_secrets')
    const installRows = await rows(dbPath, 'server_secrets')
    for (const key of SEALED_WORKSPACE_SECRET_KEYS) {
      expect(workspaceRows.find((r) => r.key === key)?.value).toMatch(/^vault:v1:/)
    }
    for (const key of [INSTALLATION_PRIVATE_KEY, 'identity.signingSecret']) {
      expect(installRows.find((r) => r.key === key)?.value).toMatch(/^vault:v1:/)
    }
    await close(store)
    const reopened = await openAt(dbPath, keyPath, 'hosted')
    expect(await reopened.database.installationIdentity()).toEqual(identity)
    expect(await reopened.secrets.identitySigningSecret({ create: false })).toBe(signingSecret)
    expect(await reopened.secrets.fingerprintKey()).toEqual(fingerprint)
    expect(await reopened.secrets.sessionToolTokenKey()).toEqual(tokenKey)
    expect(await reopened.secrets.machineUploadTokenKey()).toEqual(uploadKey)
    expect(await reopened.secrets.get('integrations.linearApiKey')).toBe(LINEAR)
  })

  it.each(invalidRows)('hosted readers reject $kind workspace secrets', async ({
    workspaceValues,
  }) => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath, 'hosted')
    // Raw writes model an attacker with DB write access, after ordinary boot.
    await plant(dbPath, 'workspace_secrets', workspaceValues)
    await expect(store.secrets.sessionToolTokenKey()).rejects.toBeInstanceOf(
      SealedSecretUnavailableError,
    )
    await expect(store.secrets.fingerprintKey()).rejects.toBeInstanceOf(
      SealedSecretUnavailableError,
    )
    await expect(store.secrets.get('integrations.linearApiKey')).rejects.toBeInstanceOf(
      SealedSecretUnavailableError,
    )
  })

  it.each(invalidRows)('hosted readers and the install codec reject $kind install secrets', async ({
    installValues,
  }) => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath, 'hosted')
    await plant(dbPath, 'server_secrets', installValues)
    await expect(store.database.installationIdentity()).rejects.toBeInstanceOf(
      SealedSecretUnavailableError,
    )
    await expect(store.secrets.identitySigningSecret({ create: false })).rejects.toBeInstanceOf(
      SealedSecretUnavailableError,
    )
    const codec = await store.database.installSecrets.codec()
    for (const key of SEALED_INSTALL_SECRET_KEYS) {
      const stored = installValues[key]
      if (stored === undefined) throw new Error(`missing synthetic secret for ${key}`)
      await expect(store.database.installSecrets.open(key, stored)).rejects.toBeInstanceOf(
        SealedSecretUnavailableError,
      )
      expect(() => codec.open(key, stored)).toThrow(SealedSecretUnavailableError)
    }
    // The public anchor is intentionally outside the sealed vocabulary.
    expect(codec.open('updates.signingKeyAnchor', 'FAKE-public-anchor')).toBe('FAKE-public-anchor')
  })

  it.each(
    invalidRows,
  )('hosted seal jobs leave $kind rows unchanged and warn without their values', async ({
    workspaceValues,
    installValues,
  }) => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath, 'hosted')
    await plant(dbPath, 'workspace_secrets', workspaceValues)
    await plant(dbPath, 'server_secrets', installValues)
    const workspaceBefore = await rows(dbPath, 'workspace_secrets')
    const installBefore = await rows(dbPath, 'server_secrets')
    const sink = createRingBufferSink()
    const dispose = addSink(sink)
    try {
      expect(await store.secrets.sealInPlace()).toBe(0)
      expect(await store.database.sealInstallSecrets()).toBe(0)
      await runSealJobs(store)
    } finally {
      dispose()
    }
    expect(await rows(dbPath, 'workspace_secrets')).toEqual(workspaceBefore)
    expect(await rows(dbPath, 'server_secrets')).toEqual(installBefore)
    expect(await store.secrets.hasPlaintext()).toBe(true)
    expect(await store.database.installSecrets.hasPlaintext()).toBe(true)
    for (const workspace of [SELF_HOSTED_WORKSPACE_ID, INSTALL_JOB_SCOPE]) {
      expect(await store.database.jobs.get(workspace, SECRETS_SEAL.kind, '')).toBeUndefined()
    }
    const warnings = sink.snapshot().filter((r) => r.ns === 'server:secrets' && r.level === 'warn')
    const text = JSON.stringify(warnings)
    for (const key of [...SEALED_WORKSPACE_SECRET_KEYS, ...SEALED_INSTALL_SECRET_KEYS]) {
      expect(text).toContain(key)
    }
    for (const value of [...Object.values(workspaceValues), ...Object.values(installValues)]) {
      expect(text).not.toContain(value)
    }
  })

  it('mints the internal keys sealed and reads back the same keys', async () => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath)
    // A fresh store: mint both on first use (the SQLite boot imported a fingerprint key plain).
    const toolKey = await store.secrets.sessionToolTokenKey()
    expect(await store.secrets.sessionToolTokenKey()).toEqual(toolKey)
    const identitySecret = await store.secrets.identitySigningSecret()
    expect(await store.secrets.identitySigningSecret({ create: false })).toBe(identitySecret)
    const byKey = new Map((await rows(dbPath, 'workspace_secrets')).map((r) => [r.key, r.value]))
    expect(byKey.get('sessionTools.tokenKey')).toMatch(/^vault:v1:/)
    expect(byKey.get('sessionTools.tokenKey')).not.toContain(toolKey.toString('hex'))
    const install = new Map((await rows(dbPath, 'server_secrets')).map((r) => [r.key, r.value]))
    expect(install.get('identity.signingSecret')).toMatch(/^vault:v1:/)
    expect(install.get('identity.signingSecret')).not.toContain(identitySecret)
  })

  // Acceptance 1: every row is sealed after the job, on both engines, but the public anchor.
  it('after the seal job no secret row is left in plain text but the public update key anchor', async () => {
    const { dbPath, keyPath } = place()
    const first = await openAt(dbPath, keyPath)
    const installationKey = (await first.database.installationIdentity()).privateKey
    await close(first)
    const fingerprint = randomBytes(32).toString('hex')
    const toolKey = randomBytes(32).toString('hex')
    const update = mintUpdateSigningKey()
    await plant(dbPath, 'workspace_secrets', {
      'settings.fingerprintKey': fingerprint,
      'sessionTools.tokenKey': toolKey,
      'integrations.linearApiKey': LINEAR,
    })
    await plant(dbPath, 'server_secrets', {
      'identity.signingSecret': 'FAKE-identity-signing-secret',
      'updates.signingKey': JSON.stringify(update),
      'updates.signingKeyAnchor': update.publicKey,
    })
    // The canary: the planted values are there in plain text before the job.
    expect(JSON.stringify(await rows(dbPath, 'workspace_secrets'))).toContain(toolKey)

    const store = await openAt(dbPath, keyPath)
    // A writer's open schedules the job, for the workspace and for the install.
    expect(
      await store.database.jobs.get(SELF_HOSTED_WORKSPACE_ID, SECRETS_SEAL.kind, ''),
    ).toBeDefined()
    expect(await store.database.jobs.get(INSTALL_JOB_SCOPE, SECRETS_SEAL.kind, '')).toBeDefined()
    // Until the job runs, a plain row still reads as it is.
    expect((await store.secrets.sessionToolTokenKey()).toString('hex')).toBe(toolKey)
    await runSealJobs(store)

    const all = [
      ...(await rows(dbPath, 'workspace_secrets')),
      ...(await rows(dbPath, 'server_secrets')),
    ]
    expect(all.filter((r) => !r.value.startsWith('vault:v1:')).map((r) => r.key)).toEqual([
      'updates.signingKeyAnchor',
    ])
    const text = JSON.stringify(all)
    for (const planted of [
      fingerprint,
      toolKey,
      LINEAR,
      'FAKE-identity-signing-secret',
      update.privateKey,
      installationKey,
    ])
      expect(text).not.toContain(planted)
    // Every reader gets the value it had.
    expect((await store.secrets.fingerprintKey()).toString('hex')).toBe(fingerprint)
    expect((await store.secrets.sessionToolTokenKey()).toString('hex')).toBe(toolKey)
    expect(await store.secrets.get('integrations.linearApiKey')).toBe(LINEAR)
    expect(await store.secrets.identitySigningSecret({ create: false })).toBe(
      'FAKE-identity-signing-secret',
    )
    expect((await store.database.installationIdentity()).privateKey).toBe(installationKey)
    expect(await updateKey(store, dbPath, keyPath)).toEqual(update)
    // A second run changes nothing.
    await runSealJobs(store)
    expect([
      ...(await rows(dbPath, 'workspace_secrets')),
      ...(await rows(dbPath, 'server_secrets')),
    ]).toEqual(all)
  })

  // Acceptance 2.
  it('a session tool token made before its key was sealed still verifies after the job', async () => {
    const { dbPath, keyPath } = place()
    await close(await openAt(dbPath, keyPath))
    await plant(dbPath, 'workspace_secrets', {
      'sessionTools.tokenKey': randomBytes(32).toString('hex'),
    })
    const store = await openAt(dbPath, keyPath)
    const tokens = new SessionToolTokens({
      sessionToolTokens: store.sessionToolTokens,
      secrets: store.secrets,
    })
    const sessionId = asSessionId('ses_sealed-token')
    const token = await tokens.tokenFor(sessionId)
    await runSealJobs(store)
    const row = (await rows(dbPath, 'workspace_secrets')).find(
      (r) => r.key === 'sessionTools.tokenKey',
    )
    expect(row?.value).toMatch(/^vault:v1:/)
    expect(await tokens.sessionOf(token)).toBe(sessionId)
    // The key derives the same token again: the stored row's hash still matches.
    expect(await tokens.tokenFor(sessionId)).toBe(token)
  })

  // Acceptance 5.
  it('with the vault key file missing a sealed install secret is never returned, and the failure names the vault state', async () => {
    const { dbPath, keyPath } = place()
    const first = await openAt(dbPath, keyPath)
    await first.secrets.identitySigningSecret()
    // The workspace's vault gets its data key too, so it is locked, not empty, without the file.
    await first.secrets.sessionToolTokenKey()
    await runSealJobs(first)
    await close(first)
    rmSync(keyPath)

    const store = await openAt(dbPath, keyPath)
    const refusal = await store.database.installationIdentity().catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(SealedSecretUnavailableError)
    expect((refusal as Error).message).toContain('the vault is locked')
    expect((refusal as Error).message).toContain(keyPath)
    expect((refusal as Error).message).toContain('Restore it from your backup')
    await expect(store.secrets.identitySigningSecret({ create: false })).rejects.toBeInstanceOf(
      SealedSecretUnavailableError,
    )
    await expect(store.secrets.sessionToolTokenKey()).rejects.toBeInstanceOf(VaultLockedError)
    // Nothing was replaced: no new key file, no new identity secret.
    expect(existsSync(keyPath)).toBe(false)
  })

  it('a vault reset deletes the sealed internal keys and the tool tokens they derived', async () => {
    const { dbPath, keyPath } = place()
    const store = await openAt(dbPath, keyPath)
    const tokens = new SessionToolTokens({
      sessionToolTokens: store.sessionToolTokens,
      secrets: store.secrets,
    })
    const sessionId = asSessionId('ses_reset-token')
    const token = await tokens.tokenFor(sessionId)
    const before = await store.secrets.sessionToolTokenKey()
    await store.vault.reset()
    expect(await tokens.sessionOf(token)).toBeUndefined()
    expect(await store.secrets.sessionToolTokenKey()).not.toEqual(before)
    expect(await tokens.tokenFor(sessionId)).not.toBe(token)
  })
})
