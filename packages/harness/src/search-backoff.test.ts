import { describe, expect, it } from 'vitest'
import { searchIsDue } from './search-backoff.js'

describe('searchIsDue', () => {
  it('searches at once, then at growing gaps, then every 32 looks', () => {
    const due = Array.from({ length: 130 }, (_, looks) => looks).filter(searchIsDue)
    expect(due).toEqual([0, 1, 2, 4, 8, 16, 32, 64, 96, 128])
  })
})
