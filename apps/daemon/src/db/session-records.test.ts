/**
 * THE SESSION RECORDS IN THE DAEMON DATABASE (POD-7709): the engine bindings, the credential
 * markers and the postures, one row each in `session_records`, written through
 * `createEngineJournal`.
 *
 * Every "restart" here closes the database and opens it again, so nothing is read from memory.
 * A full disk is simulated with SQLite's own page limit (`PRAGMA max_page_count`), which fails a
 * write with the same SQLITE_FULL a full disk gives.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, type LogRecord } from '@podium/logger'
import { asSessionId, type SessionId } from '@podium/model'
import type { AccessField } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type AccessMarker, SessionAccessStore } from '../control/access'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { createSessionEngineScope } from '../session/engines'
import { createEngineJournal } from '../session/journal'
import {
  importLegacySessionRecordFiles,
  LEGACY_RECORD_NAMESPACES,
} from '../session/legacy-record-files'
import { SessionRegistry } from '../session/registry'
import { checkDaemonDatabaseIntegrity, openSessionRecordStore, type ReportStore } from '.'
import { connectionOf } from './connection'

const SESSION = asSessionId('00000000-0000-4000-8000-000000007709')
/** Obviously fake. */
const PLANTED = 'sk-FAKE-planted-daemon-secret-7709'

let root: string
let dir: string
let open: ReportStore | undefined
const logs: LogRecord[] = []
let removeSink: (() => void) | undefined

/** Open the daemon database (again), as a daemon start does; the previous one is closed. */
function start() {
  if (open) closeTestReportStore(open)
  open = testReportStore(dir)
  return { store: open, records: openSessionRecordStore(open.db) }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'podium-session-records-'))
  dir = join(root, 'runtime')
  logs.length = 0
  removeSink = addSink({
    name: 'session-records-test',
    minLevel: 'info',
    write(record) {
      logs.push(record)
    },
  })
})
afterEach(() => {
  removeSink?.()
  open = undefined
  releaseTestReportStores()
  rmSync(root, { recursive: true, force: true })
})

describe('a session record', () => {
  it('is one row per namespace and session, kept across a restart and removed by clear', () => {
    const first = start()
    const a = createEngineJournal<{ sessionId: SessionId; n: number }>({
      namespace: 'codex-app-servers',
      records: first.records,
    })
    const b = createEngineJournal<{ sessionId: SessionId; n: number }>({
      namespace: 'claude-engines',
      records: first.records,
    })
    a.write({ sessionId: SESSION, n: 1 })
    a.write({ sessionId: SESSION, n: 2 })
    b.write({ sessionId: SESSION, n: 9 })

    const second = start()
    const again = (namespace: string) =>
      createEngineJournal<{ sessionId: SessionId; n: number }>({
        namespace,
        records: second.records,
      })
    expect(again('codex-app-servers').read(SESSION)).toEqual({ sessionId: SESSION, n: 2 })
    expect(again('claude-engines').read(SESSION)).toEqual({ sessionId: SESSION, n: 9 })
    again('codex-app-servers').clear(SESSION)
    again('codex-app-servers').clear(SESSION) // nothing there: no error

    const third = start()
    expect(
      createEngineJournal({ namespace: 'codex-app-servers', records: third.records }).read(SESSION),
    ).toBeUndefined()
    expect(
      createEngineJournal({ namespace: 'claude-engines', records: third.records }).read(SESSION),
    ).toEqual({ sessionId: SESSION, n: 9 })
  })

  it('a credential marker survives a restart, and the database never holds the secret', async () => {
    const access: AccessField = {
      credentialId: 'cred_00000000-0000-4000-8000-000000007709',
      delivery: { kind: 'env', variable: 'ANTHROPIC_API_KEY', secret: PLANTED },
    }
    const markers = (records: ReturnType<typeof start>['records']) =>
      createEngineJournal<AccessMarker>({ namespace: 'session-access', records })
    new SessionAccessStore({ markers: markers(start().records) }).remember(SESSION, access, 'codex')

    // A new daemon process: memory is empty, the database opened again.
    const { store, records } = start()
    const restarted = new SessionAccessStore({ markers: markers(records), waitMs: 5_000 })
    expect(restarted.current(SESSION)).toBeUndefined()
    expect(restarted.needsAccess(SESSION)).toBe(true)
    expect(restarted.agentKindOf(SESSION)).toBe('codex')

    // The stored body names the credential and nothing else of it.
    const body = records.read('session-access', SESSION)
    expect(JSON.parse(body ?? '{}')).toEqual({
      sessionId: SESSION,
      credentialId: access.credentialId,
      delivery: 'env',
      agentKind: 'codex',
    })
    // Not in any byte of the database's files either (the file, its log).
    closeTestReportStore(store)
    open = undefined
    for (const name of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, name)).toString('latin1')
      expect(bytes, name).not.toContain(PLANTED)
      expect(bytes, name).not.toContain(Buffer.from(PLANTED).toString('base64'))
    }

    // The refresh arrives: the turn that waited gets it.
    const again = start()
    const waiting = new SessionAccessStore({ markers: markers(again.records), waitMs: 5_000 })
    const pending = waiting.awaitAccess(SESSION)
    waiting.remember(SESSION, access)
    expect(await pending).toEqual(access)
  })
})

