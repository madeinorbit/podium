// workspace-scoped (POD-6959)
/**
 * SERVER-OWNED SECRETS AT REST — the keyed store ADR 1 D6 asks for (POD-419).
 *
 * The material used to be three nested objects inside the `meta['settings']`
 * JSON blob, interleaved with preferences and served whole to every client that
 * read them. `20260730224810_server-secret-store` lifted it here and removed it
 * there.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS REPOSITORY DELIBERATELY DOES NOT HAVE
 * ---------------------------------------------------------------------------
 *
 * No `getAllAsBlob()`, and no method returning `Record<ServerSecretKey, string>`.
 * A single accessor handing back every secret in one object is how the material
 * gets back into a blob that something then serialises — which is the defect
 * this issue exists to remove, re-created one layer down. Each consumer names
 * the ONE key it needs, at the moment it needs it, and
 * `audit-client-secrets.ts` counts those call sites.
 *
 * The presence projection is the only bulk read, and it carries no values by
 * construction ({@link SecretPresenceWire} is a different shape, not a `pick`).
 *
 * ---------------------------------------------------------------------------
 * ABSENCE IS THE ROW BEING ABSENT
 * ---------------------------------------------------------------------------
 *
 * There is no `''` spelling of "not configured" here (POD-418 removed it at the
 * model; this removes it at rest). {@link clear} DELETEs, {@link get} returns
 * `undefined`, and `ServerSecret.value` is `.min(1)` — so a caller cannot write
 * a blank and a reader cannot mistake one for a configured secret.
 *
 * ---------------------------------------------------------------------------
 * ONE WORKSPACE'S SECRETS, AND THE INSTALL'S (POD-7013, POD-6959 design 2.1)
 * ---------------------------------------------------------------------------
 *
 * The repository is built for one workspace. Its settings secrets, its
 * fingerprint key and its members' native login transfers are that workspace's
 * rows of `workspace_secrets`. The installation key and the identity signing
 * secret belong to the install: they stay in `server_secrets` (and `meta`), read
 * through global definitions, the same for every workspace.
 */

