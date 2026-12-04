import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import { generatedTables, tableBlocks } from './generate-pg-schema'

describe('Postgres schema generation checks', () => {
  it('orders generated tables by export name regardless of module insertion order', () => {
    const alpha = sqliteTable('alpha', { id: text('id') })
    const zebra = sqliteTable('zebra', { id: text('id') })
    const identity = sqliteTable('identity_fixture', { id: text('id') })
    const tables = { zebra, identity, other: 'not a table', alpha }
    expect(generatedTables(tables).map(([name]) => name)).toEqual(['alpha', 'zebra'])
    expect(generatedTables(tables)).toEqual(generatedTables({ alpha, zebra }))
  })

  it('compares tables independently of declaration order and neighboring comments', () => {
    const alpha = "export const alpha = pgTable('alpha', { id: textC('id') })"
    const zebra = "export const zebra = pgTable('zebra', { id: textC('id') })"
    const first = tableBlocks(
      `${alpha}\n${zebra}\n/** The schema's table set. */\nexport const tables = { alpha, zebra }`,
    )
    const second = tableBlocks(`${zebra}\n/** A hand-written table annotation. */\n${alpha}\n`)
    expect(first.size).toBe(2)
    expect(first.get('alpha')?.syntax).toBe(second.get('alpha')?.syntax)
    expect(first.get('zebra')?.syntax).toBe(second.get('zebra')?.syntax)
  })

  it('ignores line wrapping and inline comments while preserving table terms', () => {
    const compact = tableBlocks(
      "export const alpha = pgTable('alpha', { id: textC('id').notNull() })",
    )
    const annotated = tableBlocks(`export const alpha = pgTable(
  'alpha',
  {
    // Keep the reason this column exists.
    id: textC('id').notNull(),
  },
)`)
    expect(annotated.get('alpha')?.syntax).toBe(compact.get('alpha')?.syntax)
  })

  it('detects changed types, constraints, literal contents and missing tables', () => {
    const original =
      "export const alpha = pgTable('alpha', { id: textC('id').notNull().default('a b') })"
    const wanted = tableBlocks(original).get('alpha')?.syntax
    for (const changed of [
      original.replace('textC', 'int8'),
      original.replace('.notNull()', ''),
      original.replace("'a b'", "'a  b'"),
      original.replace('alpha =', 'renamed ='),
    ]) {
      expect(tableBlocks(changed).get('alpha')?.syntax).not.toBe(wanted)
    }
  })

  it('preserves operators and whitespace inside SQL literals', () => {
    const original =
      "export const alpha = pgTable('alpha', { id: int8('id').default(-1), note: textC('note').default(sql`'a b'`) })"
    const wanted = tableBlocks(original).get('alpha')?.syntax
    for (const changed of [original.replace('-1', '+1'), original.replace('a b', 'a  b')]) {
      expect(tableBlocks(changed).get('alpha')?.syntax).not.toBe(wanted)
    }
  })
})
