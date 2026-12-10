/**
 * The local adapter between OS processes (POD-8128): two child processes on one
 * state directory run each scenario in lockstep rounds (testing/local-race-child.ts).
 * What one process cannot show: the guard is the file system, not memory.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asWorkspaceId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { blobKey } from './key'
import { LocalBlobStorage, type LocalBlobStorageOptions } from './local'
import { bodyText, bytes, listKeys } from './testing/contract'
import type { ChildTask, Outcome, RaceScenario } from './testing/local-race-child'
import type { BlobStore } from './types'

const CHILD = fileURLToPath(new URL('./testing/local-race-child.ts', import.meta.url))
const BUN = process.versions.bun !== undefined ? process.execPath : 'bun'
const ROUNDS = 200
const TIMEOUT = 120_000

let root: string
let stateDir: string
let sync: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'blob-store-procs-'))
  stateDir = join(root, 'state')
  sync = join(root, 'sync')
  await mkdir(stateDir)
  await mkdir(sync)
})

afterEach(async () => {
  for (const child of running) child.kill()
  await rm(root, { recursive: true, force: true })
})

const localStore = (options: Partial<LocalBlobStorageOptions> = {}): BlobStore =>
  new LocalBlobStorage({ stateDir, ...options }).forWorkspace(asWorkspaceId('local'))

interface ChildExit {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
}

/** A child killed at a write step: SIGKILL on POSIX; Windows reports only an exit code. */
function killed(exit: ChildExit): boolean {
  return process.platform === 'win32'
    ? exit.code !== 0 && exit.code !== null
    : exit.signal === 'SIGKILL'
}

const running = new Set<ChildProcess>()

function runChild(task: Omit<ChildTask, 'stateDir' | 'sync'>): Promise<ChildExit> {
  const child = spawn(
    BUN,
    ['--conditions=@podium/source', CHILD, JSON.stringify({ ...task, stateDir, sync })],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })
  running.add(child)
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      running.delete(child)
      // A side that failed leaves the other waiting at the barrier: end it too.
      if (code !== 0 && task.rounds > 0) for (const other of running) other.kill()
      resolve({ code, signal, stderr })
    })
  })
}

async function results(id: number): Promise<Outcome[][]> {
  return JSON.parse(await readFile(join(sync, `result-${id}.json`), 'utf8')) as Outcome[][]
}

/** Both sides of `scenario` at once; returns each side's outcomes per round. */
async function race(
  scenario: RaceScenario,
  extra: Partial<ChildTask> = {},
): Promise<[Outcome[][], Outcome[][]]> {
  const exits = await Promise.all(
    [0, 1].map((id) => runChild({ scenario, id, rounds: ROUNDS, ...extra })),
  )
  for (const exit of exits) expect(exit, exit.stderr).toMatchObject({ code: 0 })
  return [await results(0), await results(1)]
}

/** Put a base object for every round and hand the children their etags. */
async function seedRounds(store: BlobStore): Promise<void> {
  const etags: string[] = []
  for (let round = 0; round < ROUNDS; round += 1) {
    const key = blobKey(`transcripts/race/k${round}`)
    etags.push((await store.put(key, bytes('base'), { durable: false })).etag)
  }
  await writeFile(join(sync, 'etags.json'), JSON.stringify(etags))
}

async function stored(store: BlobStore, key: string): Promise<string | undefined> {
  const got = await store.get(blobKey(key))
  return got === undefined ? undefined : await bodyText(got)
}

async function namesIn(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort()
}

