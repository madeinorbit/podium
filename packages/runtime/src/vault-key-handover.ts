/**
 * THE VAULT KEY'S HANDOVER TO THE HOSTED SERVICE (POD-9040's scheme; POD-9041 seals with it).
 *
 * A workspace's vault data key never travels in its package. In a move to Podium Cloud the
 * source seals it to the X25519 handover key the hosted `begin` published:
 *
 *   X25519(ephemeral, handover) → HKDF-SHA256 (salt: the package digest's hex text; info:
 *   {@link HANDOVER_INFO} and the target workspace id) → AES-256-GCM with a 12-byte nonce, the
 *   info as additional data and the tag appended to the ciphertext.
 *
 * A seal opens only for this package and this workspace. Keys and seals are base64url without
 * padding; a raw X25519 key is 32 bytes. Nothing here logs, and no error names key material: a
 * seal that does not open throws {@link HandoverRefusal}, whose text the hosted side may answer.
 * The hosted side (apps/server/src/modules/workspace-import) keeps the handover private key only
 * wrapped by its vault key provider; docs/design/hosted-workspace-import.md.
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

export const HANDOVER_INFO = 'podium.workspace-import.vault-key.v1\0'

const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex')

/** A sealed vault key as the source sends it. */
export interface SealedVaultKey {
  readonly ephemeralPublicKey: string
  readonly nonce: string
  readonly ciphertext: string
}

/** Why a seal does not open or cannot be made; never names a key or a value. */
export class HandoverRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HandoverRefusal'
  }
}

/** What a seal is bound to. */
export interface HandoverContext {
  /** The hosted workspace id the grant names. */
  readonly workspaceId: string
  /** The SHA-256 (hex) of the package's manifest bytes. */
  readonly packageDigest: string
}

const b64 = (bytes: Buffer): string => bytes.toString('base64url')
const raw = (text: string, length: number | undefined, what: string): Buffer => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new HandoverRefusal(`the ${what} is not base64url`)
  const bytes = Buffer.from(text, 'base64url')
  if (length !== undefined && bytes.byteLength !== length) {
    throw new HandoverRefusal(`the ${what} has the wrong length`)
  }
  return bytes
}
const privateKeyOf = (bytes: Buffer): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_X25519, bytes]), format: 'der', type: 'pkcs8' })
const publicKeyOf = (bytes: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([SPKI_X25519, bytes]), format: 'der', type: 'spki' })
const rawPublic = (key: KeyObject): Buffer =>
  (key.export({ format: 'der', type: 'spki' }) as Buffer).subarray(SPKI_X25519.byteLength)
const rawPrivate = (key: KeyObject): Buffer =>
  (key.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(PKCS8_X25519.byteLength)

function contentKey(shared: Buffer, context: HandoverContext): { key: Buffer; info: Buffer } {
  const info = Buffer.from(`${HANDOVER_INFO}${context.workspaceId}`, 'utf8')
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.from(context.packageDigest, 'utf8'), info, 32),
  )
  return { key, info }
}

/** A new handover key pair (the hosted side's, and tests'): raw private half, public base64url. */
export function newHandoverKey(): { privateKey: Buffer; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  return { privateKey: rawPrivate(privateKey), publicKey: b64(rawPublic(publicKey)) }
}

/** The public half of a handover private key, base64url. */
export function handoverPublicKey(privateKey: Buffer): string {
  return b64(rawPublic(createPublicKey(privateKeyOf(privateKey))))
}

/** THE SOURCE'S SIDE: seal `dataKey` to the published handover key. */
export function sealVaultKeyHandover(
  handoverPublic: string,
  dataKey: Buffer,
  context: HandoverContext,
): SealedVaultKey {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const shared = diffieHellman({
    privateKey,
    publicKey: publicKeyOf(raw(handoverPublic, 32, 'handover key')),
  })
  const { key, info } = contentKey(shared, context)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(info)
  const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final(), cipher.getAuthTag()])
  key.fill(0)
  return {
    ephemeralPublicKey: b64(rawPublic(publicKey)),
    nonce: b64(nonce),
    ciphertext: b64(ciphertext),
  }
}

/** THE HOSTED SIDE: open a seal with the handover private key. */
export function openVaultKeyHandover(
  handoverPrivate: Buffer,
  sealed: SealedVaultKey,
  context: HandoverContext,
): Buffer {
  const ephemeral = raw(sealed.ephemeralPublicKey, 32, 'ephemeral public key')
  const nonce = raw(sealed.nonce, 12, 'nonce')
  const ciphertext = raw(sealed.ciphertext, undefined, 'ciphertext')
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
      'the sealed vault key does not open with this handover key (another package, workspace or key)',
    )
  } finally {
    key.fill(0)
  }
}
