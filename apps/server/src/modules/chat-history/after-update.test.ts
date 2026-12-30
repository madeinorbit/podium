/**
 * AN INSTALL WHOSE COPY OF OLDER ITEMS STOPPED, AFTER THE UPDATE THAT RESTARTS IT (POD-9189):
 * the parked `chat.copy-runtime-items` row kept every daemon waiting, so no older history was
 * sent and older chats stayed empty. The restart migration, the copy as the background worker
 * runs it, the daemon's own backfill and the upload route run here against one store with its
 * change log attached, and the chat then reads each conversation whole, each item once.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { ChatHistoryBackfill } from '../../../../daemon/src/chat-history/backfill'
import { sliceSource } from '../../../../daemon/src/chat-history/test-source'
import { ledgerFor } from '../../ledger-composition'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { PG_MIGRATIONS } from '../../migrations/pg/manifest.generated'
import { RUNTIME_EVENT_LOG_KIND } from '../../store/runtime-event-kind'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { bindFileJobStorage } from '../files/job-storage'
import { createJobKinds } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { CHAT_COPY_RUNTIME_ITEMS } from '../sessions/chat-copy'
import { defineChatCopyJob } from '../sessions/chat-copy-job'
import { CHAT_HISTORY_COPY_WAIT_MS, ChatHistoryService } from './service'
import { registerMachineUploadRoute } from './upload-route'

const MACHINE = asMachineId('after-update-machine')
const T0 = Date.UTC(2026, 11, 10)
const at = (n: number) => new Date(T0 + n * 1000).toISOString()

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Item `n` of the harness's own file. */
const item = (id: SessionId, n: number): TranscriptItem => ({
  id: `${id}-${n}`,
  cursor: `c:${n}`,
  role: n % 2 === 0 ? 'user' : 'assistant',
  text: `${id} message ${n}`,
  ts: at(n),
})

