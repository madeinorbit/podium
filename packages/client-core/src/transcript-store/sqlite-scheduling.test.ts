import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { fromAsyncExpoSqlite, type SqlValue } from '@podium/sync/adapters/mobile-sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { sqliteEngine } from '../../../sync/src/adapters/mobile-sqlite/test-support'
import { openSqliteTranscriptBackend } from './sqlite'
import { createTranscriptStore } from './store'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function open() {
  const directory = mkdtempSync(join(tmpdir(), 'podium-transcript-async-'))
  const file = join(directory, 'transcript.db')
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const worker = new Worker(new URL('./sqlite-worker.test.fixture.mjs', import.meta.url), {
    workerData: { file },
    execArgv: [],
  })
  cleanups.push(async () => {
    await worker.terminate()
  })
  let sequence = 0
  let held: (() => void) | undefined
  let stopped: Error | undefined
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  worker.on('message', (message) => {
    if (message.event === 'commit-held') return held?.()
    const task = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) task?.reject(new Error(message.error))
    else task?.resolve(message.value)
  })
  const stop = (error: Error) => {
    stopped = error
    for (const task of pending.values()) task.reject(error)
    pending.clear()
  }
  worker.on('error', stop)
  worker.on('exit', () => stop(new Error('SQLite worker exited')))
  const call = (method: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (stopped) return reject(stopped)
      const id = ++sequence
      pending.set(id, { resolve, reject })
      worker.postMessage({ id, method, ...args })
    })
  let prepared = 0
  let finalized = 0
  const backend = await openSqliteTranscriptBackend({
    open: () =>
      fromAsyncExpoSqlite({
        async prepareAsync(sql) {
          const statement = await call('prepare', { sql })
          prepared += 1
          return {
            async executeAsync(params: SqlValue[]) {
              return {
                getAllAsync: async () => (await call('all', { statement, params })) as unknown[],
                getFirstAsync: () => call('get', { statement, params }),
              }
            },
            async finalizeAsync() {
              await call('finalize', { statement })
              finalized += 1
            },
          }
        },
        execAsync: async (sql) => {
          await call('exec', { sql })
        },
        closeAsync: async () => {
          await call('close')
        },
      }),
    deleteDatabase: () => rmSync(file, { force: true }),
  })
  const durable = () => {
    const reader = sqliteEngine.open(file)
    try {
      return {
        messages: reader
          .prepare('SELECT id, seq, json FROM transcript_messages ORDER BY seq')
          .all(),
        chats: reader.prepare('SELECT * FROM transcript_chats ORDER BY chat').all(),
      }
    } finally {
      reader.close()
    }
  }
  return {
    backend,
    file,
    durable,
    call,
    handles: () => ({ prepared, finalized }),
    crash: () => worker.terminate(),
    async hold() {
      const waiting = new Promise<void>((resolve) => {
        held = resolve
      })
      await call('holdCommit')
      return { waiting, release: () => call('releaseCommit') }
    },
  }
}

const row = (id: string, seq: number, text = id) => ({
  id,
  seq,
  json: JSON.stringify({ id, text }),
})

