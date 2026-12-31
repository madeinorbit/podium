/**
 * WHERE A HOSTED MOVE KEEPS ITS GRANT (POD-9041): the one-time import grant the person pasted.
 * It is the bearer of every hosted import route (POD-9040), so the move and its recovery read it
 * here; it is never in the journal, an effect or operation row, a log or an error text.
 *
 * It is sealed under the INSTALL vault (POD-8454), whose data key is wrapped by the outside key
 * file, and written to `.server-transfer/hosted-credentials.json` (mode 0600). The install vault
 * is not the workspace's: the package never carries this file or its key.
 *
 *   - The settings route holds the grant before the move starts (`holdGrant`); the move names
 *     it by its SHA-256 only.
 *   - A recovered move authenticates with the same grant: the hosted side answers it until the
 *     import finished (then `grant-used`) or was aborted (then the grant is unknown).
 *   - The move drops it when it ends either way (`dropGrant`); once committed the source also
 *     retires its vault key file, after which nothing here opens.
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { fsyncPath } from '@podium/runtime/fsync'
import type { SealedSecret, SecretBinding } from '@podium/runtime/vault-envelope'
import { transferFailure as fail } from './errors'
import { TRANSFER_FAILURE_CODES } from './types'

/** The install vault, as far as sealing a move's secrets needs it. */
export interface MoveSecretSealer {
  state(): 'ready' | 'empty' | 'locked'
  seal(binding: SecretBinding, plaintext: Buffer): Promise<SealedSecret>
  open(binding: SecretBinding, sealed: SealedSecret): Buffer
}

interface StoredEnvelope {
  ciphertext: string
  nonce: string
  keyId: string
}

interface CredentialsFile {
  version: 1
  grant?: { sha256: string; sealed: StoredEnvelope }
}

export const grantSha256 = (grant: string): string =>
  createHash('sha256').update(grant.trim(), 'utf8').digest('hex')

const binding = (credentialId: string): SecretBinding => ({
  credentialId,
  type: 'server-move-credential',
  version: 1,
})

const stored = (sealed: SealedSecret): StoredEnvelope => ({
  ciphertext: sealed.ciphertext.toString('base64'),
  nonce: sealed.nonce.toString('base64'),
  keyId: sealed.keyId,
})

const sealedOf = (envelope: StoredEnvelope): SealedSecret => ({
  ciphertext: Buffer.from(envelope.ciphertext, 'base64'),
  nonce: Buffer.from(envelope.nonce, 'base64'),
  keyId: envelope.keyId,
})

export class HostedMoveCredentials {
  private readonly path: string

  constructor(
    private readonly dir: string,
    private readonly sealer: MoveSecretSealer,
  ) {
    this.path = join(dir, 'hosted-credentials.json')
  }

  private read(): CredentialsFile {
    if (!existsSync(this.path)) return { version: 1 }
    const value = JSON.parse(readFileSync(this.path, 'utf8')) as CredentialsFile
    if (value.version !== 1) throw new Error('the hosted move credentials file is not readable')
    return value
  }

  private write(value: CredentialsFile): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.tmp-${process.pid}-${Date.now()}`
    const handle = openSync(temporary, 'wx', 0o600)
    try {
      const bytes = Buffer.from(`${JSON.stringify(value)}\n`)
      let offset = 0
      while (offset < bytes.length) offset += writeSync(handle, bytes, offset)
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
    renameSync(temporary, this.path)
    fsyncPath(this.dir)
  }

  private requireReady(): void {
    if (this.sealer.state() !== 'ready') {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
        "this server's key to stored credentials is not open, so it cannot keep the import grant",
      )
    }
  }

  /** Keep `grant` sealed for the move that names its SHA-256. Replaces a grant held before. */
  async holdGrant(grant: string): Promise<string> {
    this.requireReady()
    const trimmed = grant.trim()
    if (trimmed.length < 16 || trimmed.length > 4096) {
      throw fail(TRANSFER_FAILURE_CODES.INVALID_CONFIRMATION, 'that is not an import grant')
    }
    const sha256 = grantSha256(trimmed)
    const plaintext = Buffer.from(trimmed, 'utf8')
    try {
      const sealed = await this.sealer.seal(binding(`grant:${sha256}`), plaintext)
      this.write({ ...this.read(), grant: { sha256, sealed: stored(sealed) } })
    } finally {
      plaintext.fill(0)
    }
    return sha256
  }

  /** Admin navigation needs only the presence of a sealed grant, never its digest or value. */
  hasGrant(): boolean {
    try {
      return !!this.read().grant?.sealed
    } catch {
      // An unreadable move journal must not prevent opening other admin settings.
      return false
    }
  }

  /** Whether the grant named by `sha256` is held. */
  holdsGrant(sha256: string): boolean {
    return this.read().grant?.sha256 === sha256
  }

  /** The held grant; throws a plain refusal when it is not held or does not open. */
  grant(sha256: string): string {
    const held = this.read().grant
    if (held?.sha256 !== sha256) {
      throw fail(
        TRANSFER_FAILURE_CODES.REAUTHORIZATION_DENIED,
        'the import grant for this move is no longer held here; paste it again',
      )
    }
    return this.opened(`grant:${sha256}`, held.sealed)
  }

  /** Forget the grant named by `sha256` (its move ended); the file goes with it. */
  dropGrant(sha256: string): void {
    const current = this.read()
    if (current.grant?.sha256 !== sha256) return
    if (existsSync(this.path)) unlinkSync(this.path)
    fsyncPath(this.dir)
  }

  private opened(credentialId: string, envelope: StoredEnvelope): string {
    let plaintext: Buffer
    try {
      plaintext = this.sealer.open(binding(credentialId), sealedOf(envelope))
    } catch {
      throw fail(
        TRANSFER_FAILURE_CODES.REAUTHORIZATION_DENIED,
        'the stored move credential does not open with this server’s key',
      )
    }
    try {
      return plaintext.toString('utf8')
    } finally {
      plaintext.fill(0)
    }
  }
}
