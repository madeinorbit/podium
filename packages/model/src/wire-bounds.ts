/**
 * BOUNDS THAT HOLD BEFORE A FRAME IS WALKED (POD-8679).
 *
 * zod 3 builds one issue object for every failing element of an array or record
 * (GHSA-mrhx-c7xc-m3w5), and its `.max()` does NOT stop that: an array over its
 * maximum gets a `too_big` issue AND every element is still parsed. Measured with
 * zod 3.25.76: a capped `z.array(z.string()).max(100)` given 524k numbers built
 * 524,001 issues in 590 ms and grew the process by 227 MB; 524k VALID strings
 * still cost 120-160 ms. One 1 MiB frame stalled a machine process that many
 * workspaces share.
 *
 * Three bounds close that:
 *
 *  1. {@link boundedArray} and {@link boundedRecord} check a list's length (or a
 *     record's key count) against its cap FIRST, and refuse an oversized one with
 *     ONE issue before any element is parsed; only then is the value handed to
 *     `z.array` / `z.record`. Every list a peer sends the server is declared with
 *     them (the input-limits census refuses a bare `z.array` or `z.record` there).
 *     zod itself is not changed: a plain `z.array(...).max(n)` keeps zod's own
 *     behaviour.
 *  2. {@link withinValueBudget} is a hand check for frames a peer sends before it
 *     has authenticated: it counts the JSON values of a decoded frame with an early
 *     exit, so no schema walks a frame larger than a legitimate hello.
 *  3. {@link describeParseFailure} names a refused frame by its issue count and its
 *     first few issue paths, never by a formatted ZodError, whose message alone was
 *     104 MB for the frame above.
 */

import { z } from 'zod'

/**
 * Sessions one machine can hold or report: the cap on every per-machine session list.
 * Above what fits in a 1 MiB frame (about 27k session ids), so the hello inventory,
 * which names every binding file a daemon keeps, is never refused for its length.
 */
export const MACHINE_SESSIONS_MAX = 32_768
/** Capability tokens one peer can offer (the same cap as the client hello's). */
export const WIRE_CAPS_MAX = 4_096
/**
 * Elements of a list whose only bound is the frame that carries it (transcript items,
 * event lists). A 1 MiB frame with more elements than this would spend under 64 bytes
 * on each, below any real transcript item.
 */
export const WIRE_FRAME_LIST_MAX = 16_384
/**
 * Elements of a list in a machine query answer, which may be up to 4 MiB
 * (`MACHINE_QUERY_MAX_ANSWER_BYTES`): directory entries, search paths, history pages.
 */
export const WIRE_ANSWER_LIST_MAX = 65_536
/** Elements of a small descriptive list (tags, paths, fields, options of one question). */
export const WIRE_SHORT_LIST_MAX = 1_024
/** Keys of a record whose only bound is the frame that carries it. */
export const WIRE_RECORD_KEYS_MAX = 4_096

/**
 * JSON values a pre-authentication frame may hold: a hello with a full session
 * inventory and a full capability list, plus room for its credential, claims and
 * build report.
 */
export const PRE_AUTH_VALUE_BUDGET = MACHINE_SESSIONS_MAX + WIRE_CAPS_MAX + 1_024

/**
 * The mark a bounded list carries on its def, so the census and the tests can tell
 * a list that refuses before the walk from a bare `z.array` / `z.record`.
 */
type WireBound = { readonly kind: 'array' | 'record'; readonly max: number }
type BoundedDef = { wireBound?: WireBound }

/** A list declared with {@link boundedArray}: typed exactly like the array it parses into. */
export type BoundedArray<T extends z.ZodTypeAny> = z.ZodEffects<
  z.ZodArray<T>,
  z.ZodArray<T>['_output'],
  z.ZodArray<T>['_input']
>

