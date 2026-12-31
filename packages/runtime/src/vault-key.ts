/**
 * THE VAULT'S OUTSIDE KEY (credential management design §7, "Encryption").
 *
 * Every secret Podium stores is encrypted under one random data key. The data key
 * is kept in the database itself, encrypted again ("wrapped") by an outside key
 * that never lives in the database or the state directory, so a copy of either
 * opens nothing.
 *
 * On a self-hosted server the outside key is a file with owner-only permissions:
 *
 *   $PODIUM_VAULT_KEY_FILE, else $XDG_CONFIG_HOME/podium/vault-<instance>.key,
 *   else ~/.config/podium/vault-<instance>.key
 *
 * The environment variable names a PATH (a mounted secret, say). The key itself
 * is never read from an environment value.
 *
 * This module is shared by the server and by a daemon that receives the server in
 * a transfer, so it reads and writes the wrapped data key's row on a raw handle.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SqlDatabase } from './sqlite/types'

const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const WRAPPED_KEY_BYTES = NONCE_BYTES + KEY_BYTES + TAG_BYTES
const WORKSPACE_WRAP_VERSION = 2
/** Authenticated data for a wrapped data key: a wrapped key cannot pass for anything else. */
const WRAP_AAD = Buffer.from('podium.vault.data-key.v1', 'utf8')

/** v2 adds one format byte before the nonce; the legacy key wrap is exactly 60 bytes. */
export const isWorkspaceWrappedDataKey = (wrapped: Buffer): boolean =>
  wrapped.length === WRAPPED_KEY_BYTES + 1 && wrapped[0] === WORKSPACE_WRAP_VERSION

function workspaceWrapAad(workspaceId: string): Buffer {
  return Buffer.from(`podium.vault.data-key.v2\0${workspaceId}`, 'utf8')
}

/** Where this instance's outside key lives. */
export function resolveVaultKeyPath(env: NodeJS.ProcessEnv, instance: string): string {
  const explicit = env.PODIUM_VAULT_KEY_FILE?.trim()
  if (explicit) return explicit
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const configRoot = xdg || join(env.HOME?.trim() || homedir(), '.config')
  return join(configRoot, 'podium', `vault-${instance}.key`)
}

/** What wraps and unwraps the data key. A file today; a keychain or key service later. */
export interface KeyProvider {
  /** The current outside key, used for every new wrap. Not secret. */
  readonly keyId: string
  /** Authenticate the workspace; omit only for the install vault. */
  wrap(k: Buffer, workspaceId?: string): Promise<Buffer>
  /** Select the persisted outside key and authenticate v2's workspace. Never retry v2 as v1. */
  unwrap(w: Buffer, keyId?: string, workspaceId?: string): Promise<Buffer>
}

export type VaultKeyProblem = 'missing' | 'permissions' | 'malformed' | 'unknown-key'

/** The outside key cannot be used. The message names the file and says what to do. */
export class VaultKeyError extends Error {
  constructor(
    readonly path: string,
    readonly reason: VaultKeyProblem,
    message: string,
  ) {
    super(message)
    this.name = 'VaultKeyError'
  }
}

