/**
 * A CAP REFUSES BEFORE THE WALK (POD-8679). zod 3 alone parses every element of an
 * array over its `.max()` and builds an issue for each failing one; these pin the
 * helpers that check the length first.
 */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  boundedArray,
  boundedRecord,
  describeParseFailure,
  MACHINE_SESSIONS_MAX,
  PRE_AUTH_VALUE_BUDGET,
  wireBoundOf,
  withinValueBudget,
} from './wire-bounds'

const HOSTILE = 524_000

const counting = <T extends z.ZodTypeAny>(schema: T) => {
  const seen = { parsed: 0 }
  const counted = schema.refine(() => {
    seen.parsed += 1
    return true
  })
  return { counted, seen }
}

describe('a bounded array over its cap', () => {
  it('is refused with ONE issue, before any element is parsed', () => {
    const { counted, seen } = counting(z.string())
    const result = boundedArray(counted, 10).safeParse(Array(HOSTILE).fill('a'))
    expect(result.success).toBe(false)
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: 10, type: 'array', path: [] }),
    ])
    expect(seen.parsed).toBe(0)
  })

  it('costs next to nothing for the 524k wrong-typed elements that built 524,001 issues', () => {
    // The measured case: zod's own cap builds an issue per element.
    expect(
      z.array(z.string().min(1)).max(100).safeParse(Array(HOSTILE).fill(0)).error?.issues,
    ).toHaveLength(HOSTILE + 1)
    const started = performance.now()
    const result = boundedArray(z.string().min(1), 100).safeParse(Array(HOSTILE).fill(0))
    expect(performance.now() - started).toBeLessThan(50)
    expect(result.error?.issues).toHaveLength(1)
  })

  it('names the path inside a parent, through optional, readonly and default', () => {
    const parent = z.object({
      a: boundedArray(z.string(), 2).optional(),
      b: boundedArray(z.string(), 2).readonly(),
      c: boundedArray(z.string(), 2).default([]),
    })
    const result = parent.safeParse({ a: ['1', '2', '3'], b: ['1', '2', '3'], c: ['1', '2', '3'] })
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['a'], ['b'], ['c']])
    expect(parent.parse({ b: [] })).toEqual({ b: [], c: [] })
  })

  it('parses an array within its cap exactly as z.array does, min included', () => {
    expect(boundedArray(z.number(), 3).parse([1, 2, 3])).toEqual([1, 2, 3])
    expect(boundedArray(z.number(), 3).safeParse([1, 'x', 'y']).error?.issues).toHaveLength(2)
    expect(boundedArray(z.number(), 3).safeParse('x').error?.issues).toEqual([
      expect.objectContaining({ code: 'invalid_type', expected: 'array' }),
    ])
    expect(boundedArray(z.number(), 3, { min: 1 }).safeParse([]).error?.issues).toEqual([
      expect.objectContaining({ code: 'too_small' }),
    ])
  })

  it('carries its cap, and zod itself is unchanged', () => {
    expect(wireBoundOf(boundedArray(z.number(), 7))).toEqual({ kind: 'array', max: 7 })
    expect(wireBoundOf(z.array(z.number()).max(7))).toBeUndefined()
    expect(z.array(z.number()).max(1).safeParse(['x', 'y']).error?.issues).toHaveLength(3)
  })
})

describe('a bounded record', () => {
  it('refuses more keys than its cap with one issue, before any entry is parsed', () => {
    const { counted, seen } = counting(z.number())
    const record = boundedRecord(z.string(), counted, 3)
    expect(wireBoundOf(record)).toEqual({ kind: 'record', max: 3 })
    const result = record.safeParse(
      Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, 'x'])),
    )
    expect(result.error?.issues).toHaveLength(1)
    expect(seen.parsed).toBe(0)
    expect(record.parse({ a: 1, b: 2, c: 3 })).toEqual({ a: 1, b: 2, c: 3 })
  })

  it('keeps its cap through optional, and a plain record has none', () => {
    expect(
      boundedRecord(z.string(), z.number(), 1).optional().safeParse({ a: 1, b: 2 }).success,
    ).toBe(false)
    expect(wireBoundOf(z.record(z.string(), z.number()))).toBeUndefined()
  })
})

describe('the value budget', () => {
  it('counts every element, property and the root', () => {
    expect(withinValueBudget({ a: [1, 2], b: { c: null } }, 6)).toBe(true)
    expect(withinValueBudget({ a: [1, 2], b: { c: null } }, 5)).toBe(false)
    expect(withinValueBudget('x', 1)).toBe(true)
    expect(withinValueBudget([], 1)).toBe(true)
    expect(withinValueBudget([[[[]]]], 3)).toBe(false)
  })

  it('stops at the budget, not at the end of a hostile frame', () => {
    const frame = { type: 'peerHello', bindingSessionIds: Array(HOSTILE).fill(0) }
    const started = performance.now()
    expect(withinValueBudget(frame, PRE_AUTH_VALUE_BUDGET)).toBe(false)
    expect(performance.now() - started).toBeLessThan(10)
  })

  it('admits a hello carrying a full inventory and capability list', () => {
    const hello = {
      type: 'peerHello',
      v: 3,
      caps: Array(4_096).fill('cap'),
      bindingSessionIds: Array(MACHINE_SESSIONS_MAX).fill('session'),
      credential: { kind: 'machineKey', machineHint: 'm', proof: { nonce: 'n', signature: 's' } },
      claims: { machineId: 'm', hostname: 'h' },
      build: { appVersion: '1', commit: 'c' },
    }
    expect(withinValueBudget(hello, PRE_AUTH_VALUE_BUDGET)).toBe(true)
  })
})

describe('a refused frame described', () => {
  it('names the issue count and the first three issues only', () => {
    const error = z.array(z.string()).safeParse(Array(100_000).fill(0)).error
    const text = describeParseFailure(error)
    expect(text).toMatch(
      /^100000 schema issue\(s\): invalid_type at 0; invalid_type at 1; invalid_type at 2; \+99997 more$/,
    )
  })

  it('bounds anything else it is given', () => {
    expect(describeParseFailure(new SyntaxError('x'))).toBe('not JSON')
    expect(describeParseFailure(new Error('y'.repeat(10_000))).length).toBeLessThan(400)
  })
})
