/**
 * Counted limits (POD-7831). One UPSERT counts an attempt and sets its lock; one indexed
 * read checks it. No process holds a budget. A live lock cannot be extended or evicted by
 * concurrent failures. Success clears only the key its caller names.
 *
 * The primary key is (scope, key), and window_start moves in the UPSERT: windows begin at
 * the first attempt, rather than at clock boundaries. NULL due preserves the identifier's
 * failures until success or lock. The server supplies a global port and its migrations
 * schedule the expiry job inside this statement, through deadline triggers on both engines.
 */
import { and, asc, eq, isNotNull, lte, or, sql } from 'drizzle-orm'
import { pgIdentityTables } from './schema/pg'
import { sqliteIdentityTables } from './schema/sqlite'
import { p, prepared, registerHandle } from './statements'
import type { IdentityDatabase } from './types'

export interface LimitKey {
  scope: string
  key: string
}

export interface CountedAttempt extends LimitKey {
  max: number
  /** NULL: keep failures until success or lock. */
  windowMs: number | null
  /** 0: a count budget, with no lock. */
  lockMs: number
  /** Mobile pairing retains failures from the most recent failure. */
  sliding?: boolean
}

export interface LimitState extends LimitKey {
  count: number
  lockedUntil: number
  due: number | null
}

export interface CountedLimits {
  /** One statement for one attempt, including all sign-in layers when present. */
  count(attempts: readonly CountedAttempt[], now: number): Promise<LimitState[]>
  /** One read for up to three keys. Seconds until the latest lock ends, or 0. */
  lockedFor(keys: readonly LimitKey[], now: number): Promise<number>
  clear(key: LimitKey): Promise<void>
  /** Bounded deletion, then the earliest remaining deadline. Called by the expiry worker. */
  sweep(scope: string, now: number, limit: number): Promise<{ removed: number; next?: number }>
}

type Values = Record<string, string | number | null>
const P = (name: string) => sql.placeholder(name)
const number = (name: string) => sql`CAST(${P(name)} AS bigint)`

const countStatement = (size: number) =>
  prepared<Values, LimitState>((db, t) => {
    const table = t.countedLimits
    // Per-row rules travel with the VALUES, as bound CASE expressions in the update. A
    // sign-in has at most three layers, so there are exactly three prepared shapes.
    const rule = (name: string) =>
      size === 1
        ? number(`${name}0`)
        : sql`CASE ${sql.join(
            Array.from(
              { length: size - 1 },
              (_, i) =>
                sql`WHEN ${table.scope} = ${P(`scope${i}`)} AND ${table.key} = ${P(`key${i}`)}
                THEN ${number(`${name}${i}`)}`,
            ),
            sql` `,
          )} ELSE ${number(`${name}${size - 1}`)} END`
    const now = number('now')
    const liveLock = sql`${table.lockedUntil} > ${now}`
    // A second process can be slightly behind the first one's clock. That never buys
    // another budget: only an ended lock or window resets the count.
    // Moving an old unbounded policy onto a finite window starts that window afresh.
    const reset = sql`(${table.lockedUntil} > 0 OR (${table.due} IS NOT NULL AND ${table.due} <= ${now})
      OR (${table.due} IS NULL AND ${rule('window')} IS NOT NULL))`
    const count = sql`CASE WHEN ${liveLock} THEN ${table.count} WHEN ${reset} THEN 1 ELSE ${table.count} + 1 END`
    const locks = sql`${rule('lock')} > 0 AND ${count} >= ${rule('max')}`
    const lockedUntil = sql`CASE WHEN ${liveLock} THEN ${table.lockedUntil} WHEN ${locks} THEN ${now} + ${rule('lock')} ELSE 0 END`
    const due = sql`CASE
      WHEN ${liveLock} THEN ${table.due}
      WHEN ${locks} THEN ${now} + ${rule('lock')}
      WHEN ${rule('window')} IS NULL THEN NULL
      WHEN ${reset} OR ${rule('sliding')} = 1 THEN ${now} + ${rule('window')}
      ELSE ${table.due} END`
    return db
      .insert(table)
      .values(
        Array.from({ length: size }, (_, i) => ({
          scope: P(`scope${i}`),
          key: P(`key${i}`),
          windowStart: now,
          count: 1,
          lockedUntil: sql`CASE WHEN ${number(`lock${i}`)} > 0 AND ${number(`max${i}`)} <= 1 THEN ${now} + ${number(`lock${i}`)} ELSE 0 END`,
          due: sql`CASE
            WHEN ${number(`lock${i}`)} > 0 AND ${number(`max${i}`)} <= 1 THEN ${now} + ${number(`lock${i}`)}
            WHEN ${number(`window${i}`)} IS NULL THEN NULL
            ELSE ${now} + ${number(`window${i}`)} END`,
        })),
      )
      .onConflictDoUpdate({
        target: [table.scope, table.key],
        set: {
          count,
          lockedUntil,
          due,
          windowStart: sql`CASE WHEN NOT (${liveLock}) AND ${reset} THEN ${now} ELSE ${table.windowStart} END`,
        },
      })
      .returning({
        scope: table.scope,
        key: table.key,
        count: table.count,
        lockedUntil: table.lockedUntil,
        due: table.due,
      })
  })

