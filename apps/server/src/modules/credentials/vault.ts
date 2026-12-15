/**
 * THE VAULT (credential management design §7, "Encryption").
 *
 * Every secret Podium holds is sealed here with AES-256-GCM under one random data
 * key, with a fresh 12-byte nonce per seal and the binding (workspace, credential id, type,
 * version) as authenticated data: a ciphertext moved to another row, passed off as
 * another type or replayed as another version does not open.
 *
 * The data key is stored in the database wrapped by the outside key
 * (`@podium/runtime/vault-key`), created at the first seal. Three states:
 *
 *  - `empty`: no data key yet. The first seal creates one.
 *  - `ready`: the data key is open.
 *  - `locked`: a data key is stored and the outside key is missing or does not
 *    open it (a restored database, a lost file). Nothing is sealed or opened,
 *    and no new key is created: replacing the key silently would orphan every
 *    stored secret. The way out is `podium vault reset --confirm`, or putting
 *    the key file back and restarting.
 *
 * `withSecret` lends its callback a plaintext Buffer and wipes that buffer when
 * the callback settles. Callers must not retain or copy it. Strings required by
 * provider APIs, parsed token sets and JSON frames cannot be wiped and remain
 * until garbage collection; this is not protection against process-memory access.
 */

import { createHmac, randomBytes } from 'node:crypto'
import type { CredentialId, WorkspaceId } from '@podium/model'
import {
  DATA_KEY_BYTES,
  openWithDataKey,
  type SecretBinding,
  sealWithDataKey,
  vaultDataKeyId,
} from '@podium/runtime/vault-envelope'
import type { KeyProvider } from '@podium/runtime/vault-key'
import { TRPCError } from '@trpc/server'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import {
  type CredentialRecord,
  type CredentialsRepository,
  type NewCredential,
  type SealedSecret,
  type StoredVaultKey,
  type VaultKeyCheck,
  VaultResetError,
} from '../../store/credentials'

export type { SecretBinding } from '@podium/runtime/vault-envelope'
export type { SealedSecret } from '../../store/credentials'

export type VaultState = 'ready' | 'empty' | 'locked'

export interface VaultStatus {
  /** Where the outside key is expected. */
  keyPath: string
  /** The outside key that wrapped the stored data key; null when the vault is empty. */
  keyId: string | null
  state: VaultState
  /** Why the outside key cannot be used, naming the file; null when it can. */
  problem: string | null
}

/** The rows the vault keeps; implemented by the store. */
export interface VaultKeyStore {
  readVaultKey(): Promise<StoredVaultKey | null>
  insertVaultKeyIfAbsent(keyId: string, wrapped: Buffer): Promise<void>
  /** Delete the data key and every secret sealed under it; returns the credentials
   *  that had one, now needing attention. */
  deleteVaultKeyAndSecrets(reason: string): Promise<CredentialId[]>
}

/** The vault cannot seal or open: locked, or its outside key is unusable. */
export class VaultLockedError extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'PRECONDITION_FAILED'
  }
  constructor(message: string) {
    super(message)
    this.name = 'VaultLockedError'
  }
}

/** A credential's secret cannot be handed out. Never carries the secret. */
export class SecretUnavailableError extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return this.reason === 'not-found' ? 'NOT_FOUND' : 'PRECONDITION_FAILED'
  }
  constructor(
    readonly credentialId: CredentialId,
    readonly reason: 'not-found' | 'revoked' | 'no-secret' | 'needs-attention',
    message: string,
  ) {
    super(message)
    this.name = 'SecretUnavailableError'
  }
}

