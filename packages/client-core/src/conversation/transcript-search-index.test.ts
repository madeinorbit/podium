import { autorun } from 'mobx'
import { describe, expect, it } from 'vitest'
import { insideReader, measureWork } from '../../../../tests/worklist/harness/src/work-meter'
import { TranscriptSearchIndex } from './transcript-search-index'

// These are the retained allocation owners from the native removal experiment.
// Inspect cardinalities without adding a product diagnostics API.
function retained(index: TranscriptSearchIndex) {
  const owner = index as unknown as {
    texts: Map<string, string>
    matchesByQuery: Map<string, Set<string>>
  }
  return {
    texts: owner.texts.size,
    queries: owner.matchesByQuery.size,
    members: [...owner.matchesByQuery.values()].reduce((sum, ids) => sum + ids.size, 0),
  }
}

describe('transcript search demand', () => {
  it('ingests history without retaining query answers before or after snapshot search', () => {
    const index = new TranscriptSearchIndex((id) => Number(id))
    for (let at = 0; at < 128; at++) index.set(String(at), `Item ${at}: ${'alphabet '.repeat(64)}`)
    expect(retained(index)).toEqual({ texts: 128, queries: 0, members: 0 })
    expect(index.find('ITEM 12:')).toEqual(['12'])
    expect(retained(index)).toEqual({ texts: 128, queries: 0, members: 0 })
  })

  it('keeps an incremental index only until the last search observer leaves', () => {
    const rank = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ])
    const index = new TranscriptSearchIndex((id) => rank.get(id)!)
    index.set('a', 'needle first')
    index.set('b', 'unrelated')
    let matches: string[] = [],
      reads = 0
    const stop = autorun(() => {
      matches = index.find('needle')
      reads++
    })
    const other = autorun(() => {
      index.find('first')
    })
    try {
      expect(matches).toEqual(['a'])
      expect(retained(index)).toEqual({ texts: 2, queries: 2, members: 2 })
      index.set('b', 'abc xyz')
      expect(reads).toBe(1)
      index.set('c', 'needle last')
      expect(matches).toEqual(['a', 'c'])
      index.remove('a')
      expect(matches).toEqual(['c'])
      stop()
      expect(retained(index).queries).toBe(1)
    } finally {
      stop()
      other()
    }
    expect(retained(index)).toEqual({ texts: 2, queries: 0, members: 0 })
    index.set('c', 'changed while search is closed')
    const reopen = autorun(() => {
      matches = index.find('changed')
    })
    try {
      expect(matches).toEqual(['c'])
    } finally {
      reopen()
    }
    expect(retained(index)).toEqual({ texts: 2, queries: 0, members: 0 })
  })

  it('reuses a watched query for imperative worker snapshots without rereading history', async () => {
    for (const size of [512, 2048]) {
      const index = new TranscriptSearchIndex(Number)
      for (let at = 0; at < size; at++) index.set(String(at), `Settled message ${at}`)
      index.set('0', 'needle first')
      const stop = autorun(() => {
        index.find('needle')
      })
      const snapshot = () =>
        measureWork(async () => insideReader('worker.FindSnapshot', () => index.find(' NEEDLE ')))
      try {
        // A worker request reads outside the model's reaction while Find is open.
        const warm = await snapshot()
        expect(warm.value).toEqual(['0'])
        expect(warm.work.elements).toBeLessThan(32)
        expect(warm.work.visits).toBeLessThan(32)

        index.set('1', 'needle streamed')
        const next = await snapshot()
        expect(next.value).toEqual(['0', '1'])
        expect(next.work.elements).toBeLessThan(32)
        expect(next.work.visits).toBeLessThan(32)
      } finally {
        stop()
      }
      // Once the owner leaves, no answer stays retained. This cold read also
      // proves the work meter sees a history scan rather than silently missing it.
      expect(retained(index).queries).toBe(0)
      const cold = await snapshot()
      expect(cold.value).toEqual(['0', '1'])
      expect(cold.work.elements).toBeGreaterThanOrEqual(size)
    }
  })

  it('agrees with normalized substring search for snapshots and watched edits', () => {
    const texts = new Map([
      ['late', 'ABC needle 💡'],
      ['early', 'İstanbul aab'],
      ['middle', 'ab needle'],
    ])
    const ranks = new Map([
      ['early', 0],
      ['middle', 1],
      ['late', 2],
    ])
    const index = new TranscriptSearchIndex((id) => ranks.get(id)!)
    for (const [id, text] of texts) index.set(id, text)
    const expected = (query: string) => {
      const key = query.trim().toLowerCase()
      return !key
        ? []
        : [...texts]
            .filter(([, text]) => text.toLowerCase().includes(key))
            .map(([id]) => id)
            .sort((a, b) => ranks.get(a)! - ranks.get(b)!)
    }
    let revision = 0
    for (const query of ['', ' ', 'a', 'ab', 'abc', ' NEEDLE ', '💡', 'i̇', 'aab', 'absent']) {
      expect(index.find(query)).toEqual(expected(query))
      let matches: string[] = []
      const stop = autorun(() => {
        matches = index.find(query)
      })
      try {
        expect(matches).toEqual(expected(query))
        texts.set('middle', `updated ${query} 💡 ${revision++}`)
        index.set('middle', texts.get('middle')!)
        expect(matches).toEqual(expected(query))
      } finally {
        stop()
      }
    }
    expect(retained(index).queries).toBe(0)
  })

  it('shares normalized queries, releases each separately, and keeps readers complete through reset', () => {
    const index = new TranscriptSearchIndex(Number)
    index.set('2', 'needle')
    index.set('1', 'other')
    let first: string[] = [],
      second: string[] = [],
      absent: string[] = []
    const stop = autorun(() => {
      first = index.find(' NEEDLE ')
    })
    const other = autorun(() => {
      second = index.find('needle')
    })
    const missing = autorun(() => {
      absent = index.find('missing')
    })
    try {
      expect(retained(index)).toEqual({ texts: 2, queries: 2, members: 1 })
      index.set('0', 'needle missing')
      expect(first).toEqual(['0', '2'])
      expect(second).toEqual(first)
      expect(absent).toEqual(['0'])
      stop()
      expect(retained(index).queries).toBe(2)
      index.clear()
      expect(second).toEqual([])
      expect(absent).toEqual([])
      index.set('-1', 'missing needle')
      expect(second).toEqual(['-1'])
      expect(absent).toEqual(['-1'])
    } finally {
      stop()
      other()
      missing()
    }
    expect(retained(index)).toEqual({ texts: 1, queries: 0, members: 0 })
  })
})