describe('older history after the update that restarts the copy', () => {
  it('copies what the event log holds, then takes the rest from the machine', async () => {
    const store = await openTestStore(':memory:')
    cleanups.push(async () => await store.close())
    await store.machines.upsertMachine({
      id: MACHINE,
      name: 'machine',
      hostname: 'machine',
      tokenHash: 'hash',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    const session = async (name: string, status: 'live' | 'hibernated') => {
      const id = asSessionId(name)
      await seedSessionRow(store, fixtureWriteScope(), {
        id,
        ownerUserId: asUserId('user-test-owner'),
        agentKind: 'claude-code',
        cwd: '/w',
        title: name,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: 'claude-session',
        resumeValue: `native-${name}`,
        status,
        exitCode: null,
        durableLabel: `podium-${name}`,
        createdAt: at(0),
        finalActivityAt: at(0),
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: MACHINE,
      })
      return id
    }
    // `recent`: its newest items are in the event log. `running`: also items the gate stored
    // after the update. `old`: older than the event log reaches, only the machine has it.
    const recent = await session('recent', 'hibernated')
    const running = await session('running', 'live')
    const old = await session('old', 'hibernated')
    const LAST = 11
    const logged = async (id: SessionId, n: number) =>
      await store.events.appendEvent({
        ts: at(n),
        kind: RUNTIME_EVENT_LOG_KIND,
        subject: id,
        payload: {
          seq: n,
          at: at(n),
          provenance: 'replay',
          t: 'item',
          item: { kind: 'complete', item: item(id, n) },
        },
      })
    for (const id of [recent, running]) for (let n = 6; n <= 9; n++) await logged(id, n)
    await store.transact(async () => {
      for (let n = 10; n <= LAST; n++) {
        await logged(running, n)
        await store.chatItems.append(running, [item(running, n)])
      }
    })
    const { jobs, queries } = store.database
    const { kind } = CHAT_COPY_RUNTIME_ITEMS
    await jobs.schedule({
      workspace: store.workspaceId,
      kind,
      key: '',
      lane: 'worker',
      dueAt: 0,
      payloadJson: null,
    })
    await queries.rootDb.run(
      sql`UPDATE jobs SET attempt = 8, parked_at = 1, due_at = NULL, last_error = 'refused' WHERE kind = ${kind}`,
    )

    // The server as it runs: the change log attached, the job stores composed.
    const options = { now: Date.now, effectExecutors: { get: () => undefined } }
    const jobStores = testRecordWritingStores(store.database, options)
    cleanups.push(async () => await jobStores.close())
    const { ledger, writes } = ledgerFor(await jobStores.store(store.workspaceId), options)
    const start = await ledger.cursor()
    const storage = new MemoryBlobStorage()
    bindFileJobStorage(store.database, storage, { runWriter: async (fn) => await fn() })
    const files = storage.forWorkspace(store.workspaceId as never)
    const service = new ChatHistoryService({
      store,
      files,
      writer: writes.system('sessions.daemon'),
    })
    const app = new Hono()
    registerMachineUploadRoute(app, {
      workspaceOf: () => ({ id: store.workspaceId, store, files }),
    })

    const copy = async () => {
      const kinds = createJobKinds()
      defineChatCopyJob(kinds, 4)
      const runner = new JobRunner({
        database: store.database,
        kinds,
        lane: 'worker',
        workspaceStore: jobStores.workspaceStore,
      })
      try {
        for (let run = 0; run < 10; run++) {
          const result = await runner.runNow(kind, store.workspaceId)
          if (result?.error !== undefined) throw new Error(result.error)
          if (result === undefined || result.outcome === 'done') return result?.outcome
        }
        throw new Error('the copy did not end')
      } finally {
        await runner.close(0)
      }
    }
    // Parked, it is never taken.
    expect(await jobs.due('worker', 10)).not.toContainEqual(expect.objectContaining({ kind }))

    const migration = (testStoreEngine() === 'pg' ? PG_MIGRATIONS : DRIZZLE_MIGRATIONS).find(
      (entry) => entry.name.endsWith('_chat-copy-restart'),
    )
    const sqlText = migration?.sql ?? ''
    await queries.rootDb.run(sql.raw(sqlText.slice(sqlText.indexOf('INSERT INTO jobs'))))

    // The daemon asks, is told to wait while the copy is owed, and asks again.
    const spoolRoot = await mkdtemp(join(tmpdir(), 'after-update-'))
    cleanups.push(async () => await rm(spoolRoot, { recursive: true, force: true }))
    const waits: number[] = []
    const requestId = 'request'
    const backfill = new ChatHistoryBackfill({
      calls: {
        uploadToken: async () =>
          await service.uploadToken(MACHINE, { type: 'machineUploadTokenRequest', requestId }),
        list: async (after) =>
          await service.list(MACHINE, {
            type: 'chatHistoryListRequest',
            requestId,
            ...(after === undefined ? {} : { after }),
          }),
        result: async (sessionId, state) =>
          await service.result(MACHINE, {
            type: 'chatHistoryResult',
            requestId,
            sessionId,
            state,
          }),
        problem: async (sessionId, state) => {
          throw new Error(`${sessionId}: ${state}`)
        },
      },
      readSource: async ({ sessionId }) => {
        const id = asSessionId(sessionId)
        return sliceSource(Array.from({ length: LAST + 1 }, (_, n) => item(id, n)))
      },
      outboxPending: () => 0,
      holdsRunning: (id) => id === running,
      uploadUrl: (path) => `http://server.test${path}`,
      spoolRoot,
      fetch: (async (url: string, init: RequestInit) =>
        await app.request(url, init)) as unknown as typeof fetch,
      sleep: async (ms) => {
        waits.push(ms)
        // The migration's 2 minutes pass, and the worker runs the copy.
        await queries.rootDb.run(sql`UPDATE jobs SET due_at = 0 WHERE kind = ${kind}`)
        expect(await copy()).toBe('done')
      },
    })
    await backfill.linkUp()

    expect(waits).toEqual([CHAT_HISTORY_COPY_WAIT_MS])
    expect(backfill.lastPass).toMatchObject({ done: 3, none: 0, left: 0 })
    for (const id of [recent, running, old]) {
      const { items } = await store.chatItems.newest(id, 100)
      const texts = items.map((entry) => entry.item.text)
      const whole = Array.from({ length: LAST + 1 }, (_, n) => item(id, n).text)
      // `recent` never reported its last two: history is only what lies before the stored items.
      expect(texts).toEqual(id === recent ? whole.slice(0, 10) : whole)
    }
    // Every device hears it: the state that takes the line at the start of the chat away (POD-9195).
    const { changes } = await ledger.authority.committedAfter(start, 200)
    for (const id of [recent, running, old]) {
      const last = changes.filter((c) => c.entity === 'session' && c.entityId === id).at(-1)
      expect((last?.value as { historyState?: string } | undefined)?.historyState).toBe('done')
    }
    // Nothing is left to do for the next link.
    expect(
      (await service.list(MACHINE, { type: 'chatHistoryListRequest', requestId })).sessions,
    ).toEqual([])
  })
})