const KEY_BYTES = DATA_KEY_BYTES
const RESET_REASON = 'vault-reset'
const dataKeyIdOf = vaultDataKeyId

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export class Vault implements VaultKeyCheck {
  private dataKey: Buffer | null = null
  private dataKeyId: string | null = null
  private stored: StoredVaultKey | null = null
  private provider: KeyProvider | null = null
  private problem: string | null = null
  private creating: Promise<void> | null = null
  private refreshing: Promise<void> | null = null
  private readonly refreshedKeys = new Set<string>()

  private constructor(
    private readonly keyPath: string,
    private readonly providerFactory: () => Promise<KeyProvider>,
    private readonly store: VaultKeyStore,
    private readonly workspaceId: WorkspaceId | undefined,
  ) {}

  /**
   * Open the vault. Never throws because of the outside key: a missing,
   * unreadable or wrong key leaves the vault `locked` (or `empty` and unable to
   * seal) with the reason in {@link status}, so the server starts regardless.
   */
  static async open(i: {
    keyPath: string
    provider: () => Promise<KeyProvider>
    store: VaultKeyStore
    /** Absent only for the install vault. Workspace identity comes from store composition. */
    workspaceId: WorkspaceId | undefined
  }): Promise<Vault> {
    const vault = new Vault(i.keyPath, i.provider, i.store, i.workspaceId)
    await vault.load()
    return vault
  }

  private async load(): Promise<void> {
    const stored = await this.store.readVaultKey()
    // A status check needs one database read. Reuse the provider and open key
    // while the row is unchanged, including when both snapshots are empty.
    if (
      this.provider &&
      ((!stored && !this.stored) ||
        (stored &&
          this.dataKey &&
          this.stored?.keyId === stored.keyId &&
          this.stored.wrapped.equals(stored.wrapped)))
    )
      return
    let provider: KeyProvider | null = null
    let problem: string | null = null
    let dataKey: Buffer | null = null
    try {
      provider = await this.providerFactory()
    } catch (error) {
      problem = messageOf(error)
    }
    if (stored && provider) {
      try {
        dataKey = await provider.unwrap(stored.wrapped, stored.keyId, this.workspaceId)
        if (dataKey.length !== KEY_BYTES)
          throw new Error('the stored data key has the wrong length')
      } catch (error) {
        dataKey = null
        problem = this.lockedProblem(error)
      }
    }
    // Publish together after the reads: opening a newly seen key must not clear
    // the key another synchronous seal/open is still using while we await I/O.
    this.dataKey?.fill(0)
    this.provider = provider
    this.stored = stored
    this.problem = problem
    this.dataKey = dataKey
    this.dataKeyId = dataKey ? dataKeyIdOf(dataKey) : null
  }

  /** Another process may have created or reset the key since this process booted. */
  async refreshForKey(keyId: string): Promise<void> {
    if (this.canOpen(keyId)) return
    if (this.refreshedKeys.has(keyId)) {
      await this.refreshing
      return
    }
    const previous = this.refreshing
    const refreshing = (async () => {
      await previous
      await this.creating
      if (this.canOpen(keyId) || this.refreshedKeys.has(keyId)) return
      this.refreshedKeys.add(keyId)
      await this.load()
    })()
    this.refreshing = refreshing
    try {
      await refreshing
    } finally {
      if (this.refreshing === refreshing) this.refreshing = null
    }
  }

  private lockedProblem(error: unknown): string {
    const message = messageOf(error)
    if (message.includes(this.keyPath)) return message
    return `The vault key file ${this.keyPath} does not open the stored key; it is not the file the vault was created with. Restore the original file.`
  }

  private adopt(stored: StoredVaultKey, dataKey: Buffer): void {
    if (dataKey.length !== KEY_BYTES) throw new Error('the stored data key has the wrong length')
    this.stored = stored
    this.dataKey = dataKey
    this.dataKeyId = dataKeyIdOf(dataKey)
    this.problem = null
  }

  state(): VaultState {
    if (this.dataKey) return 'ready'
    return this.stored ? 'locked' : 'empty'
  }

  async status(): Promise<VaultStatus> {
    await this.load()
    return this.loadedStatus()
  }

  /** Diagnostics after a load, or the fixed key path while a transfer fences the store. */
  loadedStatus(): VaultStatus {
    return {
      keyPath: this.keyPath,
      keyId: this.stored?.keyId ?? null,
      state: this.state(),
      problem: this.problem,
    }
  }

  /** True when a secret sealed under data key `keyId` can be opened now. */
  canOpen(keyId: string): boolean {
    return this.dataKey !== null && keyId === this.dataKeyId
  }

  /** Only the row unwrapped into this data key can authorize a write. */
  wrappedKeyFor(keyId: string): string | null {
    return this.stored && this.canOpen(keyId) ? this.stored.wrapped.toString('base64') : null
  }

  /** For non-credential secrets, check inside the workspace write transaction. */
  async assertCurrentKey(keyId: string): Promise<void> {
    const stored = await this.store.readVaultKey()
    if (!stored || this.wrappedKeyFor(keyId) !== stored.wrapped.toString('base64')) {
      throw new VaultResetError()
    }
  }

  private refusal(): VaultLockedError {
    if (this.state() === 'locked') {
      return new VaultLockedError(
        `The vault is locked, so credentials cannot be stored or used. ${this.problem ?? ''} ` +
          `Put the key file back at ${this.keyPath} and restart, or reset the vault with \`podium vault reset --confirm\` and add the credentials again.`,
      )
    }
    return new VaultLockedError(
      this.problem ??
        `The vault key file ${this.keyPath} cannot be used, so credentials cannot be stored.`,
    )
  }

  /** Create the data key on the first seal. Serialised; the stored row wins. */
  private async ensureDataKey(): Promise<void> {
    // A locked vault may have been reset elsewhere. During our own reset the
    // key is already wiped and no problem is set: refuse until its load ends.
    if (this.state() === 'locked' && this.problem) await this.load()
    if (this.dataKey) return
    if (this.state() === 'locked') throw this.refusal()
    this.creating ??= (async () => {
      const provider = this.provider
      if (!provider) throw this.refusal()
      const fresh = randomBytes(KEY_BYTES)
      // Wrap first: a file provider creates its key on the first wrap, and only then
      // has the id to store with it.
      const wrapped = await provider.wrap(fresh, this.workspaceId)
      await this.store.insertVaultKeyIfAbsent(provider.keyId, wrapped)
      fresh.fill(0)
      const stored = await this.store.readVaultKey()
      if (!stored) throw new VaultResetError()
      this.adopt(stored, await provider.unwrap(stored.wrapped, stored.keyId, this.workspaceId))
    })().finally(() => {
      this.creating = null
    })
    await this.creating
  }

  /** Make sure a data key is open, creating it when the vault has none; refuses when locked. */
  async ready(): Promise<void> {
    await this.ensureDataKey()
    if (!this.dataKey) throw this.refusal()
  }

  /** Only signing may create a key. An API process may predate the worker's first send. */
  async unsubscribeMac(payload: string, create: boolean): Promise<Buffer | undefined> {
    if (create) await this.ready()
    else await this.load()
    if (!this.dataKey) return undefined
    return createHmac('sha256', this.dataKey)
      .update('podium-notice-unsubscribe-v1\0')
      .update(payload)
      .digest()
  }

  async seal(bound: SecretBinding, plaintext: Buffer): Promise<SealedSecret> {
    await this.ensureDataKey()
    const dataKey = this.dataKey
    if (!dataKey || !this.dataKeyId) throw this.refusal()
    return sealWithDataKey(dataKey, { ...bound, workspaceId: this.workspaceId }, plaintext)
  }

  /** Seal outside the writer. Retry a rolled-back save once under the new key. */
  async sealAndStore<T>(
    bound: SecretBinding,
    plaintext: string,
    save: (sealed: SealedSecret) => Promise<T>,
  ): Promise<T> {
    const buffer = Buffer.from(plaintext, 'utf8')
    const attempt = async () => save(await this.seal(bound, buffer))
    try {
      return await attempt()
    } catch (error) {
      if (!(error instanceof VaultResetError)) throw error
      await this.load()
      return await attempt()
    } finally {
      buffer.fill(0)
    }
  }

  open(bound: SecretBinding, sealed: SealedSecret): Buffer {
    const dataKey = this.dataKey
    if (!dataKey) throw this.refusal()
    if (sealed.keyId !== this.dataKeyId) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'This secret was sealed under a data key the vault no longer holds.',
      })
    }
    return openWithDataKey(dataKey, { ...bound, workspaceId: this.workspaceId }, sealed)
  }

  /** The data key itself, for the server transfer only (epic Task 22). */
  exportDataKey(): Buffer | null {
    return this.dataKey ? Buffer.from(this.dataKey) : null
  }

  /**
   * Delete the data key and every sealed secret, and mark the credentials that
   * had one as needing attention. The way out when the outside key is lost for
   * good. Afterwards the vault is `empty` and the next seal creates a new key.
   */
  async reset(): Promise<CredentialId[]> {
    const affected = await this.store.deleteVaultKeyAndSecrets(RESET_REASON)
    this.dataKey?.fill(0)
    this.dataKey = null
    this.dataKeyId = null
    await this.load()
    return affected
  }
}

