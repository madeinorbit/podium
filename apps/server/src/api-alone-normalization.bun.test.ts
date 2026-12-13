import { expect, test } from 'bun:test'
import { knownIn, MintedIds, normalize } from './test-support/api-alone'

test('a short memory fact keeps one minted identity across its answer, feed and evidence', () => {
  const world = (factId: string) => {
    const ids = new MintedIds().namesFor(() => false, 1)
    return normalize(
      [
        { fact: { id: factId } },
        { entity_id: `stored-owner\n${factId}`, payload: { factId } },
        { fact_id: factId },
      ],
      ids,
    )
  }
  expect(world('mabcdef')).toEqual(world('mghjkmn'))
  expect(world('mabcdef')).toEqual([
    { fact: { id: '<minted 1.1>' } },
    {
      entity_id: 'stored-owner\n<minted 1.1>',
      payload: { factId: '<minted 1.1>' },
    },
    { fact_id: '<minted 1.1>' },
  ])
  const known = new MintedIds().namesFor((id) => id === 'mabcdef', 2)
  expect(normalize({ fact_id: 'mabcdef' }, known)).toEqual({ fact_id: 'mabcdef' })
  expect(normalize({ entity_id: 'other-owner\nmabcdef' }, known)).toEqual({
    entity_id: 'other-owner\nmabcdef',
  })
})

test('memory fade comparison preserves the exact expiry interval and null', () => {
  const ids = () => undefined
  const at = Date.now()
  const lifetime = 365 * 86_400_000
  const first = { reinforcedAtMs: at, fadesAtMs: at + lifetime, halfLifeMs: lifetime / 4 }
  const later = { ...first, reinforcedAtMs: at + 100, fadesAtMs: at + 100 + lifetime }
  expect(normalize(first, ids)).toEqual(normalize(later, ids))
  expect(normalize(first, ids)).not.toEqual(
    normalize({ ...later, fadesAtMs: later.fadesAtMs + 1 }, ids),
  )
  expect(normalize({ reinforced_at_ms: at, fades_at_ms: at + lifetime }, ids)).toEqual({
    reinforced_at_ms: '<time>',
    fades_at_ms: { afterReinforcedMs: lifetime },
  })
  expect(normalize({ reinforcedAtMs: at, fadesAtMs: null }, ids)).toEqual({
    reinforcedAtMs: '<time>',
    fadesAtMs: null,
  })
})

test('a compound message feed key shares its payload identity and retains its stored audience', () => {
  const session = 'stored-session-8169'
  const owner = 'stored-owner-8169'
  const otherOwner = 'other-owner-8169'
  const entry = '2026-12-01T00:00:00.000Z_abcdef12'
  const known = new Set([session, owner, otherOwner, entry])
  const world = (suffix: string, audience = owner) => {
    const message = `cmask:${entry}:${suffix}`
    return normalize(
      { entity_id: `${session}\n${audience}\n${message}`, payload: { messageId: message } },
      new MintedIds().namesFor((id) => known.has(id), 1),
    )
  }
  expect(world('abcdef12')).toEqual(world('87654321'))
  expect(world('abcdef12')).toEqual({
    entity_id: `${session}\n${owner}\n<minted 1.1>`,
    payload: { messageId: '<minted 1.1>' },
  })
  expect(world('abcdef12', otherOwner)).not.toEqual(world('abcdef12'))
})

test('identity fields recognize all-letter and underscore ids and retain existing entry ids', () => {
  const entry = '2026-12-01T00:00:00.000Z_abcdef12'
  const world = (id: string) => {
    const ids = new MintedIds().namesFor((value) => value === entry, 1)
    return normalize([{ id }, { inviteId: id }, { entityId: id }, { entryId: entry }], ids)
  }
  expect(world('_onlylettersinvitation')).toEqual(world('invitation-12345'))
  expect(world('_onlylettersinvitation')).toEqual([
    { id: '<minted 1.1>' },
    { inviteId: '<minted 1.1>' },
    { entityId: '<minted 1.1>' },
    { entryId: entry },
  ])
})

test('a supplied client id stays literal when it occurs inside only one worlds minted record', () => {
  const input = { target: { clientId: 'c404' } }
  const world = (storedId: string, generatedId: string) => {
    const snapshot = { tables: { fixture: [JSON.stringify({ id: storedId })] }, head: 1 }
    const known = knownIn(snapshot, input)
    expect(known('c404')).toBe(true)
    expect(known('c405')).toBe(false)
    return normalize({ ...input, receipt: { id: generatedId } }, new MintedIds().namesFor(known, 1))
  }
  const first = world('earlier-generated-c404-identity', 'new-server-identity-1')
  expect(first).toEqual(world('different-earlier-generated-identity', 'new-server-identity-2'))
  expect(first).toEqual({ target: { clientId: 'c404' }, receipt: { id: '<minted 1.1>' } })
})

test('a later notice preserves the identity of the complete branded message id it names', () => {
  const world = (suffix: string) => {
    const messageId = `msg_${suffix}`
    const minted = new MintedIds()
    normalize(
      { messageId },
      minted.namesFor(() => false, 1),
    )
    const known = (value: string) => messageId.includes(value)
    return normalize(
      { body: `Your message ${messageId} was not delivered.` },
      minted.namesFor(known, 2),
    )
  }
  expect(world('11111111-2222-4333-8444-555555555555')).toEqual(
    world('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'),
  )
  expect(world('11111111-2222-4333-8444-555555555555')).toEqual({
    body: 'Your message <minted 1.1> was not delivered.',
  })
})

test('fresh opaque link tokens keep one identity regardless of their first character', () => {
  const world = (token: string) =>
    normalize(
      { invite: { token }, url: { token } },
      new MintedIds().namesFor(() => false, 1),
    )
  expect(world('-opaque-starting-with-punctuation')).toEqual(world('ordinary-token-123456'))
  expect(world('-opaque-starting-with-punctuation')).toEqual({
    invite: { token: '<minted 1.1>' },
    url: { token: '<minted 1.1>' },
  })
})