describe('local store across two OS processes', () => {
  for (const hardLinks of [undefined, false] as const) {
    const label = hardLinks === false ? ' (no hard links: the lock file)' : ''
    it(
      `gives an ifAbsent key to exactly one process, with its bytes${label}`,
      async () => {
        const [a, b] = await race('ifAbsent', hardLinks === false ? { hardLinks } : {})
        const store = localStore()
        for (let round = 0; round < ROUNDS; round += 1) {
          const pair = [a[round]?.[0], b[round]?.[0]]
          expect([...pair].sort(), `round ${round}`).toEqual(['ifAbsent', 'ok'])
          const winner = pair.indexOf('ok')
          expect(await stored(store, `transcripts/race/k${round}`)).toBe(`p${winner}-r${round}`)
        }
      },
      TIMEOUT,
    )
  }

  it(
    'lets exactly one of four ifMatch writers from one base etag through, losing no update',
    async () => {
      const store = localStore()
      await seedRounds(store)
      const [a, b] = await race('ifMatch', { writers: 2 })
      for (let round = 0; round < ROUNDS; round += 1) {
        const all = [
          ...(a[round] ?? []).map((o, w) => ({ o, who: `p0-w${w}` })),
          ...(b[round] ?? []).map((o, w) => ({ o, who: `p1-w${w}` })),
        ]
        expect(all.map(({ o }) => o).sort(), `round ${round}`).toEqual([
          'ifMatch',
          'ifMatch',
          'ifMatch',
          'ok',
        ])
        const winner = all.find(({ o }) => o === 'ok')?.who
        expect(await stored(store, `transcripts/race/k${round}`)).toBe(`${winner}-r${round}`)
      }
    },
    TIMEOUT,
  )

  it(
    'never lets an ifMatch put and a delete both succeed with the object still there',
    async () => {
      const store = localStore()
      await seedRounds(store)
      const [put, del] = await race('matchVsDelete')
      const orders = { putFirst: 0, deleteFirst: 0 }
      for (let round = 0; round < ROUNDS; round += 1) {
        expect(del[round], `round ${round}`).toEqual(['ok'])
        expect(['ok', 'ifMatch']).toContain(put[round]?.[0])
        // Put then delete, or delete then a refused put: either way the object is gone.
        expect(await store.head(blobKey(`transcripts/race/k${round}`)), `round ${round}`).toBe(
          undefined,
        )
        if (put[round]?.[0] === 'ok') orders.putFirst += 1
        else orders.deleteFirst += 1
      }
      expect(orders.putFirst + orders.deleteFirst).toBe(ROUNDS)
    },
    TIMEOUT,
  )

  it(
    'never loses an unconditional put to an ifMatch put that compared before it',
    async () => {
      const store = localStore()
      await seedRounds(store)
      const [match, plain] = await race('matchVsPut')
      for (let round = 0; round < ROUNDS; round += 1) {
        expect(plain[round], `round ${round}`).toEqual(['ok'])
        expect(['ok', 'ifMatch']).toContain(match[round]?.[0])
        // The ifMatch put ran first (then was replaced) or was refused: the plain put's bytes stay.
        expect(await stored(store, `transcripts/race/k${round}`), `round ${round}`).toBe(
          `p1-r${round}`,
        )
      }
    },
    TIMEOUT,
  )

  it(
    'keeps a put whose directory a delete in another process empties and removes',
    async () => {
      const store = localStore()
      for (let round = 0; round < ROUNDS; round += 1) {
        await store.put(blobKey(`transcripts/d${round}/x/a`), bytes('a'), { durable: false })
      }
      const [del, put] = await race('putVsDirDelete')
      for (let round = 0; round < ROUNDS; round += 1) {
        expect([del[round], put[round]], `round ${round}`).toEqual([['ok'], ['ok']])
        expect(await store.head(blobKey(`transcripts/d${round}/x/a`))).toBeUndefined()
        expect(await stored(store, `transcripts/d${round}/x/b`)).toBe(`p1-r${round}`)
      }
      // No lock or temp file is left in any directory.
      for (let round = 0; round < ROUNDS; round += 1) {
        expect(await namesIn(join(stateDir, `transcripts/d${round}/x`))).toEqual(['b'])
      }
    },
    TIMEOUT,
  )

  it(
    'takes over the lock file of a killed holder after the stale limit, never listing it',
    async () => {
      const store = localStore()
      const base = await store.put(blobKey('transcripts/crash/locked'), bytes('base'))
      const exit = await runChild({ scenario: 'killHoldingLock', id: 0, rounds: 0 })
      expect(killed(exit), exit.stderr).toBe(true)
      const leftovers = await namesIn(join(stateDir, 'transcripts/crash'))
      expect(leftovers.filter((name) => name.startsWith('.tmp-lock-'))).toHaveLength(1)
      expect(await listKeys(store, blobKey('transcripts'))).toEqual(['transcripts/crash/locked'])

      const staleMs = 500
      const started = Date.now()
      await localStore({ lockStaleMs: staleMs }).put(
        blobKey('transcripts/crash/locked'),
        bytes('after the crash'),
        { ifMatch: base.etag },
      )
      expect(Date.now() - started).toBeLessThan(staleMs + 5_000)
      expect(await stored(store, 'transcripts/crash/locked')).toBe('after the crash')
      // The lock is gone; the killed put's temp file waits for the crash cleanup.
      const after = await namesIn(join(stateDir, 'transcripts/crash'))
      expect(after.filter((name) => name.startsWith('.tmp-lock-'))).toEqual([])
      expect(after.filter((name) => !name.startsWith('.tmp-'))).toEqual(['locked'])
    },
    TIMEOUT,
  )

  it(
    'leaves a complete object when killed between the link and the temp unlink',
    async () => {
      const exit = await runChild({ scenario: 'killAfterLink', id: 0, rounds: 0 })
      expect(killed(exit), exit.stderr).toBe(true)
      const store = localStore()
      expect(await stored(store, 'transcripts/crash/linked')).toBe('complete bytes')
      const names = await namesIn(join(stateDir, 'transcripts/crash'))
      expect(names).toHaveLength(2)
      expect(names.filter((name) => /^\.tmp-[0-9a-f-]{36}$/.test(name))).toHaveLength(1)
      expect(await listKeys(store, blobKey('transcripts'))).toEqual(['transcripts/crash/linked'])
      // The crash cleanup (here with no age limit) removes the temp name and keeps the object.
      const cleanup = new LocalBlobStorage({ stateDir, tempMaxAgeMs: 0 })
      expect(await cleanup.removeLeftoverTempFiles()).toBe(1)
      expect(await namesIn(join(stateDir, 'transcripts/crash'))).toEqual(['linked'])
      expect(await stored(store, 'transcripts/crash/linked')).toBe('complete bytes')
    },
    TIMEOUT,
  )

  it(
    "keeps another process's put in progress when a process that started later cleans up",
    async () => {
      const writer = runChild({ scenario: 'pauseAfterTemp', id: 0, rounds: 0 })
      for (;;) {
        if (await readFile(join(sync, 'paused')).catch(() => undefined)) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      // This process "boots" now, after the writer's temp file was last written.
      const later = new LocalBlobStorage({ stateDir })
      expect(await later.removeLeftoverTempFiles()).toBe(0)
      await writeFile(join(sync, 'go'), '1')
      expect((await writer).code).toBe(0)
      expect(await results(0)).toEqual([['ok']])
      expect(await stored(localStore(), 'transcripts/slow/part')).toBe('slow bytes')
    },
    TIMEOUT,
  )

  it(
    'replaces an object another process holds open once the reader closes, or reports it busy',
    async () => {
      const store = localStore()
      await store.put(blobKey('transcripts/held/x'), bytes('old bytes'))
      const reader = await open(join(stateDir, 'transcripts/held/x'), 'r')
      const writer = runChild({ scenario: 'unconditional', id: 0, rounds: 0 })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const buffer = new Uint8Array(9)
      await reader.read(buffer, 0, 9, 0)
      await reader.close()
      expect((await writer).code).toBe(0)
      const [[outcome]] = (await results(0)) as [[Outcome]]
      // On NTFS a held target may refuse the rename (EPERM/EACCES/EBUSY): waited out, never lost.
      expect(['ok', 'busy']).toContain(outcome)
      expect(new TextDecoder().decode(buffer)).toBe('old bytes')
      expect(await stored(store, 'transcripts/held/x')).toBe(
        outcome === 'ok' ? 'new bytes' : 'old bytes',
      )
    },
    TIMEOUT,
  )
})
