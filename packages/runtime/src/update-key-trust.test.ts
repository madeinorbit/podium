import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type SqlDatabase } from './sqlite'
import { acceptsUpdateKeyRotation, trustDaemonUpdateKey } from './update-key-trust'
import {
  installSecretsAt,
  readOrCreateUpdateSigningKey,
  rotateUpdateSigningKey,
  type UpdateSigningKeyOptions,
} from './update-signing-key'

const dirs: string[] = []
const databases: SqlDatabase[] = []
function database(): SqlDatabase {
  const db = openDatabase(':memory:')
  db.exec(
    'CREATE TABLE server_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  )
  db.exec(
    'CREATE TABLE install_vault_key (id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1), key_id TEXT NOT NULL, wrapped_data_key TEXT NOT NULL, created_at TEXT NOT NULL)',
  )
  databases.push(db)
  return db
}

/** The install vault over a key file of the test's own (POD-8454): the key row is sealed. */
let keyPath = ''
const sealed = (opts: Omit<UpdateSigningKeyOptions, 'secrets'> = {}): UpdateSigningKeyOptions => ({
  ...opts,
  secrets: installSecretsAt(keyPath),
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-update-trust-'))
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  keyPath = join(temp(), 'vault.key')
})

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('update signing trust', () => {
  it('carries an offline daemon across every old-key-signed rotation', () => {
    const dir = database()
    const first = readOrCreateUpdateSigningKey(dir, sealed())
    rotateUpdateSigningKey(dir, sealed())
    const third = rotateUpdateSigningKey(dir, sealed())

    expect(
      (
        dir
          .prepare("SELECT value FROM server_secrets WHERE key = 'updates.signingKeyAnchor'")
          .get() as { value: string }
      ).value,
    ).toBe(first.publicKey)
    expect(third.rotations).toHaveLength(2)
    expect(acceptsUpdateKeyRotation(first.publicKey, third.publicKey, third.rotations)).toBe(true)
    expect(
      acceptsUpdateKeyRotation(first.publicKey, third.publicKey, [
        { ...third.rotations[0]!, signature: 'not-a-signature' },
        third.rotations[1]!,
      ]),
    ).toBe(false)
  })

  it('seals the private key in its row and keeps the public anchor plain (POD-8454)', () => {
    const db = database()
    const key = readOrCreateUpdateSigningKey(db, sealed())
    const row = (name: string) =>
      (db.prepare('SELECT value FROM server_secrets WHERE key = ?').get(name) as { value: string })
        .value
    expect(row('updates.signingKey')).toMatch(/^vault:v1:/)
    expect(row('updates.signingKey')).not.toContain(key.privateKey)
    expect(row('updates.signingKeyAnchor')).toBe(key.publicKey)
    expect(readOrCreateUpdateSigningKey(db, sealed({ allowCreate: false }))).toEqual(key)
    // Another key file opens nothing, and the failure names the install vault's state.
    keyPath = join(temp(), 'other.key')
    writeFileSync(keyPath, `${Buffer.alloc(32, 7).toString('base64')}\n`, { mode: 0o600 })
    expect(() => readOrCreateUpdateSigningKey(db, sealed({ allowCreate: false }))).toThrow(
      /the install vault is locked/,
    )
  })

  it('refuses to mint when durable fleet state says a key may already be pinned', () => {
    const dir = database()
    expect(() => readOrCreateUpdateSigningKey(dir, sealed({ allowCreate: false }))).toThrow(
      /refusing to mint a replacement/,
    )
  })

  it('detects a deleted private key through its durable public anchor', () => {
    const dir = database()
    const first = readOrCreateUpdateSigningKey(dir, sealed())
    expect(
      (
        dir
          .prepare("SELECT value FROM server_secrets WHERE key = 'updates.signingKeyAnchor'")
          .get() as { value: string }
      ).value,
    ).toBe(first.publicKey)

    dir.prepare("DELETE FROM server_secrets WHERE key = 'updates.signingKey'").run()
    expect(() => readOrCreateUpdateSigningKey(dir, sealed())).toThrow(
      /refusing to mint a replacement/,
    )

    const replacement = readOrCreateUpdateSigningKey(dir, sealed({ confirmNoPins: true }))
    expect(replacement.publicKey).not.toBe(first.publicKey)
    expect(
      (
        dir
          .prepare("SELECT value FROM server_secrets WHERE key = 'updates.signingKeyAnchor'")
          .get() as { value: string }
      ).value,
    ).toBe(replacement.publicKey)
  })

  it('replaces a pin only through the explicit local recovery function', () => {
    const dir = temp()
    writeFileSync(
      join(dir, 'daemon.json'),
      JSON.stringify({ machineId: 'machine-1', token: 'secret', updatePubkey: 'old' }),
    )
    const replacement = generateKeyPairSync('ed25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64')

    expect(trustDaemonUpdateKey(replacement, dir)).toMatch(/^SHA256:/)
    expect(JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8')).daemon).toEqual({
      machineId: 'machine-1',
      token: 'secret',
      updatePubkey: replacement,
    })
    expect(() => trustDaemonUpdateKey('not-a-key', dir)).toThrow()
  })
})
