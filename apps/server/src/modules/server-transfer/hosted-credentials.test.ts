/**
 * THE IMPORT GRANT IS KEPT SEALED (POD-9041). The settings route holds it under the install
 * vault; the move names it by its SHA-256; recovery opens it again; the end of the move drops it.
 * The grant is never in the file in clear, nor in a refusal.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { grantSha256, HostedMoveCredentials, type MoveSecretSealer } from './hosted-credentials'

const GRANT = `pwi_${'k'.repeat(43)}`

function sealer(state: 'ready' | 'empty' | 'locked' = 'ready'): MoveSecretSealer {
  const key = randomBytes(32)
  return {
    state: () => state,
    seal: async (binding, plaintext) => {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(Buffer.from(JSON.stringify(binding)))
      const ciphertext = Buffer.concat([
        cipher.update(plaintext),
        cipher.final(),
        cipher.getAuthTag(),
      ])
      return { ciphertext, nonce, keyId: 'test' }
    },
    open: (binding, sealed) => {
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.nonce)
      decipher.setAAD(Buffer.from(JSON.stringify(binding)))
      decipher.setAuthTag(sealed.ciphertext.subarray(-16))
      return Buffer.concat([decipher.update(sealed.ciphertext.subarray(0, -16)), decipher.final()])
    },
  }
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'podium-hosted-credentials-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('hosted move credentials', () => {
  it('holds the grant sealed, opens it by its digest, and drops it', async () => {
    const vault = sealer()
    const credentials = new HostedMoveCredentials(dir, vault)
    expect(credentials.hasGrant()).toBe(false)
    const sha = await credentials.holdGrant(` ${GRANT} `)
    expect(sha).toBe(grantSha256(GRANT))
    const file = join(dir, 'hosted-credentials.json')
    expect(readFileSync(file, 'utf8')).not.toContain(GRANT)

    // A new process (recovery) opens it from the file.
    const again = new HostedMoveCredentials(dir, vault)
    expect(again.hasGrant()).toBe(true)
    expect(again.holdsGrant(sha)).toBe(true)
    expect(again.grant(sha)).toBe(GRANT)

    again.dropGrant(sha)
    expect(again.hasGrant()).toBe(false)
    expect(again.holdsGrant(sha)).toBe(false)
    expect(existsSync(file)).toBe(false)
    expect(() => again.grant(sha)).toThrow(/paste it again/)
  })

  it('refuses without a ready install vault, and refuses what is no grant', async () => {
    await expect(
      new HostedMoveCredentials(dir, sealer('locked')).holdGrant(GRANT),
    ).rejects.toThrow()
    await expect(new HostedMoveCredentials(dir, sealer()).holdGrant('short')).rejects.toThrow(
      /not an import grant/,
    )
  })

  it('names no grant in a refusal for another digest', async () => {
    const credentials = new HostedMoveCredentials(dir, sealer())
    await credentials.holdGrant(GRANT)
    let message = ''
    try {
      credentials.grant('0'.repeat(64))
    } catch (error) {
      message = String(error)
    }
    expect(message).not.toBe('')
    expect(message).not.toContain(GRANT)
  })
})
