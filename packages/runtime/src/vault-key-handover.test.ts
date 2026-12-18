/**
 * THE VAULT KEY GOES TO PODIUM CLOUD SEALED TO ITS HANDOVER KEY (POD-9041, POD-9040's scheme).
 * Only the holder of the handover key opens it, and only for the workspace and the package it
 * was sealed for.
 */
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  HandoverRefusal,
  handoverPublicKey,
  newHandoverKey,
  openVaultKeyHandover,
  sealVaultKeyHandover,
} from './vault-key-handover'

const context = { workspaceId: 'ws_moved', packageDigest: 'ab'.repeat(32) }

describe('vault key handover', () => {
  it('opens with the handover key, for the same workspace and package', () => {
    const handover = newHandoverKey()
    const key = randomBytes(32)
    const sealed = sealVaultKeyHandover(handover.publicKey, key, context)
    expect(openVaultKeyHandover(handover.privateKey, sealed, context).equals(key)).toBe(true)
    // Nothing of the key is in the sealed form.
    expect(JSON.stringify(sealed)).not.toContain(key.toString('base64url'))
    expect(JSON.stringify(sealed)).not.toContain(key.toString('hex'))
  })

  it('does not open with another key, for another workspace or another package', () => {
    const handover = newHandoverKey()
    const sealed = sealVaultKeyHandover(handover.publicKey, randomBytes(32), context)
    expect(() => openVaultKeyHandover(newHandoverKey().privateKey, sealed, context)).toThrow(
      HandoverRefusal,
    )
    expect(() =>
      openVaultKeyHandover(handover.privateKey, sealed, { ...context, workspaceId: 'ws_other' }),
    ).toThrow()
    expect(() =>
      openVaultKeyHandover(handover.privateKey, sealed, {
        ...context,
        packageDigest: 'cd'.repeat(32),
      }),
    ).toThrow()
  })

  it('seals each time anew', () => {
    const handover = newHandoverKey()
    const key = randomBytes(32)
    const a = sealVaultKeyHandover(handover.publicKey, key, context)
    const b = sealVaultKeyHandover(handover.publicKey, key, context)
    expect(a.ciphertext).not.toBe(b.ciphertext)
    expect(a.ephemeralPublicKey).not.toBe(b.ephemeralPublicKey)
  })

  it('refuses a malformed seal as a refusal the hosted side may answer, naming no value', () => {
    const handover = newHandoverKey()
    const sealed = sealVaultKeyHandover(handover.publicKey, randomBytes(32), context)
    for (const bad of [
      { ...sealed, ephemeralPublicKey: 'not base64url!' },
      { ...sealed, nonce: 'AAAA' },
      { ...sealed, ciphertext: 'AA' },
    ]) {
      expect(() => openVaultKeyHandover(handover.privateKey, bad, context)).toThrow(HandoverRefusal)
    }
  })

  it('gives the public half of a kept private half', () => {
    const handover = newHandoverKey()
    expect(handoverPublicKey(handover.privateKey)).toBe(handover.publicKey)
  })
})