describe('a write that fails', () => {
  it('a database error is logged, never thrown into the session; the old record stays', () => {
    const { records } = start()
    const journal = createEngineJournal<{ sessionId: SessionId; n: number }>({
      namespace: 'opencode-servers',
      records: {
        ...records,
        write() {
          throw new Error('SQLITE_IOERR: injected')
        },
        clear() {
          throw new Error('SQLITE_IOERR: injected')
        },
      },
    })
    records.write('opencode-servers', SESSION, JSON.stringify({ sessionId: SESSION, n: 1 }))
    expect(() => journal.write({ sessionId: SESSION, n: 2 })).not.toThrow()
    expect(() => journal.clear(SESSION)).not.toThrow()
    expect(journal.read(SESSION)).toEqual({ sessionId: SESSION, n: 1 })
    const warned = logs.filter((r) => r.ns === 'daemon:engine-supervision' && r.level === 'warn')
    expect(warned.map((r) => r.msg)).toEqual([
      'could not persist the engine binding journal',
      'could not remove a session record',
    ])
    expect(warned[0]).toMatchObject({ namespace: 'opencode-servers', sessionId: SESSION })
  })

  it('a full disk is logged, never thrown; the session goes on and the store writes again', () => {
    const { store, records } = start()
    const journal = createEngineJournal<{ sessionId: SessionId; pad: string }>({
      namespace: 'claude-engines',
      records,
    })
    journal.write({ sessionId: SESSION, pad: 'before' })

    // The disk is full from here: no page may be added to the file.
    const { sql } = connectionOf(store.db)
    const { page_count } = sql.prepare('PRAGMA page_count').get() as { page_count: number }
    sql.exec(`PRAGMA max_page_count = ${page_count}`)
    const big = 'x'.repeat(64 * 1024)
    let wrote = 0
    for (let i = 0; i < 200; i += 1) {
      const other = asSessionId(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
      expect(() => journal.write({ sessionId: other, pad: big })).not.toThrow()
      if (journal.read(other) !== undefined) wrote += 1
    }
    expect(wrote).toBeLessThan(200)
    const failed = logs.filter(
      (r) => r.msg === 'could not persist the engine binding journal' && r.level === 'warn',
    )
    expect(failed.length).toBeGreaterThan(0)
    expect(JSON.stringify(failed[0])).toMatch(/full|SQLITE_FULL/i)
    // What was stored before is intact, and the file is sound.
    expect(journal.read(SESSION)).toEqual({ sessionId: SESSION, pad: 'before' })
    expect(checkDaemonDatabaseIntegrity(store.db)).toEqual([])

    // Room again: the next write is stored.
    sql.exec('PRAGMA max_page_count = 1073741823')
    journal.write({ sessionId: SESSION, pad: big })
    expect(journal.read(SESSION)?.pad).toBe(big)
  })
})

describe('the old record files (an install updated to POD-7709)', () => {
  const stateDir = () => join(root, 'state')
  const writeFile = (namespace: string, name: string, text: string) => {
    mkdirSync(join(stateDir(), namespace), { recursive: true })
    writeFileSync(join(stateDir(), namespace, name), text, { mode: 0o600 })
  }

  it('are taken in once, removed, a broken one skipped and counted; an engine is adopted after', () => {
    for (const namespace of LEGACY_RECORD_NAMESPACES) {
      writeFile(
        namespace,
        `${encodeURIComponent(SESSION)}.json`,
        JSON.stringify({ sessionId: SESSION, namespace }),
      )
    }
    // A session id that needed encoding in its file name.
    const odd = asSessionId('odd/id with space')
    writeFile(
      'session-posture',
      `${encodeURIComponent(odd)}.json`,
      '{"sessionId":"odd/id with space"}',
    )
    // A pre-POD-4611 engine record of a live engine: the address in the family's own field.
    const live = asSessionId('00000000-0000-4000-8000-00000000live')
    writeFile(
      'codex-app-servers',
      `${encodeURIComponent(live)}.json`,
      JSON.stringify({ sessionId: live, clientAddress: 'unix:///run/podium-test/live.sock' }),
    )
    // Broken: cut off mid-write, and not an object.
    writeFile('claude-engines', 'cut-off.json', '{"sessionId":"cut-off","pid":')
    writeFile('session-access', 'not-an-object.json', '[1,2]')
    // Not a record file: left alone.
    writeFile('session-posture', 'notes.txt', 'keep me')

    const { records } = start()
    expect(importLegacySessionRecordFiles(records, stateDir())).toEqual({
      imported: LEGACY_RECORD_NAMESPACES.length + 2,
      skipped: 2,
    })
    for (const namespace of LEGACY_RECORD_NAMESPACES) {
      expect(JSON.parse(records.read(namespace, SESSION) ?? 'null'), namespace).toEqual({
        sessionId: SESSION,
        namespace,
      })
      if (namespace !== 'session-posture') {
        expect(existsSync(join(stateDir(), namespace)), namespace).toBe(false)
      }
    }
    expect(records.read('session-posture', odd)).toBe('{"sessionId":"odd/id with space"}')
    expect(readdirSync(join(stateDir(), 'session-posture'))).toEqual(['notes.txt'])
    expect(logs.some((r) => r.ns === 'daemon:session-records' && r.skipped === 2)).toBe(true)

    // The second start takes in nothing.
    const second = start()
    expect(importLegacySessionRecordFiles(second.records, stateDir())).toEqual({
      imported: 0,
      skipped: 0,
    })

    // The session that ran across the update: the engine scope finds the address it adopts by.
    const scope = createSessionEngineScope(undefined, {
      sessions: new SessionRegistry(),
      records: second.records,
    })
    expect(scope.ownerFor<{ sessionId: SessionId }>('codex-app-servers').recorded(live)).toEqual({
      sessionId: live,
      clientAddress: 'unix:///run/podium-test/live.sock',
      address: 'unix:///run/podium-test/live.sock',
    })
  })

  it('a file an older daemon wrote after a downgrade replaces the stored record', () => {
    const { records } = start()
    records.write('session-posture', SESSION, '{"sessionId":"x","posture":{"mode":"supervised"}}')
    writeFile('session-posture', `${encodeURIComponent(SESSION)}.json`, '{"newer":true}')
    expect(importLegacySessionRecordFiles(records, stateDir()).imported).toBe(1)
    expect(records.read('session-posture', SESSION)).toBe('{"newer":true}')
  })

  it('a database that cannot take them in leaves every file for the next start', () => {
    writeFile('claude-engines', `${encodeURIComponent(SESSION)}.json`, '{"sessionId":"s"}')
    const { records } = start()
    const failing = {
      ...records,
      writeAll() {
        throw new Error('SQLITE_FULL: injected')
      },
    }
    expect(importLegacySessionRecordFiles(failing, stateDir())).toEqual({
      imported: 0,
      skipped: 0,
    })
    expect(readdirSync(join(stateDir(), 'claude-engines'))).toHaveLength(1)
    expect(importLegacySessionRecordFiles(records, stateDir()).imported).toBe(1)
  })
})
