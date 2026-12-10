/**
 * A SECOND WRITER ON ONE SQLITE FILE: A SECOND SERVER PROCESS (POD-7704).
 *
 * The server's store is this test's (it boots the file and serves its wake-up socket); the
 * second writer is a second PROCESS with its own connection (`test-support/second-writer`),
 * as the background worker will be on self-hosted. The cases:
 *
 *  1. both write at once, repeatedly: the workspace's feed stays gap-free, each commit's rows
 *     hold a contiguous run of sequence numbers in the writer's own order, every write is in
 *     the change log exactly once, and nothing is left captured and undrained;
 *  2. a commit of either wakes the other's subscribers by the local socket, within a stated
 *     latency; a dropped notice is healed by the poll; after the server restarts, the writer
 *     reconnects and its hub polls once; with a third process that only reads connected too,
 *     a commit by either writer wakes both others;
 *  4. while the writer writes 100,000 rows in batches, the server's writes wait for the lock
 *     no longer than a stated bound and its requests are answered within 100 ms;
 *  5. the writer killed inside an open transaction leaves the file consistent and the server
 *     writing;
 *  6. the caches that assumed one writer drop what the other writer changed (the session write
 *     hint, the repos registry, the settings snapshot).
 *
 * The numbers each case measures are printed (`[second-writer]` lines) for the report.
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asSessionId, type WorkspaceId } from '@podium/model'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { SessionStore, StoreDatabase } from '../store'
import { type SecondWriter, startSecondWriter } from '../test-support/second-writer/client'
import {
  ledgerOver,
  type SecondWriterWrite,
  secondWriterKeyPrefix,
  writeLayoutKeys,
} from '../test-support/second-writer/host'
import { seedSessionRow } from '../test-support/session-row-seed'
import { session } from '../test-support/workspace-seeds/sessions'
import type { SessionRow } from './types'

const WORKSPACE: WorkspaceId = SELF_HOSTED_WORKSPACE_ID
/** The server's poll: short, so the poll's healing fits a case. */
const POLL_MS = 250
/** A notice reaches the other writer's subscriber within this (criterion 2). */
const NOTICE_LATENCY_BOUND_MS = 250
/** A server write waits for the lock no longer than this while the writer writes (criterion 4). */
const SERVER_WRITE_WAIT_BOUND_MS = 150
/** A request is answered within this (criterion 4). */
const REQUEST_BOUND_MS = 100
/** The writer's transaction length in the bulk case, from its start to its end (criterion 4). */
const WRITER_BUDGET_MS = 25

/**
 * Layout keys per user in the bulk case: a layout row's sync record reads its user's whole
 * layout, so the 100,000 rows are spread over users the size of a real one's layout.
 */
const KEYS_PER_USER = 100
const root = mkdtempSync(join(tmpdir(), 'second-writer-'))
let databases = 0
const report = (line: string) => console.log(`[second-writer] ${line}`)

afterAll(() => rmSync(root, { recursive: true, force: true }))

interface Fixture {
  path: string
  vaultKeyFile: string
  server: SessionStore
  writer: SecondWriter
}

async function openServer(path: string, vaultKeyFile: string): Promise<SessionStore> {
  return await SessionStore.open(
    path,
    { id: asMachineId('second-writer-host') },
    {
      workspace: WORKSPACE,
      vaultKeyFile,
      wakeUp: { pollIntervalMs: POLL_MS },
    },
  )
}

/** The server and a second writer on a new file; `writerPollMs` is the writer's poll. */
async function fixture(writerPollMs = POLL_MS): Promise<Fixture> {
  const dir = join(root, `db-${++databases}`)
  const path = join(dir, 'podium.db')
  const vaultKeyFile = join(dir, 'vault.key')
  const server = await openServer(path, vaultKeyFile)
  const writer = await startSecondWriter({
    databasePath: path,
    workspaceId: WORKSPACE,
    vaultKeyFile,
    wakeUpPollMs: writerPollMs,
  })
  return { path, vaultKeyFile, server, writer }
}

