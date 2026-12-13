/**
 * THE VAULT'S SEALED FORMAT (credential management design §7), shared by the server's vault
 * (`apps/server/src/modules/credentials/vault.ts`) and the install vault
 * (`./install-vault.ts`), so a value one seals the other opens.
 *
 * AES-256-GCM under a 32-byte data key, a fresh 12-byte nonce per seal, and the binding
 * (credential id, type, version) as authenticated data: a ciphertext moved to another row,
 * passed off as another type or replayed as another version does not open.
 *
 * A stored server secret is kept as one text value, the envelope
 * `vault:v1:<data key id>:<nonce, base64>:<ciphertext and tag, base64>`, bound to its key name.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'

const NONCE_BYTES = 12
const TAG_BYTES = 16
export const DATA_KEY_BYTES = 32

/** What a sealed secret is bound to. Changing any of the three fails the open. */
export type SecretBinding = { credentialId: string; type: string; version: number }

export interface SealedSecret {
  ciphertext: Buffer
  nonce: Buffer
  /** The data key that sealed it. */
  keyId: string
}

/** The id of a data key: names it, reveals nothing about it. */
export function vaultDataKeyId(dataKey: Buffer): string {
  return `dk_${createHmac('sha256', dataKey).update('podium vault data key id').digest('hex').slice(0, 16)}`
}

function aadOf(bound: SecretBinding): Buffer {
  return Buffer.from(
    `podium.vault.v1\0${bound.credentialId}\0${bound.type}\0${bound.version}`,
    'utf8',
  )
}

export function sealWithDataKey(
  dataKey: Buffer,
  bound: SecretBinding,
  plaintext: Buffer,
): SealedSecret {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', dataKey, nonce)
  cipher.setAAD(aadOf(bound))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return {
    ciphertext: Buffer.concat([body, cipher.getAuthTag()]),
    nonce,
    keyId: vaultDataKeyId(dataKey),
  }
}

/** Open `sealed` under `dataKey`; the caller has checked `sealed.keyId` names it. */
export function openWithDataKey(
  dataKey: Buffer,
  bound: SecretBinding,
  sealed: SealedSecret,
): Buffer {
  if (sealed.ciphertext.length < TAG_BYTES) throw new Error('The sealed secret is truncated.')
  const body = sealed.ciphertext.subarray(0, sealed.ciphertext.length - TAG_BYTES)
  const tag = sealed.ciphertext.subarray(sealed.ciphertext.length - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', dataKey, sealed.nonce)
  decipher.setAAD(aadOf(bound))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()])
}

export const ENVELOPE_PREFIX = 'vault:v1:'

/** The binding of a stored server secret: its key name, so two rows cannot swap. */
export const serverSecretBinding = (key: string): SecretBinding => ({
  credentialId: `server-secret:${key}`,
  type: 'server-secret',
  version: 1,
})

export function envelopeOf(sealed: SealedSecret): string {
  return `${ENVELOPE_PREFIX}${sealed.keyId}:${sealed.nonce.toString('base64')}:${sealed.ciphertext.toString('base64')}`
}

/** The sealed secret an envelope holds; `undefined` for a value that is not a whole envelope. */
export function parseEnvelope(value: string): SealedSecret | undefined {
  if (!value.startsWith(ENVELOPE_PREFIX)) return undefined
  const [keyId, nonce, ciphertext] = value.slice(ENVELOPE_PREFIX.length).split(':')
  if (!keyId || !nonce || !ciphertext) return undefined
  return {
    keyId,
    nonce: Buffer.from(nonce, 'base64'),
    ciphertext: Buffer.from(ciphertext, 'base64'),
  }
}
