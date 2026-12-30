/**
 * OLDER CHATS FILLED FROM THE SERVER'S RAW COPY (POD-9204, `chat.history-from-copy`), on the run's
 * engine: SQLite on the server lanes, Postgres on `server-store-pg`.
 *
 * The raw copy is the transcript lake, written as the mirror writes it, with the records each
 * harness writes. The job runs as the background worker runs it, and the chat is read through the
 * read every client app uses.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type BlobStore, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { type ByteSource, fileIdFor, readFileItems } from '@podium/harness/store'
import {
  type AgentKind,
  asMachineId,
  asSessionId,
  asUserId,
  asWorkspaceId,
  firstAdminMemberId,
  type SessionId,
  type TranscriptItem,
  type WorkspaceId,
} from '@podium/model'
import { LAKE_PART_BYTES, PartedLake } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { transcriptRecordMapperFor } from '../../harness-manifest'
import { ledgerFor } from '../../ledger-composition'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { PG_MIGRATIONS } from '../../migrations/pg/manifest.generated'
import type { SessionStore } from '../../store'
import { captureLogs } from '../../test-support/capture-logs'
import { composedJobStore, crashBetweenEffectAndFinish, runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { storeSql } from '../../test-support/store-sql'
import { bindFileJobStorage } from '../files/job-storage'
import { createJobKinds } from '../jobs/kinds'
import { SessionTranscripts } from '../sessions/transcript-read'
import { exportWorkspace } from '../workspace-package/exporter'
import { importPackage } from '../workspace-package/importer'
import { MemoryPackage } from '../workspace-package/package-io'
import { CHAT_HISTORY_FROM_COPY } from './from-copy'
import { defineFromCopyJob, type FromCopyJobOptions } from './from-copy-job'

const MACHINE = asMachineId('copy-machine')
const T0 = Date.UTC(2026, 6, 1)
const at = (n: number) => new Date(T0 + n * 1000).toISOString()
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Claude Code's records: prompts, replies, tool calls with their results, and bookkeeping. */
function claudeRecords(from: number, to: number, text = (n: number) => `message ${n}`): string {
  let out = ''
  const line = (record: unknown) => {
    out += `${JSON.stringify(record)}\n`
  }
  for (let n = from; n < to; n++) {
    const common = { uuid: `uuid-${n}`, parentUuid: `uuid-${n - 1}`, timestamp: at(n) }
    if (n % 4 === 0) {
      line({ type: 'permission-mode', permissionMode: 'default' })
      line({ ...common, type: 'user', message: { role: 'user', content: text(n) } })
    } else if (n % 4 === 1)
      line({
        ...common,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: `toolu-${n}`, name: 'Bash', input: { command: 'ls' } }],
        },
      })
    else if (n % 4 === 2)
      line({
        ...common,
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `toolu-${n - 1}`, content: text(n) }],
        },
      })
    else
      line({
        ...common,
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: text(n) }] },
      })
  }
  return out
}

const codexRecords = readFileSync(
  fileURLToPath(
    new URL(
      '../../../../../packages/harness/src/store/__fixtures__/codex-rollout.jsonl',
      import.meta.url,
    ),
  ),
  'utf8',
)
/** A real session of Grok's terminal (POD-4865): what it appends to, and what it rewrites. */
const grokFile = (name: string) =>
  readFileSync(
    fileURLToPath(
      new URL(
        `../../../../../docs/measurements/pod-4834-receipt-proof/grok-tui-1.0.44/session-files/${name}`,
        import.meta.url,
      ),
    ),
    'utf8',
  )

interface Fixture {
  readonly store: SessionStore
  readonly blobs: BlobStore
  readonly puts: string[]
  /** Called after each file the job writes. */
  hook: (() => Promise<void>) | undefined
  readonly kinds: ReturnType<typeof createJobKinds>
}