export interface SecretDeps {
  credentials: CredentialsRepository
  vault: Vault
}

/** A credential and its first secret commit together, even across a reset. */
export async function insertCredentialWithSecret(
  deps: SecretDeps,
  input: NewCredential & { id: CredentialId },
  plaintext: string,
): Promise<CredentialRecord> {
  return deps.vault.sealAndStore(
    { credentialId: input.id, type: input.type, version: 1 },
    plaintext,
    (sealed) => deps.credentials.insertWithSecret(input, sealed),
  )
}

/**
 * Seal `plaintext` for `credential` as version `expectedVersion + 1` and store it.
 * `'conflict'` when someone stored a newer version first; nothing changes then.
 */
export async function sealCredentialSecret(
  deps: SecretDeps,
  credential: Pick<CredentialRecord, 'id' | 'type'>,
  plaintext: string,
  expectedVersion: number,
): Promise<number | 'conflict'> {
  return deps.vault.sealAndStore(
    { credentialId: credential.id, type: credential.type, version: expectedVersion + 1 },
    plaintext,
    async (sealed) => {
      const stored = await deps.credentials.putSecret(credential.id, sealed, expectedVersion)
      if (stored === 'stale-key') throw new VaultResetError()
      return stored
    },
  )
}

/**
 * Run `use` with a credential's secret. The one way to read a Podium-held secret
 * (epic plan: only `attachAccess` and `withSecret` read one). Rejects with a
 * {@link SecretUnavailableError} when the credential is gone, removed, has no
 * secret, or its secret cannot be opened (the vault is locked or was reset).
 * The borrowed buffer is wiped on success and failure. Consume it inside the
 * callback; convert to a string only at an API/encoding boundary, where that
 * immutable copy cannot be wiped. Returning the buffer returns zeroed bytes.
 */
