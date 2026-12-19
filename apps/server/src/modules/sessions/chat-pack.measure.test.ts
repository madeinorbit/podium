/**
 * MEASUREMENT, NOT A CHECK (POD-9058, acceptance 7): what packing saves in the database, and how
 * long the pack commit holds the workspace's write lock. Skipped unless
 * `PODIUM_CHAT_PACK_MEASURE=1`; run it on the Postgres leg:
 *
 *   PODIUM_CHAT_PACK_MEASURE=1 bun run test:lane -- server-store-pg \
 *     apps/server/src/modules/sessions/chat-pack.measure.test.ts
 *
 * `PODIUM_CHAT_PACK_SESSIONS` sessions (default 100) of `PODIUM_CHAT_PACK_ITEMS` items each
 * (default 670, the operator's average, `operator-planner-statistics.ts`). The items are
 * synthetic, in the operator's mix by size: about 4.4 KB an item on average (75 GB a year at
 * 47,000 items a day), most of it in a third of the items that carry a tool's output. The bytes
 * are scaled to 1,000 sessions. Each pack commit (BEGIN with the workspace lock, the range check,
 * the pack row, the delete, COMMIT) is timed from the caller.
 */
import { performance } from 'node:perf_hooks'
import { blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { asSessionId, type SessionId, type TranscriptItem } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { chatPackKey, encodeChatPack } from '../../store/chat-pack-file'
import { CHAT_PACK_AFTER_MS } from '../../store/chat-packs'
import { openTestStore } from '../../test-support/open-test-store'
import { storeSql } from '../../test-support/store-sql'
import { itemsPerFile } from './chat-pack-job'

const ENABLED = process.env.PODIUM_CHAT_PACK_MEASURE === '1'
const SESSIONS = Number(process.env.PODIUM_CHAT_PACK_SESSIONS ?? 100)
const ITEMS = Number(process.env.PODIUM_CHAT_PACK_ITEMS ?? 670)
const T0 = Date.UTC(2030, 0, 1)

/** A small seeded generator, so two runs measure the same items. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS = (
  'the a to of and in is it that for on with as this be are file test run error line function ' +
  'return const value type string number import export from session server store item pack ' +
  'read write commit row table index query job worker build check change fix update add remove ' +
  'when then if else not all one each new old first last next before after because so we you ' +
  'should would could will can may need use make see look find keep move open close start stop'
).split(' ')

function words(next: () => number, count: number): string {
  const out: string[] = []
  for (let n = 0; n < count; n++) {
    // Zipf-like: early words far more often.
    out.push(WORDS[Math.floor(WORDS.length * next() ** 2.5)] ?? 'the')
  }
  return out.join(' ')
}

function codeLines(next: () => number, lines: number): string {
  const out: string[] = []
  for (let n = 0; n < lines; n++) {
    const indent = '  '.repeat(Math.floor(next() * 4))
    const id = Math.floor(next() * 100_000)
    out.push(
      `${String(n + 1).padStart(4)}\t${indent}${words(next, 3 + Math.floor(next() * 6))}(${id}, '${words(next, 2)}');`,
    )
  }
  return out.join('\n')
}

/** One item of the mix: prose, a tool call, or a tool call with its output. */
function syntheticItem(next: () => number, session: number, n: number): TranscriptItem {
  const ts = new Date(T0 + n * 2_000).toISOString()
  const id = `s${session}-i${n}`
  const kind = next()
  if (kind < 0.35)
    return { id, role: 'assistant', ts, text: words(next, 40 + Math.floor(next() * 120)) }
  if (kind < 0.45) return { id, role: 'user', ts, text: words(next, 10 + Math.floor(next() * 60)) }
  const input = JSON.stringify({
    command: `bun run ${words(next, 3)}`,
    path: `apps/server/src/${words(next, 1)}/${words(next, 1)}.ts`,
  })
  const output = kind < 0.65 ? '' : codeLines(next, 40 + Math.floor(next() * 260))
  return {
    id,
    role: 'tool',
    ts,
    text: '',
    toolName: next() < 0.5 ? 'Bash' : 'Read',
    toolUseId: `toolu_${session}_${n}`,
    toolInputJson: input,
    ...(output ? { toolResult: output } : {}),
  }
}

function p95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
}

