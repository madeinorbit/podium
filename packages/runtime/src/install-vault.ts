/**
 * THE INSTALL VAULT (POD-8454): the data key that seals the install's own secrets, the rows
 * of `server_secrets` (the installation key, the update signing key, the sign-in signing
 * secret). It is one row of the install table `install_vault_key`, wrapped by the same outside
 * key as every workspace's data key (`./vault-key`), and it seals with the vault's format
 * (`./vault-envelope`), each secret bound to its key name.
 *
 * The server opens it with its vault (`apps/server`, `StoreDatabase.installVault`). This
 * module is the synchronous form, over a raw SQLite handle, for the code that reads or writes
 * an install secret without a server: the CLI (`podium setup`'s reachability check, `podium
 * update-key`), the update signing key on a SQLite store, and the server transfer, which
 * re-wraps the data key under the receiving machine's outside key.
 *
 * A value stored before its key was sealed (plain text) is read as it is until the job
 * `secrets.seal` seals it. A sealed value whose data key cannot be opened is never returned:
 * the failure names the install vault's state and what to do.
 */

import { randomBytes } from 'node:crypto'
import type { SqlDatabase } from './sqlite/types'
import {
  DATA_KEY_BYTES,
  ENVELOPE_PREFIX,
  envelopeOf,
  openWithDataKey,
  parseEnvelope,
  sealWithDataKey,
  serverSecretBinding,
  vaultDataKeyId,
} from './vault-envelope'
import { fileKeyProviderSync, type SyncKeyProvider } from './vault-key'

export type InstallVaultState = 'ready' | 'empty' | 'locked'

/** A sealed install secret cannot be opened, or a new one sealed. Never carries a value. */
export class InstallSecretUnavailableError extends Error {
  constructor(
    readonly key: string,
    readonly vaultState: InstallVaultState,
    problem: string | null,
  ) {
    super(
      `The install secret ${key} cannot be opened or sealed: the install vault is ${vaultState}.${problem ? ` ${problem}` : ''}`,
    )
    this.name = 'InstallSecretUnavailableError'
  }
}

/** Opens and seals install secrets with the install's data key. */
export interface InstallSecretCodec {
  readonly state: InstallVaultState
  /** A stored value's plaintext: a plain value as it is, an envelope opened. */
  open(key: string, stored: string): string
  /** The envelope to store for `plaintext`. */
  seal(key: string, plaintext: string): string
}

/** Whether a stored install value is sealed. */
export const isSealedInstallValue = (stored: string): boolean => stored.startsWith(ENVELOPE_PREFIX)

/**
 * The problem of a wrapped data key the outside key does not open: the file is not the one
 * the vault was created with.
 */
export function wrongInstallKeyProblem(keyPath: string): string {
  return `The vault key file ${keyPath} does not open the install's stored key; it is not the file the vault was created with. Restore the original file from your backup.`
}

/** Open a stored value with `dataKey` (null when the vault cannot open). */
export function openInstallValue(
  dataKey: Buffer | null,
  state: InstallVaultState,
  problem: string | null,
  key: string,
  stored: string,
): string {
  if (!isSealedInstallValue(stored)) return stored
  const sealed = parseEnvelope(stored)
  if (!sealed) throw new Error(`the stored envelope of ${key} is malformed`)
  if (!dataKey) throw new InstallSecretUnavailableError(key, state, problem)
  if (sealed.keyId !== vaultDataKeyId(dataKey)) {
    throw new InstallSecretUnavailableError(
      key,
      state,
      'It was sealed under a data key the install vault does not hold.',
    )
  }
  const plaintext = openWithDataKey(dataKey, serverSecretBinding(key), sealed)
  try {
    return plaintext.toString('utf8')
  } finally {
    plaintext.fill(0)
  }
}

/** Seal `plaintext` for the row `key` under `dataKey`. */
export function sealInstallValue(dataKey: Buffer, key: string, plaintext: string): string {
  const buffer = Buffer.from(plaintext, 'utf8')
  try {
    return envelopeOf(sealWithDataKey(dataKey, serverSecretBinding(key), buffer))
  } finally {
    buffer.fill(0)
  }
}

// ---- the row, on a raw SQLite handle ----

interface InstallVaultRow {
  key_id: string
  wrapped_data_key: string
}