function keyIdOf(key: Buffer): string {
  return `file:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

interface KeyRing {
  current: string
  currentKey: Buffer
  keys: Map<string, Buffer>
}

const singleKeyRing = (key: Buffer): KeyRing => {
  const current = keyIdOf(key)
  return { current, currentKey: key, keys: new Map([[current, key]]) }
}

/** Parse without ever including the input (or a JSON parser's message) in an error. */
function parseKeyRing(contents: string): KeyRing {
  const text = contents.trim()
  const value: unknown = text.startsWith('{') ? JSON.parse(text) : text
  let values: unknown[]
  if (typeof value === 'string') values = [value]
  else {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('invalid key ring')
    const ring = value as Record<string, unknown>
    if (Object.keys(ring).some((name) => name !== 'current' && name !== 'previous'))
      throw new Error('invalid key ring')
    if (ring.previous !== undefined && !Array.isArray(ring.previous))
      throw new Error('invalid key ring')
    values = [ring.current, ...((ring.previous ?? []) as unknown[])]
  }
  const keys = new Map<string, Buffer>()
  let complete = false
  try {
    for (const value of values) {
      if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=?$/.test(value))
        throw new Error('invalid outside key')
      const key = Buffer.from(value, 'base64')
      const id = keyIdOf(key)
      if (
        key.length !== KEY_BYTES ||
        key.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '') ||
        keys.has(id)
      ) {
        key.fill(0)
        throw new Error('invalid outside key')
      }
      keys.set(id, key)
    }
    const currentKey = keys.values().next().value
    if (!currentKey) throw new Error('invalid key ring')
    complete = true
    return { current: keyIdOf(currentKey), currentKey, keys }
  } finally {
    if (!complete) for (const key of keys.values()) key.fill(0)
  }
}

/** Provisioning validation, with no key bytes or parser diagnostics escaping. */
export function isVaultKeyFileContents(contents: string): boolean {
  try {
    const ring = parseKeyRing(contents)
    for (const key of ring.keys.values()) key.fill(0)
    return true
  } catch {
    return false
  }
}

/** Read and check an existing key file. Throws {@link VaultKeyError}. */
function readKeyFile(path: string): KeyRing {
  // Follows a symlink: a mounted secret is often one.
  const stat = statSync(path)
  if (!stat.isFile()) {
    throw new VaultKeyError(
      path,
      'malformed',
      `The vault key file ${path} is not a regular file. Restore the key file there, or point PODIUM_VAULT_KEY_FILE at it.`,
    )
  }
  // Windows has no such bits: every file there reads as 666. Its key lies in the user's own
  // profile, whose access list keeps other users out.
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new VaultKeyError(
      path,
      'permissions',
      `The vault key file ${path} can be read by other users (mode ${(stat.mode & 0o777).toString(8)}). Run: chmod 600 ${path}`,
    )
  }
  try {
    return parseKeyRing(readFileSync(path, 'utf8'))
  } catch {
    throw new VaultKeyError(
      path,
      'malformed',
      `The vault key file ${path} must hold a ${KEY_BYTES}-byte base64 key or a JSON key ring with current and previous base64 keys. Restore the original file or key ring.`,
    )
  }
}

/** Publish a complete owner-only key, adopting another creator's winning file. */
function createKeyFile(path: string): KeyRing {
  const dir = dirname(path)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const key = randomBytes(KEY_BYTES)
  const staging = mkdtempSync(join(dir, '.vault-key-'))
  try {
    const staged = join(staging, 'key')
    writeFileSync(staged, `${key.toString('base64')}\n`, { flag: 'wx', mode: 0o600 })
    // Linking publishes all bytes at once and refuses to replace an existing path.
    // A racing reader can therefore never see a newly created but still empty file.
    try {
      linkSync(staged, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      key.fill(0)
      return readKeyFile(path)
    }
    return singleKeyRing(key)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function seal(key: Buffer, plaintext: Buffer, workspaceId?: string): Buffer {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(workspaceId === undefined ? WRAP_AAD : workspaceWrapAad(workspaceId))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([
    workspaceId === undefined ? Buffer.alloc(0) : Buffer.from([WORKSPACE_WRAP_VERSION]),
    nonce,
    body,
    cipher.getAuthTag(),
  ])
}

function unseal(key: Buffer, wrapped: Buffer, workspaceId?: string): Buffer {
  const workspaceBound = isWorkspaceWrappedDataKey(wrapped)
  if (!workspaceBound && wrapped.length !== WRAPPED_KEY_BYTES)
    throw new Error('the wrapped data key format is invalid')
  // LEGACY(remove-after: 2027-05): accepts unbound workspace rows until vault.rewrap upgrades them; install wraps retain their workspace-independent v1 format.
  let aad: Buffer = WRAP_AAD
  if (workspaceBound) {
    if (workspaceId === undefined) throw new Error('the wrapped data key requires a workspace')
    aad = workspaceWrapAad(workspaceId)
  }
  const offset = workspaceBound ? 1 : 0
  const nonce = wrapped.subarray(offset, offset + NONCE_BYTES)
  const tag = wrapped.subarray(wrapped.length - TAG_BYTES)
  const body = wrapped.subarray(offset + NONCE_BYTES, wrapped.length - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()])
}

/** {@link KeyProvider} with synchronous calls: the file is read and the AES runs in process. */
export interface SyncKeyProvider {
  readonly keyId: string
  wrap(k: Buffer, workspaceId?: string): Buffer
  unwrap(w: Buffer, keyId?: string, workspaceId?: string): Buffer
}

/**
 * The outside key held in a file.
 *
 * An existing file is checked now: one that is not a regular file, is readable by
 * group or others, or does not hold a 32-byte key is refused with a message naming
 * it. A missing file is created (0600, in a 0700 directory when that is new) on the
 * first `wrap` only, which the vault calls only when it has no data key yet. An
 * `unwrap` against a missing file fails and creates nothing: a vault whose key is
 * lost must not silently get a new one. With `createIfMissing: false` (hosted), a
 * missing file fails immediately and this provider never creates a key.
 */
export function fileKeyProviderSync(
  path: string,
  options: { createIfMissing?: boolean } = {},
): SyncKeyProvider {
  let ring: KeyRing | null = existsSync(path) ? readKeyFile(path) : null
  const missing = (): VaultKeyError =>
    new VaultKeyError(
      path,
      'missing',
      options.createIfMissing === false
        ? `The vault key file ${path} is missing. Set PODIUM_VAULT_KEY_FILE to the shared key file provisioned for every hosted process. Automatic vault key creation is disabled.`
        : `The vault key file ${path} is missing. Restore it from your backup, or set PODIUM_VAULT_KEY_FILE to where it is.`,
    )
  if (!ring && options.createIfMissing === false) throw missing()
  return {
    get keyId() {
      return ring?.current ?? 'file:absent'
    },
    wrap(dataKey: Buffer, workspaceId?: string): Buffer {
      if (!ring) {
        if (existsSync(path)) ring = readKeyFile(path)
        else {
          if (options.createIfMissing === false) throw missing()
          ring = createKeyFile(path)
        }
      }
      return seal(ring.currentKey, dataKey, workspaceId)
    },
    unwrap(wrapped: Buffer, keyId?: string, workspaceId?: string): Buffer {
      if (!ring) {
        if (!existsSync(path)) throw missing()
        ring = readKeyFile(path)
      }
      const key = ring.keys.get(keyId ?? ring.current)
      if (!key)
        throw new VaultKeyError(
          path,
          'unknown-key',
          `The vault key file ${path} does not include the outside key that wrapped this data key. Restore the key ring containing it.`,
        )
      return unseal(key, wrapped, workspaceId)
    },
  }
}

/** {@link fileKeyProviderSync} behind the vault's asynchronous {@link KeyProvider}. */
export async function fileKeyProvider(
  path: string,
  options: { createIfMissing?: boolean } = {},
): Promise<KeyProvider> {
  const provider = fileKeyProviderSync(path, options)
  return {
    get keyId() {
      return provider.keyId
    },
    wrap: async (dataKey, workspaceId) => provider.wrap(dataKey, workspaceId),
    unwrap: async (wrapped, keyId, workspaceId) => provider.unwrap(wrapped, keyId, workspaceId),
  }
}

/** A rewrap preserves the data key and wipes its temporary plaintext even on failure. */
export async function rewrapDataKey(
  row: { keyId: string; wrapped: Buffer },
  provider: KeyProvider,
  workspaceId?: string,
): Promise<{ keyId: string; wrapped: Buffer } | null> {
  if (
    row.keyId === provider.keyId &&
    (workspaceId === undefined || isWorkspaceWrappedDataKey(row.wrapped))
  )
    return null
  const dataKey = await provider.unwrap(row.wrapped, row.keyId, workspaceId)
  try {
    if (dataKey.length !== KEY_BYTES) throw new Error('the stored data key has the wrong length')
    const wrapped = await provider.wrap(dataKey, workspaceId)
    return { keyId: provider.keyId, wrapped }
  } finally {
    dataKey.fill(0)
  }
}

interface WrappedRow {
  workspace_id: string
  key_id: string
  wrapped_data_key: string
}

/**
 * The rows of a self-hosted database's vault: one per workspace, and a self-hosted
 * database holds one workspace (POD-6959). A file holding more is not one this
 * whole-file tooling (the server transfer) may treat as one vault.
 */
function vaultRows(db: SqlDatabase): WrappedRow[] {
  const rows = db
    .prepare('SELECT workspace_id, key_id, wrapped_data_key FROM vault_key WHERE id = 1')
    .all() as WrappedRow[]
  if (rows.length > 1) throw new Error("the database holds more than one workspace's vault")
  return rows
}

/** The wrapped data key as stored in `vault_key`, or null when the vault has none. */
export function readWrappedDataKey(
  db: SqlDatabase,
): { workspaceId: string; keyId: string; wrapped: Buffer } | null {
  const [row] = vaultRows(db)
  if (!row) return null
  return {
    workspaceId: row.workspace_id,
    keyId: row.key_id,
    wrapped: Buffer.from(row.wrapped_data_key, 'base64'),
  }
}

/**
 * Wrap `dataKey` under `provider` and store it as the vault's one data key row: the
 * row of the database's one workspace, the one its vault already names or, with
 * none yet, the one its change feed names.
 */
export async function writeWrappedDataKey(
  db: SqlDatabase,
  provider: KeyProvider,
  dataKey: Buffer,
): Promise<void> {
  const [existing] = vaultRows(db)
  const workspaceId =
    existing?.workspace_id ??
    (
      db.prepare('SELECT workspace_id FROM sync_feed ORDER BY workspace_id LIMIT 2').all() as {
        workspace_id: string
      }[]
    ).reduce<string | undefined>((only, row, i) => {
      if (i > 0) throw new Error("the database holds more than one workspace's feed")
      return row.workspace_id ?? only
    }, undefined)
  if (workspaceId === undefined) throw new Error('the database has no workspace to hold a vault')
  const wrapped = await provider.wrap(dataKey, workspaceId)
  db.prepare(
    `INSERT INTO vault_key (workspace_id, id, key_id, wrapped_data_key, created_at) VALUES (?, 1, ?, ?, ?)
     ON CONFLICT (workspace_id, id) DO UPDATE SET key_id = excluded.key_id,
       wrapped_data_key = excluded.wrapped_data_key, created_at = excluded.created_at`,
  ).run(workspaceId, provider.keyId, wrapped.toString('base64'), new Date().toISOString())
}

/**
 * Proof that a party holds the data key, bound to one transfer: HMAC-SHA256 of the
 * transfer id under the data key, in hex. Reveals nothing about the key.
 */
export function vaultCheckValue(dataKey: Buffer, transferId: string): string {
  return createHmac('sha256', dataKey).update(`podium.vault.check\0${transferId}`).digest('hex')
}