/** A read-only look at the file, outside both writers. */
function inspect<T>(path: string, read: (db: SqlDatabase) => T): T {
  const db = openDatabase(path, { readOnly: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

/** The workspace's change log: its sequence numbers, the feed head, and what is captured. */
function logState(path: string) {
  return inspect(path, (db) => ({
    seqs: (
      db.prepare('SELECT seq FROM changes WHERE workspace_id = ? ORDER BY seq').all(WORKSPACE) as {
        seq: number
      }[]
    ).map((row) => row.seq),
    head: (
      db
        .prepare('SELECT head_seq AS head FROM sync_feed WHERE workspace_id = ?')
        .get(WORKSPACE) as {
        head: number
      }
    ).head,
    undrained: (db.prepare('SELECT count(*) AS n FROM sync_capture').get() as { n: number }).n,
    integrity: (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
      .integrity_check,
  }))
}

/** The change rows of the layout keys that start with `prefix`, by key, in sequence order. */
function changesOf(path: string, prefix: string): Map<string, number[]> {
  return inspect(path, (db) => {
    const rows = db
      .prepare(
        `SELECT seq, entity_id AS id FROM changes
         WHERE workspace_id = ? AND entity = 'userLayout' AND instr(entity_id, ?) > 0
         ORDER BY seq`,
      )
      .all(WORKSPACE, prefix) as { seq: number; id: string }[]
    const byKey = new Map<string, number[]>()
    for (const row of rows) {
      const at = row.id.indexOf(prefix)
      const key = row.id.slice(at).replace(/["\]]+$/, '')
      byKey.set(key, [...(byKey.get(key) ?? []), row.seq])
    }
    return byKey
  })
}

/**
 * Every key `prefix0 .. prefix(count-1)` has one change row, in the writer's order; with
 * `batch` (fixed batches), each batch's run is contiguous.
 */
function expectWrittenOnce(path: string, prefix: string, count: number, batch?: number): void {
  const byKey = changesOf(path, prefix)
  expect(byKey.size).toBe(count)
  const seqs: number[] = []
  for (let n = 0; n < count; n++) {
    const found = byKey.get(`${prefix}${n}`)
    expect(found?.length).toBe(1)
    seqs.push((found as number[])[0] as number)
  }
  for (let i = 1; i < seqs.length; i++) {
    if ((seqs[i] as number) <= (seqs[i - 1] as number)) {
      throw new Error(`${prefix}${i} was logged before ${prefix}${i - 1}`)
    }
  }
  for (let from = 0; batch !== undefined && from < count; from += batch) {
    const run = seqs.slice(from, Math.min(count, from + batch))
    // One commit: a contiguous run, in the writer's order.
    for (let i = 1; i < run.length; i++) expect(run[i]).toBe((run[i - 1] as number) + 1)
    // Commits in the writer's order.
    if (from > 0) expect(run[0]).toBeGreaterThan(seqs[from - 1] as number)
  }
  const values = inspect(
    path,
    (db) =>
      db
        .prepare(
          'SELECT count(*) AS n FROM user_layout WHERE workspace_id = ? AND instr(key, ?) = 1',
        )
        .get(WORKSPACE, prefix) as { n: number },
  )
  expect(values.n).toBe(count)
}

function expectGapFree(path: string): void {
  const state = logState(path)
  expect(state.integrity).toBe('ok')
  expect(state.undrained).toBe(0)
  expect(state.seqs.length).toBeGreaterThan(0)
  const first = state.seqs[0] as number
  state.seqs.forEach((seq, i) => {
    expect(seq).toBe(first + i)
  })
  expect(state.seqs.at(-1)).toBe(state.head)
}

/** A subscriber on the server's hub that records when it was woken. */
function serverWakeUps(server: SessionStore) {
  const times: number[] = []
  server.database.wakeUps.subscribe(WORKSPACE, () => times.push(performance.now()))
  return {
    count: () => times.length,
    last: () => times.at(-1) ?? 0,
    async reach(target: number, timeoutMs = 5_000) {
      const until = performance.now() + timeoutMs
      while (times.length < target) {
        if (performance.now() > until) throw new Error(`${times.length} of ${target} wake-ups`)
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
    },
  }
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0
}

describe('a second server process on the file', () => {
  let current: Fixture | undefined
  afterEach(async () => {
    const open = current
    current = undefined
    if (open === undefined) return
    await open.writer.close().catch(() => open.writer.kill())
    await open.server.close().catch(() => undefined)
  })

  test('1: both write at once; the feed is gap-free and every write is logged once', async () => {
    current = await fixture()
    const { server, writer, path } = current
    const { ledger, scope } = ledgerOver(server, 'second-writer.server')
    const rounds = 3
    for (let round = 0; round < rounds; round++) {
      const writerPrefix = secondWriterKeyPrefix(`w${round}`)
      const serverPrefix = secondWriterKeyPrefix(`s${round}`)
      const [fromWriter, fromServer] = await Promise.all([
        writer.request<SecondWriterWrite>({
          type: 'write',
          userId: 'second-writer-user',
          prefix: writerPrefix,
          count: 3_000,
          batch: 50,
        }),
        writeLayoutKeys(server, ledger, scope, {
          userId: 'second-writer-user',
          prefix: serverPrefix,
          count: 1_000,
          batch: 5,
        }),
      ])
      expectWrittenOnce(path, writerPrefix, 3_000, 50)
      expectWrittenOnce(path, serverPrefix, 1_000, 5)
      expectGapFree(path)
      report(
        `round ${round}: writer ${fromWriter.commits} commits in ${fromWriter.totalMs.toFixed(0)} ms, ` +
          `server ${fromServer.commits} commits, longest server commit ${fromServer.longestCommitMs.toFixed(1)} ms`,
      )
    }
  }, 180_000)

  test('2: a commit of either wakes the other; the poll heals a dropped notice; a restart reconnects', async () => {
    // The writer polls only on (re)connecting, so after the restart only that poll can tell
    // its subscriber of the commit it made while the server was down.
    current = await fixture(0)
    const { server, writer, path, vaultKeyFile } = current
    const { ledger, scope } = ledgerOver(server, 'second-writer.server')
    const watched = await writer.watchWakeUps()
    await watched.reach(1)
    const woken = serverWakeUps(server)
    await woken.reach(1)

    // Server → writer, 20 times.
    const toWriter: number[] = []
    for (let n = 0; n < 20; n++) {
      const before = watched.count()
      await writeLayoutKeys(server, ledger, scope, {
        userId: 'u',
        prefix: secondWriterKeyPrefix('to-writer'),
        from: n,
        count: 1,
        batch: 1,
      })
      const committed = performance.now()
      await watched.reach(before + 1, 2_000)
      toWriter.push(performance.now() - committed)
    }
    // Writer → server, 20 times: from the writer's answer (its commit done) to the wake-up.
    const toServer: number[] = []
    for (let n = 0; n < 20; n++) {
      const before = woken.count()
      await writer.request({
        type: 'write',
        userId: 'u',
        prefix: secondWriterKeyPrefix(`to-server-${n}-`),
        count: 1,
        batch: 1,
      })
      const answered = performance.now()
      await woken.reach(before + 1, 2_000)
      toServer.push(Math.max(0, woken.last() - answered))
    }
    report(
      `notice latency server→writer p50 ${percentile(toWriter, 50).toFixed(1)} ms max ${Math.max(...toWriter).toFixed(1)} ms; ` +
        `writer→server (after the IPC answer) p50 ${percentile(toServer, 50).toFixed(1)} ms max ${Math.max(...toServer).toFixed(1)} ms`,
    )
    expect(Math.max(...toWriter)).toBeLessThan(NOTICE_LATENCY_BOUND_MS)

    // Notices dropped on the server: the poll heals the writer's commit within its interval.
    const hub = server.database.wakeUps
    const receive = hub.receive.bind(hub)
    let dropped = 0
    hub.receive = () => {
      dropped++
    }
    const before = woken.count()
    await writer.request({
      type: 'write',
      userId: 'u',
      prefix: secondWriterKeyPrefix('dropped'),
      count: 1,
      batch: 1,
    })
    const written = performance.now()
    await woken.reach(before + 1, POLL_MS * 4)
    report(
      `dropped notice healed by the poll in ${(woken.last() - written).toFixed(0)} ms (poll ${POLL_MS} ms)`,
    )
    expect(woken.last() - written).toBeLessThan(POLL_MS * 2 + 100)
    hub.receive = receive
    expect(dropped).toBeGreaterThan(0)

    // The server restarts. While it is down the writer commits: its own notice cannot go out,
    // so its subscriber hears of that commit only from the poll its hub runs on reconnecting.
    await server.close()
    const watchedBefore = watched.count()
    await writer.request({
      type: 'write',
      userId: 'u',
      prefix: secondWriterKeyPrefix('while-down'),
      count: 1,
      batch: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(watched.count()).toBe(watchedBefore)
    const reopened = await openServer(path, vaultKeyFile)
    current.server = reopened
    const restarted = performance.now()
    await watched.reach(watchedBefore + 1, 10_000)
    report(
      `writer reconnected and polled ${(performance.now() - restarted).toFixed(0)} ms after the server restarted`,
    )
    // And notices flow again.
    const again = watched.count()
    const reopenedLedger = ledgerOver(reopened, 'second-writer.server')
    await writeLayoutKeys(reopened, reopenedLedger.ledger, reopenedLedger.scope, {
      userId: 'u',
      prefix: secondWriterKeyPrefix('after-restart'),
      count: 1,
      batch: 1,
    })
    await watched.reach(again + 1, 2_000)
    expectGapFree(path)
  }, 120_000)

  test('2: with three processes connected (two that write, one that only reads), a commit by one wakes both others', async () => {
    current = await fixture()
    const { server, writer, path, vaultKeyFile } = current
    // The third process only reads, as Sync will: it subscribes and never writes.
    const reader = await startSecondWriter({
      databasePath: path,
      workspaceId: WORKSPACE,
      vaultKeyFile,
      wakeUpPollMs: 0,
    })
    try {
      const { ledger, scope } = ledgerOver(server, 'second-writer.server')
      const atWriter = await writer.watchWakeUps()
      const atReader = await reader.watchWakeUps()
      await atWriter.reach(1)
      await atReader.reach(1)
      const atServer = serverWakeUps(server)
      await atServer.reach(1)
      // The server commits: the writer and the reader are woken.
      for (let n = 0; n < 5; n++) {
        const [w, r] = [atWriter.count(), atReader.count()]
        await writeLayoutKeys(server, ledger, scope, {
          userId: 'three',
          prefix: secondWriterKeyPrefix('three-server'),
          from: n,
          count: 1,
          batch: 1,
        })
        await Promise.all([atWriter.reach(w + 1, 2_000), atReader.reach(r + 1, 2_000)])
      }
      // The writer commits: the server and the reader are woken.
      for (let n = 0; n < 5; n++) {
        const [s, r] = [atServer.count(), atReader.count()]
        await writer.request({
          type: 'write',
          userId: 'three',
          prefix: secondWriterKeyPrefix(`three-writer-${n}-`),
          count: 1,
          batch: 1,
        })
        await Promise.all([atServer.reach(s + 1, 2_000), atReader.reach(r + 1, 2_000)])
      }
      report('three processes: every commit of the server and of the writer woke both others')
      expectGapFree(path)
    } finally {
      await reader.close().catch(() => reader.kill())
    }
  }, 120_000)

  test('4: 100,000 rows by the writer; the server writes and answers within bounds', async () => {
    current = await fixture()
    const { server, writer, path } = current
    const { ledger, scope } = ledgerOver(server, 'second-writer.server')
    // Batches of up to 200 rows, each sized to a WRITER_BUDGET_MS transaction from the last
    // one's time per row: the lock is held about that long, whatever a row costs.
    const batch = 200
    const rows = 100_000
    const writing = writer.request<SecondWriterWrite>(
      {
        type: 'write',
        userId: 'bulk',
        prefix: secondWriterKeyPrefix('bulk'),
        count: rows,
        batch,
        budgetMs: WRITER_BUDGET_MS,
        keysPerUser: KEYS_PER_USER,
      },
      1_500_000,
    )
    let done = false
    void writing.finally(() => {
      done = true
    })
    // Requests: one store read each, through a real HTTP listener, every 10 ms.
    const http = Bun.serve({
      port: 0,
      fetch: async () => Response.json(await server.sync.readFeedState()),
    })
    const requests: number[] = []
    const serverWrites: number[] = []
    // In WAL mode only a checkpoint writes the main file: a server write during which its
    // mtime moved overlapped a checkpoint (by either process).
    const slowWrites: Array<{ ms: number; checkpoint: boolean }> = []
    let checkpointed = 0
    const mainFileMtime = () => statSync(path).mtimeMs
    const asking = (async () => {
      while (!done) {
        const started = performance.now()
        const response = await fetch(`http://127.0.0.1:${http.port}/`)
        await response.json()
        requests.push(performance.now() - started)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    })()
    // Server writes: one single-row commit every 50 ms, twenty a second, a busy server's.
    const writingOnServer = (async () => {
      let n = 0
      while (!done) {
        const mtimeBefore = mainFileMtime()
        const result = await writeLayoutKeys(server, ledger, scope, {
          userId: 'bulk-server',
          prefix: secondWriterKeyPrefix('server-during-bulk'),
          from: n++,
          count: 1,
          batch: 1,
          keysPerUser: KEYS_PER_USER,
        })
        serverWrites.push(result.longestCommitMs)
        const checkpoint = mainFileMtime() !== mtimeBefore
        if (checkpoint) checkpointed++
        if (result.longestCommitMs > 100)
          slowWrites.push({ ms: result.longestCommitMs, checkpoint })
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    })()
    const bulk = await writing
    await Promise.all([asking, writingOnServer])
    http.stop(true)
    report(
      `bulk: ${rows} rows in ${bulk.commits} commits (at most ${batch} rows, ${WRITER_BUDGET_MS} ms transactions) in ${(bulk.totalMs / 1000).toFixed(1)} s, ` +
        `longest writer commit ${bulk.longestCommitMs.toFixed(1)} ms, ` +
        `lock held p50 ${bulk.holdP50Ms?.toFixed(1)} ms max ${bulk.holdMaxMs?.toFixed(1)} ms, ` +
        `${bulk.sizeP50} rows per commit p50`,
    )
    report(
      `during bulk: ${serverWrites.length} server commits p50 ${percentile(serverWrites, 50).toFixed(1)} ms ` +
        `p99 ${percentile(serverWrites, 99).toFixed(1)} ms max ${Math.max(...serverWrites).toFixed(1)} ms; ` +
        `${requests.length} requests p50 ${percentile(requests, 50).toFixed(1)} ms p99 ${percentile(requests, 99).toFixed(1)} ms max ${Math.max(...requests).toFixed(1)} ms`,
    )
    report(
      `during bulk: ${checkpointed} of ${serverWrites.length} server writes overlapped a checkpoint; ` +
        `writes over 100 ms: ${slowWrites.map((w) => `${w.ms.toFixed(0)} ms${w.checkpoint ? ' (checkpoint)' : ''}`).join(', ') || 'none'}`,
    )
    expect(serverWrites.length).toBeGreaterThan(10)
    expect(Math.max(...serverWrites)).toBeLessThan(SERVER_WRITE_WAIT_BOUND_MS)
    expect(Math.max(...requests)).toBeLessThan(REQUEST_BOUND_MS)
    expectWrittenOnce(path, secondWriterKeyPrefix('bulk'), rows)
    expectGapFree(path)
  }, 1_560_000)

  test('5: the writer killed inside an open transaction leaves the file consistent', async () => {
    current = await fixture()
    const { server, writer, path } = current
    const { ledger, scope } = ledgerOver(server, 'second-writer.server')
    await writer.request({
      type: 'write',
      userId: 'k',
      prefix: secondWriterKeyPrefix('before-kill'),
      count: 10,
      batch: 5,
    })
    const hung = `${secondWriterKeyPrefix('hung')}0`
    await writer.hang('k', hung)
    // The server's write now waits for the lock the hung transaction holds.
    const blocked = writeLayoutKeys(server, ledger, scope, {
      userId: 'k',
      prefix: secondWriterKeyPrefix('after-kill'),
      count: 1,
      batch: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const killed = performance.now()
    await writer.kill()
    await blocked
    report(`server write went through ${(performance.now() - killed).toFixed(0)} ms after the kill`)
    // The server keeps writing.
    await writeLayoutKeys(server, ledger, scope, {
      userId: 'k',
      prefix: secondWriterKeyPrefix('after-kill-more'),
      count: 20,
      batch: 5,
    })
    expect(changesOf(path, hung).size).toBe(0)
    expect(
      inspect(path, (db) =>
        db.prepare('SELECT count(*) AS n FROM user_layout WHERE key = ?').get(hung),
      ),
    ).toEqual({ n: 0 })
    expectWrittenOnce(path, secondWriterKeyPrefix('before-kill'), 10, 5)
    expectWrittenOnce(path, secondWriterKeyPrefix('after-kill-more'), 20, 5)
    expectGapFree(path)
  }, 60_000)
})

describe('6: caches that assumed one writer drop what the other writer changed', () => {
  let server: SessionStore | undefined
  let other: StoreDatabase | undefined
  afterEach(async () => {
    await other?.close().catch(() => undefined)
    await server?.close().catch(() => undefined)
    other = server = undefined
  })

  /** The server's store and, on the same file, a second writer's: opened in this process, as
   *  the cache rules read `data_version`, which is per connection. */
  async function pair(): Promise<{ server: SessionStore; writer: SessionStore }> {
    const dir = join(root, `db-${++databases}`)
    const path = join(dir, 'podium.db')
    const vaultKeyFile = join(dir, 'vault.key')
    server = await openServer(path, vaultKeyFile)
    other = await StoreDatabase.open(path, null, {
      bootWorkspace: WORKSPACE,
      secondWriter: true,
      vaultKeyFile,
      wakeUp: { pollIntervalMs: POLL_MS },
    })
    return { server, writer: await other.workspace(WORKSPACE) }
  }

  test('the session write hint: an upsert after the other writer changed the row writes it whole', async () => {
    const { server, writer } = await pair()
    const onServer = ledgerOver(server, 'second-writer.server')
    const onWriter = ledgerOver(writer, 'second-writer.writer')
    const row = (status: SessionRow['status']): SessionRow => ({
      ...session('a', 1),
      id: asSessionId('s-hint'),
      status,
    })
    // The server writes the row: its hint now holds status 'live'.
    await onServer.ledger.commit(onServer.scope, {
      write: async (scope) => await seedSessionRow(server, scope, row('live')),
    })
    // The other writer changes it.
    await onWriter.ledger.commit(onWriter.scope, {
      write: async (scope) => await seedSessionRow(writer, scope, row('exited')),
    })
    // The server writes 'live' again. A stale hint would leave the status column out.
    await onServer.ledger.commit(onServer.scope, {
      write: async (scope) => await seedSessionRow(server, scope, row('live')),
    })
    expect((await server.sessions.getSession(asSessionId('s-hint')))?.status).toBe('live')
  })

  test('the repos registry: a repo the other writer added is served at once', async () => {
    const { server, writer } = await pair()
    const machineId = asMachineId('m-repos')
    expect(await server.repos.listRepoPaths(machineId)).toEqual([])
    const onWriter = ledgerOver(writer, 'second-writer.writer')
    await onWriter.ledger.commit(onWriter.scope, {
      write: async () => await writer.repos.addRepo('/repo/one', machineId),
    })
    expect(await server.repos.listRepoPaths(machineId)).toEqual(['/repo/one'])
  })

  test('the settings snapshot: a value the other writer set is read again', async () => {
    const { server, writer } = await pair()
    expect(server.settings.layeredSettings().updateChannel).toBeUndefined()
    const onWriter = ledgerOver(writer, 'second-writer.writer')
    const before = await writer.settings.getSettings()
    await onWriter.ledger.commit(onWriter.scope, {
      write: async () =>
        await writer.settings.setSettings({
          ...before,
          deployment: { ...before.deployment, updateChannel: 'edge' },
        }),
    })
    // The server's next lease or the notice of that commit is where the server sees it; the
    // snapshot is read again right after, outside that lease. Here the lease is a WRITE
    // transaction, the case where a read joining the lease's scope would fail.
    const onServer = ledgerOver(server, 'second-writer.server')
    await writeLayoutKeys(server, onServer.ledger, onServer.scope, {
      userId: 'settings',
      prefix: secondWriterKeyPrefix('settings'),
      count: 1,
      batch: 1,
    })
    const until = performance.now() + 2_000
    while (server.settings.layeredSettings().updateChannel !== 'edge') {
      if (performance.now() > until) throw new Error('the server still serves the old settings')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  })
})

/**
 * 7: WHAT A SECOND PROCESS COSTS, on a database the size of a long-lived install's (measurement only:
 * `PODIUM_SECOND_WRITER_MEASURE=1`; `PODIUM_SECOND_WRITER_MEASURE_ROWS` sets the layout rows,
 * 500,000 by default, beside 5,000 sessions). The database is seeded here: an operator's own
 * database is never copied for it. Start-up is from the start call to ready (store open, socket
 * connected, ledger built); memory is the child's RSS.
 */
describe.skipIf(process.env.PODIUM_SECOND_WRITER_MEASURE !== '1')(
  '7: start-up and memory of a second process on a large database',
  () => {
    test('measure', async () => {
      const rows = Number(process.env.PODIUM_SECOND_WRITER_MEASURE_ROWS ?? 500_000)
      const dir = join(root, `db-${++databases}`)
      const path = join(dir, 'podium.db')
      const vaultKeyFile = join(dir, 'vault.key')
      const server = await openServer(path, vaultKeyFile)
      try {
        const { ledger, scope } = ledgerOver(server, 'second-writer.seed')
        const seeded = performance.now()
        for (let from = 0; from < 5_000; from += 500) {
          await ledger.commit(scope, {
            write: async (writeScope) => {
              for (let n = from; n < from + 500; n++) {
                await seedSessionRow(server, writeScope, {
                  ...session('a', 1),
                  id: asSessionId(`seed-${n}`),
                  durableLabel: `seed-${n}`,
                })
              }
            },
          })
        }
        await writeLayoutKeys(server, ledger, scope, {
          userId: 'seed',
          prefix: secondWriterKeyPrefix('seed'),
          count: rows,
          batch: 1_000,
          keysPerUser: KEYS_PER_USER,
        })
        const size = inspect(
          path,
          (db) =>
            db
              .prepare(
                'SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()',
              )
              .get() as { bytes: number },
        ).bytes
        report(
          `measure: seeded ${rows} layout rows and 5000 sessions in ${((performance.now() - seeded) / 1000).toFixed(0)} s; ` +
            `file ${(size / 2 ** 20).toFixed(0)} MiB; server RSS ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MiB`,
        )
        for (let run = 0; run < 3; run++) {
          const writer = await startSecondWriter({
            databasePath: path,
            workspaceId: WORKSPACE,
            vaultKeyFile,
            wakeUpPollMs: POLL_MS,
          })
          try {
            // One write, so the measured writer has used its write path once.
            await writer.request({
              type: 'write',
              userId: 'measure',
              prefix: secondWriterKeyPrefix(`measure-${run}`),
              count: 100,
              batch: 100,
            })
            const own = await writer.request<{ rss: number; heapUsed: number }>({
              type: 'memory',
            })
            report(
              `measure run ${run}: start-up ${writer.wallStartupMs.toFixed(0)} ms wall ` +
                `(${writer.ready.startupMs.toFixed(0)} ms inside), ` +
                `RSS ${(own.rss / 2 ** 20).toFixed(0)} MiB, ` +
                `heap ${(own.heapUsed / 2 ** 20).toFixed(0)} MiB`,
            )
          } finally {
            await writer.close().catch(() => writer.kill())
          }
        }
      } finally {
        await server.close()
      }
    }, 1_800_000)
  },
)