export async function withSecret<T>(
  deps: SecretDeps,
  credentialId: CredentialId,
  use: (secret: Buffer) => Promise<T>,
): Promise<T> {
  const credential = await deps.credentials.get(credentialId)
  if (!credential) {
    throw new SecretUnavailableError(credentialId, 'not-found', 'This credential does not exist.')
  }
  if (credential.status === 'revoked') {
    throw new SecretUnavailableError(credentialId, 'revoked', 'This credential was removed.')
  }
  const latest = await deps.credentials.latestSecret(credentialId)
  if (!latest) {
    throw new SecretUnavailableError(
      credentialId,
      'no-secret',
      'This credential has no stored secret.',
    )
  }
  // Another process may have created the data key after this one opened the vault (the first
  // seal of a fresh vault): read it once more before refusing, a no-op when the key is open
  // (POD-8106: the background worker opens sign-ins the api process sealed).
  await deps.vault.refreshForKey(latest.sealed.keyId)
  if (!deps.vault.canOpen(latest.sealed.keyId)) {
    const problem = deps.vault.loadedStatus().problem
    throw new SecretUnavailableError(
      credentialId,
      'needs-attention',
      `This credential needs attention: its secret cannot be opened.${problem ? ` ${problem}` : ''}`,
    )
  }
  const plaintext = deps.vault.open(
    { credentialId, type: credential.type, version: latest.version },
    latest.sealed,
  )
  try {
    return await use(plaintext)
  } finally {
    plaintext.fill(0)
  }
}
