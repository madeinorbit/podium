import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type InstallSecretCodec, openInstallVaultSync } from './install-vault'
import { resolveInstanceId } from './instance'
import { type MoveFacts, MoveStatement, moveStatementPayload } from './move-statement'
import { openDatabase, type SqlDatabase } from './sqlite'
import {
  acceptsUpdateKeyRotation,
  type UpdateKeyRotation,
  updateKeyRotationPayload,
  verifyUpdateKeyRotation,
} from './update-key-trust'
import { resolveVaultKeyPath } from './vault-key'

/** The one update-signing identity owned by this server instance. */
export interface UpdateSigningKey {
  /** PKCS#8 DER, base64 encoded. Server-only. */
  privateKey: string
  /** SPKI DER, base64 encoded. Safe to send to a pairing daemon. */
  publicKey: string
  /** Old-key-signed path by which an already-pinned daemon may reach this key. */
  rotations: UpdateKeyRotation[]
}

const FILE_NAME = 'update-signing-key.json'
const PUBLIC_ANCHOR_FILE_NAME = 'update-signing-key.pub'

function invalidKey(path: string): Error {
  return new Error(`invalid persisted update signing key at ${path}`)
}

function parsePersistedKey(path: string, raw: string): UpdateSigningKey {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) throw invalidKey(path)
    const candidate = value as {
      privateKey?: unknown
      publicKey?: unknown
      rotations?: unknown
    }
    if (typeof candidate.privateKey !== 'string' || candidate.privateKey.length === 0)
      throw invalidKey(path)
    if (typeof candidate.publicKey !== 'string' || candidate.publicKey.length === 0)
      throw invalidKey(path)

    // Do not silently accept a file whose public half no longer matches the private
    // half. Re-minting here would rotate the trust root on a damaged state directory.
    const privateKey = createPrivateKey({
      key: Buffer.from(candidate.privateKey, 'base64'),
      format: 'der',
      type: 'pkcs8',
    })
    const derivedPublicKey = createPublicKey(privateKey)
      .export({ format: 'der', type: 'spki' })
      .toString('base64')
    if (derivedPublicKey !== candidate.publicKey) throw invalidKey(path)

    const rotations = candidate.rotations ?? []
    if (!Array.isArray(rotations)) throw invalidKey(path)
    let previous: string | undefined
    const parsedRotations: UpdateKeyRotation[] = []
    for (const value of rotations) {
      if (typeof value !== 'object' || value === null) throw invalidKey(path)
      const rotation = value as Partial<UpdateKeyRotation>
      if (
        typeof rotation.from !== 'string' ||
        typeof rotation.to !== 'string' ||
        typeof rotation.signature !== 'string'
      )
        throw invalidKey(path)
      if (previous !== undefined && rotation.from !== previous) throw invalidKey(path)
      if (!verifyUpdateKeyRotation(rotation as UpdateKeyRotation)) throw invalidKey(path)
      parsedRotations.push(rotation as UpdateKeyRotation)
      previous = rotation.to
    }
    if (previous !== undefined && previous !== candidate.publicKey) throw invalidKey(path)
    return {
      privateKey: candidate.privateKey,
      publicKey: candidate.publicKey,
      rotations: parsedRotations,
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === `invalid persisted update signing key at ${path}`
    )
      throw error
    throw invalidKey(path)
  }
}

export function mintUpdateSigningKey(): UpdateSigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    rotations: [],
  }
}

const KEY = 'updates.signingKey'
const ANCHOR = 'updates.signingKeyAnchor'
const IMPORT_MARKER = 'update_signing_key_imported_v1'

function readSecret(db: SqlDatabase, name: string): string | undefined {
  return (
    db.prepare('SELECT value FROM server_secrets WHERE key = ?').get(name) as
      | { value: string }
      | undefined
  )?.value
}