async function fixture(
  options: FromCopyJobOptions = {},
  lakeOn = true,
  workspace?: WorkspaceId,
): Promise<Fixture> {
  const store = await openTestStore(':memory:', undefined, undefined, workspace && { workspace })
  cleanups.push(async () => await store.close())
  // The copy of the event log's items is scheduled by its migration; here it has finished.
  await store.database.jobs.cancel(store.workspaceId, 'chat.copy-runtime-items', '')
  const blobs = new MemoryBlobStorage().forWorkspace(store.workspaceId)
  const kinds = createJobKinds()
  defineFromCopyJob(kinds, options)
  const f: Fixture = { store, blobs, puts: [], hook: undefined, kinds }
  const watched: BlobStore = {
    conditionalWrites: blobs.conditionalWrites,
    get: blobs.get.bind(blobs),
    head: blobs.head.bind(blobs),
    delete: async () => {
      throw new Error('the job deletes nothing')
    },
    list: blobs.list.bind(blobs),
    copy: async () => {
      throw new Error('the job copies nothing')
    },
    put: async (key, body, opts) => {
      expect(key.startsWith('chat/')).toBe(true)
      f.puts.push(key)
      const head = await blobs.put(key, body, opts)
      await f.hook?.()
      return head
    },
  }
  bindFileJobStorage(
    store.database,
    { forWorkspace: () => watched },
    { runWriter: async (fn) => await fn() },
    lakeOn,
  )
  return f
}

async function session(
  f: Fixture,
  name: string,
  fields: {
    agentKind?: AgentKind
    status?: 'live' | 'hibernated' | 'exited'
    native?: string
    /** `null`: its machine has not reported. */
    historyState?: 'none' | 'done' | null
  } = {},
): Promise<SessionId> {
  const id = asSessionId(name)
  await seedSessionRow(f.store, fixtureWriteScope(), {
    id,
    ownerUserId: asUserId('user-test-owner'),
    agentKind: fields.agentKind ?? 'claude-code',
    cwd: '/w',
    title: name,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'claude-session',
    resumeValue: fields.native ?? `native-${name}`,
    status: fields.status ?? 'hibernated',
    exitCode: null,
    durableLabel: `podium-${name}`,
    createdAt: at(0),
    finalActivityAt: at(0),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: MACHINE,
    ...(fields.historyState === null ? {} : { historyState: fields.historyState ?? 'none' }),
  })
  return id
}

/** The raw copy as the mirror leaves it: one incarnation a file the harness had, oldest first. */
async function rawCopy(f: Fixture, native: string, ...files: readonly string[]): Promise<void> {
  const { mirror, registry } = f.store.conversations
  const lake = new PartedLake(f.blobs, f.store.workspaceId)
  await registry.ensure({
    machineId: MACHINE,
    nativeId: native,
    providerId: 'claude-code-jsonl',
    path: `/h/${native}.jsonl`,
    sizeBytes: Buffer.byteLength(files.at(-1) ?? ''),
  })
  for (const [index, bytes] of files.entries()) {
    const sequence = index + 1
    const identity = { device: '1', inode: `${sequence}` }
    if (index === 0) await mirror.startIncarnation(MACHINE, native, identity, at(0))
    else
      await mirror.rotateIncarnation(
        MACHINE,
        native,
        { sequence: index, device: '1', inode: `${index}` },
        identity,
        Buffer.byteLength(files[index - 1] ?? ''),
        at(index),
      )
    const writer = await lake.openWriter(
      { machineId: MACHINE, nativeId: native, incarnation: sequence },
      0,
    )
    await writer.append(Buffer.from(bytes))
    await mirror.setMirrorCursor(MACHINE, native, 0, Buffer.byteLength(bytes), at(index))
  }
}

const target = (f: Fixture) => ({
  kind: CHAT_HISTORY_FROM_COPY.kind,
  workspace: f.store.workspaceId,
})

/** Run the job to its end; how many runs it took. */
async function runAll(f: Fixture): Promise<number> {
  for (let runs = 1; runs <= 20; runs++) {
    const result = await runJobNow(f.store.database, f.kinds, target(f))
    if (result?.error !== undefined) throw new Error(result.error)
    if (result?.outcome === 'done') return runs
  }
  throw new Error('the job did not end in 20 runs')
}

const stateOf = async (f: Fixture, id: SessionId) =>
  (await f.store.sessions.getSession(id))?.historyState

/** The whole chat as a client app reads it: the newest page, then back to the first message. */
async function chat(f: Fixture, id: SessionId, limit = 7): Promise<TranscriptItem[]> {
  const api = new SessionTranscripts({ store: f.store, canReadSession: async () => true })
  const items: TranscriptItem[] = []
  let anchor: string | undefined
  for (;;) {
    const page = await api.read(
      { sessionId: id, direction: 'before', limit, ...(anchor ? { anchor } : {}) },
      {} as never,
    )
    items.unshift(...page.items)
    if (!page.hasMore) return items
    anchor = page.head
  }
}