/**
 * The install's wrapped data key, or null when it has none. A database its server has not
 * migrated yet has no table: it has no key either, so a reader (the CLI beside an older server)
 * still reads its plain values, and a seal still refuses at the write.
 */
export function readWrappedInstallDataKey(
  db: SqlDatabase,
): { keyId: string; wrapped: Buffer } | null {
  const table = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'install_vault_key'",
    )
    .get()
  if (!table) return null
  const row = db
    .prepare('SELECT key_id, wrapped_data_key FROM install_vault_key WHERE id = 1')
    .get() as InstallVaultRow | undefined
  if (!row) return null
  return { keyId: row.key_id, wrapped: Buffer.from(row.wrapped_data_key, 'base64') }
}

/** Store a wrapped data key, wrapped by the outside key `keyId`, as the install's, replacing one there. */
export function writeWrappedInstallDataKey(db: SqlDatabase, keyId: string, wrapped: Buffer): void {
  db.prepare(
    `INSERT INTO install_vault_key (id, key_id, wrapped_data_key, created_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET key_id = excluded.key_id,
       wrapped_data_key = excluded.wrapped_data_key, created_at = excluded.created_at`,
  ).run(keyId, wrapped.toString('base64'), new Date().toISOString())
}

/** Remove the install's data key row (a failed transfer puts back the copied one). */
export function restoreWrappedInstallDataKey(
  db: SqlDatabase,
  row: { keyId: string; wrapped: Buffer } | null,
): void {
  if (row === null) {
    db.prepare('DELETE FROM install_vault_key WHERE id = 1').run()
    return
  }
  db.prepare(
    `INSERT INTO install_vault_key (id, key_id, wrapped_data_key, created_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET key_id = excluded.key_id,
       wrapped_data_key = excluded.wrapped_data_key`,
  ).run(row.keyId, row.wrapped.toString('base64'), new Date().toISOString())
}

/**
 * The install vault of a SQLite database, synchronously. Reads the row now; unwraps it with
 * the outside key at `keyPath`. `create`: the first seal makes the data key when the database
 * has none (the outside key file is created only with `createKeyFile`).
 */
export function openInstallVaultSync(
  db: SqlDatabase,
  keyPath: string,
  options: { create?: boolean; createKeyFile?: boolean } = {},
): InstallSecretCodec {
  let dataKey: Buffer | null = null
  let problem: string | null = null
  let stored = readWrappedInstallDataKey(db)
  // An unwrap never creates the file; its missing-file message says to restore it.
  const unwrap = (row: { keyId: string; wrapped: Buffer }): void => {
    try {
      const key = fileKeyProviderSync(keyPath).unwrap(row.wrapped, row.keyId)
      if (key.length !== DATA_KEY_BYTES) throw new Error('the stored data key has the wrong length')
      dataKey = key
      problem = null
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      problem = message.includes(keyPath) ? message : wrongInstallKeyProblem(keyPath)
    }
  }
  if (stored) unwrap(stored)
  const state = (): InstallVaultState => (dataKey ? 'ready' : stored ? 'locked' : 'empty')
  return {
    get state() {
      return state()
    },
    open: (key, value) => openInstallValue(dataKey, state(), problem, key, value),
    seal: (key, plaintext) => {
      if (!dataKey && !stored && options.create === true) {
        const fresh = randomBytes(DATA_KEY_BYTES)
        let provider: SyncKeyProvider
        let wrapped: Buffer
        try {
          provider = fileKeyProviderSync(keyPath, {
            createIfMissing: options.createKeyFile === true,
          })
          wrapped = provider.wrap(fresh)
        } catch (error) {
          throw new InstallSecretUnavailableError(
            key,
            'empty',
            error instanceof Error ? error.message : String(error),
          )
        } finally {
          fresh.fill(0)
        }
        db.prepare(
          `INSERT INTO install_vault_key (id, key_id, wrapped_data_key, created_at) VALUES (1, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
        ).run(provider.keyId, wrapped.toString('base64'), new Date().toISOString())
        // Another process may have stored its key first: the stored row wins.
        stored = readWrappedInstallDataKey(db)
        if (stored) unwrap(stored)
      }
      if (!dataKey) {
        throw new InstallSecretUnavailableError(
          key,
          state(),
          problem ?? 'The install has no data key to seal with.',
        )
      }
      return sealInstallValue(dataKey, key, plaintext)
    },
  }
}