function writeSecret(db: SqlDatabase, name: string, value: string): void {
  db.prepare(
    'INSERT INTO server_secrets (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(name, value, new Date().toISOString())
}

/**
 * The key's row is sealed by the install vault (POD-8454); the anchor is the key's PUBLIC half
 * and stays plain: sealing a trust anchor would only add a way to lose it.
 */
function readKey(db: SqlDatabase, secrets: InstallSecretCodec): string | undefined {
  const stored = readSecret(db, KEY)
  return stored === undefined ? undefined : secrets.open(KEY, stored)
}

function writeKey(db: SqlDatabase, secrets: InstallSecretCodec, value: string): void {
  writeSecret(db, KEY, secrets.seal(KEY, value))
}

/**
 * The install vault of this machine's instance, over `db`: the outside key file the instance's
 * server uses (`PODIUM_VAULT_KEY_FILE`, else the instance's default path). A command run
 * without a server (`podium update-key`) seals with it; it never creates the key file.
 */
export function instanceInstallSecrets(db: SqlDatabase): InstallSecretCodec {
  return openInstallVaultSync(
    db,
    resolveVaultKeyPath(process.env, resolveInstanceId(process.env)),
    {
      create: true,
    },
  )
}

/** The install vault of the database with the outside key at `keyPath`, creating both when absent. */
export function installSecretsAt(keyPath: string): (db: SqlDatabase) => InstallSecretCodec {
  return (db) => openInstallVaultSync(db, keyPath, { create: true, createKeyFile: true })
}

/** The codec, or how to make it once the database is open. */
export type UpdateKeySecrets = InstallSecretCodec | ((db: SqlDatabase) => InstallSecretCodec)

const codecFor = (db: SqlDatabase, secrets: UpdateKeySecrets): InstallSecretCodec =>
  typeof secrets === 'function' ? secrets(db) : secrets

function assertAnchor(anchor: string | undefined, key: UpdateSigningKey): void {
  if (
    anchor !== undefined &&
    anchor !== key.publicKey &&
    !acceptsUpdateKeyRotation(anchor, key.publicKey, key.rotations)
  ) {
    throw new Error('persisted update signing key does not match its public anchor')
  }
}

/** One-time upgrade, called only from the store's exclusive migration lane.
 * The committed marker makes database authority irreversible. The intermediate
 * phase lets a crash after commit finish deleting files without re-importing them.
 */
export function importUpdateSigningKey(db: SqlDatabase, dir: string): void {
  const marker = () =>
    (
      db.prepare('SELECT value FROM meta WHERE key = ?').get(IMPORT_MARKER) as
        | { value: string }
        | undefined
    )?.value
  if (marker() === 'complete') return
  const path = join(dir, FILE_NAME)
  const anchorPath = join(dir, PUBLIC_ANCHOR_FILE_NAME)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (marker() === undefined) {
      const raw = existsSync(path) ? readFileSync(path, 'utf8') : undefined
      const anchor = existsSync(anchorPath) ? readFileSync(anchorPath, 'utf8').trim() : undefined
      if (anchor === '') throw new Error('invalid update signing key anchor')
      if (raw !== undefined) {
        const key = parsePersistedKey(path, raw)
        assertAnchor(anchor, key)
        // On the migration connection no vault is open: the key is written plain and the job
        // `secrets.seal` seals it once a server's install vault is (POD-8454).
        const existing = readSecret(db, KEY)
        if (
          existing !== undefined &&
          JSON.stringify(parsePersistedKey(KEY, existing)) !== JSON.stringify(key)
        ) {
          throw new Error('update signing key import conflicts with database key')
        }
        assertAnchor(readSecret(db, ANCHOR), key)
        writeSecret(db, KEY, JSON.stringify(key))
        writeSecret(db, ANCHOR, anchor ?? key.publicKey)
      } else if (anchor !== undefined) {
        // Preserve evidence of a lost key; ordinary startup must not mint over a pin.
        writeSecret(db, ANCHOR, anchor)
      }
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(IMPORT_MARKER, 'files-pending')
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  rmSync(path, { force: true })
  rmSync(anchorPath, { force: true })
  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('complete', IMPORT_MARKER)
}

/** A directory addresses an existing, migrated installation database, never a key file. */
function withDatabase<T>(source: SqlDatabase | string, fn: (db: SqlDatabase) => T): T {
  if (typeof source !== 'string') return fn(source)
  const path = join(source, 'podium.db')
  if (!existsSync(path))
    throw new Error('update signing key requires an initialized installation database')
  const db = openDatabase(path)
  // Another server process may be writing the same file: wait for its write, as the other short
  // connections do, instead of failing the start with SQLITE_BUSY.
  db.exec('PRAGMA busy_timeout = 5000')
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** The two `server_secrets` rows the update signing key is kept in. */
export const UPDATE_SIGNING_KEY_SECRETS = Object.freeze({ key: KEY, anchor: ANCHOR })

/** The update signing key's stored values, as `server_secrets` holds them. */
export interface StoredUpdateSigningKey {
  readonly key?: string
  readonly anchor?: string
}

/**
 * The read-or-create rule over the stored values, with no database: the key, and the
 * values to write (only those that change). A store that cannot be read synchronously
 * (a Postgres store, POD-6994) reads the two rows, decides here and writes the result
 * in the same transaction, as {@link readOrCreateUpdateSigningKey} does on SQLite.
 */
export function decideUpdateSigningKey(
  stored: StoredUpdateSigningKey,
  opts: { allowCreate?: boolean; confirmNoPins?: boolean } = {},
): { readonly key: UpdateSigningKey; readonly write: StoredUpdateSigningKey } {
  const { key: raw, anchor } = stored
  if (raw !== undefined) {
    const key = parsePersistedKey(KEY, raw)
    if (!opts.confirmNoPins) {
      if (anchor === undefined)
        throw new Error('persisted update signing key is missing its public anchor')
      assertAnchor(anchor, key)
      return { key, write: {} }
    }
    return { key, write: { anchor: key.publicKey } }
  }
  if (opts.allowCreate === false || (anchor !== undefined && !opts.confirmNoPins)) {
    throw new Error(
      'refusing to mint a replacement update signing key: enrolled machines may still trust the missing key. Restore the installation database; if no machine ever pinned it, run `podium update-key initialize --confirm-no-pins`.',
    )
  }
  const key = mintUpdateSigningKey()
  return { key, write: { key: JSON.stringify(key), anchor: key.publicKey } }
}

/**
 * How the key is read and written: `secrets` opens and seals its row. A server passes its open
 * install vault; a command without one, {@link instanceInstallSecrets}.
 */
export interface UpdateSigningKeyOptions {
  allowCreate?: boolean
  confirmNoPins?: boolean
  secrets: UpdateKeySecrets
}

function readOrCreate(db: SqlDatabase, opts: UpdateSigningKeyOptions): UpdateSigningKey {
  const secrets = codecFor(db, opts.secrets)
  const { key, write } = decideUpdateSigningKey(
    { key: readKey(db, secrets), anchor: readSecret(db, ANCHOR) },
    opts,
  )
  if (write.key !== undefined) writeKey(db, secrets, write.key)
  if (write.anchor !== undefined) writeSecret(db, ANCHOR, write.anchor)
  return key
}

function transaction<T>(db: SqlDatabase, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Read or initialize the installation's key atomically in server_secrets. */
export function readOrCreateUpdateSigningKey(
  source: SqlDatabase | string,
  opts: UpdateSigningKeyOptions,
): UpdateSigningKey {
  return withDatabase(source, (db) => transaction(db, () => readOrCreate(db, opts)))
}

/**
 * A rotation from `key` to the public key `to`, signed with `key`'s private half: what a pinned
 * machine accepts (`acceptsUpdateKeyRotation`). A deliberate rotation signs one to its new key; a
 * server move signs one to its target's key (POD-9045). Only the signature leaves this function.
 */
export function signUpdateKeyRotation(
  key: Pick<UpdateSigningKey, 'privateKey' | 'publicKey'>,
  to: string,
): UpdateKeyRotation {
  return {
    from: key.publicKey,
    to,
    signature: signature(key, updateKeyRotationPayload(key.publicKey, to)),
  }
}

/** Where this server went, for its machines that were offline (POD-9199): the kind it is given. */
export function signMoveStatement<Facts extends MoveFacts>(
  key: Pick<UpdateSigningKey, 'privateKey'>,
  facts: Facts,
): Extract<MoveStatement, { kind: Facts['kind'] }> {
  const statement = { ...facts, signature: signature(key, moveStatementPayload(facts)) }
  return MoveStatement.parse(statement) as Extract<MoveStatement, { kind: Facts['kind'] }>
}

function signature(key: Pick<UpdateSigningKey, 'privateKey'>, payload: Buffer): string {
  const privateKey = createPrivateKey({
    key: Buffer.from(key.privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  return sign(null, payload, privateKey).toString('base64')
}

/** Deliberate rotation preserves the full old-key-signed path for offline pins. */
export function rotateUpdateSigningKey(
  source: SqlDatabase | string,
  opts: { secrets: UpdateKeySecrets },
): UpdateSigningKey {
  return withDatabase(source, (db) =>
    transaction(db, () => {
      const secrets = codecFor(db, opts.secrets)
      const current = readOrCreate(db, { allowCreate: false, secrets })
      const next = mintUpdateSigningKey()
      const rotation = signUpdateKeyRotation(current, next.publicKey)
      const rotated = { ...next, rotations: [...current.rotations, rotation] }
      writeKey(db, secrets, JSON.stringify(rotated))
      return rotated
    }),
  )
}
