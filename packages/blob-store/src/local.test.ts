import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type BlobKey, blobKey } from './key'
import {
  LOCAL_LOCK_WAIT_MS,
  LocalBlobStorage,
  type LocalBlobStorageOptions,
  type LocalWriteStep,
} from './local'
import { bodyText, bytes, listKeys } from './testing/contract'
import {
  BlobBusy,
  BlobConditionFailed,
  type BlobListEntry,
  type BlobStore,
  type PortableStateWriteFence,
} from './types'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readdir: vi.fn(actual.readdir) }
})

/** The workspace these tests store files for: a self-hosted install's. */
const WORKSPACE = asWorkspaceId('local')

let stateDir: string

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'blob-store-local-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(stateDir, { recursive: true, force: true })
})

const localStore = (
  fence?: PortableStateWriteFence,
  options: Partial<LocalBlobStorageOptions> = {},
): BlobStore =>
  new LocalBlobStorage({ stateDir, ...(fence ? { fence } : {}), ...options }).forWorkspace(
    WORKSPACE,
  )

const TEMP = '.tmp-0c0a7e4e-1a2b-4c3d-8e9f-001122334455'
const TEMP_2 = '.tmp-ffffffff-0000-4000-8000-123456789abc'

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = []
  const visit = async (at: string, rel: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(join(at, entry.name), childRel)
      else out.push(childRel)
    }
  }
  await visit(dir, '')
  return out.sort()
}

/** Spy on FileHandle.sync, which the adapter calls for a file and for a directory. */
async function spyOnSync() {
  const probe = await open(join(stateDir, 'probe'), 'w')
  const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
  await probe.close()
  await rm(join(stateDir, 'probe'))
  return vi.spyOn(proto, 'sync')
}

describe('local workspace mapping', () => {
  it('serves the one workspace it is first asked for and refuses every other workspace id', () => {
    const storage = new LocalBlobStorage({ stateDir })
    expect(storage.forWorkspace(WORKSPACE)).toBe(storage.forWorkspace(asWorkspaceId('local')))
    for (const id of ['ws-1', 'Local', 'local2', '']) {
      expect(() => storage.forWorkspace(asWorkspaceId(id))).toThrow(/only workspace 'local'/)
    }
    // No workspace is built in: a state directory first asked for another holds that one.
    const other = new LocalBlobStorage({ stateDir })
    expect(other.forWorkspace(asWorkspaceId('ws-1'))).toBe(
      other.forWorkspace(asWorkspaceId('ws-1')),
    )
    expect(() => other.forWorkspace(WORKSPACE)).toThrow(/only workspace 'ws-1'/)
  })

  it('keeps a key at the same relative path under the state directory', async () => {
    const store = localStore()
    await store.put(blobKey('artifacts/POD-1/art_1/site/index.html'), bytes('<p>hi</p>'))
    expect(await readFile(join(stateDir, 'artifacts/POD-1/art_1/site/index.html'), 'utf8')).toBe(
      '<p>hi</p>',
    )
    await writeFile(join(stateDir, 'artifacts/POD-1/art_1/site/existing.css'), 'b{}')
    expect(
      await bodyText(await store.get(blobKey('artifacts/POD-1/art_1/site/existing.css'))),
    ).toBe('b{}')
  })

  it('treats a directory as no object', async () => {
    const store = localStore()
    await store.put(blobKey('dir/child'), bytes('x'))
    expect(await store.get(blobKey('dir'))).toBeUndefined()
    expect(await store.head(blobKey('dir'))).toBeUndefined()
    expect(await store.get(blobKey('dir/child/below'))).toBeUndefined()
  })
})

async function page(store: BlobStore, prefix: BlobKey, limit: number, after?: BlobKey) {
  const entries: BlobListEntry[] = []
  for await (const entry of store.list(prefix, { limit, ...(after ? { after } : {}) }))
    entries.push(entry)
  return entries
}

