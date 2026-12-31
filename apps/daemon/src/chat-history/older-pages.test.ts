/**
 * OLDER MESSAGES READ FROM THIS MACHINE (POD-9520): the pages hold the same messages under the
 * same numbers as the files the backfill would upload, a page goes on where the last one ended,
 * and what cannot be read is said.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { itemFingerprint } from '@podium/harness/driver/host'
import type { TranscriptSource } from '@podium/harness/store'
import type { SessionId, TranscriptItem } from '@podium/model'
import type { ChatHistoryJoin } from '@podium/protocol/daemon'
import { decodeChatPackWithHeader } from '@podium/runtime/chat-pack'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildHistoryPacks } from './history-packs'
import { OlderPages, type OlderRequest } from './older-pages'
import { item, sliceSource } from './test-source'

const SESSION = 'older' as SessionId
const never = new AbortController().signal

function request(extra: Partial<OlderRequest> = {}): OlderRequest {
  return { sessionId: SESSION, agentKind: 'claude-code', cwd: '/w', limit: 100, ...extra }
}

const pagesOf = (source: TranscriptSource) => new OlderPages({ readSource: async () => source })

/** Every page from the newest down, as [seq, id], oldest first. */
async function readAll(pages: OlderPages, limit: number, from?: ChatHistoryJoin) {
  const rows: [number, string][] = []
  let before: number | undefined
  for (;;) {
    const answer = await pages.page(
      request({
        limit,
        ...(from ? { join: from } : {}),
        ...(before === undefined ? {} : { before }),
      }),
      never,
    )
    expect(answer.state).toBe('read')
    rows.unshift(...answer.items.map((row): [number, string] => [row.seq, row.item.id]))
    if (!answer.hasMore) return rows
    before = answer.items[0]?.seq
  }
}

describe('older messages from this machine', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'older-pages-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  test('the pages are the files the backfill would upload: same messages, same numbers', async () => {
    const all = Array.from({ length: 1200 }, (_, n) => item(n))
    // One of them twice: only its newest place counts.
    all.splice(10, 0, item(500, { cursor: 'c:500-old' }))
    const from = { key: 'item-1000', seq: -4 }
    const plan = await buildHistoryPacks({
      source: sliceSource(all),
      join: from,
      spoolDir: join(dir, 's'),
      maxItems: 300,
    })
    if (plan.kind !== 'packs') throw new Error(plan.kind)
    const packed: [number, string][] = []
    for (const pack of plan.packs)
      for (const row of (await decodeChatPackWithHeader(new Uint8Array(await readFile(pack.path))))
        .items)
        packed.push([row.seq, row.key])
    expect(await readAll(pagesOf(sliceSource(all)), 70, from)).toEqual(packed)
    expect(packed.at(-1)).toEqual([-5, 'item-999'])
  })

  test('the newest page reads no further than it needs, and the next goes on from there', async () => {
    const source = sliceSource(Array.from({ length: 5000 }, (_, n) => item(n)))
    const pages = pagesOf(source)
    const first = await pages.page(request(), never)
    expect(first).toMatchObject({ state: 'read', hasMore: true })
    expect(first.items.at(-1)).toMatchObject({ seq: 0, item: { id: 'item-4999' } })
    expect(source.reads).toBe(1)
    const second = await pages.page(request({ before: -99 }), never)
    expect(second.items.at(-1)).toMatchObject({ seq: -100, item: { id: 'item-4899' } })
    expect(source.reads).toBe(1)
    // The same page again (another client app): read from the join, and the same.
    expect((await pages.page(request({ before: -99 }), never)).items).toEqual(second.items)
    expect(pages.openReads).toBe(1)
  })

  test('a session with nothing before its join has an empty, last page', async () => {
    const answer = await pagesOf(sliceSource([item(0), item(1)])).page(
      request({ join: { key: 'item-0', seq: 1 } }),
      never,
    )
    expect(answer).toEqual({ state: 'read', items: [], hasMore: false })
  })

  test('a conversation whose file is gone is unreadable; a session that never had one is empty', async () => {
    const resume = { kind: 'claude-session', value: 'native-1' } as const
    expect(await pagesOf(sliceSource([])).page(request({ resume }), never)).toEqual({
      state: 'unreadable',
      items: [],
      hasMore: false,
    })
    expect(await pagesOf(sliceSource([])).page(request(), never)).toEqual({
      state: 'read',
      items: [],
      hasMore: false,
    })
  })

  test('a join found by content only is read below; one that is not there is lost', async () => {
    const ts = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 10_000).toISOString()
    const rollout = Array.from({ length: 30 }, (_, n) => item(n, { id: '', ts: ts(n) }))
    const from = {
      key: 'app-server-id',
      seq: 1,
      fingerprint: itemFingerprint(rollout[25] as TranscriptItem),
      ts: ts(25),
    }
    const found = await pagesOf(sliceSource(rollout)).page(request({ join: from }), never)
    expect(found.items).toHaveLength(25)
    expect(found.items.at(-1)).toMatchObject({ seq: 0, item: { text: 'message 24' } })
    expect(
      await pagesOf(sliceSource(rollout)).page(request({ join: { key: 'gone', seq: 1 } }), never),
    ).toEqual({ state: 'lost', items: [], hasMore: false })
  })

  test('a source that cannot be read is said, and a cancelled read stops', async () => {
    const broken = new OlderPages({
      readSource: async () => {
        throw new Error('no such file')
      },
    })
    expect(await broken.page(request(), never)).toEqual({
      state: 'unreadable',
      items: [],
      hasMore: false,
    })
    const stop = new AbortController()
    stop.abort()
    const pages = pagesOf(sliceSource(Array.from({ length: 5000 }, (_, n) => item(n))))
    await expect(pages.page(request({ limit: 2000 }), stop.signal)).rejects.toThrow()
    expect(pages.openReads).toBe(0)
  })

  test("a long output's source and an image's bytes never leave with a page", async () => {
    const withSources = {
      ...item(0),
      fullOutput: { text: 'the whole output' },
      imageSources: [{ tag: 0, base64: 'AAAA' }],
    } as TranscriptItem
    const answer = await pagesOf(sliceSource([withSources])).page(request(), never)
    expect(JSON.stringify(answer)).not.toMatch(/fullOutput|imageSources|the whole output/)
  })
})