describe('async transcript SQLite scheduling and durability', () => {
  it('keeps input turns running during a pending native commit, publishes after durability and orders reads/writes', async () => {
    const fixture = await open()
    const { backend } = fixture
    await backend.commit('chat', { upsert: [row('old', 0)], savedAt: 1 })
    const gate = await fixture.hold()
    let committed = false
    const first = backend
      .commit('chat', { clear: true, upsert: [row('new', 10)], savedAt: 2 })
      .then(() => {
        committed = true
      })
    await gate.waiting
    const read = backend.messages('chat', undefined, 80)
    const second = backend.commit('chat', { upsert: [row('last', 20)], savedAt: 3 })
    let input = false
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        input = true
        resolve()
      }, 0),
    )
    expect(input).toBe(true)
    expect(committed).toBe(false)
    expect(fixture.durable().messages).toEqual([row('old', 0)])
    await gate.release()
    await first
    expect(await read).toEqual([row('new', 10)])
    expect(await second).toMatchObject({ count: 2, savedAt: 3, newestSeq: 20 })
    expect(fixture.durable().messages).toEqual([row('new', 10), row('last', 20)])
    expect(fixture.handles().finalized).toBe(fixture.handles().prepared)
    await backend.erase()
  })

  it('rolls back earlier native batches and totals on quota, then retries on the same connection', async () => {
    const fixture = await open()
    await fixture.backend.commit('chat', { upsert: [row('old', 0)], savedAt: 1 })
    const before = fixture.durable()
    await fixture.call('fail', { sql: 'INSERT OR REPLACE INTO transcript_messages', after: 1 })
    const rows = Array.from({ length: 130 }, (_, i) => row(`m${i}`, i + 1))
    await expect(
      fixture.backend.commit('chat', { clear: true, upsert: rows, savedAt: 2 }),
    ).rejects.toThrow('SQLITE_FULL')
    expect(fixture.durable()).toEqual(before)
    expect(fixture.handles().finalized).toBe(fixture.handles().prepared)
    expect(
      await fixture.backend.commit('chat', { clear: true, upsert: rows, savedAt: 2 }),
    ).toMatchObject({ count: 130, savedAt: 2, newestSeq: 130 })
    await fixture.backend.erase()
  })

  it('recovers the pre-commit snapshot after its I/O worker dies, and acknowledged writes survive reopen', async () => {
    const fixture = await open()
    await fixture.backend.commit('chat', { upsert: [row('old', 0)], savedAt: 1 })
    const gate = await fixture.hold()
    const killed = expect(
      fixture.backend.commit('chat', {
        clear: true,
        upsert: [row('uncommitted', 10)],
        savedAt: 2,
      }),
    ).rejects.toThrow('SQLite worker exited')
    await gate.waiting
    // A separate connection sees PRE while the writer is alive; terminating it releases the journal.
    expect(fixture.durable().messages).toEqual([row('old', 0)])
    await fixture.crash()
    await killed
    const reopened = await openSqliteTranscriptBackend({
      open: () => sqliteEngine.open(fixture.file),
      deleteDatabase: () => rmSync(fixture.file, { force: true }),
    })
    expect(await reopened.messages('chat', undefined, 80)).toEqual([row('old', 0)])
    expect(await reopened.chats()).toMatchObject([{ count: 1, savedAt: 1, newestSeq: 0 }])
    await reopened.commit('chat', { upsert: [row('acknowledged', 20)], savedAt: 3 })
    expect(fixture.durable().messages).toEqual([row('old', 0), row('acknowledged', 20)])
    await reopened.erase()
  })

  it('retries quota once through the store and closes/deletes only after accepted commits', async () => {
    const fixture = await open()
    const store = createTranscriptStore({ backend: fixture.backend })
    await fixture.call('fail', { sql: 'INSERT OR REPLACE INTO transcript_messages' })
    await store.put('chat', { upsert: [row('retry', 0)] })
    expect(fixture.durable().messages).toEqual([row('retry', 0)])
    const gate = await fixture.hold()
    const commit = fixture.backend.commit('chat', { upsert: [row('tail', 10)] })
    await gate.waiting
    const erased = fixture.backend.erase()
    await expect(fixture.backend.messages('chat', undefined, 1)).rejects.toThrow('closed')
    await gate.release()
    await commit
    await erased
  })

  it('awaits native handle release when a profile closes during an accepted write', async () => {
    const fixture = await open()
    const store = createTranscriptStore({ backend: fixture.backend })
    await store.put('chat', { upsert: [row('old', 0)] })
    const gate = await fixture.hold()
    const write = store.put('chat', { upsert: [row('tail', 10)] })
    await gate.waiting
    let closed = false
    const closing = Promise.resolve(store.close()).then(() => {
      closed = true
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(closed).toBe(false)
    await gate.release()
    await write
    await closing
    expect(fixture.durable().messages).toEqual([row('old', 0), row('tail', 10)])
    await expect(fixture.backend.messages('chat', undefined, 1)).rejects.toThrow('closed')
    await store.close()
    await fixture.backend.erase()
  })
})