describe('local listing pages', () => {
  for (const size of [40, 400]) {
    it(`reads each directory once across pages that delete ${size} siblings`, async () => {
      const store = localStore()
      const keys = [
        'artifacts/a/first',
        ...Array.from({ length: size }, (_, n) => `artifacts/big/${String(n).padStart(4, '0')}`),
        'artifacts/z/last',
      ].map(blobKey)
      for (const key of keys) await store.put(key, bytes('x'), { durable: false })
      const reads = vi.mocked(readdir).mockClear()
      const listed: BlobKey[] = []
      let after: BlobKey | undefined
      for (;;) {
        const entries = await page(store, blobKey('artifacts'), 7, after)
        if (entries.length === 0) break
        listed.push(...entries.map((entry) => entry.key))
        after = entries.at(-1)?.key
        // Includes the cursor object and, eventually, its now-empty directory.
        for (const entry of entries) await store.delete(entry.key, { durable: false })
        if (entries.length < 7) break
      }
      expect(listed).toEqual(keys)
      expect(
        ['artifacts', 'artifacts/a', 'artifacts/big', 'artifacts/z'].map(
          (dir) => reads.mock.calls.filter(([path]) => path === join(stateDir, dir)).length,
        ),
      ).toEqual([1, 1, 1, 1])
    })
  }

  it('resumes an early break with fresh metadata and refreshes names on a new pass', async () => {
    const store = localStore()
    for (const name of ['a', 'b', 'c'])
      await store.put(blobKey(`artifacts/${name}`), bytes(name), { durable: false })
    const reads = vi.mocked(readdir).mockClear()
    const first: BlobKey[] = []
    for await (const entry of store.list(blobKey('artifacts'), { limit: 2 })) {
      first.push(entry.key)
      if (first.length === 2) break // The audit also breaks at its batch limit.
    }
    await writeFile(join(stateDir, 'artifacts/c'), 'changed')
    await utimes(join(stateDir, 'artifacts/c'), new Date(5_000), new Date(5_000))
    const second = await page(store, blobKey('artifacts'), 1, first.at(-1))
    expect(second).toEqual([{ key: 'artifacts/c', size: 7, modifiedAt: 5_000 }])
    expect(reads).toHaveBeenCalledTimes(1)
    await writeFile(join(stateDir, 'artifacts/d'), 'new')
    expect(await listKeys(store, blobKey('artifacts'))).toEqual(
      ['a', 'b', 'c', 'd'].map((name) => `artifacts/${name}`),
    )
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('resumes by key after eviction, expiry, a mismatched cursor, or a new adapter', async () => {
    const store = localStore()
    for (let n = 0; n < 5; n++) {
      for (const name of ['a', 'b', 'c'])
        await store.put(blobKey(`r${n}/${name}`), bytes(name), { durable: false })
      await page(store, blobKey(`r${n}`), 1)
    }
    const reads = vi.mocked(readdir).mockClear()
    // Four paused passes fit. The oldest prefix falls back to its key cursor.
    expect((await page(store, blobKey('r0'), 1, blobKey('r0/a')))[0]?.key).toBe('r0/b')
    expect(reads).toHaveBeenCalledTimes(1)
    expect((await page(store, blobKey('r0'), 1, blobKey('r0/a')))[0]?.key).toBe('r0/b')
    expect(reads).toHaveBeenCalledTimes(2)
    await store.delete(blobKey('r0/b'), { durable: false })
    expect((await page(localStore(), blobKey('r0'), 1, blobKey('r0/b')))[0]?.key).toBe('r0/c')
    expect(reads).toHaveBeenCalledTimes(3)

    vi.useFakeTimers()
    try {
      await page(store, blobKey('r0'), 1)
      reads.mockClear()
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect((await page(store, blobKey('r0'), 1, blobKey('r0/a')))[0]?.key).toBe('r0/c')
      expect(reads).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps overlapping readers of the same cursor independent', async () => {
    const store = localStore()
    for (const name of ['a', 'b', 'c', 'd'])
      await store.put(blobKey(`artifacts/${name}`), bytes(name), { durable: false })
    await page(store, blobKey('artifacts'), 1)
    const options = { after: blobKey('artifacts/a'), limit: 2 }
    const left = store.list(blobKey('artifacts'), options)[Symbol.asyncIterator]()
    const right = store.list(blobKey('artifacts'), options)[Symbol.asyncIterator]()
    for (const key of ['artifacts/b', 'artifacts/c']) {
      const entries = await Promise.all([left.next(), right.next()])
      expect(entries.map((entry) => entry.value?.key)).toEqual([key, key])
    }
    expect(await Promise.all([left.next(), right.next()])).toEqual([
      { done: true, value: undefined },
      { done: true, value: undefined },
    ])
    expect((await page(store, blobKey('artifacts'), 1, blobKey('artifacts/c')))[0]?.key).toBe(
      'artifacts/d',
    )
  })
})

/** Windows cannot fsync a directory; there `durable` is the file's own flush. */
const DIRECTORY_SYNCS = process.platform === 'win32' ? 0 : 1

describe('local puts', () => {
  it('fsyncs the file and the directory on a durable put (the default)', async () => {
    const store = localStore()
    const sync = await spyOnSync()
    await store.put(blobKey('d/x'), bytes('durable'))
    expect(sync).toHaveBeenCalledTimes(1 + DIRECTORY_SYNCS)
    sync.mockClear()
    await store.put(blobKey('d/y'), bytes('durable'), { durable: true })
    expect(sync).toHaveBeenCalledTimes(1 + DIRECTORY_SYNCS)
    sync.mockClear()
    await store.copy(blobKey('d/x'), blobKey('d/z'))
    expect(sync).toHaveBeenCalledTimes(1 + DIRECTORY_SYNCS)
  })

  it('skips every fsync on a non-durable put and still replaces atomically', async () => {
    const store = localStore()
    const sync = await spyOnSync()
    await store.put(blobKey('n/x'), bytes('first'), { durable: false })
    await store.put(blobKey('n/x'), bytes('second'), { durable: false })
    await store.copy(blobKey('n/x'), blobKey('n/y'), { durable: false })
    expect(sync).not.toHaveBeenCalled()
    expect(await readFile(join(stateDir, 'n/x'), 'utf8')).toBe('second')
    expect(await filesUnder(join(stateDir, 'n'))).toEqual(['x', 'y'])
  })

  it('fsyncs the directory after a durable delete (the default), not after a relaxed one', async () => {
    const store = localStore()
    await store.put(blobKey('r/x'), bytes('x'), { durable: false })
    await store.put(blobKey('r/y'), bytes('y'), { durable: false })
    const sync = await spyOnSync()
    await store.delete(blobKey('r/x'))
    expect(sync).toHaveBeenCalledTimes(DIRECTORY_SYNCS)
    sync.mockClear()
    await store.delete(blobKey('r/y'), { durable: false })
    await store.delete(blobKey('r/never'))
    expect(sync).not.toHaveBeenCalled()
    expect(await filesUnder(join(stateDir, 'r'))).toEqual([])
  })

  it('removes the directories a delete leaves empty, never the root directory', async () => {
    const store = localStore()
    await store.put(blobKey('artifacts/iss/a1/img/x.png'), bytes('x'))
    await store.put(blobKey('artifacts/iss/a1/index.html'), bytes('i'))
    await store.put(blobKey('artifacts/iss/a2/y.md'), bytes('y'))
    await store.delete(blobKey('artifacts/iss/a1/img/x.png'))
    // `img` is empty and goes; `a1` still holds index.html and stays.
    expect(await readdir(join(stateDir, 'artifacts/iss/a1'))).toEqual(['index.html'])
    await store.delete(blobKey('artifacts/iss/a1/index.html'))
    expect(await readdir(join(stateDir, 'artifacts/iss'))).toEqual(['a2'])
    await store.delete(blobKey('artifacts/iss/a2/y.md'))
    // Everything below the root is gone; the root itself stays.
    expect(await readdir(join(stateDir, 'artifacts'))).toEqual([])
    // A put into a removed directory makes it again; a one-segment key is fine too.
    await store.put(blobKey('artifacts/iss/a3/z.md'), bytes('z'))
    expect(await bodyText(await store.get(blobKey('artifacts/iss/a3/z.md')))).toBe('z')
    await store.put(blobKey('top'), bytes('t'))
    await store.delete(blobKey('top'))
    expect(await readdir(stateDir)).toEqual(['artifacts'])
  })

  it('keeps a put racing the delete of its directory', async () => {
    const store = localStore()
    for (let i = 0; i < 20; i += 1) {
      await store.put(blobKey(`artifacts/race/${i}/a`), bytes('a'))
      await Promise.all([
        store.delete(blobKey(`artifacts/race/${i}/a`)),
        store.put(blobKey(`artifacts/race/${i}/b`), bytes('b')),
      ])
      expect(await bodyText(await store.get(blobKey(`artifacts/race/${i}/b`)))).toBe('b')
    }
  })

  it('makes a new inode on every put and uses inode, size and mtime as the etag', async () => {
    const store = localStore()
    const first = await store.put(blobKey('e/x'), bytes('same'))
    const inode1 = (await stat(join(stateDir, 'e/x'))).ino
    const second = await store.put(blobKey('e/x'), bytes('same'))
    const stats = await stat(join(stateDir, 'e/x'), { bigint: true })
    expect(stats.ino).not.toBe(BigInt(inode1))
    expect(second.etag).not.toBe(first.etag)
    expect(second.etag).toBe(
      `${stats.ino.toString(36)}-${stats.size.toString(36)}-${stats.mtimeNs.toString(36)}`,
    )
  })

  it('refuses ifMatch after a write outside the store', async () => {
    const store = localStore()
    const put = await store.put(blobKey('e/y'), bytes('v1'))
    await writeFile(join(stateDir, 'e/y'), 'edited in place')
    await expect(
      store.put(blobKey('e/y'), bytes('v2'), { ifMatch: put.etag }),
    ).rejects.toBeInstanceOf(BlobConditionFailed)
    expect(await readFile(join(stateDir, 'e/y'), 'utf8')).toBe('edited in place')
  })

  it('leaves no temp file behind after a refused condition or a failed body', async () => {
    const store = localStore()
    await store.put(blobKey('t/x'), bytes('v1'))
    await expect(store.put(blobKey('t/x'), bytes('v2'), { ifAbsent: true })).rejects.toBeInstanceOf(
      BlobConditionFailed,
    )
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes('partial'))
        controller.error(new Error('upstream broke'))
      },
    })
    await expect(store.put(blobKey('t/x'), failing)).rejects.toThrow('upstream broke')
    expect(await filesUnder(join(stateDir, 't'))).toEqual(['x'])
    expect(await readFile(join(stateDir, 't/x'), 'utf8')).toBe('v1')
  })

  it('serves a read that started before a replace from the old bytes', async () => {
    const store = localStore()
    await store.put(blobKey('r/x'), bytes('old bytes'))
    const reading = await store.get(blobKey('r/x'))
    await store.put(blobKey('r/x'), bytes('new bytes, longer'))
    expect(reading?.size).toBe(9)
    expect(await bodyText(reading)).toBe('old bytes')
    expect(await bodyText(await store.get(blobKey('r/x')))).toBe('new bytes, longer')
  })

  it('closes the descriptor when a read is cancelled', async () => {
    const store = localStore()
    await store.put(blobKey('r/big'), new Uint8Array(512 * 1024))
    const got = await store.get(blobKey('r/big'))
    if (got === undefined) throw new Error('missing r/big')
    const reader = got.body.getReader()
    await reader.read()
    await reader.cancel()
    await store.delete(blobKey('r/big'))
    expect(await store.head(blobKey('r/big'))).toBeUndefined()
  })
})

