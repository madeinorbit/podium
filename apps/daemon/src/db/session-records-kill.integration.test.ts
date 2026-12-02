/**
 * A session record under SIGKILL (POD-7709): a child rewrites one engine binding record through
 * `createEngineJournal` as fast as it can and is killed with SIGKILL at a random moment, again
 * and again. After every kill the database opens, passes `PRAGMA integrity_check`, and the record
 * reads back whole: the last one written or an earlier one, never a torn or unreadable one.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { afterAll, describe, expect, it } from 'vitest'
import { createEngineJournal } from '../session/journal'
import { checkDaemonDatabaseIntegrity, openDaemonDatabase, openSessionRecordStore } from '.'

const KILLS = 60
const WRITER = join(import.meta.dirname, 'fixtures', 'session-record-writer.ts')
const SESSION = 'kill-test-session' as SessionId

const root = mkdtempSync(join(tmpdir(), 'daemon-session-records-kill-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function startWriter(dir: string, stateDir: string, uuid: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['--conditions=@podium/source', WRITER, dir, stateDir, uuid],
    { stdio: ['ignore', 'pipe', 'pipe'] },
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

describe('a session record under SIGKILL', () => {
  it(
    `reads back whole after each of ${KILLS} kills in the middle of writes`,
    async () => {
      const dir = join(root, 'runtime')
      // The writer's guard lives in its own state root; the test holds a different one.
      const writerState = join(root, 'writer-state')
      const writerUuid = randomUUID()
      const testGuard = acquireStateRootLock({
        stateDir: mkdtempSync(join(root, 'test-state-')),
        instanceUuid: randomUUID(),
      })
      let last = 0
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
            const records = openSessionRecordStore(db)
            // The raw body parses: no torn JSON.
            const body = records.read('codex-app-servers', SESSION)
            expect(body, `after kill ${kill + 1}`).toBeDefined()
            const parsed = JSON.parse(body ?? '') as { sessionId: string; n: number; pad: string }
            expect(parsed.sessionId).toBe(SESSION)
            expect(parsed.pad).toBe('x'.repeat(parsed.n % 8192))
            // And the journal reads the same record.
            const entry = createEngineJournal<typeof parsed & { sessionId: SessionId }>({
              namespace: 'codex-app-servers',
              records,
            }).read(SESSION)
            expect(entry).toEqual(parsed)
            // A write that returned is never lost to a process kill.
            expect(parsed.n).toBeGreaterThanOrEqual(last)
            if (parsed.n > last) advanced += 1
            last = parsed.n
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
