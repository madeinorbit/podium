import { afterAll, beforeAll, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { type Browser, chromium } from '@playwright/test'
import type * as ReadRows from '../../../packages/sync/src/adapters/indexeddb/read-rows'

let browser: Browser
let server: ReturnType<typeof Bun.serve>
beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [resolve('packages/sync/src/adapters/indexeddb/read-rows.ts')],
    target: 'browser',
    format: 'esm',
    conditions: ['@podium/source'],
  })
  if (!build.success) throw new Error('Native read helper did not bundle')
  const source = await build.outputs[0]!.text()
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === '/reads.js'
        ? new Response(source, { headers: { 'content-type': 'text/javascript' } })
        : new Response('<!doctype html><title>Warm replica restore</title>', {
            headers: { 'content-type': 'text/html' },
          }),
  })
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PODIUM_NATIVE_IDB_CHROMIUM ?? chromium.executablePath(),
    env: process.env.PODIUM_NATIVE_IDB_LIBRARY_PATH
      ? { ...process.env, LD_LIBRARY_PATH: process.env.PODIUM_NATIVE_IDB_LIBRARY_PATH }
      : process.env,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
})
afterAll(async () => {
  await browser?.close()
  server?.stop(true)
})

test('native working-set restore keeps exact rows with fewer callbacks', async () => {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${server.port}/`)
    const result = await page.evaluate(async () => {
      const served: string = '/reads.js'
      const { readStoredEntities } = (await import(served)) as typeof ReadRows
      // The adapter's port types `onsuccess` without a `this`, which the DOM's store has.
      const port = (store: IDBObjectStore) =>
        store as unknown as Parameters<typeof readStoredEntities>[0]
      const open = indexedDB.open('warm-replica-reads', 1)
      open.onupgradeneeded = () => {
        open.result.createObjectStore('entities', { keyPath: ['principal', 'entity', 'entityId'] })
      }
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      const tx = db.transaction('entities', 'readwrite')
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      const keys: string[] = []
      const counts = { issueProjection: 5193, issueUserState: 5193, session: 3130, effect: 4075 }
      for (const [entity, count] of Object.entries(counts)) {
        for (let n = 0; n < count; n++) {
          const entityId = String(n).padStart(6, '0')
          const row = {
            principal: 'alice',
            entity,
            entityId,
            value: {
              id: entityId,
              title: `Synthetic task ${n}`,
              stage: 'in_progress',
              updatedAt: '2026-01-01T00:00:00.000Z',
              detail: 'x'.repeat(1024),
            },
          }
          tx.objectStore('entities').put(row)
          tx.objectStore('entities').put({ ...row, principal: 'bob' })
          keys.push(`${entity}\0${entityId}`)
        }
      }
      // Another entity's history must never enter the restore result.
      for (let n = 0; n < 12038; n++)
        tx.objectStore('entities').put({
          principal: 'alice',
          entity: 'issueDescription',
          entityId: String(n),
          value: { text: 'history'.repeat(100) },
        })
      await done
      keys.reverse()
      const samples: {
        batched: boolean
        ms: number
        points: number
        ranges: number
        rows: number
      }[] = []
      for (const batched of [false, true, true, false]) {
        const store = db.transaction('entities', 'readonly').objectStore('entities')
        const get = store.get.bind(store),
          getAll = store.getAll.bind(store)
        let points = 0,
          ranges = 0
        store.get = (key) => {
          points++
          return get(key)
        }
        store.getAll = (query, count) => {
          ranges++
          return getAll(query, count)
        }
        const start = performance.now()
        const rows = await readStoredEntities(
          port(store),
          'alice',
          keys,
          batched ? IDBKeyRange : undefined,
        )
        if (
          rows.some(
            (row, at) =>
              !row || row.principal !== 'alice' || `${row.entity}\0${row.entityId}` !== keys[at],
          )
        )
          throw new Error('Restore changed requested rows or order')
        samples.push({ batched, ms: performance.now() - start, points, ranges, rows: rows.length })
      }
      // Sparse ranges exercise native transaction liveness for fallback gets.
      const sparse = Array.from(
        { length: 16 },
        (_, n) => `issueProjection\0${String(n * 100).padStart(6, '0')}`,
      ).reverse()
      const restored = await readStoredEntities(
        port(db.transaction('entities', 'readonly').objectStore('entities')),
        'alice',
        sparse,
        IDBKeyRange,
      )
      if (restored.some((row, at) => !row || `${row.entity}\0${row.entityId}` !== sparse[at]))
        throw new Error('Sparse fallback lost a requested row')
      db.close()
      return samples
    })
    const batched = result.filter((sample) => sample.batched)
    expect(batched).toHaveLength(2)
    for (const sample of batched) {
      expect(sample.rows).toBe(17591)
      expect(sample.points + sample.ranges).toBeLessThan(256)
    }
    console.log('Native warm restore comparison:', JSON.stringify(result))
  } finally {
    await context.close()
  }
}, 180_000)
