/**
 * THE SCRUB OF A PRIMARY COPY (POD-9045 (B)): run once on the COPY's podium.db, on the test host,
 * before its first snapshot. Never on a live instance: it refuses a database another process
 * has open for writing only by the copy's own lock, so the caller runs it with the copy stopped.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/copy-scrub.ts \
 *     <podium.db> <old outside key file> <new outside key file>
 *
 * Secrets: every value the workspace vault seals is opened under the copy's old data key and
 * replaced by a DUMMY of the same shape and length (JSON keeps its keys, every string leaf and
 * every other value keeps its character classes), sealed under a FRESH data key wrapped by a
 * FRESH outside key. The old key file is not needed afterwards: the caller deletes it. The
 * install's own secrets (Connect identity, update signing key and anchor, identity signing
 * secret) and the install vault are cleared; the copy mints new ones at its first boot.
 * Hashes of tokens and codes become random values of the same shape, so no real machine,
 * browser or code is ever honoured by the copy or by what it moves.
 *
 * Reach: ntfy topics are cleared, the notification e-mail and every invited address become
 * example.com addresses, provider-login addresses (in JSON and in the usage windows) become
 * example.com addresses (one per real address),
 * sign-in sessions and carried sign-ins are deleted, every automation is disabled.
 *
 * Prints counts by table and column only, never a value.
 */
import { Database } from 'bun:sqlite'
import { randomBytes, randomInt } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  envelopeOf,
  openWithDataKey,
  parseEnvelope,
  type SealedSecret,
  sealWithDataKey,
  serverSecretBinding,
  vaultDataKeyId,
} from '@podium/runtime/vault-envelope'
import { fileKeyProviderSync, readWrappedDataKey } from '@podium/runtime/vault-key'

const [dbPath, oldKeyPath, newKeyPath] = process.argv.slice(2)
if (!dbPath || !oldKeyPath || !newKeyPath) {
  console.error('usage: copy-scrub.ts <podium.db> <old outside key file> <new outside key file>')
  process.exit(2)
}
if (existsSync(newKeyPath)) throw new Error('the new outside key file exists already')

const counts: Record<string, number> = {}
const count = (what: string, n = 1) => {
  counts[what] = (counts[what] ?? 0) + n
}

// ---- dummies ----

const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const UPPER = LOWER.toUpperCase()
const DIGIT = '0123456789'
const HEX = '0123456789abcdef'
const pick = (set: string) => set[randomInt(set.length)] as string

/** The same length and character classes; a hex string stays hex. */
export function dummyString(value: string): string {
  if (/^[0-9a-f]+$/.test(value) && value.length >= 16)
    return Array.from(value, () => pick(HEX)).join('')
  if (/^[0-9A-F]+$/.test(value) && value.length >= 16)
    return Array.from(value, () => pick(HEX.toUpperCase())).join('')
  return Array.from(value, (c) =>
    c >= 'a' && c <= 'z'
      ? pick(LOWER)
      : c >= 'A' && c <= 'Z'
        ? pick(UPPER)
        : c >= '0' && c <= '9'
          ? pick(DIGIT)
          : c,
  ).join('')
}

function dummyJson(value: unknown): unknown {
  if (typeof value === 'string') return dummyString(value)
  if (Array.isArray(value)) return value.map(dummyJson)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, dummyJson(v)]))
  return value
}

/** A secret's dummy: JSON keeps its shape, anything else its classes. */
function dummySecret(plaintext: Buffer): Buffer {
  const text = plaintext.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(plaintext)) return randomBytes(plaintext.length)
  try {
    const parsed = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object')
      return Buffer.from(JSON.stringify(dummyJson(parsed)), 'utf8')
  } catch {}
  return Buffer.from(dummyString(text), 'utf8')
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
// One dummy per real address, so rows that named the same address still name the same one.
const addresses = new Map<string, string>()
const exampleAddress = (address: string) => {
  const real = address.toLowerCase()
  let dummy = addresses.get(real)
  if (!dummy) addresses.set(real, (dummy = `person${addresses.size + 1}@example.com`))
  return dummy
}
const scrubAddresses = (text: string) => text.replace(EMAIL, exampleAddress)

// ---- the database ----

const db = new Database(dbPath)
db.exec('PRAGMA foreign_keys = OFF')
const tableExists = (name: string) =>
  db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
const columnsOf = (table: string) =>
  (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)