import { randomBytes } from 'node:crypto'
import { createLogger } from '@podium/logger'
import {
  type AssistantConnectionId,
  SERVER_SECRET_KEYS,
  type SecretPresenceWire,
  type ServerSecretKey,
} from '@podium/model'
import {
  type InstallSecretCodec,
  openInstallValue,
  sealInstallValue,
} from '@podium/runtime/install-vault'
import {
  INSTALLATION_META_KEY,
  INSTALLATION_PRIVATE_KEY,
  type InstallationIdentity,
  mintInstallationIdentity,
  parseInstallationIdentity,
} from '@podium/runtime/installation-identity'
import { UPDATE_SIGNING_KEY_SECRETS } from '@podium/runtime/update-signing-key'
import {
  ENVELOPE_PREFIX,
  envelopeOf,
  parseEnvelope,
  serverSecretBinding,
} from '@podium/runtime/vault-envelope'
import { type KeyProvider, rewrapDataKey } from '@podium/runtime/vault-key'
import { TRPCError } from '@trpc/server'
import { and, eq, sql } from 'drizzle-orm'
import { FINGERPRINT_SECRET_KEY } from '../fingerprint-key-import'
import { type Vault, VaultLockedError, type VaultState } from '../modules/credentials/vault'
import { SELF_HOSTED_CAPABILITIES, type ServerCapabilities } from '../server-mode'
import { captureWrite } from '../sync/capture-pg'
import type { SealedSecret, StoredVaultKey } from './credentials'
import type {
  GlobalQueries,
  StoreDb,
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import { inWorkspace, param, prepared, preparedGlobal, WORKSPACE } from './executor/sync-drizzle'

/** Internal key of the sign-in signing secret; not a settings secret. */
export const IDENTITY_SIGNING_SECRET_KEY = 'identity.signingSecret'

/** Internal key of the session tool token key (POD-7776); not a settings secret. */
export const SESSION_TOOL_TOKEN_SECRET_KEY = 'sessionTools.tokenKey'

/** Internal key of machine upload tokens (POD-9060); not a settings secret. */
export const MACHINE_UPLOAD_TOKEN_SECRET_KEY = 'machineUploads.tokenKey'

const log = createLogger('server:secrets')

/**
 * The settings secrets the credential vault seals (design §7: "the same primitive
 * covers two other server secrets"). Their rows hold an envelope, never the
 * plaintext; {@link ServerSecretsRepository.get} opens it for the callers that
 * always had the plaintext.
 */
export const VAULT_SEALED_SECRET_KEYS = [
  'integrations.linearApiKey',
] as const satisfies readonly ServerSecretKey[]

/**
 * Every row of `workspace_secrets` a server reads back, sealed under the workspace's data key
 * (POD-8454): the settings secrets above and the two internal keys. The `apiKeys.*` rows are
 * the legacy step's (they become credentials and are then destroyed); nothing writes a
 * `native-login-transfer:` row any more, and the boot sweep deletes an old one
 * (`native-login-transfer-sweep.ts`).
 */
export const SEALED_WORKSPACE_SECRET_KEYS = [
  ...VAULT_SEALED_SECRET_KEYS,
  FINGERPRINT_SECRET_KEY,
  SESSION_TOOL_TOKEN_SECRET_KEY,
  MACHINE_UPLOAD_TOKEN_SECRET_KEY,
] as const

/** The key an assistant's alerts are sent with (POD-9406), one row per connection. */
const assistantAlertKeyOf = (connection: AssistantConnectionId) =>
  `assistant-alert-key:${connection}`

const environmentPrefix = 'project-env:'
const projectKey = (repoId: string, owner: string | null) =>
  environmentPrefix + JSON.stringify([repoId, owner])

const isVaultSealedKey = (key: string): boolean =>
  (VAULT_SEALED_SECRET_KEYS as readonly string[]).includes(key)

/**
 * A sealed secret the server needs cannot be opened: the vault is locked, has no data key, or
 * its key was reset, or the stored value is plaintext where an envelope is required.
 * Names the vault's state and never carries the value.
 */
export class SealedSecretUnavailableError extends VaultLockedError {
  constructor(
    readonly key: string,
    readonly vaultState: VaultState,
    problem: string | null,
  ) {
    super(
      `The sealed secret ${key} cannot be opened: the vault is ${vaultState}.${problem ? ` ${problem}` : ''}`,
    )
    this.name = 'SealedSecretUnavailableError'
  }
}

/** Hosted has no legacy secret rows: neither a read nor the seal job may adopt plaintext. */
function requireSecretEnvelope(key: string, stored: string, vault: Vault | undefined): void {
  if (parseEnvelope(stored)) return
  throw new SealedSecretUnavailableError(
    key,
    vault?.state() ?? 'empty',
    'An authenticated vault envelope is required; plaintext secrets are not allowed.',
  )
}

/** The binding for a sealed server secret: the key name, so two rows cannot swap. */
const bindingFor = serverSecretBinding

// Every query this repository runs, prepared once per store [POD-6147].

// ---- the workspace's secrets: `workspace_secrets` ----

const keyIs = (t: StoreTables) =>
  inWorkspace(t.workspaceSecrets, eq(t.workspaceSecrets.key, param(t.workspaceSecrets.key, 'key')))

/** One secret's value by key: every workspace value read here, whichever key it names. */
const secretValue = prepared((db, t) =>
  db.select({ value: t.workspaceSecrets.value }).from(t.workspaceSecrets).where(keyIs(t)).prepare(),
)

const deleteSecret = prepared((db, t) => db.delete(t.workspaceSecrets).where(keyIs(t)).prepare())

const upsertSecret = prepared((db, t) =>
  db
    .insert(t.workspaceSecrets)
    .values({
      workspaceId: WORKSPACE,
      key: sql.placeholder('key'),
      value: sql.placeholder('value'),
      updatedAt: sql.placeholder('updatedAt'),
    })
    .onConflictDoUpdate({
      target: [t.workspaceSecrets.workspaceId, t.workspaceSecrets.key],
      set: { value: sql.placeholder('value'), updatedAt: sql.placeholder('updatedAt') },
    })
    .prepare(),
)

/** A first write that keeps a row already there: the fingerprint key is minted once. */
const insertSecretIfAbsent = prepared((db, t) =>
  db
    .insert(t.workspaceSecrets)
    .values({
      workspaceId: WORKSPACE,
      key: sql.placeholder('key'),
      value: sql.placeholder('value'),
      updatedAt: sql.placeholder('updatedAt'),
    })
    .onConflictDoNothing({ target: [t.workspaceSecrets.workspaceId, t.workspaceSecrets.key] })
    .prepare(),
)

/** Seal a row in place only while it still holds the plain value read: a write in between wins. */
const sealSecretIfUnchanged = prepared((db, t) =>
  db
    .update(t.workspaceSecrets)
    .set({ value: sql.placeholder('sealed') })
    .where(
      inWorkspace(
        t.workspaceSecrets,
        eq(t.workspaceSecrets.key, param(t.workspaceSecrets.key, 'key')),
        eq(t.workspaceSecrets.value, param(t.workspaceSecrets.value, 'plain')),
      ),
    )
    .prepare(),
)

const secretUpdatedAt = prepared((db, t) =>
  db
    .select({ updatedAt: t.workspaceSecrets.updatedAt })
    .from(t.workspaceSecrets)
    .where(keyIs(t))
    .prepare(),
)

const secretPresence = prepared((db, t) =>
  db
    .select({
      key: t.workspaceSecrets.key,
      value: t.workspaceSecrets.value,
      updatedAt: t.workspaceSecrets.updatedAt,
    })
    .from(t.workspaceSecrets)
    .where(inWorkspace(t.workspaceSecrets))
    .prepare(),
)

// ---- the install's secrets: `server_secrets` and `meta` ----

/** The identity signing secret, one per install. */
const identitySecretValue = preparedGlobal((db, t) =>
  db
    .select({ value: t.serverSecrets.value })
    .from(t.serverSecrets)
    .where(eq(t.serverSecrets.key, IDENTITY_SIGNING_SECRET_KEY))
    .prepare(),
)

/** The first identity signing secret; a row another process wrote first is kept. */
const insertIdentitySecretIfAbsent = preparedGlobal((db, t) =>
  db
    .insert(t.serverSecrets)
    .values({
      key: IDENTITY_SIGNING_SECRET_KEY,
      value: sql.placeholder('value'),
      updatedAt: sql.placeholder('updatedAt'),
    })
    .onConflictDoNothing({ target: t.serverSecrets.key })
    .prepare(),
)

/** One install secret's value by key. */
const installSecretValue = preparedGlobal((db, t) =>
  db
    .select({ value: t.serverSecrets.value })
    .from(t.serverSecrets)
    .where(eq(t.serverSecrets.key, param(t.serverSecrets.key, 'key')))
    .prepare(),
)

/** Every install secret's key and value: the seal job's scan. */
const installSecretRows = preparedGlobal((db, t) =>
  db
    .select({ key: t.serverSecrets.key, value: t.serverSecrets.value })
    .from(t.serverSecrets)
    .prepare(),
)

/** Seal an install row in place only while it still holds the plain value read. */
const sealInstallSecretIfUnchanged = preparedGlobal((db, t) =>
  db
    .update(t.serverSecrets)
    .set({ value: sql.placeholder('sealed') })
    .where(
      and(
        eq(t.serverSecrets.key, param(t.serverSecrets.key, 'key')),
        eq(t.serverSecrets.value, param(t.serverSecrets.value, 'plain')),
      ),
    )
    .prepare(),
)

/** The install's wrapped data key (POD-8454). */
const installVaultKeyRow = preparedGlobal((db, t) =>
  db
    .select({ keyId: t.installVaultKey.keyId, wrappedDataKey: t.installVaultKey.wrappedDataKey })
    .from(t.installVaultKey)
    .where(eq(t.installVaultKey.id, 1))
    .prepare(),
)

/** The install's first data key; a row another process stored first is kept. */
const insertInstallVaultKey = preparedGlobal((db, t) =>
  db
    .insert(t.installVaultKey)
    .values({
      id: 1,
      keyId: sql.placeholder('keyId'),
      wrappedDataKey: sql.placeholder('wrapped'),
      createdAt: sql.placeholder('now'),
    })
    .onConflictDoNothing({ target: t.installVaultKey.id })
    .prepare(),
)

const replaceInstallVaultKeyWrap = preparedGlobal((db, t) =>
  db
    .update(t.installVaultKey)
    .set({ keyId: sql.placeholder('keyId'), wrappedDataKey: sql.placeholder('wrapped') })
    .where(
      and(
        eq(t.installVaultKey.id, 1),
        eq(t.installVaultKey.keyId, sql.placeholder('oldKeyId')),
        eq(t.installVaultKey.wrappedDataKey, sql.placeholder('oldWrapped')),
      ),
    )
    .returning({ id: t.installVaultKey.id })
    .prepare(),
)

const installationMetadata = preparedGlobal((db, t) =>
  db
    .select({ key: t.meta.key })
    .from(t.meta)
    .where(eq(t.meta.key, INSTALLATION_META_KEY))
    .prepare(),
)

const insertInstallationMetadataIfAbsent = preparedGlobal((db, t) =>
  captureWrite(
    db
      .insert(t.meta)
      .values({ key: INSTALLATION_META_KEY, value: sql.placeholder('metadata') })
      .onConflictDoNothing({ target: t.meta.key })
      .returning({ key: t.meta.key }),
  ).prepare(),
)

const insertInstallationKeyIfAbsent = preparedGlobal((db, t) =>
  db
    .insert(t.serverSecrets)
    .values({
      key: INSTALLATION_PRIVATE_KEY,
      value: sql.placeholder('value'),
      updatedAt: sql.placeholder('updatedAt'),
    })
    .onConflictDoNothing({ target: t.serverSecrets.key })
    .returning({ key: t.serverSecrets.key })
    .prepare(),
)

// Both tables call the column `value`; explicit aliases keep the executor's
// named-row adapter from collapsing them before Drizzle decodes the result.
export const installationRow = preparedGlobal((db, t) =>
  db
    .select({
      metadata: sql<string>`${t.meta.value}`.as('installation_metadata'),
      privateKey: sql<string>`${t.serverSecrets.value}`.as('installation_private_key'),
    })
    .from(t.meta)
    .innerJoin(t.serverSecrets, eq(t.serverSecrets.key, INSTALLATION_PRIVATE_KEY))
    .where(eq(t.meta.key, INSTALLATION_META_KEY))
    .prepare(),
)

/**
 * The installation identity: one row of the database, the same in every workspace (POD-8102:
 * a process that holds no workspace reads it on the database's own handle).
 */
export async function readInstallationIdentity(
  db: Parameters<typeof installationRow>[0],
  open: (key: string, stored: string) => Promise<string>,
): Promise<InstallationIdentity> {
  // Aliased columns: see `installationRow`.
  const row = await installationRow(db).get()
  if (!row) throw new Error('installation identity is missing from the database')
  const privateKey = await open(INSTALLATION_PRIVATE_KEY, row.privateKey)
  return parseInstallationIdentity(
    'database',
    JSON.stringify({ ...JSON.parse(row.metadata), privateKey }),
  )
}

/**
 * The rows of `server_secrets` the install vault seals (POD-8454), each under the install's
 * own data key and bound to its key name. Not `updates.signingKeyAnchor`: it is the update
 * key's PUBLIC half, a trust anchor, and sealing it would only add a way to lose it.
 */
export const SEALED_INSTALL_SECRET_KEYS = [
  INSTALLATION_PRIVATE_KEY,
  UPDATE_SIGNING_KEY_SECRETS.key,
  IDENTITY_SIGNING_SECRET_KEY,
] as const

/**
 * THE INSTALL'S SECRETS (POD-8454): the rows of `server_secrets`, opened and sealed by the
 * install vault, a {@link Vault} over `install_vault_key` wrapped by the same outside key as
 * the workspaces' data keys. One per database, built by `StoreDatabase`. A value stored before
 * its key was sealed (plain text: a mint on the migration connection, an upgraded database)
 * reads as it is on self-hosted installs until the job `secrets.seal` seals it. Hosted refuses
 * plaintext. A sealed value that cannot be opened is never returned:
 * {@link SealedSecretUnavailableError} names the vault's state.
 */
export class InstallSecrets {
  private vault: Vault | undefined

  constructor(
    private readonly queries: GlobalQueries,
    private readonly capabilities: Pick<
      ServerCapabilities,
      'legacyPlaintextSecrets'
    > = SELF_HOSTED_CAPABILITIES,
  ) {}

  private get db(): StoreDb {
    return this.queries.db
  }

  /** The install vault's rows; a rewrap preserves its data key and every secret. */
  readonly keyStore = {
    readVaultKey: async (): Promise<StoredVaultKey | null> => {
      const row = await installVaultKeyRow(this.db).get()
      return row ? { keyId: row.keyId, wrapped: Buffer.from(row.wrappedDataKey, 'base64') } : null
    },
    insertVaultKeyIfAbsent: async (keyId: string, wrapped: Buffer): Promise<void> => {
      await this.queries.createOrJoinTransaction(async () => {
        await insertInstallVaultKey(this.db).run({
          keyId,
          wrapped: wrapped.toString('base64'),
          now: new Date().toISOString(),
        })
      })
    },
    deleteVaultKeyAndSecrets: async (): Promise<never> => {
      throw new Error('the install vault has no reset: restore its key file')
    },
  }

  /** Rotate only the outside wrap, with a compare-and-set against the row read. */
  async rewrapVaultKey(provider: KeyProvider): Promise<boolean> {
    const row = await this.keyStore.readVaultKey()
    if (!row) return false
    const next = await rewrapDataKey(row, provider)
    if (!next) return false
    return await this.queries.createOrJoinTransaction(async () => {
      const changed = await replaceInstallVaultKeyWrap(this.db).all({
        oldKeyId: row.keyId,
        oldWrapped: row.wrapped.toString('base64'),
        keyId: next.keyId,
        wrapped: next.wrapped.toString('base64'),
      })
      return changed.length === 1
    })
  }

  /** Set by the database once its install vault is open. */
  useVault(vault: Vault): void {
    this.vault = vault
  }

  /** The install vault; throws before the database opened it. */
  get installVault(): Vault {
    if (!this.vault) throw new Error('the install vault is opened with the database')
    return this.vault
  }

  /**
   * Mint a fresh install's identity only after its vault is open, storing the key sealed.
   * SQLite's legacy import already has one. Existing rows are never adopted or replaced;
   * concurrent mints keep the first committed pair through the metadata's unique key.
   */
  async ensureInstallationIdentity(): Promise<void> {
    if (await installationMetadata(this.db).get()) return
    const { privateKey, ...metadata } = mintInstallationIdentity()
    let value: string
    try {
      value = await this.seal(INSTALLATION_PRIVATE_KEY, privateKey)
    } catch (error) {
      if (
        !this.capabilities.legacyPlaintextSecrets ||
        !(error instanceof VaultLockedError) ||
        this.installVault.state() !== 'empty'
      )
        throw error
      log.warn('minted the installation key in plain text: the install vault cannot seal yet')
      value = privateKey
    }
    await this.queries.createOrJoinTransaction(async () => {
      const inserted = await insertInstallationMetadataIfAbsent(this.db).all({
        metadata: JSON.stringify(metadata),
      })
      if (inserted.length === 0) return
      const key = await insertInstallationKeyIfAbsent(this.db).all({
        value,
        updatedAt: metadata.createdAt,
      })
      if (key.length === 0) throw new Error('an installation key exists without its metadata')
    })
  }

  private requireStoredEnvelope(key: string, stored: string): void {
    if (
      !this.capabilities.legacyPlaintextSecrets &&
      (SEALED_INSTALL_SECRET_KEYS as readonly string[]).includes(key)
    )
      requireSecretEnvelope(key, stored, this.vault)
  }

  /** A stored value's plaintext; the returned immutable string cannot be wiped. */
  async open(key: string, stored: string): Promise<string> {
    this.requireStoredEnvelope(key, stored)
    const sealed = parseEnvelope(stored)
    if (!sealed) {
      if (stored.startsWith(ENVELOPE_PREFIX)) {
        throw new Error(`the stored envelope of ${key} is malformed`)
      }
      return stored
    }
    const vault = this.vault
    if (!vault) throw new SealedSecretUnavailableError(key, 'empty', 'The vault is not open yet.')
    await vault.refreshForKey(sealed.keyId)
    if (!vault.canOpen(sealed.keyId)) {
      const status = vault.loadedStatus()
      throw new SealedSecretUnavailableError(
        key,
        status.state,
        status.problem ??
          (status.state === 'ready'
            ? 'It was sealed under a data key the install vault does not hold.'
            : null),
      )
    }
    const plaintext = vault.open(bindingFor(key), sealed)
    try {
      return plaintext.toString('utf8')
    } finally {
      plaintext.fill(0)
    }
  }

  /** The envelope to store for `plaintext` under `key`; creates the data key on the first seal. */
  async seal(key: string, plaintext: string): Promise<string> {
    const buffer = Buffer.from(plaintext, 'utf8')
    try {
      return envelopeOf(await this.installVault.seal(bindingFor(key), buffer))
    } finally {
      buffer.fill(0)
    }
  }

  /**
   * A synchronous codec over the open install vault, for the update signing key's read-or-create
   * (`@podium/runtime/update-signing-key`), which decides inside one transaction of its own.
   * Readies the data key first, so its seal does not wait.
   */
  async codec(): Promise<InstallSecretCodec> {
    const vault = this.installVault
    // A locked vault still reads a row not sealed yet; a sealed one then fails naming the state.
    await vault.ready().catch((error: unknown) => {
      if (!(error instanceof VaultLockedError)) throw error
    })
    const dataKey = vault.exportDataKey()
    const status = vault.loadedStatus()
    return {
      state: status.state,
      open: (key, stored) => {
        this.requireStoredEnvelope(key, stored)
        return openInstallValue(dataKey, status.state, status.problem, key, stored)
      },
      seal: (key, plaintext) => {
        if (dataKey) return sealInstallValue(dataKey, key, plaintext)
        // An empty vault that cannot seal keeps the value plain, for the seal job to seal at the
        // next start that can (as `identitySigningSecret` does); a locked one refuses.
        if (!this.capabilities.legacyPlaintextSecrets || status.state !== 'empty') {
          throw new SealedSecretUnavailableError(key, status.state, status.problem)
        }
        log.warn('wrote an install secret in plain text: the install vault cannot seal yet', {
          key,
          problem: status.problem,
        })
        return plaintext
      },
    }
  }

  /** The installation identity, its private key opened. */
  async installationIdentity(): Promise<InstallationIdentity> {
    return await readInstallationIdentity(this.db, (key, stored) => this.open(key, stored))
  }

  /**
   * The sign-in signing secret, read or made on the first call (see
   * {@link ServerSecretsRepository.identitySigningSecret}); made sealed. An empty install vault
   * that cannot seal mints it plain, for the seal job to seal later (as
   * `ServerSecretsRepository.internalKey` explains).
   */
  async identitySigningSecret(opts: { create: boolean }): Promise<string | undefined> {
    const read = async () => {
      const row = await identitySecretValue(this.db).get()
      return row ? await this.open(IDENTITY_SIGNING_SECRET_KEY, row.value) : undefined
    }
    if (!opts.create) return await read()
    const existing = await read()
    if (existing !== undefined) return existing
    const plaintext = randomBytes(32).toString('base64url')
    let value: string
    try {
      value = await this.seal(IDENTITY_SIGNING_SECRET_KEY, plaintext)
    } catch (error) {
      if (
        !this.capabilities.legacyPlaintextSecrets ||
        !(error instanceof VaultLockedError) ||
        this.installVault.state() !== 'empty'
      )
        throw error
      log.warn(
        'minted the sign-in signing secret in plain text: the install vault cannot seal yet',
        {
          problem: this.installVault.loadedStatus().problem,
        },
      )
      value = plaintext
    }
    await this.queries.createOrJoinTransaction(async () => {
      await insertIdentitySecretIfAbsent(this.db).run({
        value,
        updatedAt: new Date().toISOString(),
      })
    })
    // Two first calls: the row the first wrote is the secret.
    const kept = await read()
    if (kept === undefined)
      throw new Error('the identity signing secret is missing from the database')
    return kept
  }

  /** Whether a row of {@link SEALED_INSTALL_SECRET_KEYS} is still stored as plain text. */
  async hasPlaintext(): Promise<boolean> {
    const sealedKeys = new Set<string>(SEALED_INSTALL_SECRET_KEYS)
    return (await installSecretRows(this.db).all()).some(
      (row) =>
        sealedKeys.has(row.key) &&
        (this.capabilities.legacyPlaintextSecrets
          ? !row.value.startsWith(ENVELOPE_PREFIX)
          : !parseEnvelope(row.value)),
    )
  }

  /**
   * Seal, in place, every row of {@link SEALED_INSTALL_SECRET_KEYS} still in plain text: the
   * install job `secrets.seal`'s work. A row is replaced only while it still holds the plain
   * value read; each is read back before it counts. Hosted leaves plaintext rows untouched
   * and warns with their key names only. Safe to repeat. Returns how many it sealed.
   */
  async sealInPlace(): Promise<number> {
    let count = 0
    for (const key of SEALED_INSTALL_SECRET_KEYS) {
      const row = await installSecretValue(this.db).get({ key })
      if (!row) continue
      if (!this.capabilities.legacyPlaintextSecrets) {
        if (!parseEnvelope(row.value)) {
          log.warn('refused to seal a server secret without a valid envelope', { key })
        }
        continue
      }
      if (row.value.startsWith(ENVELOPE_PREFIX)) continue
      const plain = row.value
      const envelope = await this.seal(key, plain)
      const written = await this.queries.createOrJoinTransaction(async () => {
        await sealInstallSecretIfUnchanged(this.db).run({ key, plain, sealed: envelope })
        return (await installSecretValue(this.db).get({ key }))?.value === envelope
      })
      if (!written) continue
      if ((await this.open(key, envelope)) !== plain) {
        throw new Error(`sealing ${key} did not read back`)
      }
      count += 1
    }
    return count
  }
}

export class ServerSecretsRepository {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner
  private vault: Vault | undefined
  private readonly unopenedReported = new Set<string>()

  /**
   * One workspace's queries: its secrets are that workspace's (POD-7013). The install's
   * secrets are the database's ({@link InstallSecrets}), reached through `install`.
   */
  constructor(
    queries: WorkspaceQueries,
    private readonly install: () => InstallSecrets,
    private readonly capabilities: Pick<
      ServerCapabilities,
      'legacyPlaintextSecrets'
    > = SELF_HOSTED_CAPABILITIES,
  ) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /** The query handle, resolved on every access so B1 changes this line and nothing else
   *  [POD-3221 spec rule 34a]. */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * The material for one key, or `undefined` when none is configured.
   *
   * The ONLY method that returns a secret value, and it takes exactly one key —
   * see the file comment. Every consumer that injects a credential calls this
   * at the moment of injection rather than holding a copy, so a rotation takes
   * effect on the next use rather than on the next restart.
   */
  /** Installation key is outside the settings-secret vocabulary and presence projection.
   * Read both rows in one statement so callers never observe mismatched halves. */
  async installationIdentity(): Promise<InstallationIdentity> {
    return await this.install().installationIdentity()
  }

  /**
   * The workspace's private MAC key of secret fingerprints; never included in
   * settings presence. The boot workspace's is imported at boot
   * (`fingerprint-key-import.ts`, which keeps a legacy key file's bytes); any
   * other workspace's is minted here on first use, once: a concurrent first use
   * keeps the row the other wrote. Authentication passes `create: false` to read
   * only: without a key no keyed pairing code could have been minted.
   */
  async fingerprintKey(opts: { create: false }): Promise<Buffer | undefined>
  async fingerprintKey(opts?: { create?: true }): Promise<Buffer>
  async fingerprintKey(opts: { create?: boolean } = {}): Promise<Buffer | undefined> {
    return await this.internalKey(FINGERPRINT_SECRET_KEY, opts.create !== false)
  }

  /**
   * The workspace's key of session tool tokens (POD-7776): the clear text of a session's token
   * is a keyed hash of its id and stored salt under this key, so the database holds only the
   * token's hash and a start can derive the clear text again. Never included in settings
   * presence; minted on first use, once: a concurrent first use keeps the row the other wrote.
   */
  async sessionToolTokenKey(): Promise<Buffer> {
    return await this.internalKey(SESSION_TOOL_TOKEN_SECRET_KEY)
  }

  /**
   * The workspace's key of machine upload tokens (POD-9060): a daemon's token for the upload
   * route is an HMAC under it, checked on every request and stored nowhere. Never included in
   * settings presence; minted on first use, once: a concurrent first use keeps the row the
   * other wrote.
   */
  async machineUploadTokenKey(): Promise<Buffer> {
    return await this.internalKey(MACHINE_UPLOAD_TOKEN_SECRET_KEY)
  }

  /**
   * A 32-byte internal key of the workspace, sealed by the vault (POD-8454): opened from its row,
   * or minted sealed on first use. The seal runs outside the writer; the insert keeps a row a
   * concurrent first use wrote, and the key read back from the row is the one returned. A row
   * written before the vault sealed it (plain hex) reads as it is on self-hosted installs
   * until the seal job seals it. Hosted refuses plaintext.
   * Throws {@link SealedSecretUnavailableError} when the row cannot be opened, and the vault's
   * refusal when a locked vault cannot seal a new key.
   *
   * An EMPTY vault that cannot seal (its key file unusable, say readable by others, before the
   * first data key exists) mints the key plain, as a start before the vault did: a self-hosted
   * server starts whatever state its key file is in (POD-6889). Nothing sealed exists to
   * conflict with it, and the seal job seals it at the next start that can.
   */
  private async internalKey(key: string): Promise<Buffer>
  private async internalKey(key: string, create: boolean): Promise<Buffer | undefined>
  private async internalKey(key: string, create = true): Promise<Buffer | undefined> {
    const row = await secretValue(this.db).get({ key })
    if (row) return Buffer.from(await this.openRequired(key, row.value), 'hex')
    if (!create) return undefined
    const vault = this.requireVault()
    const updatedAt = new Date().toISOString()
    const plaintext = randomBytes(32).toString('hex')
    try {
      await vault.sealAndStore(bindingFor(key), plaintext, (sealed) =>
        this.createOrJoinTransaction(async () => {
          await vault.assertCurrentKey(sealed.keyId)
          await insertSecretIfAbsent(this.db).run({ key, value: envelopeOf(sealed), updatedAt })
        }),
      )
    } catch (error) {
      if (
        !this.capabilities.legacyPlaintextSecrets ||
        !(error instanceof VaultLockedError) ||
        vault.state() !== 'empty'
      )
        throw error
      log.warn('minted an internal key in plain text: the vault cannot seal yet', {
        key,
        problem: vault.loadedStatus().problem,
      })
      await this.createOrJoinTransaction(async () => {
        await insertSecretIfAbsent(this.db).run({ key, value: plaintext, updatedAt })
      })
    }
    const kept = await secretValue(this.db).get({ key })
    if (!kept) throw new Error(`${key} is missing from the database`)
    return Buffer.from(await this.openRequired(key, kept.value), 'hex')
  }

  /**
   * The plaintext of a sealed row the server cannot do without. A plain row (from before the
   * seal job) is returned as it is only on self-hosted installs. Hosted refuses plaintext.
   * Only the temporary decrypted buffer can be wiped; the returned string cannot be.
   * A sealed row is opened under the data key it names, after
   * reading the key again if another process created it since this one opened its vault.
   */
  private async openRequired(key: string, value: string): Promise<string> {
    if (!this.capabilities.legacyPlaintextSecrets) requireSecretEnvelope(key, value, this.vault)
    const sealed = parseEnvelope(value)
    if (!sealed) {
      if (value.startsWith(ENVELOPE_PREFIX)) {
        throw new Error(`the stored envelope of ${key} is malformed`)
      }
      return value
    }
    const vault = this.vault
    if (!vault) throw new SealedSecretUnavailableError(key, 'empty', 'The vault is not open yet.')
    await vault.refreshForKey(sealed.keyId)
    if (!vault.canOpen(sealed.keyId)) {
      const status = vault.loadedStatus()
      throw new SealedSecretUnavailableError(
        key,
        status.state,
        status.problem ??
          (status.state === 'ready'
            ? 'It was sealed under a data key the vault no longer holds.'
            : null),
      )
    }
    const plaintext = vault.open(bindingFor(key), sealed)
    try {
      return plaintext.toString('utf8')
    } finally {
      plaintext.fill(0)
    }
  }

  private requireVault(): Vault {
    if (this.vault) return this.vault
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'The vault is not open, so this secret cannot be stored.',
    })
  }

  /**
   * The secret that signs sign-in cookie and bearer values (people and sign-in
   * specification, section 1.7): read, or made on the first call. It lives in
   * the database so that it moves with it on a server move, a backup and a
   * restore. Like the installation key it is outside the settings-secret
   * vocabulary and never part of presence().
   */
  async identitySigningSecret(opts: { create: false }): Promise<string | undefined>
  async identitySigningSecret(opts?: { create?: true }): Promise<string>
  async identitySigningSecret(opts: { create?: boolean } = {}): Promise<string | undefined> {
    // A store that cannot be written (transfer recovery, the Sync process, POD-7766) only
    // reads: no write transaction, which a read-only connection refuses to open. Sealed by the
    // install vault (POD-8454); a hosted server never calls this (its identity is the seam).
    return await this.install().identitySigningSecret({ create: opts.create !== false })
  }

  /** String consumers own their lifetime; wiping the decode buffer cannot wipe these strings. */
  async get(key: ServerSecretKey): Promise<string | undefined> {
    const row = await secretValue(this.db).get({ key })
    if (!row) return undefined
    return isVaultSealedKey(key) ? this.openSealed(key, row.value) : row.value
  }

  /** The vault that seals {@link VAULT_SEALED_SECRET_KEYS}; set by the store at boot. */
  useVault(vault: Vault): void {
    this.vault = vault
  }

  /**
   * A sealed key's plaintext. A row from before the vault (plain text) is
   * returned as it is on self-hosted installs until the job `secrets.seal` seals it. Hosted
   * refuses plaintext. A sealed row the vault cannot open
   * (locked, or reset) reads as absent, which every caller already treats as "not
   * configured"; it is reported once, without the value.
   */
  private async openSealed(key: string, value: string): Promise<string | undefined> {
    if (!this.capabilities.legacyPlaintextSecrets) requireSecretEnvelope(key, value, this.vault)
    const sealed = parseEnvelope(value)
    if (!sealed) return value.startsWith(ENVELOPE_PREFIX) ? undefined : value
    try {
      if (!this.vault) throw new Error('the vault is not open yet')
      await this.vault.refreshForKey(sealed.keyId)
      const plaintext = this.vault.open(bindingFor(key), sealed)
      try {
        // The buffer is ours to wipe; the string required by callers remains until GC.
        return plaintext.toString('utf8')
      } finally {
        plaintext.fill(0)
      }
    } catch (error) {
      if (!this.unopenedReported.has(key)) {
        this.unopenedReported.add(key)
        log.warn('a sealed server secret cannot be opened', {
          key,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      return undefined
    }
  }

  /** Seal outside the writer, then check the key under the same lock as reset. */
  private async storeSealed(key: string, value: string, updatedAt: string): Promise<void> {
    const vault = this.requireVault()
    await vault.sealAndStore(bindingFor(key), value, (sealed) =>
      this.createOrJoinTransaction(async () => {
        await vault.assertCurrentKey(sealed.keyId)
        await upsertSecret(this.db).run({ key, value: envelopeOf(sealed), updatedAt })
      }),
    )
  }

  /** The key an assistant's alerts are sent with; never plain, self-hosted included. */
  async assistantAlertKey(connection: AssistantConnectionId): Promise<string | undefined> {
    const key = assistantAlertKeyOf(connection)
    const stored = (await secretValue(this.db).get({ key }))?.value
    if (stored === undefined) return undefined
    requireSecretEnvelope(key, stored, this.vault)
    return await this.openRequired(key, stored)
  }

  /** Forget that key: one row, in the caller's transaction. */
  async deleteAssistantAlertKey(connection: AssistantConnectionId): Promise<void> {
    await deleteSecret(this.db).run({ key: assistantAlertKeyOf(connection) })
  }

  /**
   * Replace that key. Sealed outside the writer, so never inside a transaction; `decide` runs first
   * in the write transaction and refuses by throwing.
   */
  async setAssistantAlertKey(
    connection: AssistantConnectionId,
    value: string,
    decide: () => Promise<void>,
  ): Promise<void> {
    const key = assistantAlertKeyOf(connection)
    const vault = this.requireVault()
    await vault.sealAndStore(bindingFor(key), value, (sealed) =>
      this.createOrJoinTransaction(async () => {
        await decide()
        await vault.assertCurrentKey(sealed.keyId)
        const updatedAt = new Date().toISOString()
        await upsertSecret(this.db).run({ key, value: envelopeOf(sealed), updatedAt })
      }),
    )
  }

  /** One authenticated envelope per project and scope. No plaintext fallback, even on self-hosted installs. */
  async projectEnvironment(repoId: string, owner: string | null): Promise<Record<string, string>> {
    const key = projectKey(repoId, owner)
    return this.openProjectValues(key, (await secretValue(this.db).get({ key }))?.value)
  }

  private async openProjectValues(key: string, envelope?: string): Promise<Record<string, string>> {
    if (envelope === undefined) return {}
    requireSecretEnvelope(key, envelope, this.vault)
    return JSON.parse(await this.openRequired(key, envelope))
  }

  /** Open and seal outside the workspace writer. A concurrent edit gets one fresh merge. */
  async setProjectValue(
    repoId: string,
    owner: string | null,
    name: string,
    value: string | null,
    authorize: () => Promise<void>,
  ) {
    await authorize()
    const key = projectKey(repoId, owner)
    const vault = this.requireVault()
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = (await secretValue(this.db).get({ key }))?.value
      const values = await this.openProjectValues(key, before)
      if (value === null) delete values[name]
      else values[name] = value
      const encoded = JSON.stringify(values)
      if (Buffer.byteLength(encoded) > 65536 || Object.keys(values).length > 64)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'A project can have up to 64 values and 64 KiB in each scope.',
        })
      const save = (sealed?: SealedSecret) =>
        this.createOrJoinTransaction(async () => {
          await authorize()
          // The workspace write lock protects the compare and the write, including first insert.
          if ((await secretValue(this.db).get({ key }))?.value !== before) return false
          if (sealed) {
            await vault.assertCurrentKey(sealed.keyId)
            await upsertSecret(this.db).run({
              key,
              value: envelopeOf(sealed),
              updatedAt: new Date().toISOString(),
            })
          } else {
            await deleteSecret(this.db).run({ key })
          }
          return true
        })
      const saved =
        encoded === '{}' ? await save() : await vault.sealAndStore(bindingFor(key), encoded, save)
      if (saved) return
    }
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The project environment changed while saving. Try again.',
    })
  }

  /** Whether a row of {@link SEALED_WORKSPACE_SECRET_KEYS} is still stored as plain text. */
  async hasPlaintext(): Promise<boolean> {
    const sealedKeys = new Set<string>(SEALED_WORKSPACE_SECRET_KEYS)
    return (await secretPresence(this.db).all()).some(
      (row) =>
        sealedKeys.has(row.key) &&
        (this.capabilities.legacyPlaintextSecrets
          ? !row.value.startsWith(ENVELOPE_PREFIX)
          : !parseEnvelope(row.value)),
    )
  }

  /**
   * Seal, in place, every row of {@link SEALED_WORKSPACE_SECRET_KEYS} still stored as plain
   * text (rows written before the vault sealed them): the job `secrets.seal`'s work, and the
   * legacy step's before it compacts the file. Keeps each row's value bytes and `updated_at`.
   * A row is replaced only while it still holds the plain value read, so a write in between
   * wins; each sealed row is read back through the vault before it counts. Safe to repeat.
   * Hosted leaves plaintext rows untouched and warns with their key names only. Returns how
   * many rows it sealed.
   */
  async sealInPlace(): Promise<number> {
    let count = 0
    for (const key of SEALED_WORKSPACE_SECRET_KEYS) {
      const row = await secretValue(this.db).get({ key })
      if (!row) continue
      if (!this.capabilities.legacyPlaintextSecrets) {
        if (!parseEnvelope(row.value)) {
          log.warn('refused to seal a server secret without a valid envelope', { key })
        }
        continue
      }
      if (row.value.startsWith(ENVELOPE_PREFIX)) continue
      const vault = this.requireVault()
      const plain = row.value
      // The envelope this run wrote, or undefined when another write replaced the row first.
      const written = await vault.sealAndStore(bindingFor(key), plain, (sealed) =>
        this.createOrJoinTransaction(async () => {
          await vault.assertCurrentKey(sealed.keyId)
          const envelope = envelopeOf(sealed)
          await sealSecretIfUnchanged(this.db).run({ key, plain, sealed: envelope })
          const now = await secretValue(this.db).get({ key })
          return now?.value === envelope ? envelope : undefined
        }),
      )
      if (written === undefined) continue
      if ((await this.openRequired(key, written)) !== plain) {
        throw new Error(`sealing ${key} did not read back`)
      }
      count += 1
    }
    return count
  }

  /**
   * Vault reset: delete the rows sealed under the data key being deleted (they can no longer
   * open). The internal keys are minted again on their next use.
   */
  async clearSealed(): Promise<void> {
    for (const { key } of await secretPresence(this.db).all()) {
      if (key.startsWith(environmentPrefix)) await deleteSecret(this.db).run({ key })
    }
    for (const key of SEALED_WORKSPACE_SECRET_KEYS) {
      const row = await secretValue(this.db).get({ key })
      if (row?.value.startsWith(ENVELOPE_PREFIX)) {
        await deleteSecret(this.db).run({ key })
      }
    }
  }

  /** {@link get}, with the empty string for absent — for the several consumers
   *  whose downstream shape is a `string` and whose "not configured" test is
   *  already `!value`. Named so the substitution is visible at the call site. */
  async getOrEmpty(key: ServerSecretKey): Promise<string> {
    return (await this.get(key)) ?? ''
  }

  /**
   * Replace one secret. `updatedAt` is the rotation time POD-420 could only
   * return and not persist.
   *
   * A blank is a CLEAR, not a write of `''`: accepting one would put back the
   * ambiguity the keyed store exists to remove, and every caller that "clears by
   * writing empty" would then create a row that reads as configured.
   */
  async set(key: ServerSecretKey, value: string, updatedAt: string): Promise<void> {
    if (value === '') {
      await this.clear(key)
      return
    }
    if (isVaultSealedKey(key)) return this.storeSealed(key, value, updatedAt)
    await upsertSecret(this.db).run({ key, value, updatedAt })
  }

  async clear(key: ServerSecretKey): Promise<void> {
    await deleteSecret(this.db).run({ key })
  }

  /** When this key's secret was last replaced, or `undefined` when absent. */
  async updatedAt(key: ServerSecretKey): Promise<string | undefined> {
    const row = await secretUpdatedAt(this.db).get({ key })
    return row?.updatedAt
  }

  /**
   * The presence projection: one row per key in the closed vocabulary, ALWAYS
   * all of them, so "absent from the list" is never a third state a reader has
   * to distinguish from `present: false`.
   *
   * `fingerprint` is computed by the caller (it needs the server-held MAC key,
   * which is not this layer's business), so this returns it null and the service
   * fills it — see `SettingsService.secretPresenceList`.
   */
  async presence(): Promise<SecretPresenceWire[]> {
    const rows = await secretPresence(this.db).all()
    const byKey = new Map(rows.map((r) => [r.key, r]))
    return SERVER_SECRET_KEYS.map((key) => {
      const row = byKey.get(key)
      return {
        key,
        present: row !== undefined,
        fingerprint: null,
        updatedAt: row?.updatedAt ?? null,
      }
    })
  }
}