const opened: SessionStore[] = []
afterAll(async () => {
  for (const store of opened.splice(0)) await store.close()
})

describe.skipIf(!ENABLED)('chat packs: bytes and lock hold (measurement)', () => {
  it(
    `packs ${SESSIONS} sessions of ${ITEMS} items`,
    async () => {
      const store = await openTestStore(':memory:')
      opened.push(store)
      const db = storeSql(store)
      const files = new MemoryBlobStorage().forWorkspace(store.workspaceId)
      const next = random(9058)
      let itemBytes = 0
      const sessions: SessionId[] = []
      for (let s = 0; s < SESSIONS; s++) {
        const sessionId = asSessionId(`measure-${s}`)
        sessions.push(sessionId)
        for (let start = 0; start < ITEMS; start += 200) {
          const batch = Array.from({ length: Math.min(200, ITEMS - start) }, (_, k) =>
            syntheticItem(next, s, start + k),
          )
          for (const item of batch) itemBytes += Buffer.byteLength(JSON.stringify(item))
          await db.transaction(
            async () => await store.chatItems.append(sessionId, batch, { now: T0 }),
          )
        }
      }
      const size = async (table: string) =>
        Number(
          (
            await db.get<{ n: number | string }>(
              db.engine === 'pg'
                ? sql`SELECT pg_total_relation_size(${table}) AS n`
                : sql`SELECT sum(pgsize) AS n FROM dbstat WHERE name = ${table} OR name IN
                    (SELECT name FROM sqlite_master WHERE tbl_name = ${table} AND type = 'index')`,
            )
          )?.n ?? 0,
        )
      const before = { items: await size('chat_items'), packs: await size('chat_packs') }

      const holds: number[] = []
      let fileBytes = 0
      let packCount = 0
      for (const sessionId of sessions) {
        for (;;) {
          const state = await store.chatPacks.state(sessionId)
          if (state.rows === 0) break
          expect((state.newestStoredAt ?? 0) + CHAT_PACK_AFTER_MS).toBeGreaterThan(T0)
          const rows = await store.chatPacks.lowestRows(sessionId, itemsPerFile(state))
          const encoded = await encodeChatPack(rows)
          const key = chatPackKey(sessionId, encoded.firstSeq, encoded.sha256)
          await files.put(blobKey(key), encoded.bytes)
          fileBytes += encoded.bytes.byteLength
          packCount += 1
          const started = performance.now()
          const result = await store.transact(
            async () =>
              await store.chatPacks.commitPack(sessionId, {
                firstSeq: encoded.firstSeq,
                lastSeq: encoded.lastSeq,
                maxRev: encoded.maxRev,
                fileKey: key,
                bytes: encoded.bytes.byteLength,
                items: encoded.items,
                sha256: encoded.sha256,
              }),
          )
          holds.push(performance.now() - started)
          expect(result.committed).toBe(true)
        }
      }
      const rowsLeft = Number(
        (await db.get<{ n: number | string }>(sql`SELECT count(*) AS n FROM chat_items`))?.n,
      )
      expect(rowsLeft).toBe(0)
      const after = { packs: await size('chat_packs') }
      const per1000 = (bytes: number) => Math.round((bytes * 1000) / SESSIONS)
      const report = {
        engine: db.engine,
        sessions: SESSIONS,
        itemsPerSession: ITEMS,
        itemJsonBytesPer1000Sessions: per1000(itemBytes),
        beforeChatItemsBytesPer1000Sessions: per1000(before.items),
        afterChatPacksBytesPer1000Sessions: per1000(after.packs),
        packFiles: packCount,
        packFileBytesPer1000Sessions: per1000(fileBytes),
        compression: Number((itemBytes / fileBytes).toFixed(2)),
        commitHoldMs: {
          p50: Number([...holds].sort((a, b) => a - b)[Math.floor(holds.length / 2)]?.toFixed(2)),
          p95: Number(p95(holds).toFixed(2)),
          max: Number(Math.max(...holds).toFixed(2)),
          samples: holds.length,
        },
      }
      console.log(`CHAT-PACK-MEASURE ${JSON.stringify(report)}`)
    },
    60 * 60_000,
  )
})


it.runIf(!ENABLED)('is an opt-in measurement and does not run in the default lane', () => {
  expect(ENABLED).toBe(false)
})
