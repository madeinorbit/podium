/**
 * Crash safety of the daemon database (POD-7685): a child writes two `daemon_meta` keys that
 * must always change together, in one transaction per pair, and is killed with SIGKILL at a
 * random moment, again and again. After every kill the database opens, passes
 * `PRAGMA integrity_check`, and the two keys agree.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { afterAll, describe, expect, it } from 'vitest'
import { checkDaemonDatabaseIntegrity, openDaemonDatabase, readDaemonMeta } from '.'

const KILLS = 60
const WRITER = join(import.meta.dirname, 'fixtures', 'paired-meta-writer.ts')

const root = mkdtempSync(join(tmpdir(), 'daemon-db-kill-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function startWriter(dir: string, stateDir: string, uuid: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['--conditions=@podium/source', WRITER, dir, stateDir, uuid],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk
  })
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`the writer did not start writing: ${stderr}`))
    }, 20_000)
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.includes('writing')) {
        clearTimeout(timeout)
        resolve(child)
      }
    })
    child.once('exit', (code) => {
      if (!stdout.includes('writing')) {
        clearTimeout(timeout)
        reject(new Error(`the writer exited (${code}) before writing: ${stderr}`))
      }
    })
  })
}

function killed(child: ChildProcess): Promise<NodeJS.Signals | null> {
  return new Promise((resolve) => {
    child.once('exit', (_code, signal) => resolve(signal))
    child.kill('SIGKILL')
  })
}

describe('the daemon database under SIGKILL', () => {
  it(
    `stays sound and keeps paired keys together across ${KILLS} kills`,
    async () => {
      const dir = join(root, 'runtime')
      // The writer's guard lives in its own state root; the test holds a different one.
      const writerState = join(root, 'writer-state')
      const writerUuid = randomUUID()
      const testGuard = acquireStateRootLock({
        stateDir: mkdtempSync(join(root, 'test-state-')),
        instanceUuid: randomUUID(),
      })
      let lastPair = 0
      let advanced = 0
      try {
        for (let kill = 0; kill < KILLS; kill += 1) {
          const child = await startWriter(dir, writerState, writerUuid)
          // A random moment inside the write loop.
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 60))
          expect(await killed(child)).toBe('SIGKILL')

          const db = openDaemonDatabase({ dir, guard: testGuard })
          try {
            expect(checkDaemonDatabaseIntegrity(db), `after kill ${kill + 1}`).toEqual([])
            const a = readDaemonMeta(db, 'pair_a')
            const b = readDaemonMeta(db, 'pair_b')
            expect(a, `after kill ${kill + 1}`).toBeDefined()
            expect(b, `after kill ${kill + 1}`).toBe(a)
            const pair = Number(a?.split(':')[0])
            expect(pair).toBeGreaterThanOrEqual(lastPair)
            if (pair > lastPair) advanced += 1
            lastPair = pair
          } finally {
            db.close()
          }
        }
      } finally {
        testGuard.release()
      }
      // The writer made progress between kills, so the kills landed in a live write loop.
      expect(advanced).toBeGreaterThan(KILLS / 2)
    },
    10 * 60_000,
  )
})