const vault = readWrappedDataKey(db as never)
if (!vault) throw new Error('the copy has no workspace vault')
const workspaceId = vault.workspaceId
const oldKey = fileKeyProviderSync(oldKeyPath, { createIfMissing: false }).unwrap(
  vault.wrapped,
  vault.keyId,
  workspaceId,
)
const newDataKey = randomBytes(32)
const newProvider = fileKeyProviderSync(newKeyPath)
const oldId = vaultDataKeyId(oldKey)

function reseal(
  binding: { credentialId: string; type: string; version: number },
  sealed: SealedSecret,
  what: string,
): SealedSecret {
  if (sealed.keyId !== oldId) throw new Error(`${what}: a value is sealed under another data key`)
  const plaintext = openWithDataKey(oldKey, { ...binding, workspaceId }, sealed)
  try {
    const dummy = dummySecret(plaintext)
    count(`${what} (same length: ${dummy.length === plaintext.length})`)
    return sealWithDataKey(newDataKey, { ...binding, workspaceId }, dummy)
  } finally {
    plaintext.fill(0)
  }
}

db.transaction(() => {
  // Workspace vault: workspace_secrets (envelopes) and credential_secrets (parts, base64).
  for (const row of db.query('SELECT key, value FROM workspace_secrets').all() as {
    key: string
    value: string
  }[]) {
    const sealed = parseEnvelope(row.value)
    if (!sealed) {
      // Not sealed: a finding for the real move (the package refuses it). Sealed as a dummy here.
      count('workspace_secrets.value UNSEALED at the source')
      const dummy = dummySecret(Buffer.from(row.value, 'utf8'))
      db.query('UPDATE workspace_secrets SET value = ? WHERE key = ?').run(
        envelopeOf(
          sealWithDataKey(newDataKey, { ...serverSecretBinding(row.key), workspaceId }, dummy),
        ),
        row.key,
      )
      continue
    }
    const next = reseal(serverSecretBinding(row.key), sealed, 'workspace_secrets.value')
    db.query('UPDATE workspace_secrets SET value = ? WHERE key = ?').run(envelopeOf(next), row.key)
  }
  if (tableExists('credential_secrets')) {
    const rows = db
      .query(
        'SELECT s.rowid AS rid, s.credential_id, s.version, s.ciphertext, s.nonce, s.key_id, c.type FROM credential_secrets s JOIN credentials c ON c.id = s.credential_id',
      )
      .all() as {
      rid: number
      credential_id: string
      version: number
      ciphertext: string
      nonce: string
      key_id: string
      type: string
    }[]
    for (const row of rows) {
      const next = reseal(
        { credentialId: row.credential_id, type: row.type, version: Number(row.version) },
        {
          ciphertext: Buffer.from(row.ciphertext, 'base64'),
          nonce: Buffer.from(row.nonce, 'base64'),
          keyId: row.key_id,
        },
        'credential_secrets.ciphertext',
      )
      db.query(
        'UPDATE credential_secrets SET ciphertext = ?, nonce = ?, key_id = ? WHERE rowid = ?',
      ).run(next.ciphertext.toString('base64'), next.nonce.toString('base64'), next.keyId, row.rid)
    }
    const orphans = (
      db
        .query(
          'SELECT count(*) AS n FROM credential_secrets WHERE credential_id NOT IN (SELECT id FROM credentials)',
        )
        .get() as { n: number }
    ).n
    if (orphans > 0) {
      db.query(
        'DELETE FROM credential_secrets WHERE credential_id NOT IN (SELECT id FROM credentials)',
      ).run()
      count('credential_secrets rows without a credential (deleted)', orphans)
    }
  }
  if (tableExists('chatgpt_sign_in_attempts')) {
    const n = db
      .query(
        'UPDATE chatgpt_sign_in_attempts SET sealed_ciphertext = NULL, sealed_nonce = NULL, sealed_key_id = NULL WHERE sealed_ciphertext IS NOT NULL',
      )
      .run().changes
    count('chatgpt_sign_in_attempts.sealed_* (cleared)', n)
  }
  // The new data key, wrapped by the new outside key, bound to the workspace.
  const wrapped = newProvider.wrap(newDataKey, workspaceId)
  db.query(
    'UPDATE vault_key SET key_id = ?, wrapped_data_key = ? WHERE workspace_id = ? AND id = 1',
  ).run(newProvider.keyId, wrapped.toString('base64'), workspaceId)
  count('vault_key.wrapped_data_key (fresh data key, fresh outside key)')

  // The install's own secrets: cleared, minted fresh at the copy's first boot.
  for (const key of [
    'installation.privateKey',
    'updates.signingKey',
    'updates.signingKeyAnchor',
    'identity.signingSecret',
  ]) {
    count(
      `server_secrets.value ${key} (cleared)`,
      db.query('DELETE FROM server_secrets WHERE key = ?').run(key).changes,
    )
  }
  count(
    'meta installation_identity (cleared)',
    db.query("DELETE FROM meta WHERE key = 'installation_identity'").run().changes,
  )
  if (tableExists('install_vault_key'))
    count('install_vault_key (cleared)', db.query('DELETE FROM install_vault_key').run().changes)
  const leftover = db
    .query("SELECT key FROM server_secrets WHERE value LIKE 'vault:v1:%'")
    .all() as { key: string }[]
  for (const { key } of leftover) {
    count(
      `server_secrets.value ${key} (sealed install value cleared)`,
      db.query('DELETE FROM server_secrets WHERE key = ?').run(key).changes,
    )
  }

  // Plaintext secrets and hashes: same-shape dummies.
  const dummyColumn = (table: string, column: string, opts: { where?: string } = {}) => {
    if (!tableExists(table) || !columnsOf(table).includes(column)) return
    const rows = db
      .query(
        `SELECT rowid AS rid, ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL AND ${column} != ''${opts.where ? ` AND ${opts.where}` : ''}`,
      )
      .all() as { rid: number; v: string }[]
    const update = db.query(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`)
    for (const row of rows)
      update.run(
        typeof row.v === 'string' ? dummyString(row.v) : randomBytes((row.v as Uint8Array).length),
        row.rid,
      )
    count(`${table}.${column} (dummy)`, rows.length)
  }
  dummyColumn('accounts', 'credential')
  dummyColumn('identity_account', 'password')
  dummyColumn('identity_account', 'access_token')
  dummyColumn('identity_account', 'refresh_token')
  dummyColumn('identity_account', 'id_token')
  dummyColumn('identity_one_time_code', 'code_hash')
  dummyColumn('identity_invitation', 'token_hash')
  dummyColumn('member_invites', 'token_hash')
  dummyColumn('user_credentials', 'password_hash')
  dummyColumn('machines', 'token_hash')
  dummyColumn('client_sessions', 'token_hash')
  dummyColumn('machine_pairing_codes', 'code_hash')
  dummyColumn('session_tool_tokens', 'salt')
  dummyColumn('session_tool_tokens', 'token_hash')

  const deleteAll = (table: string) => {
    if (tableExists(table))
      count(`${table} (rows deleted)`, db.query(`DELETE FROM ${table}`).run().changes)
  }
  deleteAll('identity_session')
  deleteAll('identity_verification')
  deleteAll('carried_sign_ins')

  // Reach: ntfy, the notification address, invited addresses, addresses inside JSON.
  if (tableExists('user_preferences')) {
    count(
      'user_preferences notifications.ntfyTopic (deleted)',
      db.query("DELETE FROM user_preferences WHERE key = 'notifications.ntfyTopic'").run().changes,
    )
    const rows = db
      .query("SELECT rowid AS rid, value FROM user_preferences WHERE key = 'notifications.email'")
      .all() as { rid: number; value: string }[]
    for (const row of rows)
      db.query('UPDATE user_preferences SET value = ? WHERE rowid = ?').run(
        scrubAddresses(String(row.value)),
        row.rid,
      )
    count('user_preferences notifications.email (example.com)', rows.length)
  }
  const addressColumn = (table: string, column: string) => {
    if (!tableExists(table) || !columnsOf(table).includes(column)) return
    const rows = db
      .query(`SELECT rowid AS rid, ${column} AS v FROM ${table} WHERE ${column} LIKE '%@%'`)
      .all() as { rid: number; v: string }[]
    const update = db.query(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`)
    for (const row of rows) update.run(scrubAddresses(String(row.v)), row.rid)
    count(`${table}.${column} (addresses to example.com)`, rows.length)
  }
  addressColumn('identity_invitation', 'email')
  addressColumn('identity_membership', 'invited_email')
  addressColumn('identity_membership_event', 'invited_email')
  addressColumn('member_invites', 'email')
  addressColumn('credentials', 'identity')
  addressColumn('credential_sign_in_attempts', 'outcome_json')
  addressColumn('machines', 'inventory_json')
  // Provider logins (harness::address) of the usage windows.
  addressColumn('quota_windows', 'account_key')

  if (tableExists('automations'))
    count(
      'automations.enabled (set 0)',
      db.query('UPDATE automations SET enabled = 0 WHERE enabled != 0').run().changes,
    )
})()

oldKey.fill(0)
newDataKey.fill(0)
db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
db.close()
console.log(JSON.stringify({ workspaceId, counts }, null, 1))
