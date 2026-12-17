/**
 * THE VAULT KEY'S HANDOVER (POD-9040; docs/design/hosted-workspace-import.md).
 *
 * A workspace's vault data key never travels in a package (docs/design/workspace-package.md,
 * "Secrets and the vault"). In a move to the hosted service the source hands it over beside the
 * package, sealed to a key the hosted side published in `begin`'s answer:
 *
 *   - THE HANDOVER KEY is an X25519 key pair made for one import. Its private half is kept only
 *     wrapped by the hosted server's vault key provider (the same outside key that wraps every
 *     workspace's data key), in the import's object-storage spool, so any api or worker process
 *     can open it and no process keeps it in memory.
 *   - THE SEAL is X25519(ephemeral, handover) → HKDF-SHA256 (salt: the package digest's hex text;
 *     info: {@link HANDOVER_INFO} and the target workspace id) → AES-256-GCM with a 12-byte nonce,
 *     the info as additional data and the tag appended to the ciphertext. A seal opens only for
 *     this package and this workspace.
 *
 * The source seals with {@link sealVaultKeyHandover}; the hosted side opens with
 * {@link openVaultKeyHandover} and checks the result against the manifest's vault check value
 * before it keeps the envelope. Nothing here logs, and no error text carries key material.
 */
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from 'node:crypto'

export const HANDOVER_ALGORITHM = 'X25519-HKDF-SHA256-A256GCM'
export const HANDOVER_INFO = 'podium.workspace-import.vault-key.v1\0'

/** The fixed DER prefixes of a raw X25519 key (RFC 8410). */
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex')

/** A sealed vault key as the source sends it: base64url, no padding. */
export interface SealedVaultKey {
  readonly ephemeralPublicKey: string
  readonly nonce: string
  readonly ciphertext: string
}

/** Why a handover does not open; never names a key or a value. */
export class HandoverRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HandoverRefusal'
  }
}

const b64 = (bytes: Buffer): string => bytes.toString('base64url')
const unb64 = (text: string, length: number | undefined, what: string): Buffer => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new HandoverRefusal(`the ${what} is not base64url`)
  const bytes = Buffer.from(text, 'base64url')
  if (length !== undefined && bytes.byteLength !== length) {
    throw new HandoverRefusal(`the ${what} has the wrong length`)
  }
  return bytes
}

const privateKeyOf = (raw: Buffer): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: 'der', type: 'pkcs8' })
const publicKeyOf = (raw: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: 'der', type: 'spki' })
const rawPublic = (key: KeyObject): Buffer =>
  (key.export({ format: 'der', type: 'spki' }) as Buffer).subarray(SPKI_X25519.byteLength)
const rawPrivate = (key: KeyObject): Buffer =>
  (key.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(PKCS8_X25519.byteLength)

/** A new handover key pair: the private half (32 bytes, to be wrapped) and the public half. */
export function newHandoverKey(): { privateKey: Buffer; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  return { privateKey: rawPrivate(privateKey), publicKey: b64(rawPublic(publicKey)) }
}

/** The public half of a handover private key, base64url. */
export function handoverPublicKey(privateKey: Buffer): string {
  return b64(rawPublic(createPublicKey(privateKeyOf(privateKey))))
}

/** What a seal is bound to. */
export interface HandoverContext {
  /** The hosted workspace id the grant names (`ws_…`). */
  readonly workspaceId: string
  /** The SHA-256 (hex) of the package's manifest bytes. */
  readonly packageDigest: string
}

function contentKey(shared: Buffer, context: HandoverContext): { key: Buffer; info: Buffer } {
  const info = Buffer.from(`${HANDOVER_INFO}${context.workspaceId}`, 'utf8')
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.from(context.packageDigest, 'utf8'), info, 32),
  )
  return { key, info }
}

/** THE SOURCE'S SIDE: seal `dataKey` to the hosted side's published handover key. */
export function sealVaultKeyHandover(
  handoverPublic: string,
  dataKey: Buffer,
  context: HandoverContext,
): SealedVaultKey {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const shared = diffieHellman({
    privateKey,
    publicKey: publicKeyOf(unb64(handoverPublic, 32, 'handover key')),
  })
  const { key, info } = contentKey(shared, context)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(info)
  const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final(), cipher.getAuthTag()])
  return {
    ephemeralPublicKey: b64(rawPublic(publicKey)),
    nonce: b64(nonce),
    ciphertext: b64(ciphertext),
  }
}

/** THE HOSTED SIDE: open a seal with the import's handover private key. */
export function openVaultKeyHandover(
  handoverPrivate: Buffer,
  sealed: SealedVaultKey,
  context: HandoverContext,
): Buffer {
  const ephemeral = unb64(sealed.ephemeralPublicKey, 32, 'ephemeral public key')
  const nonce = unb64(sealed.nonce, 12, 'nonce')
  const ciphertext = unb64(sealed.ciphertext, undefined, 'ciphertext')
  if (ciphertext.byteLength < 17 || ciphertext.byteLength > 1024) {
    throw new HandoverRefusal('the sealed vault key has the wrong length')
  }
  let shared: Buffer
  try {
    shared = diffieHellman({
      privateKey: privateKeyOf(handoverPrivate),
      publicKey: publicKeyOf(ephemeral),
    })
  } catch {
    throw new HandoverRefusal('the ephemeral public key is not an X25519 key')
  }
  const { key, info } = contentKey(shared, context)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(info)
    decipher.setAuthTag(ciphertext.subarray(ciphertext.byteLength - 16))
    return Buffer.concat([
      decipher.update(ciphertext.subarray(0, ciphertext.byteLength - 16)),
      decipher.final(),
    ])
  } catch {
    throw new HandoverRefusal(
      'the sealed vault key does not open with this import’s handover key (another package, workspace or key)',
    )
  }
}