/** Every item of a harness's file, as the machine's own read names them, each key once. */
async function itemsOf(kind: AgentKind, native: string, text: string): Promise<TranscriptItem[]> {
  const bytes = Buffer.from(text)
  const source: ByteSource = {
    id: native,
    size: async () => bytes.length,
    read: async (from, length) => bytes.subarray(from, from + length),
    version: async () => '1',
  }
  const mapper = transcriptRecordMapperFor(kind)
  if (!mapper) throw new Error(`no grammar for ${kind}`)
  const seen = new Set<string>()
  return (await readFileItems(source, fileIdFor(native), mapper))
    .toReversed()
    .filter((item) => !seen.has(item.id) && seen.add(item.id))
    .toReversed()
}

const ids = (items: readonly TranscriptItem[]) => items.map((item) => item.id)
const packsOf = async (f: Fixture, id: SessionId) => await f.store.chatPacks.ofSession(id)

describe('the fill of older chats from the raw copy', () => {
  it.each([
    ['claude-code', claudeRecords(0, 60)],
    ['codex', codexRecords],
    ['grok', grokFile('updates.jsonl')],
  ] as const)('%s: the chat reads whole, from its newest page to its first message', async (agentKind, text) => {
    const f = await fixture({ windowBytes: 700, itemsPerFile: 9 })
    const id = await session(f, 's', { agentKind })
    await rawCopy(f, 'native-s', text)
    expect(await chat(f, id)).toEqual([])
    await runAll(f)

    const expected = await itemsOf(agentKind, 'native-s', text)
    expect(expected.length).toBeGreaterThan(4)
    expect(ids(await chat(f, id))).toEqual(ids(expected))
    expect(await stateOf(f, id)).toBe('done')
    // Numbered as a machine's upload: the newest item 0, without a hole, rev 0.
    const packs = await packsOf(f, id)
    expect(packs.at(-1)?.lastSeq).toBe(0)
    expect(packs[0]?.firstSeq).toBe(1 - expected.length)
    for (const [n, pack] of packs.entries()) {
      expect(pack.maxRev).toBe(0)
      expect(pack.lastSeq - pack.firstSeq + 1).toBe(pack.items)
      if (n > 0) expect(pack.firstSeq).toBe((packs[n - 1]?.lastSeq ?? 0) + 1)
    }
    expect(packs.length).toBe(Math.ceil(expected.length / 9))
  })

  it('an item that is in two incarnations is stored once', async () => {
    const f = await fixture()
    // Claude names its records; the harness wrote the file anew, with more after them.
    const named = await session(f, 'named')
    await rawCopy(f, 'native-named', claudeRecords(0, 12), claudeRecords(4, 20))
    // A codex message has no name: only its place, which the new file moved.
    const message = (n: number, role: string) =>
      `${JSON.stringify({
        timestamp: at(n),
        type: 'response_item',
        payload: { type: 'message', role, content: [{ type: 'output_text', text: `said ${n}` }] },
      })}\n`
    const meta = `${JSON.stringify({ timestamp: at(0), type: 'session_meta', payload: { id: 'x' } })}\n`
    const placed = await session(f, 'placed', { agentKind: 'codex' })
    await rawCopy(
      f,
      'native-placed',
      message(1, 'assistant') + message(2, 'assistant') + message(3, 'assistant'),
      meta + message(2, 'assistant') + message(3, 'assistant') + message(4, 'assistant'),
    )
    await runAll(f)
    const claude = await itemsOf('claude-code', 'native-named', claudeRecords(0, 20))
    expect(ids(await chat(f, named))).toEqual(ids(claude))
    expect((await chat(f, placed)).map((item) => item.text)).toEqual([
      'said 1',
      'said 2',
      'said 3',
      'said 4',
    ])
  })

  it('a run that dies between its files and its rows: the next makes the same files', async () => {
    const f = await fixture({ holdMs: 300, itemsPerFile: 10 })
    const id = await session(f, 's')
    await rawCopy(f, 'native-s', claudeRecords(0, 60))
    const second = await crashBetweenEffectAndFinish(f.store.database, f.kinds, target(f))
    expect(second?.error).toBeUndefined()
    await runAll(f)
    // Every file was written by the run that died; the next one found each in its place.
    expect(new Set(f.puts).size).toBe(f.puts.length)
    const packs = await packsOf(f, id)
    expect(packs.map((pack) => pack.fileKey).toSorted()).toEqual(f.puts.toSorted())
    expect(ids(await chat(f, id))).toEqual(
      ids(await itemsOf('claude-code', 'native-s', claudeRecords(0, 60))),
    )
  })

  it('a second pass writes nothing; one chat a run', async () => {
    const f = await fixture()
    const a = await session(f, 'a')
    const b = await session(f, 'b')
    await rawCopy(f, 'native-a', claudeRecords(0, 8))
    await rawCopy(f, 'native-b', claudeRecords(0, 8))
    // Two chats, and the run that finds no other.
    expect(await runAll(f)).toBe(3)
    const before = [await packsOf(f, a), await packsOf(f, b)]
    const puts = f.puts.length
    expect(await runAll(f)).toBe(1)
    expect([await packsOf(f, a), await packsOf(f, b)]).toEqual(before)
    expect(f.puts).toHaveLength(puts)
  })

  it.each([
    'gets its first item',
    'starts',
    'is deleted',
  ])('a session that %s while its copy is read is left as it is', async (what) => {
    const f = await fixture({ itemsPerFile: 5 })
    const id = await session(f, 's')
    await rawCopy(f, 'native-s', claudeRecords(0, 20))
    let done = false
    f.hook = async () => {
      if (done) return
      // A change-log commit, as the machine role's writes are.
      await f.store.chatItems.sessionRecordWrite?.(async () => {
        if (what === 'gets its first item')
          await f.store.chatItems.append(id, [
            { id: 'live', role: 'user', text: 'live', ts: at(100) },
          ])
        else if (what === 'starts')
          await storeSql(f.store).run(sql`UPDATE sessions SET status = 'starting' WHERE id = ${id}`)
        else
          await storeSql(f.store).run(
            sql`UPDATE sessions SET deleted_at = ${at(1)} WHERE id = ${id}`,
          )
        done = true
      })
    }
    await runAll(f)
    expect(done).toBe(true)
    expect(await packsOf(f, id)).toEqual([])
    const [row] = await storeSql(f.store).all<{ history_state: string }>(
      sql`SELECT history_state FROM sessions WHERE id = ${id}`,
    )
    expect(row?.history_state).toBe('none')
  })

  it('takes only an ended session that said none and stored nothing', async () => {
    const f = await fixture()
    const skipped = [
      await session(f, 'live', { status: 'live' }),
      await session(f, 'handled', { historyState: 'done' }),
      await session(f, 'items'),
      await session(f, 'shell', { agentKind: 'shell' }),
    ]
    await f.store.transact(
      async () =>
        await f.store.chatItems.append(asSessionId('items'), [
          { id: 'live', role: 'user', text: 'live', ts: at(100) },
        ]),
    )
    for (const id of skipped) await rawCopy(f, `native-${id}`, claudeRecords(0, 8))
    await session(f, 'no-copy')
    await runAll(f)
    for (const id of skipped) expect(await packsOf(f, id)).toEqual([])
    expect(f.puts).toEqual([])
  })

  it('takes a session that has not reported when its machine was removed, and only then', async () => {
    const f = await fixture()
    await f.store.machines.upsertMachine({
      id: MACHINE,
      name: 'machine',
      hostname: 'machine',
      tokenHash: 'hash',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    const id = await session(f, 's', { historyState: null })
    const running = await session(f, 'running', { historyState: null, status: 'live' })
    await rawCopy(f, 'native-s', claudeRecords(0, 8))
    await rawCopy(f, 'native-running', claudeRecords(0, 8))
    // The machine is still there: it will report by itself.
    expect((await f.store.chatHistory.copyCandidate('')).session?.sessionId).toBeUndefined()
    await f.store.machines.revokeMachine(MACHINE)
    await runAll(f)
    expect(await stateOf(f, id)).toBe('done')
    expect(ids(await chat(f, id))).toEqual(
      ids(await itemsOf('claude-code', 'native-s', claudeRecords(0, 8))),
    )
    expect(await stateOf(f, running)).toBeUndefined()
  })

  it('looks a page at a time past sessions there is nothing to do for', async () => {
    const f = await fixture()
    for (const name of ['a', 'b', 'c', 'd']) await session(f, name)
    const last = await session(f, 'e')
    await rawCopy(f, 'native-e', claudeRecords(0, 8))
    const { chatHistory } = f.store
    expect(await chatHistory.copyCandidate('', 2)).toEqual({ next: 'b' })
    expect(await chatHistory.copyCandidate('b', 2)).toEqual({ next: 'd' })
    expect((await chatHistory.copyCandidate('d', 2)).session?.sessionId).toBe(last)
    expect(await chatHistory.copyCandidate('e', 2)).toEqual({})
  })

  it('two sessions that share one copy each get the chat', async () => {
    const f = await fixture()
    const a = await session(f, 'a', { native: 'shared' })
    const b = await session(f, 'b', { native: 'shared' })
    await rawCopy(f, 'shared', claudeRecords(0, 20))
    await runAll(f)
    const expected = ids(await itemsOf('claude-code', 'shared', claudeRecords(0, 20)))
    expect(ids(await chat(f, a))).toEqual(expected)
    expect(ids(await chat(f, b))).toEqual(expected)
  })

  it("a copy with no readable item is read once; its chat stays 'none'", async () => {
    const f = await fixture()
    // The other file of a Grok session, which its grammar does not read.
    const id = await session(f, 's', { agentKind: 'grok' })
    const text = grokFile('chat_history.final.jsonl')
    await rawCopy(f, 'native-s', text)
    expect(await runAll(f)).toBe(2)
    expect(await stateOf(f, id)).toBe('none')
    expect(await packsOf(f, id)).toEqual([])
    // From the start again: it is passed over without a read.
    expect(await runAll(f)).toBe(1)
    // The copy holds another number of bytes: it is read again.
    await f.store.conversations.mirror.setMirrorCursor(
      MACHINE,
      'native-s',
      Buffer.byteLength(text),
      Buffer.byteLength(text) - 1,
      at(9),
    )
    expect(await runAll(f)).toBe(2)
  })

  it('a copy whose parts are gone is passed by, not marked as read', async () => {
    const f = await fixture()
    const gone = await session(f, 'gone')
    const there = await session(f, 'there')
    await rawCopy(f, 'native-gone', claudeRecords(0, 8))
    await rawCopy(f, 'native-there', claudeRecords(0, 8))
    for await (const { key } of f.blobs.list())
      if (key.includes('native-gone')) await f.blobs.delete(key)
    await runAll(f)
    expect(await stateOf(f, gone)).toBe('none')
    expect(await stateOf(f, there)).toBe('done')
    expect((await f.store.chatHistory.copyCandidate('')).session?.sessionId).toBe(gone)
  })

  describe('a copy still kept as one whole file', () => {
    const text = claudeRecords(0, 20)
    /** A summary names no session; the records after it do. */
    const named = (native: string) =>
      `${JSON.stringify({ type: 'summary', summary: 's', leafUuid: 'x' })}\n${text.replaceAll('{"type":"permission-mode"', `{"sessionId":"${native}","type":"permission-mode"`)}`
    const segment = async (f: Fixture, native: string, mirrored: number) => {
      const { registry, mirror } = f.store.conversations
      await registry.ensure({
        machineId: MACHINE,
        nativeId: native,
        providerId: 'claude-code-jsonl',
        path: `/h/${native}.jsonl`,
        sizeBytes: mirrored,
      })
      await mirror.setMirrorCursor(MACHINE, native, 0, mirrored, at(0))
    }
    const keep = async (f: Fixture, folder: string, native: string, bytes: string) =>
      await f.blobs.put(blobKey(`transcripts/${folder}/${native}.jsonl`), Buffer.from(bytes))

    it.each([MACHINE, 'local'])('under %s: it fills the chat and stays', async (folder) => {
      const f = await fixture({ windowBytes: 500 })
      const id = await session(f, 's')
      const bytes = named('native-s')
      await segment(f, 'native-s', Buffer.byteLength(bytes))
      await keep(f, folder, 'native-s', bytes)
      await runAll(f)
      expect(ids(await chat(f, id))).toEqual(ids(await itemsOf('claude-code', 'native-s', bytes)))
      const kept = await f.blobs.head(blobKey(`transcripts/${folder}/native-s.jsonl`))
      expect(kept?.size).toBe(Buffer.byteLength(bytes))
    })

    it.each([
      ['another size', named('native-s'), 1],
      ['a file that names another session first', named('other') + named('native-s'), 0],
      ['a file that names no session', text, 0],
    ])('under the retired id, %s is refused', async (_what, bytes, more) => {
      const f = await fixture()
      const id = await session(f, 's')
      await segment(f, 'native-s', Buffer.byteLength(bytes) + more)
      await keep(f, 'local', 'native-s', bytes)
      await runAll(f)
      expect(await stateOf(f, id)).toBe('none')
      expect(f.puts).toEqual([])
    })

    it('under the retired id, a segment with an incarnation row is refused', async () => {
      const f = await fixture()
      const id = await session(f, 's')
      const bytes = named('native-s')
      await segment(f, 'native-s', Buffer.byteLength(bytes))
      const { mirror } = f.store.conversations
      await mirror.startIncarnation(MACHINE, 'native-s', { device: '1', inode: '1' }, at(0))
      await keep(f, 'local', 'native-s', bytes)
      await runAll(f)
      expect(await stateOf(f, id)).toBe('none')
      expect(f.puts).toEqual([])
    })

    it('under the retired id, it is refused where there are parts: the parts are read', async () => {
      const f = await fixture()
      const id = await session(f, 's')
      const bytes = named('native-s')
      await segment(f, 'native-s', Buffer.byteLength(bytes))
      await keep(f, 'local', 'native-s', bytes)
      const lake = new PartedLake(f.blobs, f.store.workspaceId)
      const parts = claudeRecords(100, 104)
      const at1 = { machineId: MACHINE, nativeId: 'native-s', incarnation: 1 }
      await (await lake.openWriter(at1, 0)).append(Buffer.from(parts))
      await runAll(f)
      expect(ids(await chat(f, id))).toEqual(ids(await itemsOf('claude-code', 'native-s', parts)))
    })
  })

  describe('a copy that lost some of its parts', () => {
    // Three parts of the lake (1 MiB each) and a bit.
    const text = claudeRecords(0, 160, (n) => `${n} ${'x'.repeat(40_000)}`)
    const partOf = async (f: Fixture, part: number) => {
      const lake = new PartedLake(f.blobs, f.store.workspaceId)
      const segment = { machineId: MACHINE, nativeId: 'native-s', incarnation: 1 }
      await f.blobs.delete(lake.partKey(segment, part))
    }

    it('the last ones: the chat holds what is before them, and the log says so', async () => {
      const f = await fixture()
      const id = await session(f, 's')
      await rawCopy(f, 'native-s', text)
      const whole = ids(await itemsOf('claude-code', 'native-s', text))
      const parts = Math.floor(Buffer.byteLength(text) / LAKE_PART_BYTES)
      expect(parts).toBeGreaterThanOrEqual(3)
      await partOf(f, parts)
      await partOf(f, parts - 1)
      const logs = captureLogs()
      try {
        await runAll(f)
      } finally {
        logs.restore()
      }
      const read = ids(await chat(f, id, 200))
      expect(read.length).toBeGreaterThan(10)
      expect(read.length).toBeLessThan(whole.length)
      expect(read).toEqual(whole.slice(0, read.length))
      expect(logs.at('warn')).toContainEqual(
        expect.objectContaining({
          sessionId: id,
          missingBytes: Buffer.byteLength(text) - (parts - 1) * LAKE_PART_BYTES,
        }),
      )
    })

    it("an older incarnation's end: the chat stays empty, never with a hole", async () => {
      const f = await fixture()
      const id = await session(f, 's')
      await rawCopy(f, 'native-s', text, claudeRecords(160, 200))
      await partOf(f, Math.floor(Buffer.byteLength(text) / LAKE_PART_BYTES))
      await runAll(f)
      expect(await stateOf(f, id)).toBe('none')
      expect(await packsOf(f, id)).toEqual([])
    })

    it('one in the middle: the chat stays empty, never with a hole', async () => {
      const f = await fixture()
      const id = await session(f, 's')
      await rawCopy(f, 'native-s', text)
      await partOf(f, 1)
      const outcomes: (string | undefined)[] = []
      for (let n = 0; n < 4; n++)
        outcomes.push((await runJobNow(f.store.database, f.kinds, target(f)))?.outcome)
      // Tried again twice, then passed by.
      expect(outcomes).toEqual(['failed', 'failed', 'again', 'done'])
      expect(await stateOf(f, id)).toBe('none')
      expect(await packsOf(f, id)).toEqual([])
    })
  })

  it('a server move carries a filled chat, and the new server fills what is left', async () => {
    const ws = asWorkspaceId('ws_moved')
    const f = await fixture({ itemsPerFile: 9 }, true, ws)
    const filled = await session(f, 'filled')
    await rawCopy(f, 'native-filled', claudeRecords(0, 40))
    // Said `none`, and its copy comes later: this server's job did not get to it.
    const left = await session(f, 'left')
    await runAll(f)
    await rawCopy(f, 'native-left', claudeRecords(0, 12))
    const expected = ids(await chat(f, filled))
    expect(expected.length).toBeGreaterThan(30)

    const { vault } = await f.store.database.workspace(ws)
    await f.store.database.workspaceLifecycle.suspend(ws, {
      kind: 'billing',
      level: 'suspended',
      reason: 'export',
      by: 'test',
    })
    const pkg = new MemoryPackage()
    await exportWorkspace({
      database: f.store.database,
      workspaceId: ws,
      files: f.blobs,
      vault,
      writer: pkg,
    })

    const target = await fixture({}, true, asWorkspaceId('ws_boot'))
    const storage = new MemoryBlobStorage()
    bindFileJobStorage(target.store.database, storage, { runWriter: async (fn) => await fn() })
    const blobs = storage.forWorkspace(ws)
    const result = await importPackage({
      database: target.store.database,
      reader: pkg,
      files: blobs,
      vaultKey: vault.exportDataKey(),
    })
    expect(result.finished).toBe(true)
    const moved: Fixture = { ...target, store: await target.store.database.workspace(ws), blobs }
    expect(await stateOf(moved, filled)).toBe('done')
    expect(await packsOf(moved, filled)).toEqual(await packsOf(f, filled))
    expect(ids(await chat(moved, filled))).toEqual(expected)

    const { jobs } = target.store.database
    expect(await jobs.get(ws, CHAT_HISTORY_FROM_COPY.kind, '')).toBeDefined()
    await jobs.cancel(ws, 'chat.copy-runtime-items', '')
    await runAll(moved)
    expect(ids(await chat(moved, left))).toEqual(
      ids(await itemsOf('claude-code', 'native-left', claudeRecords(0, 12))),
    )
  })

  it('with the lake off it does nothing', async () => {
    const f = await fixture({}, false)
    const id = await session(f, 's')
    await rawCopy(f, 'native-s', claudeRecords(0, 8))
    expect(await runAll(f)).toBe(1)
    expect(await stateOf(f, id)).toBe('none')
    expect(f.puts).toEqual([])
  })

  it('waits while the items of the event log are copied', async () => {
    const f = await fixture()
    const id = await session(f, 's')
    await rawCopy(f, 'native-s', claudeRecords(0, 8))
    const other = { workspace: f.store.workspaceId, kind: 'chat.copy-runtime-items', key: '' }
    await f.store.database.jobs.schedule({ ...other, lane: 'worker', dueAt: 0, payloadJson: null })
    expect((await runJobNow(f.store.database, f.kinds, target(f)))?.outcome).toBe('again')
    expect(await stateOf(f, id)).toBe('none')
    await f.store.database.jobs.cancel(other.workspace, other.kind, other.key)
    await runAll(f)
    expect(await stateOf(f, id)).toBe('done')
  })

  it('every device hears the change, and the migration schedules the job', async () => {
    const f = await fixture()
    const id = await session(f, 's')
    await rawCopy(f, 'native-s', claudeRecords(0, 8))
    const { store } = await composedJobStore(f.store.database, f.store.workspaceId)
    const { ledger } = ledgerFor(store, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    })
    const start = await ledger.cursor()
    const { jobs, queries } = f.store.database
    const migration = (testStoreEngine() === 'pg' ? PG_MIGRATIONS : DRIZZLE_MIGRATIONS).find(
      (entry) => entry.name.endsWith('_chat-history-from-copy'),
    )
    const sqlText = migration?.sql ?? ''
    await queries.rootDb.run(sql.raw(sqlText.slice(sqlText.indexOf('INSERT INTO jobs'))))
    const row = await jobs.get(f.store.workspaceId, CHAT_HISTORY_FROM_COPY.kind, '')
    expect(row).toMatchObject({ payloadJson: null, holder: null })
    await runAll(f)
    const { changes } = await ledger.authority.committedAfter(start, 200)
    const last = changes.filter((c) => c.entity === 'session' && c.entityId === id).at(-1)
    expect((last?.value as { historyState?: string } | undefined)?.historyState).toBe('done')
  })
})
