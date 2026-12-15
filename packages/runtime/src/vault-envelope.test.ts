import { createCipheriv } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  envelopeOf,
  openWithDataKey,
  parseEnvelope,
  sealWithDataKey,
  serverSecretBinding,
  vaultDataKeyId,
} from './vault-envelope'

const dataKey = Buffer.alloc(32, 7)
const plaintext = Buffer.from('FAKE-workspace-envelope-canary')
const binding = { credentialId: 'cred_synthetic', type: 'anthropic.api-key', version: 1 }

describe('workspace-authenticated vault payloads', () => {
  it.each([
    binding,
    serverSecretBinding('integrations.linearApiKey'),
  ])('binds credential and server-secret envelopes to the workspace: %j', (row) => {
    const bound = { ...row, workspaceId: 'ws_source' }
    const sealed = sealWithDataKey(dataKey, bound, plaintext)
    expect(sealed.nonce).toHaveLength(13)
    const stored = parseEnvelope(envelopeOf(sealed))
    if (!stored) throw new Error('expected the stored envelope')
    expect(openWithDataKey(dataKey, bound, stored)).toEqual(plaintext)
    expect(() => openWithDataKey(dataKey, { ...bound, workspaceId: 'ws_target' }, stored)).toThrow()
    expect(() => openWithDataKey(dataKey, row, stored)).toThrow()
    // Stripping or changing the format marker must never fall back to v1 authentication.
    expect(() =>
      openWithDataKey(dataKey, bound, { ...stored, nonce: stored.nonce.subarray(1) }),
    ).toThrow()
    expect(() =>
      openWithDataKey(dataKey, bound, {
        ...stored,
        nonce: Buffer.concat([Buffer.from([3]), stored.nonce.subarray(1)]),
      }),
    ).toThrow()
  })

  it('opens a pre-upgrade v1 payload in its workspace without resealing it', () => {
    // Independent old-format fixture, using the exact pre-upgrade AAD.
    const nonce = Buffer.alloc(12, 4)
    const cipher = createCipheriv('aes-256-gcm', dataKey, nonce)
    cipher.setAAD(
      Buffer.from(['podium.vault.v1', 'cred_synthetic', 'anthropic.api-key', '1'].join('\0')),
    )
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const sealed = {
      keyId: vaultDataKeyId(dataKey),
      nonce,
      ciphertext: Buffer.concat([body, cipher.getAuthTag()]),
    }
    expect(openWithDataKey(dataKey, { ...binding, workspaceId: 'ws_source' }, sealed)).toEqual(
      plaintext,
    )
  })
})
