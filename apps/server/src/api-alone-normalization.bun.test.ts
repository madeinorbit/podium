import { expect, test } from 'bun:test'
import { MintedIds, normalize } from './test-support/api-alone'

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
