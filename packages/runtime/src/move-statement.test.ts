/**
 * THE SIGNED WORD OF A SERVER THAT MOVED (POD-9199): only the key a machine pinned can make one,
 * and it is neither a key rotation nor taken for one.
 */
import { describe, expect, it } from 'vitest'
import { MoveStatement, verifyMoveStatement } from './move-statement'
import { verifyUpdateKeyRotation } from './update-key-trust'
import {
  mintUpdateSigningKey,
  signMoveStatement,
  signUpdateKeyRotation,
} from './update-signing-key'

const key = mintUpdateSigningKey()
const facts = {
  kind: 'hosted' as const,
  movedTo: 'https://api.example.test',
  workspaceId: 'ws_1',
  at: '2026-12-22T09:00:00.000Z',
}

describe('move statement', () => {
  it('verifies under the key that signed it and under no other', () => {
    const statement = signMoveStatement(key, facts)
    expect(statement).toMatchObject(facts)
    expect(verifyMoveStatement(key.publicKey, statement)).toBe(true)
    expect(verifyMoveStatement(mintUpdateSigningKey().publicKey, statement)).toBe(false)
    expect(verifyMoveStatement('not a key', statement)).toBe(false)
  })

  it.each([
    ['kind', 'machine'],
    ['movedTo', 'https://evil.example.test'],
    ['workspaceId', 'ws_2'],
    ['at', '2026-12-23T09:00:00.000Z'],
  ])('does not verify with another %s', (field, value) => {
    expect(
      verifyMoveStatement(key.publicKey, { ...signMoveStatement(key, facts), [field]: value }),
    ).toBe(false)
  })

  it('is never a key rotation, nor a rotation a statement', () => {
    const { signature } = signMoveStatement(key, facts)
    expect(verifyUpdateKeyRotation({ from: key.publicKey, to: facts.movedTo, signature })).toBe(
      false,
    )
    const rotation = signUpdateKeyRotation(key, facts.movedTo)
    expect(verifyMoveStatement(key.publicKey, { ...facts, signature: rotation.signature })).toBe(
      false,
    )
  })

  it('one kind of move is never good for the other', () => {
    const own = signMoveStatement(key, {
      kind: 'machine',
      movedTo: 'http://192.0.2.10:18787',
      at: facts.at,
    })
    expect(verifyMoveStatement(key.publicKey, own)).toBe(true)
    // A hosted statement stripped to the other kind's fields, and an own one dressed as hosted.
    const hosted = signMoveStatement(key, facts)
    const { workspaceId: _, ...bare } = hosted
    expect(verifyMoveStatement(key.publicKey, { ...bare, kind: 'machine' })).toBe(false)
    expect(
      verifyMoveStatement(key.publicKey, { ...own, kind: 'hosted', workspaceId: 'ws_1' }),
    ).toBe(false)
    const { kind: _kind, ...unnamed } = hosted
    expect(MoveStatement.safeParse(unnamed).success).toBe(false)
    expect(MoveStatement.safeParse({ ...hosted, kind: 'other' }).success).toBe(false)
  })

  it('has no room for a line break that would shift one field into the next', () => {
    const statement = signMoveStatement(key, facts)
    expect(MoveStatement.safeParse(statement).success).toBe(true)
    expect(MoveStatement.safeParse({ ...statement, workspaceId: 'ws_1\n2026-12-22' }).success).toBe(
      false,
    )
    expect(
      MoveStatement.safeParse({ ...statement, movedTo: 'https://api.example.test\nws_1' }).success,
    ).toBe(false)
  })
})