/** A record declared with {@link boundedRecord}: typed exactly like the record it parses into. */
export type BoundedRecord<K extends z.KeySchema, V extends z.ZodTypeAny> = z.ZodEffects<
  z.ZodRecord<K, V>,
  z.ZodRecord<K, V>['_output'],
  z.ZodRecord<K, V>['_input']
>

/**
 * An array of at most `max` items. A longer one is refused with one `too_big` issue
 * and none of its items is parsed; a shorter one is parsed by `z.array(item)`.
 * `min`, when given, is the array's own lower bound.
 */
export function boundedArray<T extends z.ZodTypeAny>(
  item: T,
  max: number,
  options: { readonly min?: number } = {},
): BoundedArray<T> {
  const array =
    options.min === undefined ? z.array(item).max(max) : z.array(item).min(options.min).max(max)
  const bounded = z.preprocess((value, ctx) => {
    if (Array.isArray(value) && value.length > max)
      ctx.addIssue({
        code: z.ZodIssueCode.too_big,
        maximum: max,
        type: 'array',
        inclusive: true,
        exact: false,
        fatal: true,
      })
    return value
  }, array)
  ;(bounded._def as BoundedDef).wireBound = { kind: 'array', max }
  // The check passes the value on untouched, so the input is the array's input.
  return bounded as unknown as BoundedArray<T>
}

/**
 * A record of at most `max` keys. A larger one is refused with one issue and none
 * of its entries is parsed; a smaller one is parsed by `z.record(key, value)`.
 */
export function boundedRecord<K extends z.KeySchema, V extends z.ZodTypeAny>(
  key: K,
  value: V,
  max: number,
): BoundedRecord<K, V> {
  const bounded = z.preprocess(
    (input, ctx) => {
      if (isPlainObject(input) && hasMoreKeys(input, max))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `record has more than ${max} keys`,
          params: { maxKeys: max },
          fatal: true,
        })
      return input
    },
    z.record(key, value),
  )
  ;(bounded._def as BoundedDef).wireBound = { kind: 'record', max }
  return bounded as unknown as BoundedRecord<K, V>
}

/** The cap a schema declared with {@link boundedArray} or {@link boundedRecord} holds, if it is one. */
export function wireBoundOf(schema: unknown): WireBound | undefined {
  return schema instanceof z.ZodEffects ? (schema._def as BoundedDef).wireBound : undefined
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const hasMoreKeys = (value: Record<string, unknown>, max: number): boolean => {
  let count = 0
  for (const _ in value) if (++count > max) return true
  return false
}

/**
 * Does a decoded JSON value hold at most `budget` values (every array element,
 * every object property and the root each count one)? Stops at the first value
 * over the budget, so its cost is bounded by the budget, not by the frame.
 */
export function withinValueBudget(value: unknown, budget: number): boolean {
  // Every value is counted when it is popped; the stack never holds more values
  // than the budget has left, so neither the walk nor the stack outgrows it.
  let remaining = budget
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const next = stack.pop()
    if (--remaining < 0) return false
    if (Array.isArray(next)) {
      if (stack.length + next.length > remaining) return false
      for (const item of next) stack.push(item)
    } else if (isPlainObject(next)) {
      for (const key in next) {
        if (stack.length >= remaining) return false
        stack.push(next[key])
      }
    }
  }
  return true
}

const DESCRIBED_ISSUES = 3

/**
 * A bounded description of why a frame was refused: the issue count and the code
 * and path of its first few issues. Never the ZodError's own message, which
 * formats every issue.
 */
export function describeParseFailure(error: unknown): string {
  if (error instanceof z.ZodError) {
    const shown = error.issues
      .slice(0, DESCRIBED_ISSUES)
      .map((issue) => `${issue.code} at ${issue.path.slice(0, 8).join('.') || '(root)'}`)
    const more = error.issues.length - shown.length
    return `${error.issues.length} schema issue(s): ${shown.join('; ')}${more > 0 ? `; +${more} more` : ''}`
  }
  if (error instanceof SyntaxError) return 'not JSON'
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}