const countOne = countStatement(1)
const countTwo = countStatement(2)
const countThree = countStatement(3)
const locked = prepared<Values, { lockedUntil: number }>((db, t) =>
  db
    .select({ lockedUntil: t.countedLimits.lockedUntil })
    .from(t.countedLimits)
    .where(
      or(
        and(eq(t.countedLimits.scope, P('scope0')), eq(t.countedLimits.key, P('key0'))),
        and(eq(t.countedLimits.scope, P('scope1')), eq(t.countedLimits.key, P('key1'))),
        and(eq(t.countedLimits.scope, P('scope2')), eq(t.countedLimits.key, P('key2'))),
      ),
    ),
)
const clear = prepared<LimitKey>((db, t) =>
  db
    .delete(t.countedLimits)
    .where(and(eq(t.countedLimits.scope, P('scope')), eq(t.countedLimits.key, P('key')))),
)
const expired = prepared<{ scope: string; now: number; limit: number }, LimitKey>((db, t) => {
  const table = t.countedLimits
  return db
    .delete(table)
    .where(
      sql`(${table.scope}, ${table.key}) IN (${db
        .select({ scope: table.scope, key: table.key })
        .from(table)
        .where(and(eq(table.scope, P('scope')), lte(table.due, p(table.due, 'now'))))
        .orderBy(asc(table.due))
        .limit(P('limit'))}) AND ${table.due} <= ${number('now')}`,
    )
    .returning({ scope: table.scope, key: table.key })
})
const next = prepared<{ scope: string }, { due: number }>((db, t) =>
  db
    .select({ due: t.countedLimits.due })
    .from(t.countedLimits)
    .where(and(eq(t.countedLimits.scope, P('scope')), isNotNull(t.countedLimits.due)))
    .orderBy(asc(t.countedLimits.due))
    .limit(1),
)

/** A root/global database port, shared by all the identity cores and workspaces over it. */
export function createCountedLimits(database: IdentityDatabase): CountedLimits {
  const db = database.db
  registerHandle(
    db,
    database.dialect === 'pg' ? pgIdentityTables : sqliteIdentityTables,
    database.dialect,
  )
  return countedLimitsForHandle(db)
}

/** A handle already registered by the runtime, including the current library transaction. */
export function countedLimitsForHandle(db: object): CountedLimits {
  return {
    async count(attempts, now) {
      if (attempts.length < 1 || attempts.length > 3)
        throw new RangeError('one to three limit layers')
      // One expiry job per scope, and one row per scope in an attempt. Every writer takes
      // counter and expiry-job locks in the same scope order, including all three sign-in layers.
      if (new Set(attempts.map((attempt) => attempt.scope)).size !== attempts.length)
        throw new RangeError('limit layers must have different scopes')
      attempts = [...attempts].sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0))
      const values: Values = { now }
      for (const [i, attempt] of attempts.entries()) {
        if (
          !(attempt.max > 0) ||
          !(attempt.lockMs >= 0) ||
          (attempt.windowMs !== null && !(attempt.windowMs > 0))
        )
          throw new RangeError('invalid counted limit')
        values[`scope${i}`] = attempt.scope
        values[`key${i}`] = attempt.key
        values[`max${i}`] = attempt.max
        values[`lock${i}`] = attempt.lockMs
        values[`window${i}`] = attempt.windowMs
        values[`sliding${i}`] = attempt.sliding ? 1 : 0
      }
      return await (attempts.length === 1
        ? countOne
        : attempts.length === 2
          ? countTwo
          : countThree)(db).run(values)
    },
    async lockedFor(keys, now) {
      if (keys.length < 1 || keys.length > 3) throw new RangeError('one to three limit layers')
      const first = keys[0]
      if (!first) throw new RangeError('one to three limit layers')
      const second = keys[1] ?? first
      const third = keys[2] ?? second
      const rows = await locked(db).run({
        scope0: first.scope,
        key0: first.key,
        scope1: second.scope,
        key1: second.key,
        scope2: third.scope,
        key2: third.key,
      })
      return Math.max(0, ...rows.map((row) => Math.ceil((row.lockedUntil - now) / 1000)))
    },
    async clear(key) {
      await clear(db).run(key)
    },
    async sweep(scope, now, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new RangeError('limit must be 1 to 100')
      const removed = await expired(db).run({ scope, now, limit })
      const [row] = await next(db).run({ scope })
      return { removed: removed.length, ...(row ? { next: row.due } : {}) }
    },
  }
}
