import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatPackSha256, decodeChatPackWithHeader } from '@podium/runtime/chat-pack'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildHistoryPacks, type HistoryPackPlan } from './history-packs'
import { item, sliceSource } from './test-source'

async function packRows(plan: HistoryPackPlan) {
  if (plan.kind !== 'packs') throw new Error(plan.kind)
  const rows: { seq: number; key: string; rev: number; id: string }[] = []
  for (const pack of plan.packs) {
    const bytes = new Uint8Array(await readFile(pack.path))
    expect(chatPackSha256(bytes)).toBe(pack.sha256)
    const decoded = await decodeChatPackWithHeader(bytes)
    expect(decoded.header).toEqual({ first: pack.firstSeq, last: pack.lastSeq, items: pack.items })
    for (const row of decoded.items)
      rows.push({
        seq: row.seq,
        key: row.key,
        rev: row.rev,
        id: row.item.id,
      })
  }
  return rows
}

describe('history packs', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'history-packs-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  test('3,000 old items before 200 stored ones (lowest seq 1) become -2,999..0, oldest first', async () => {
    const all = Array.from({ length: 3200 }, (_, n) => item(n))
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: { key: 'item-3000', seq: 1 },
      spoolDir: join(dir, 's'),
      maxItems: 700,
    })
    const rows = await packRows(plan)
    expect(rows).toHaveLength(3000)
    expect(rows[0]).toEqual({ seq: -2999, key: 'item-0', rev: 0, id: 'item-0' })
    expect(rows.at(-1)).toEqual({ seq: 0, key: 'item-2999', rev: 0, id: 'item-2999' })
    for (let at = 1; at < rows.length; at++)
      expect(rows[at]?.seq).toBe((rows[at - 1]?.seq ?? 0) + 1)
    if (plan.kind !== 'packs') throw new Error('packs')
    // Cut from the join down: the newest file is full, the oldest takes the rest.
    expect(plan.packs.map((p) => [p.firstSeq, p.lastSeq])).toEqual([
      [-2999, -2800],
      [-2799, -2100],
      [-2099, -1400],
      [-1399, -700],
      [-699, 0],
    ])
  })

  test('a lowest stored seq of -40 numbers the history from -41 down', async () => {
    const all = Array.from({ length: 50 }, (_, n) => item(n))
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: { key: 'item-45', seq: -40 },
      spoolDir: join(dir, 's'),
    })
    const rows = await packRows(plan)
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 45 }, (_, n) => -85 + n))
    expect(rows.at(-1)).toMatchObject({ seq: -41, key: 'item-44' })
  })

  test('a join key the source does not hold: cannot-join, nothing spooled', async () => {
    const spoolDir = join(dir, 's')
    const plan = await buildHistoryPacks({
      source: sliceSource(Array.from({ length: 600 }, (_, n) => item(n))),
      join: { key: 'not-there', seq: 1 },
      spoolDir,
    })
    expect(plan).toEqual({ kind: 'cannot-join' })
    await expect(readdir(spoolDir)).rejects.toThrow()
  })

  test('nothing before the join, or an empty source: none', async () => {
    expect(
      await buildHistoryPacks({
        source: sliceSource([item(0), item(1)]),
        join: { key: 'item-0', seq: 1 },
        spoolDir: join(dir, 'a'),
      }),
    ).toEqual({ kind: 'none' })
    expect(
      await buildHistoryPacks({
        source: sliceSource([]),
        join: undefined,
        spoolDir: join(dir, 'b'),
      }),
    ).toEqual({ kind: 'none' })
  })

  test('no stored item: the whole source, ending at 0', async () => {
    const rows = await packRows(
      await buildHistoryPacks({
        source: sliceSource(Array.from({ length: 10 }, (_, n) => item(n))),
        join: undefined,
        spoolDir: join(dir, 's'),
      }),
    )
    expect(rows.map((r) => r.seq)).toEqual([-9, -8, -7, -6, -5, -4, -3, -2, -1, 0])
  })

  test('a key seen newer in the source is uploaded once, at its newest place before the join', async () => {
    // item-3 appears twice before the join; item-8 (stored) also appears before it.
    const all = [
      item(0),
      item(3, { cursor: 'c:3-old' }),
      item(8, { cursor: 'c:8-old' }),
      item(1),
      item(2),
      item(3),
      item(4),
      item(8),
      item(9),
    ]
    const rows = await packRows(
      await buildHistoryPacks({
        source: sliceSource(all),
        join: { key: 'item-4', seq: 5 },
        spoolDir: join(dir, 's'),
      }),
    )
    expect(rows.map((r) => [r.seq, r.key])).toEqual([
      [1, 'item-0'],
      [2, 'item-1'],
      [3, 'item-2'],
      [4, 'item-3'],
    ])
  })

  test('an item with no id is keyed by its cursor; an item with neither is left out', async () => {
    const all = [item(0, { id: '' }), item(1, { id: '', cursor: undefined }), item(2)]
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: { key: 'item-2', seq: 1 },
      spoolDir: join(dir, 's'),
    })
    expect((await packRows(plan)).map((r) => r.key)).toEqual(['c:0'])
    if (plan.kind === 'packs') expect(plan.skipped).toBe(1)
  })

  test('the same source and join cut the same files, byte for byte', async () => {
    const all = Array.from({ length: 900 }, (_, n) => item(n))
    const cut = async (spool: string) => {
      const plan = await buildHistoryPacks({
        source: sliceSource(all),
        join: { key: 'item-850', seq: 1 },
        spoolDir: join(dir, spool),
        maxItems: 300,
      })
      if (plan.kind !== 'packs') throw new Error(plan.kind)
      return plan.packs.map((p) => [p.firstSeq, p.lastSeq, p.sha256])
    }
    expect(await cut('one')).toEqual(await cut('two'))
  })

  test('files close at the raw byte budget', async () => {
    const all = Array.from({ length: 40 }, (_, n) => item(n, { text: 'x'.repeat(1000) }))
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: undefined,
      spoolDir: join(dir, 's'),
      rawBytes: 10_500,
    })
    if (plan.kind !== 'packs') throw new Error(plan.kind)
    expect(plan.packs.length).toBeGreaterThan(3)
    for (const pack of plan.packs) expect(pack.items).toBeLessThanOrEqual(10)
  })

  test('an item larger than a file can hold: unfit, nothing kept', async () => {
    const spoolDir = join(dir, 's')
    const plan = await buildHistoryPacks({
      source: sliceSource([
        item(0, { text: Array.from({ length: 400 }, () => crypto.randomUUID()).join('') }),
        item(1),
      ]),
      join: undefined,
      spoolDir,
      maxFileBytes: 1000,
    })
    expect(plan).toEqual({ kind: 'unfit', reason: 'item-too-large' })
    await expect(readdir(spoolDir)).rejects.toThrow()
  })
})
