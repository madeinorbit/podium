import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BlobStore } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { fileByteSource, fileIdFor, readIndexWindow } from '@podium/harness/store'
import { asMachineId, asWorkspaceId } from '@podium/model'
import { type MirrorReadResult, MirrorService, PartedLake } from '@podium/sync'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { transcriptRecordMapperFor } from './harness-manifest'
import { TranscriptIndexer } from './modules/memory/transcript-indexer'
import type { SessionStore } from './store'
import { captureLogs } from './test-support/capture-logs'
import { forceFeature } from './test-support/features'
import { openTestStore } from './test-support/open-test-store'
import { openWorkspaceStores } from './test-support/workspace-stores'

// The indexer only runs where a transcript index exists, and that is the
// `command-palette` flag read at store construction (PDM-25).
forceFeature('command-palette', true)

type IndexerDeps = ConstructorParameters<typeof TranscriptIndexer>[0]

/** Hold completed lake reads outside the write transaction until the race is arranged. */
function holdReads(readItems: IndexerDeps['readItems'], count = 1) {
  let markReady = () => {}
  let release = () => {}
  const ready = new Promise<void>((resolve) => {
    markReady = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let reads = 0
  return {
    ready,
    release,
    readItems: vi.fn<IndexerDeps['readItems']>(async (...args) => {
      const result = await readItems(...args)
      if (++reads === count) markReady()
      await released
      return result
    }),
  }
}

// TranscriptIndexer (docs/spec/search-v1.md §2.3) driven end-to-end through a real
// MirrorService over a fake daemon: chunk hooks feed the indexer, so the tests pin
// the mirror↔indexer contract (chunk-boundary safety, truncate→reindex) rather
// than calling the indexer's internals directly.

const userLine = (uuid: string, text: string): string =>
  `${JSON.stringify({
    type: 'user',
    uuid,
    timestamp: '2026-07-01T10:00:00.000Z',
    message: { role: 'user', content: text },
  })}\n`

const assistantLine = (uuid: string, text: string): string =>
  `${JSON.stringify({
    type: 'assistant',
    uuid,
    timestamp: '2026-07-01T10:00:05.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
  })}\n`

/** In-memory daemon fs: ranged reads over one buffer per path. */
class FakeDaemonFs {
  private readonly files = new Map<string, Buffer>()

  set(path: string, content: string | Buffer): void {
    this.files.set(path, Buffer.from(content))
  }

  read = async (
    _machineId: string,
    req: { path: string; offset: number; maxBytes: number },
  ): Promise<MirrorReadResult> => {
    const content = this.files.get(req.path) ?? Buffer.alloc(0)
    const size = content.length
    const end = Math.min(size, req.offset + req.maxBytes)
    const slice = req.offset < size ? content.subarray(req.offset, end) : Buffer.alloc(0)
    return { data: slice.toString('base64'), fileSize: size, eof: end >= size }
  }
}

describe('TranscriptIndexer', () => {
  const cleanups: (() => void | Promise<void>)[] = []
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn()
  })

  /** `unreadable` makes every lake read fail, as an I/O error on the backend would. */
  async function setup(options: { unreadable?: boolean } = {}) {
    const store = await openTestStore(':memory:')
    const workspaceId = asWorkspaceId('w-index')
    const blobs = new MemoryBlobStorage().forWorkspace(workspaceId)
    const failing = async (): Promise<never> => {
      throw new Error('EIO: lake backend unreadable')
    }
    const unreadable: BlobStore = {
      conditionalWrites: blobs.conditionalWrites,
      put: (key, body, opts) => blobs.put(key, body, opts),
      get: failing,
      head: failing,
      delete: (key, opts) => blobs.delete(key, opts),
      list: (prefix) => blobs.list(prefix),
      copy: (from, to, opts) => blobs.copy(from, to, opts),
    }
    const lake = new PartedLake(options.unreadable ? unreadable : blobs, workspaceId)
    const fs = new FakeDaemonFs()
    const mapper = transcriptRecordMapperFor('claude-code')
    if (!mapper) throw new Error('claude-code grammar missing')
    const indexer = new TranscriptIndexer({
      mirror: store.conversations.mirror,
      index: store.conversations.transcriptIndex,
      readItems: async (machineId, nativeId, from, to, windowBytes) =>
        await readIndexWindow(
          lake.source(
            { machineId, nativeId, incarnation: 1 },
            async () => await store.conversations.mirror.mirrorCursor(machineId, nativeId),
          ),
          fileIdFor(nativeId),
          mapper,
          from,
          to,
          windowBytes,
        ),
    })
    const mirror = new MirrorService(store.conversations.mirror, lake, fs.read, Date.now, {
      chunkDelayMs: 0,
      passBudgetBytes: Number.MAX_SAFE_INTEGER,
      onBytes: (m, n) => indexer.onBytes(m, n),
      onTruncate: (m, n) => indexer.onTruncate(m, n),
    })
    cleanups.push(async () => {
      await store.close()
    })
    return { store, fs, mirror, indexer }
  }

  async function seed(store: SessionStore, nativeId: string): Promise<string> {
    const path = `/home/u/.claude/projects/-proj/${nativeId}.jsonl`
    await store.conversations.registry.ensure({
      machineId: asMachineId('m1'),
      nativeId,
      providerId: 'claude-code-jsonl',
      path,
    })
    return path
  }

  async function settle(mirror: MirrorService, indexer: TranscriptIndexer): Promise<void> {
    await mirror.settled(asMachineId('m1'))
    await indexer.settled()
    // One extra turn: the last onBytes may have scheduled a run after settled()
    // sampled an empty map.
    await new Promise((r) => setTimeout(r, 10))
    await indexer.settled()
  }

  it('indexes user/assistant text once, skipping non-message records', async () => {
    const { store, fs, mirror, indexer } = await setup()
    const path = await seed(store, 'conv')
    const content =
      userLine('u1', 'find the flux capacitor') +
      // Non-message records: tool result, meta, summary — none are prose.
      `${JSON.stringify({ type: 'summary', summary: 'Flux hunt', leafUuid: 'a1' })}\n` +
      `${JSON.stringify({
        type: 'user',
        uuid: 'u2',
        isMeta: true,
        message: { role: 'user', content: 'injected skill body' },
      })}\n` +
      assistantLine('a1', 'It lives in engine.ts')
    fs.set(path, content)

    await mirror.enqueue(asMachineId('m1'), 'conv', path)
    await settle(mirror, indexer)

    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'conv')).map(
        (r) => r.content,
      ),
    ).toEqual(['find the flux capacitor', 'It lives in engine.ts'])
    expect(await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'conv')).toBe(
      Buffer.byteLength(content),
    )
  })

  it('indexes a record split across two mirror chunks exactly once', async () => {
    const { store, fs, mirror, indexer } = await setup()
    const path = await seed(store, 'split')
    const first = userLine('u1', 'part one message')
    const second = assistantLine('a1', 'the split record answer')
    // Chunk 1 ends MID-record: the partial trailing line must wait.
    const cut = first.length + Math.floor(second.length / 2)
    const whole = first + second
    fs.set(path, whole.slice(0, cut))

    await mirror.enqueue(asMachineId('m1'), 'split', path)
    await settle(mirror, indexer)
    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'split')).map(
        (r) => r.content,
      ),
    ).toEqual(['part one message'])
    expect(
      await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'split'),
    ).toBe(first.length) // partial line waits

    // The rest of the record arrives.
    fs.set(path, whole)
    await mirror.enqueue(asMachineId('m1'), 'split', path)
    await settle(mirror, indexer)

    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'split')).map(
        (r) => r.content,
      ),
    ).toEqual(['part one message', 'the split record answer'])
    expect(
      await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'split'),
    ).toBe(Buffer.byteLength(whole))
  })

  it('truncate (source rewrite) drops the index and reindexes the new content', async () => {
    const { store, fs, mirror, indexer } = await setup()
    const path = await seed(store, 'rewrite')
    const original =
      userLine('u1', 'original long conversation') + assistantLine('a1', 'old answer')
    fs.set(path, original)
    await mirror.enqueue(asMachineId('m1'), 'rewrite', path)
    await settle(mirror, indexer)
    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'rewrite')).map(
        (r) => r.content,
      ),
    ).toEqual(['original long conversation', 'old answer'])

    // Native file rewritten SHORTER — mirror truncates and re-pulls; the index
    // must drop the stale rows and reindex only what the new file holds.
    const rewritten = userLine('u9', 'fresh rewritten history')
    fs.set(path, rewritten)
    await mirror.enqueue(asMachineId('m1'), 'rewrite', path)
    await settle(mirror, indexer)

    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'rewrite')).map(
        (r) => r.content,
      ),
    ).toEqual(['fresh rewritten history'])
    expect(
      await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'rewrite'),
    ).toBe(Buffer.byteLength(rewritten))
  })

  it('degrades to a no-op without throwing when FTS5 is unavailable', async () => {
    const store = await openTestStore(':memory:')
    cleanups.push(() => store.close())
    // Simulate the no-FTS runtime: the availability flag is what gates every path.
    Object.assign(store, { transcriptFtsAvailable: false })
    const indexer = new TranscriptIndexer({
      mirror: store.conversations.mirror,
      index: store.conversations.transcriptIndex,
      readItems: async () => undefined,
    })
    await seed(store, 'nofts')
    await store.conversations.mirror.setMirrorCursor(
      asMachineId('m1'),
      'nofts',
      0,
      100,
      '2026-07-01T10:00:00.000Z',
    )

    expect(() => indexer.onBytes(asMachineId('m1'), 'nofts')).not.toThrow()
    await indexer.settled()
    expect(
      await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'nofts'),
    ).toBe(0) // nothing consumed
    expect(() => indexer.onTruncate(asMachineId('m1'), 'nofts')).not.toThrow()
  })

  // ---- backfill (pre-P5 lakes): segments fully mirrored before the indexer
  // existed never receive an onBytes hook — backfillMachine sweeps them, paced
  // like the mirror's bootstrap (windows + budget + unref'd delays).

  /** A store + on-disk lake dir seeded with pre-P5 segments: lake file present,
   *  mirrored_bytes set, indexed_bytes 0 — exactly what a deploy inherits. */
  async function backfillSetup(
    segments: { nativeId: string; content: string }[],
    options?: ConstructorParameters<typeof TranscriptIndexer>[1],
  ) {
    const store = await openTestStore(':memory:')
    const lakeDir = mkdtempSync(join(tmpdir(), 'podium-backfill-'))
    cleanups.push(async () => {
      await store.close()
      rmSync(lakeDir, { recursive: true, force: true })
    })
    mkdirSync(join(lakeDir, 'm1'), { recursive: true })
    for (const s of segments) {
      await seed(store, s.nativeId)
      writeFileSync(join(lakeDir, 'm1', `${s.nativeId}.jsonl`), s.content)
      await store.conversations.mirror.setMirrorCursor(
        asMachineId('m1'),
        s.nativeId,
        0,
        Buffer.byteLength(s.content),
        '2026-07-01T10:00:00.000Z',
      )
    }
    const deps: IndexerDeps = {
      mirror: store.conversations.mirror,
      index: store.conversations.transcriptIndex,
      readItems: async (machineId, nativeId, from, to, windowBytes) => {
        const mapper = transcriptRecordMapperFor('claude-code')
        if (!mapper) return undefined
        return await readIndexWindow(
          fileByteSource(join(lakeDir, 'm1', `${nativeId}.jsonl`)),
          fileIdFor(nativeId),
          mapper,
          from,
          to,
          windowBytes,
        )
      },
    }
    const indexer = new TranscriptIndexer(deps, { chunkDelayMs: 0, ...options })
    const lakePathFor = (nativeId: string) => join(lakeDir, 'm1', `${nativeId}.jsonl`)
    return { store, indexer, lakePathFor, deps }
  }

  it.each([
    'onBytes',
    'backfillMachine',
  ] as const)('two indexers racing through %s store the window once', async (trigger) => {
    const nativeId = 'racing'
    const content =
      userLine('u1', 'shared window question') + assistantLine('a1', 'shared window answer')
    const { deps } = await backfillSetup([{ nativeId, content }])
    const held = holdReads(deps.readItems, 2)
    const first = new TranscriptIndexer({ ...deps, readItems: held.readItems }, { chunkDelayMs: 0 })
    const second = new TranscriptIndexer(
      { ...deps, readItems: held.readItems },
      { chunkDelayMs: 0 },
    )
    const append = vi.spyOn(deps.index, 'append')
    const logs = captureLogs()
    cleanups.push(() => logs.restore())
    const machineId = asMachineId('m1')
    const runs = [first[trigger](machineId, nativeId), second[trigger](machineId, nativeId)]
    cleanups.unshift(async () => {
      held.release()
      await Promise.allSettled(runs)
    })
    await held.ready
    expect(await deps.index.rows(machineId, nativeId)).toEqual([])
    expect(await deps.index.indexedCursor(machineId, nativeId)).toBe(0)
    held.release()
    await Promise.all(runs)

    expect(held.readItems).toHaveBeenCalledTimes(2)
    expect((await Promise.all(append.mock.results.map((result) => result.value))).sort()).toEqual([
      false,
      true,
    ])
    expect((await deps.index.rows(machineId, nativeId)).map((row) => row.content)).toEqual([
      'shared window question',
      'shared window answer',
    ])
    expect(await deps.index.searchCandidates('shared')).toHaveLength(2)
    expect(await deps.index.indexedCursor(machineId, nativeId)).toBe(Buffer.byteLength(content))
    expect(logs.at('warn')).toEqual([])
  })

  it('a stopped indexer writes nothing after its lake read; a fresh indexer resumes once', async () => {
    const nativeId = 'stopped-read'
    const content = userLine('u1', 'resume this window once')
    const { deps } = await backfillSetup([{ nativeId, content }])
    const held = holdReads(deps.readItems)
    const stopped = new TranscriptIndexer(
      { ...deps, readItems: held.readItems },
      { chunkDelayMs: 0 },
    )
    const machineId = asMachineId('m1')
    const run = stopped.onBytes(machineId, nativeId)
    cleanups.unshift(async () => {
      held.release()
      await run
    })
    await held.ready
    stopped.dispose()
    held.release()
    await run
    expect(await deps.index.rows(machineId, nativeId)).toEqual([])
    expect(await deps.index.indexedCursor(machineId, nativeId)).toBe(0)

    const restarted = new TranscriptIndexer(deps, { chunkDelayMs: 0 })
    await restarted.onBytes(machineId, nativeId)
    await restarted.onBytes(machineId, nativeId)
    expect(await deps.index.rows(machineId, nativeId)).toHaveLength(1)
    expect(await deps.index.indexedCursor(machineId, nativeId)).toBe(Buffer.byteLength(content))
  })

  it('refuses rows read before a truncate reset without warning', async () => {
    const nativeId = 'stale-read'
    const first = userLine('u1', 'old first message')
    const content = first + assistantLine('a1', 'old unindexed message')
    const { deps } = await backfillSetup([{ nativeId, content }])
    const machineId = asMachineId('m1')
    await deps.index.append(machineId, nativeId, [{ content: 'old first message' }], {
      from: 0,
      to: Buffer.byteLength(first),
    })
    const held = holdReads(deps.readItems)
    const indexer = new TranscriptIndexer(
      { ...deps, readItems: held.readItems },
      { chunkDelayMs: 0 },
    )
    const append = vi.spyOn(deps.index, 'append')
    const logs = captureLogs()
    cleanups.push(() => logs.restore())
    const run = indexer.onBytes(machineId, nativeId)
    cleanups.unshift(async () => {
      held.release()
      await run
    })
    await held.ready
    await indexer.onTruncate(machineId, nativeId)
    held.release()
    await run

    expect(append).toHaveBeenCalledTimes(1)
    expect(await append.mock.results[0]?.value).toBe(false)
    expect(await deps.index.rows(machineId, nativeId)).toEqual([])
    expect(await deps.index.indexedCursor(machineId, nativeId)).toBe(0)
    expect(logs.at('warn')).toEqual([])
  })

  it('does not consume a read window when the index becomes unavailable', async () => {
    const nativeId = 'disabled-read'
    const content = userLine('u1', 'index this when search returns')
    const { deps } = await backfillSetup([{ nativeId, content }])
    const held = holdReads(deps.readItems)
    const indexer = new TranscriptIndexer(
      { ...deps, readItems: held.readItems },
      { chunkDelayMs: 0 },
    )
    const machineId = asMachineId('m1')
    const run = indexer.onBytes(machineId, nativeId)
    cleanups.unshift(async () => {
      held.release()
      await run
    })
    await held.ready
    deps.index.disableFts()
    held.release()
    await run
    expect(await deps.index.indexedCursor(machineId, nativeId)).toBe(0)
    await deps.index.enableFts()
    expect(await deps.index.rows(machineId, nativeId)).toEqual([])
    await indexer.onBytes(machineId, nativeId)
    expect(await deps.index.rows(machineId, nativeId)).toHaveLength(1)
    expect(await deps.index.indexedCursor(machineId, nativeId)).toBe(Buffer.byteLength(content))
  })

  it('indexes identical segment keys in another workspace while one lake read is held', async () => {
    const stores = await openWorkspaceStores(['ws_index_a', 'ws_index_b'])
    cleanups.push(() => stores[0].close())
    const machineId = asMachineId('m1')
    const nativeId = 'shared-segment'
    for (const store of stores) {
      await seed(store, nativeId)
      await store.conversations.ensureFts(true)
      await store.conversations.mirror.setMirrorCursor(
        machineId,
        nativeId,
        0,
        100,
        '2026-07-01T10:00:00.000Z',
      )
    }
    const depsFor = (store: SessionStore, text: string): IndexerDeps => ({
      mirror: store.conversations.mirror,
      index: store.conversations.transcriptIndex,
      readItems: async () => ({ items: [{ id: 'u1', role: 'user', text }], consumed: 100 }),
    })
    const a = depsFor(stores[0], 'workspace alpha')
    const b = depsFor(stores[1], 'workspace beta')
    const held = holdReads(a.readItems)
    const first = new TranscriptIndexer({ ...a, readItems: held.readItems }, { chunkDelayMs: 0 })
    const second = new TranscriptIndexer(b, { chunkDelayMs: 0 })
    const run = first.onBytes(machineId, nativeId)
    cleanups.unshift(async () => {
      held.release()
      await run
    })
    await held.ready
    await second.onBytes(machineId, nativeId)
    expect(await a.index.indexedCursor(machineId, nativeId)).toBe(0)
    expect(await b.index.indexedCursor(machineId, nativeId)).toBe(100)
    held.release()
    await run
    expect((await a.index.rows(machineId, nativeId)).map((row) => row.content)).toEqual([
      'workspace alpha',
    ])
    expect((await b.index.rows(machineId, nativeId)).map((row) => row.content)).toEqual([
      'workspace beta',
    ])
    expect(await a.index.searchCandidates('beta')).toEqual([])
    expect(await b.index.searchCandidates('alpha')).toEqual([])
  })

  it('backfills pre-existing fully-mirrored segments into the FTS index', async () => {
    const { store, indexer, lakePathFor } = await backfillSetup([
      { nativeId: 'old-a', content: userLine('u1', 'ancient history one') },
      {
        nativeId: 'old-b',
        content: userLine('u2', 'ancient history two') + assistantLine('a2', 'and its answer'),
      },
    ])
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()

    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'old-a')).map(
        (r) => r.content,
      ),
    ).toEqual(['ancient history one'])
    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'old-b')).map(
        (r) => r.content,
      ),
    ).toEqual(['ancient history two', 'and its answer'])
    expect(await store.conversations.transcriptIndex.segmentsToIndex(asMachineId('m1'))).toEqual([]) // fully caught up
  })

  it('stops a backfill pass at the byte budget and resumes on the next trigger', async () => {
    const segA = userLine('u1', 'first pre-existing conversation body')
    const segB = userLine('u2', 'second pre-existing conversation body')
    const { store, indexer, lakePathFor } = await backfillSetup(
      [
        { nativeId: 'pace-a', content: segA },
        { nativeId: 'pace-b', content: segB },
      ],
      // Budget covers segment A only — the pass must stop before B, leaving its
      // cursor at 0 for the next trigger (segmentsToIndex ordering is insertion
      // order, so A drains first).
      { passBudgetBytes: Buffer.byteLength(segA) },
    )
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()

    const cursors = async () =>
      (await store.conversations.transcriptIndex.segmentsToIndex(asMachineId('m1'))).map(
        (s) => s.nativeId,
      )
    expect(
      await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'pace-a'),
    ).toBe(Buffer.byteLength(segA))
    expect(
      await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'pace-b'),
    ).toBe(0)
    expect(await cursors()).toEqual(['pace-b'])

    // Next scan/attach trigger: resumes from the persisted cursors, finishes B.
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()
    expect(
      await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'pace-b'),
    ).toBe(Buffer.byteLength(segB))
    expect(await cursors()).toEqual([])
    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'pace-b')).map(
        (r) => r.content,
      ),
    ).toEqual(['second pre-existing conversation body'])
  })

  it('splits a large segment across budget-bounded windows without re-indexing', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => userLine(`u${i}`, `message number ${i}`))
    const content = lines.join('')
    const { store, indexer, lakePathFor } = await backfillSetup(
      [{ nativeId: 'big', content }],
      // Tiny window: many windows per pass; tiny budget: several passes needed.
      { windowBytes: 256, passBudgetBytes: 1024 },
    )
    let passes = 0
    while (
      (await store.conversations.transcriptIndex.segmentsToIndex(asMachineId('m1'))).length > 0
    ) {
      passes++
      expect(passes).toBeLessThanOrEqual(20)
      await indexer.backfillMachine(asMachineId('m1'))
      await indexer.settled()
    }
    expect(passes).toBeGreaterThan(1) // the budget actually split the work
    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'big')).map(
        (r) => r.content,
      ),
    ).toEqual(lines.map((_, i) => `message number ${i}`))
    expect(await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'big')).toBe(
      Buffer.byteLength(content),
    )
  })

  it('leaves already-indexed segments untouched (no duplicate rows)', async () => {
    const { store, indexer, lakePathFor } = await backfillSetup([
      { nativeId: 'done', content: userLine('u1', 'index me exactly once') },
    ])
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()
    expect(await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'done')).toHaveLength(
      1,
    )

    // Second trigger with nothing behind: no new rows, cursor unchanged.
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()
    expect(await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'done')).toHaveLength(
      1,
    )
  })

  it('prunes a missing lake during backfill without warning or retrying it', async () => {
    const logs = captureLogs()
    try {
      const first = userLine('u1', 'stale indexed message')
      const content = first + assistantLine('a1', 'missing unindexed answer')
      const { store, indexer, lakePathFor } = await backfillSetup([{ nativeId: 'orphan', content }])
      await store.conversations.transcriptIndex.append(
        asMachineId('m1'),
        'orphan',
        [{ content: 'stale indexed message', itemUuid: 'u1' }],
        { from: 0, to: Buffer.byteLength(first) },
      )
      await store.conversations.mirror.setReportedBytes(
        asMachineId('m1'),
        'orphan',
        Buffer.byteLength(content),
      )
      rmSync(lakePathFor('orphan'))

      await indexer.backfillMachine(asMachineId('m1'))
      await indexer.settled()
      await indexer.backfillMachine(asMachineId('m1'))
      await indexer.settled()

      expect(logs.at('warn')).toEqual([])
      expect(await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'orphan')).toEqual(
        [],
      )
      expect(await store.conversations.mirror.mirrorCursor(asMachineId('m1'), 'orphan')).toBe(0)
      expect(
        await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'orphan'),
      ).toBe(0)
      expect(await store.conversations.transcriptIndex.segmentsToIndex(asMachineId('m1'))).toEqual(
        [],
      )
      expect(
        (await store.conversations.mirror.segmentsToMirrorDirty(asMachineId('m1'))).map(
          (segment) => segment.nativeId,
        ),
      ).toEqual(['orphan'])
    } finally {
      logs.restore()
    }
  })

  it('stops re-reading an unchanged undrainable gap across sweeps (newline-less tail)', async () => {
    // Production shape: 42 lake files end without a trailing newline, so their
    // segments never leave segmentsToIndex — every sweep used to re-read the same
    // tiny gap. The indexer must skip a segment whose (mirrored, indexed) pair
    // hasn't moved since the last attempt, and retry as soon as either moves.
    const complete = userLine('u1', 'a finished thought')
    const partial = '{"type":"user","uuid":"u2","message":{"role":"user"' // torn mid-record, no \n
    const { store, indexer, lakePathFor } = await backfillSetup([
      { nativeId: 'tail', content: complete + partial },
    ])
    // indexedCursor is the first call of every index attempt — its call count is
    // the proxy for "the indexer went back to the file".
    const attempts = vi.spyOn(store.conversations.transcriptIndex, 'indexedCursor')

    // Sweep 1: drains the complete line, leaves the partial tail unconsumed.
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()
    expect(await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'tail')).toBe(
      Buffer.byteLength(complete),
    )
    expect(
      (await store.conversations.transcriptIndex.segmentsToIndex(asMachineId('m1'))).map(
        (s) => s.nativeId,
      ),
    ).toEqual(['tail'])

    // Sweep 2: attempts once more, proves zero progress, records the gap.
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()
    const settledCalls = attempts.mock.calls.length

    // Sweeps 3..5: pair unchanged — skipped outright, NO further index attempts
    // (this is the read-call count stopping its per-sweep growth).
    for (let i = 0; i < 3; i++) {
      await indexer.backfillMachine(asMachineId('m1'))
      await indexer.settled()
    }
    expect(attempts.mock.calls.length).toBe(settledCalls)

    // The mirror completes the record: cursor moves → the segment re-qualifies.
    const completed = `${complete + partial},"content":"now whole"}}\n`
    writeFileSync(lakePathFor('tail'), completed)
    await store.conversations.mirror.setMirrorCursor(
      asMachineId('m1'),
      'tail',
      Buffer.byteLength(complete + partial),
      Buffer.byteLength(completed),
      '2026-07-01T11:00:00.000Z',
    )
    await indexer.backfillMachine(asMachineId('m1'))
    await indexer.settled()
    expect(await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'tail')).toBe(
      Buffer.byteLength(completed),
    )
    expect(
      (await store.conversations.transcriptIndex.rows(asMachineId('m1'), 'tail')).map(
        (r) => r.content,
      ),
    ).toEqual(['a finished thought', 'now whole'])
  })

  it('backs off cleanly when the lake is unreadable (cursor untouched)', async () => {
    const logs = captureLogs()
    try {
      const { store, indexer } = await setup({ unreadable: true })
      await seed(store, 'gone')
      await store.conversations.mirror.setMirrorCursor(
        asMachineId('m1'),
        'gone',
        0,
        50,
        '2026-07-01T10:00:00.000Z',
      )
      await indexer.onBytes(asMachineId('m1'), 'gone')
      await indexer.settled()
      expect(
        await store.conversations.transcriptIndex.indexedCursor(asMachineId('m1'), 'gone'),
      ).toBe(0)
      expect(logs.at('warn')).not.toHaveLength(0)
    } finally {
      logs.restore()
    }
  })
})