/** The one lock file in `dir`, if any. */
async function lockIn(dir: string): Promise<string | undefined> {
  const names = await readdir(dir)
  const lock = names.find((name) => name.startsWith('.tmp-lock-'))
  return lock === undefined ? undefined : join(dir, lock)
}

describe('local lock file', () => {
  it('writes ifAbsent with a link when the probe finds hard links, through the lock when not', async () => {
    for (const hardLinks of [true, false]) {
      const steps: LocalWriteStep[] = []
      const store = localStore(undefined, { hardLinks, onStep: (step) => void steps.push(step) })
      const key = blobKey(`artifacts/link-${hardLinks}/x`)
      await store.put(key, bytes('first'), { ifAbsent: true })
      await expect(store.put(key, bytes('second'), { ifAbsent: true })).rejects.toBeInstanceOf(
        BlobConditionFailed,
      )
      expect(await bodyText(await store.get(key))).toBe('first')
      expect(steps.includes('linked')).toBe(hardLinks)
      expect(steps.includes('locked')).toBe(!hardLinks)
      expect(await filesUnder(join(stateDir, `artifacts/link-${hardLinks}`))).toEqual(['x'])
    }
  })

  it('probes this file system for hard links once, leaving nothing behind', async () => {
    const store = localStore()
    for (let i = 0; i < 3; i += 1) {
      await store.put(blobKey(`artifacts/p/x${i}`), bytes('x'), { ifAbsent: true })
    }
    expect(await filesUnder(join(stateDir, 'artifacts/p'))).toEqual(['x0', 'x1', 'x2'])
  })

  it('takes the lock for ifMatch, an unconditional put, a copy and a delete, and removes it after', async () => {
    const steps: LocalWriteStep[] = []
    const store = localStore(undefined, { onStep: (step) => void steps.push(step) })
    const put = await store.put(blobKey('artifacts/l/x'), bytes('v1'))
    await store.put(blobKey('artifacts/l/x'), bytes('v2'), { ifMatch: put.etag }).catch(() => {})
    await store.copy(blobKey('artifacts/l/x'), blobKey('artifacts/l/y'))
    await store.delete(blobKey('artifacts/l/y'))
    expect(steps.filter((step) => step === 'locked')).toHaveLength(4)
    expect(await filesUnder(join(stateDir, 'artifacts/l'))).toEqual(['x'])
  })

  it('makes no directory for a delete of a key that is not there', async () => {
    await localStore().delete(blobKey('artifacts/none/here/x'))
    expect(await readdir(stateDir)).toEqual([])
  })

  it('waits for a lock younger than the stale limit, even an empty one, then reports BlobBusy', async () => {
    expect(LOCAL_LOCK_WAIT_MS).toBe(5_000)
    const dir = join(stateDir, 'artifacts/w')
    const key = blobKey('artifacts/w/x')
    // Learn the key's lock name from a put that holds it.
    let lockPath: string | undefined
    const v1 = await localStore(undefined, {
      onStep: async (step) => {
        if (step === 'locked') lockPath = await lockIn(dir)
      },
    }).put(key, bytes('v1'))
    if (lockPath === undefined) throw new Error('no lock file seen')
    const lock = lockPath
    // A lock another process created a moment ago and has not written its token into yet.
    await writeFile(lock, '')
    const store = localStore(undefined, { lockWaitMs: 200 })
    const started = Date.now()
    await expect(store.put(key, bytes('blocked'), { ifMatch: v1.etag })).rejects.toBeInstanceOf(
      BlobBusy,
    )
    expect(Date.now() - started).toBeGreaterThanOrEqual(190)
    expect(await readFile(lock, 'utf8')).toBe('')
    expect(await bodyText(await store.get(key))).toBe('v1')
    // Once the lock is older than the stale limit it is taken over, and the put goes through.
    await utimes(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
    await store.put(key, bytes('after'), { ifMatch: v1.etag })
    expect(await bodyText(await store.get(key))).toBe('after')
    expect(await lockIn(dir)).toBeUndefined()
  })

  it('never removes a live lock that replaced the stale one during a take-over', async () => {
    const dir = join(stateDir, 'artifacts/t')
    const writer = localStore()
    const base = await writer.put(blobKey('artifacts/t/x'), bytes('base'))
    // Find the key's lock name, then leave a stale lock there (a crashed holder).
    let lockPath: string | undefined
    await localStore(undefined, {
      onStep: async (step) => {
        if (step === 'locked') lockPath = await lockIn(dir)
      },
    }).put(blobKey('artifacts/t/x'), bytes('v1'), { ifMatch: base.etag })
    if (lockPath === undefined) throw new Error('no lock file seen')
    const lock = lockPath
    const etag = (await writer.head(blobKey('artifacts/t/x')))?.etag as string
    await writeFile(lock, 'stale-token\n')
    await utimes(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))

    // Between the taker's read of the stale token and its rename, the stale holder's
    // lock goes and a third writer makes a fresh one with the same (empty) story.
    let raced = false
    const taker = localStore(undefined, {
      lockWaitMs: 300,
      onStep: async (step) => {
        if (step !== 'takeover-read' || raced) return
        raced = true
        await rm(lock)
        await writeFile(lock, 'stale-token\n')
      },
    })
    await expect(
      taker.put(blobKey('artifacts/t/x'), bytes('taker'), { ifMatch: etag }),
    ).rejects.toBeInstanceOf(BlobBusy)
    expect(raced).toBe(true)
    // The fresh lock survives with its token, and nothing was written under it.
    expect(await readFile(lock, 'utf8')).toBe('stale-token\n')
    expect(Date.now() - (await stat(lock)).mtimeMs).toBeLessThan(60_000)
    expect(await bodyText(await writer.get(blobKey('artifacts/t/x')))).toBe('v1')
    expect((await readdir(dir)).sort()).toEqual([lock.slice(dir.length + 1), 'x'].sort())
  })

  it('keeps the same relative key of two state directories apart', async () => {
    const other = await mkdtemp(join(tmpdir(), 'blob-store-local-b-'))
    try {
      const a = localStore()
      const b = new LocalBlobStorage({ stateDir: other }).forWorkspace(asWorkspaceId('ws-b'))
      const key = blobKey('transcripts/m/n/000001/00000000')
      const [putA, putB] = await Promise.all([
        a.put(key, bytes('from a'), { ifAbsent: true }),
        b.put(key, bytes('from b'), { ifAbsent: true }),
      ])
      expect(putA.size).toBe(6)
      expect(putB.size).toBe(6)
      expect(await bodyText(await a.get(key))).toBe('from a')
      expect(await bodyText(await b.get(key))).toBe('from b')
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  })
})

describe('local temp files', () => {
  it('removes leftover temp files under the key roots at boot, and nothing else', async () => {
    const leftovers = [
      `artifacts/POD-1/art/${TEMP}`,
      `transcripts/m/n/000001/${TEMP_2}`,
      `pending-uploads/${TEMP}`,
    ]
    const kept = [
      'artifacts/POD-1/art/index.html',
      'artifacts/POD-1/art/.tmp-not-a-uuid',
      `other-root/${TEMP}`,
      `state.db`,
    ]
    for (const path of [...leftovers, ...kept]) {
      await mkdir(join(stateDir, path, '..'), { recursive: true })
      await writeFile(join(stateDir, path), 'x')
    }
    const storage = new LocalBlobStorage({ stateDir, tempMaxAgeMs: 0 })
    expect(await storage.removeLeftoverTempFiles()).toBe(3)
    expect(await filesUnder(stateDir)).toEqual([...kept].sort())
    expect(await storage.removeLeftoverTempFiles()).toBe(0)
  })

  it('walks only the roots it is given', async () => {
    await mkdir(join(stateDir, 'artifacts'), { recursive: true })
    await mkdir(join(stateDir, 'custom'), { recursive: true })
    await writeFile(join(stateDir, 'artifacts', TEMP), 'x')
    await writeFile(join(stateDir, 'custom', TEMP), 'x')
    expect(
      await new LocalBlobStorage({
        stateDir,
        roots: ['custom'],
        tempMaxAgeMs: 0,
      }).removeLeftoverTempFiles(),
    ).toBe(1)
    expect(await filesUnder(stateDir)).toEqual([`artifacts/${TEMP}`])
  })

  it('removes a temp file only once it is older than a day, however old this process is', async () => {
    // Several processes share the state directory: a younger temp file may be another
    // process's put in progress, even one that started long before this process booted.
    const crashed = join(stateDir, 'artifacts', 'a', TEMP)
    const inFlight = join(stateDir, 'transcripts', 'b', TEMP_2)
    for (const path of [crashed, inFlight]) {
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, 'x')
    }
    const hour = 60 * 60_000
    await utimes(crashed, new Date(Date.now() - 25 * hour), new Date(Date.now() - 25 * hour))
    await utimes(inFlight, new Date(Date.now() - 23 * hour), new Date(Date.now() - 23 * hour))
    const storage = new LocalBlobStorage({ stateDir })
    expect(await storage.removeLeftoverTempFiles()).toBe(1)
    expect(await filesUnder(stateDir)).toEqual([`transcripts/b/${TEMP_2}`])
  })

  it('removes a stale lock file through the take-over and keeps a younger one, empty or not', async () => {
    const dir = join(stateDir, 'transcripts', 'm')
    await mkdir(dir, { recursive: true })
    const stale = join(dir, `.tmp-lock-${'a'.repeat(32)}`)
    const fresh = join(dir, `.tmp-lock-${'b'.repeat(32)}`)
    const empty = join(dir, `.tmp-lock-${'c'.repeat(32)}`)
    await writeFile(stale, 'dead-token\n1\n')
    await writeFile(fresh, 'live-token\n2\n')
    await writeFile(empty, '')
    await utimes(stale, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
    const storage = new LocalBlobStorage({ stateDir })
    expect(await storage.removeLeftoverTempFiles()).toBe(1)
    expect(await filesUnder(stateDir)).toEqual([
      `transcripts/m/.tmp-lock-${'b'.repeat(32)}`,
      `transcripts/m/.tmp-lock-${'c'.repeat(32)}`,
    ])
  })

  it('stops walking when its signal aborts', async () => {
    await mkdir(join(stateDir, 'artifacts', 'a'), { recursive: true })
    await writeFile(join(stateDir, 'artifacts', 'a', TEMP), 'x')
    const stopped = new AbortController()
    stopped.abort()
    const storage = new LocalBlobStorage({ stateDir })
    expect(await storage.removeLeftoverTempFiles({ signal: stopped.signal })).toBe(0)
    expect(await filesUnder(stateDir)).toEqual([`artifacts/a/${TEMP}`])
  })

  it('never lists a temp file or a name that is not a key segment', async () => {
    const store = localStore()
    await store.put(blobKey('artifacts/a/x'), bytes('x'))
    await writeFile(join(stateDir, 'artifacts/a', TEMP), 'in flight')
    await writeFile(join(stateDir, 'artifacts/a', 'has space'), 'stray')
    expect(await listKeys(store, blobKey('artifacts'))).toEqual(['artifacts/a/x'])
  })
})

describe('local transfer fence', () => {
  function countingFence() {
    let held = false
    const fence = {
      writers: 0,
      hold() {
        held = true
      },
      async runWriter<T>(writer: () => Promise<T>): Promise<T> {
        if (held) throw new Error('portable state is fenced for server transfer')
        fence.writers += 1
        return writer()
      },
    }
    return fence
  }

  it('runs every write inside the fence and no read', async () => {
    const fence = countingFence()
    const storage = new LocalBlobStorage({ stateDir, fence, tempMaxAgeMs: 0 })
    const store = storage.forWorkspace(WORKSPACE)
    await store.put(blobKey('artifacts/f/x'), bytes('x'))
    await store.copy(blobKey('artifacts/f/x'), blobKey('artifacts/f/y'))
    await store.delete(blobKey('artifacts/f/y'))
    // The sweep's walk reads; each removal is a write.
    await storage.removeLeftoverTempFiles()
    expect(fence.writers).toBe(3)
    await writeFile(join(stateDir, 'artifacts/f', TEMP), 'x')
    await storage.removeLeftoverTempFiles()
    expect(fence.writers).toBe(4)
    await store.get(blobKey('artifacts/f/x')).then((got) => got?.body.cancel())
    await store.head(blobKey('artifacts/f/x'))
    await listKeys(store, blobKey('artifacts'))
    expect(fence.writers).toBe(4)
  })

  it('refuses writes while the fence is held and leaves the files untouched', async () => {
    const fence = countingFence()
    const storage = new LocalBlobStorage({ stateDir, fence, tempMaxAgeMs: 0 })
    const store = storage.forWorkspace(WORKSPACE)
    await store.put(blobKey('artifacts/f/x'), bytes('before'))
    await mkdir(join(stateDir, 'transcripts'), { recursive: true })
    await writeFile(join(stateDir, 'transcripts', TEMP), 'x')
    fence.hold()
    await expect(store.put(blobKey('artifacts/f/x'), bytes('after'))).rejects.toThrow(/fenced/)
    await expect(store.put(blobKey('artifacts/f/new'), bytes('new'))).rejects.toThrow(/fenced/)
    await expect(store.copy(blobKey('artifacts/f/x'), blobKey('artifacts/f/y'))).rejects.toThrow(
      /fenced/,
    )
    await expect(store.delete(blobKey('artifacts/f/x'))).rejects.toThrow(/fenced/)
    await expect(storage.removeLeftoverTempFiles()).rejects.toThrow(/fenced/)
    expect(await filesUnder(stateDir)).toEqual(['artifacts/f/x', `transcripts/${TEMP}`])
    expect(await readFile(join(stateDir, 'artifacts/f/x'), 'utf8')).toBe('before')
    expect(await bodyText(await store.get(blobKey('artifacts/f/x')))).toBe('before')
  })
})
