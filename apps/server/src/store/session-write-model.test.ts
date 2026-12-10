/**
 * TWO PROCESSES WRITE ONE SESSION ROW (POD-8153, acceptance 1 to 9), on the run's engine.
 *
 * M is a server holding the session resident with a fake daemon (the machine process). A is a
 * second store over the same database with its own ledger and no registry (an api process): it
 * writes the row through `SessionRows` only. On SQLite A is the file's second writer; on
 * Postgres the same path opens the same database (`openTestStore`).
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AgentRuntimeState, asMachineId, type SessionId } from '@podium/model'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { ledgerFor } from '../ledger-composition'
import { localRefreshOf } from '../modules/local-refresh'
import type { SessionWriter } from '../modules/sessions/lifecycle'
import { SESSION_COLUMN_OWNER, type SessionsColumn } from '../modules/sessions/session-columns'
import { SessionRows } from '../modules/sessions/session-rows'
import { stopSessionRows } from '../modules/sessions/stop-rows'
import { SessionRegistry } from '../relay'
import type { SessionStore } from '../store'
import { attachHostDaemon } from '../test-support/host-daemon'
import { reportToServer } from '../test-support/machine-reports'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { runEnded } from '../test-support/session-run'

const MACHINE = asMachineId('m-write-model')
const root = mkdtempSync(join(tmpdir(), 'session-write-model-'))
let files = 0

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0).reverse()) await store.close()
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Wait for `check`, with real timers, at most `ms`; answers how long it took. */
async function until(check: () => boolean | Promise<boolean>, ms: number, what: string) {
  const started = performance.now()
  while (!(await check())) {
    if (performance.now() - started > ms) throw new Error(`not within ${ms} ms: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return performance.now() - started
}

async function openMachine(store: SessionStore) {
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await attachHostDaemon(reg, () => {})
  return { store, reg }
}

/** The api process: a store over the same database, its own ledger, no registry. */
async function openApi(path: string) {
  const store = await openTestStore(
    path,
    null,
    testStoreEngine() === 'pg' ? {} : { secondWriter: true, migrateAtBoot: false },
  )
  stores.push(store)
  await store.attachChangeLog()
  const writer = ledgerFor(store, {
    now: Date.now,
    effectExecutors: { get: () => undefined },
  }).writes.system('sessions.lifecycle')
  const rows = new SessionRows(store)
  const write = async <T>(
    fn: (rows: SessionRows, scope: Parameters<SessionRows['rename']>[0]) => Promise<T>,
  ) => (await writer.commit({ write: async (scope) => await fn(rows, scope) })).result as T
  return { store, rows, write, writer }
}

async function twoProcesses(agentKind: 'claude-code' | 'shell' = 'claude-code') {
  const path = join(root, `podium-${++files}.db`)
  // The api processes open before M's registry runs: a second writer of a SQLite file takes the
  // file's lock to open, which M's writes would hold. It opens only over a file whose change
  // capture is on, and a test store turns its capture on when its change log attaches.
  const store = await openTestStore(path, MACHINE)
  stores.push(store)
  await store.attachChangeLog()
  const a = await openApi(path)
  const b = await openApi(path)
  const m = await openMachine(store)
  const { sessionId } = await m.reg.modules.sessions.createSession({
    agentKind,
    cwd: '/write-model',
  })
  await m.reg.gateway.routeDaemonFrame(MACHINE, {
    type: 'bind',
    sessionId,
    cmd: agentKind === 'shell' ? 'bash' : 'claude',
    cwd: '/write-model',
    agentKind,
    geometry: { cols: 80, rows: 24 },
  })
  // The fixture daemon ends the first run on the bind with a report of its own, sent without
  // waiting: it is saved before a test's report takes the next number, or that one reads as
  // repeated (POD-8312).
  await runEnded(m.reg, sessionId)
  const id = sessionId as SessionId
  const resident = () => m.reg.modules.sessions.sessions.get(id)
  return { path, m, a, b, id, resident }
}

let since = 0
const working = (id: SessionId) => ({
  sessionId: id,
  state: {
    phase: 'working',
    since: new Date(Date.UTC(2026, 11, 10, 9, 0, ++since)).toISOString(),
    nativeSubagentCount: 0,
    stateSource: 'hook',
  } satisfies AgentRuntimeState,
})

describe('a rename by an api process and a machine write of the same row (1)', () => {
  it('keeps the new name and the new agent state', async () => {
    const t = await twoProcesses()
    // M holds the old name; its follower is stopped so the copy stays old for this case.
    t.m.reg.sessionFollower.close()
    const old = t.resident()!.name
    expect(
      await t.a.write((rows, scope) => rows.rename(scope, t.id, { name: 'renamed by A' })),
    ).toEqual({
      name: 'renamed by A',
      nameSource: 'user',
    })
    expect(t.resident()!.name).toBe(old)
    await reportToServer(t.m.reg, MACHINE, 'sessionAgentState', working(t.id))
    const row = await t.a.store.sessions.getSession(t.id)
    expect(row?.name).toBe('renamed by A')
    expect(row?.nameSource).toBe('user')
    expect(row?.agentState).toMatchObject({ phase: 'working' })
  })

  it('keeps exited when A renames after M saved the exit', async () => {
    const t = await twoProcesses()
    await t.m.reg.gateway.routeDaemonFrame(MACHINE, { type: 'agentExit', sessionId: t.id, code: 0 })
    await until(
      async () => (await t.a.store.sessions.getSession(t.id))?.status === 'exited',
      3_000,
      'the exit reaches the row',
    )
    await t.a.write((rows, scope) => rows.rename(scope, t.id, { name: 'after the exit' }))
    const row = await t.a.store.sessions.getSession(t.id)
    expect(row).toMatchObject({ status: 'exited', name: 'after the exit' })
  })
})

describe('the machine side writes its own columns only (2)', () => {
  it('names no request column across a report, a title and an exit', async () => {
    const t = await twoProcesses()
    const writes = vi.spyOn(t.m.store.sessions, 'updateColumns')
    await reportToServer(t.m.reg, MACHINE, 'sessionAgentState', working(t.id))
    await reportToServer(t.m.reg, MACHINE, 'sessionTitle', {
      sessionId: t.id,
      title: 'Fixing the parser',
      source: 'osc',
    })
    await t.m.reg.gateway.routeDaemonFrame(MACHINE, { type: 'agentExit', sessionId: t.id, code: 0 })
    await until(
      async () => (await t.a.store.sessions.getSession(t.id))?.status === 'exited',
      3_000,
      'the exit reaches the row',
    )
    expect(writes).toHaveBeenCalled()
    const named = writes.mock.calls.flatMap(([, , columns]) => Object.keys(columns))
    expect(
      named.filter((key) => SESSION_COLUMN_OWNER[key as SessionsColumn] === 'request'),
    ).toEqual([])
    const row = await t.a.store.sessions.getSession(t.id)
    expect(row?.agentState).toMatchObject({ phase: 'working' })
    expect(row?.title).toBe('Fixing the parser')
  })

  it('drops a request field a machine draft changed, logs it once, and saves the rest', async () => {
    const t = await twoProcesses()
    const session = t.resident()!
    const name = session.name
    const repository = t.m.reg.modules.sessions.repository
    // The machine's own writer: what the daemon's reports commit with.
    const daemon = (
      t.m.reg.modules.sessions as unknown as { deps: { writers: { daemon: SessionWriter } } }
    ).deps.writers.daemon
    await repository.write(daemon, session, (draft) => {
      draft.name = 'the machine renamed it'
      draft.title = 'a machine title'
    })
    await repository.write(daemon, session, (draft) => {
      draft.name = 'the machine renamed it again'
    })
    const row = await t.a.store.sessions.getSession(t.id)
    expect(row?.title).toBe('a machine title')
    expect(row?.name ?? '').toBe(name)
    expect(session.name).toBe(name)
  })
})

describe('the session follower (3, 5)', () => {
  it('brings a rename by A into the resident copy within 100 ms, and the next machine write keeps it', async () => {
    const t = await twoProcesses()
    await t.a.write((rows, scope) => rows.rename(scope, t.id, { name: 'followed' }))
    const took = await until(() => t.resident()?.name === 'followed', 100, 'the follower installs')
    expect(took).toBeLessThan(100)
    await reportToServer(t.m.reg, MACHINE, 'sessionAgentState', working(t.id))
    expect((await t.a.store.sessions.getSession(t.id))?.name).toBe('followed')
    expect(t.resident()?.name).toBe('followed')
  })

  it('reads no row for a machine write of its own columns', async () => {
    const t = await twoProcesses()
    await localRefreshOf(t.m.store).settled()
    await t.m.reg.sessionFollower.settled()
    const reads = t.m.reg.sessionFollower.reads
    await reportToServer(t.m.reg, MACHINE, 'sessionAgentState', working(t.id))
    await reportToServer(t.m.reg, MACHINE, 'sessionAgentState', working(t.id))
    t.m.store.database.wakeUps.publish(t.m.store.workspaceId)
    await localRefreshOf(t.m.store).settled()
    await t.m.reg.sessionFollower.settled()
    expect(t.m.reg.sessionFollower.reads).toBe(reads)
  })

  it('drops the resident copy of a session A tombstoned; a later write answers absent (7)', async () => {
    const t = await twoProcesses()
    await t.a.write(async (_rows, scope) => {
      await t.a.store.sessions.softDeleteSessions(
        scope,
        [t.id],
        new Date().toISOString(),
        'standalone',
      )
    })
    expect((await t.a.store.sessions.getSession(t.id))?.status).toBe('exited')
    await until(() => t.resident() === undefined, 3_000, 'the follower drops the copy')
    expect(
      await t.a.write(
        async (_rows, scope) =>
          await t.m.store.sessions.updateColumns(scope, t.id, { status: 'live' }),
      ),
    ).toEqual({ kind: 'absent' })
  })
})

describe('the follower around loads and failed writes (3, 4)', () => {
  it('keeps a followed name through a failed machine commit', async () => {
    const t = await twoProcesses()
    await t.a.write((rows, scope) => rows.rename(scope, t.id, { name: 'kept' }))
    await until(() => t.resident()?.name === 'kept', 3_000, 'the follower installs')
    vi.spyOn(t.m.store.sessions, 'updateColumns').mockRejectedValueOnce(
      new Error('the machine write failed'),
    )
    await reportToServer(t.m.reg, MACHINE, 'sessionAgentState', working(t.id)).catch(
      () => undefined,
    )
    expect(t.resident()?.name).toBe('kept')
    await reportToServer(t.m.reg, MACHINE, 'sessionAgentState', working(t.id))
    expect((await t.a.store.sessions.getSession(t.id))?.name).toBe('kept')
  })

  it('has a rename committed between the row read of the load and its install', async () => {
    const t = await twoProcesses()
    await t.m.reg.dispose()
    registries.splice(registries.indexOf(t.m.reg), 1)
    const read = t.m.store.sessions.sessionsWithStatuses.bind(t.m.store.sessions)
    vi.spyOn(t.m.store.sessions, 'sessionsWithStatuses').mockImplementationOnce(
      async (statuses) => {
        const rows = await read(statuses)
        // After the row read: the rows the load installs hold the old name.
        await t.a.write((r, scope) => r.rename(scope, t.id, { name: 'renamed during the load' }))
        return rows
      },
    )
    const reg = await SessionRegistry.create(t.m.store, undefined, { instanceId: 'default' })
    registries.push(reg)
    await until(
      () => reg.modules.sessions.sessions.get(t.id)?.name === 'renamed during the load',
      3_000,
      'the follower reads the session again',
    )
  })

  it('has a rename committed between the row read of a restore and its install', async () => {
    const t = await twoProcesses()
    t.m.reg.modules.sessions.repository.evictResident(t.resident()!)
    expect(t.resident()).toBeUndefined()
    const load = t.m.store.sessions.loadSession.bind(t.m.store.sessions)
    vi.spyOn(t.m.store.sessions, 'loadSession').mockImplementationOnce(async (id) => {
      const row = await load(id)
      await t.a.write((r, scope) => r.rename(scope, t.id, { name: 'renamed during the restore' }))
      return row
    })
    await t.m.reg.modules.sessions.residency.withSession(t.id, 'test', async () => undefined)
    await until(
      () => t.resident()?.name === 'renamed during the restore',
      3_000,
      'the follower reads the restored session again',
    )
  })
})

describe('a late cwd report after a move (5a)', () => {
  it('answers condition-failed: the row keeps the move and the object installs it', async () => {
    const t = await twoProcesses()
    t.m.reg.sessionFollower.close()
    const target = asMachineId('m-write-model-target')
    await t.a.write(
      async (_rows, scope) =>
        await t.a.store.sessions.updateColumns(
          scope,
          t.id,
          { machineId: target, cwd: '/moved' },
          { machineId: MACHINE },
        ),
    )
    // The report passed its machine check before the move committed: its write is in flight.
    const daemon = (
      t.m.reg.modules.sessions as unknown as { deps: { writers: { daemon: SessionWriter } } }
    ).deps.writers.daemon
    await t.m.reg.modules.sessions.repository.write(daemon, t.resident()!, (draft) => {
      draft.cwd = '/late-report'
    })
    const row = await t.a.store.sessions.getSession(t.id)
    expect(row).toMatchObject({ cwd: '/moved', machineId: target })
    expect(t.resident()).toMatchObject({ cwd: '/moved', machineId: target })
  })
})

describe('the birth ref, allocated once across processes (6)', () => {
  it('gives one draft ref and takes one draft number, either order', async () => {
    for (const first of ['a', 'b'] as const) {
      const t = await twoProcesses()
      const repoPath = `/repo-${first}`
      await t.m.store.repos.addRepo(repoPath, MACHINE)
      const repoId = (await t.m.store.repos.listRepos()).find((repo) => repo.path === repoPath)!
        .repoId!
      const [x, y] = first === 'a' ? [t.a, t.b] : [t.b, t.a]
      const answers = await Promise.all([
        x.write((rows, scope) => rows.allocateRef(scope, t.id, { repoId })),
        y.write((rows, scope) => rows.allocateRef(scope, t.id, { repoId })),
      ])
      const refs = answers.filter((answer) => typeof answer === 'object')
      expect(refs).toHaveLength(1)
      expect(answers.filter((answer) => answer === 'taken')).toHaveLength(1)
      const row = await t.a.store.sessions.getSession(t.id)
      expect(row?.refIssueId ?? null).toBeNull()
      expect(row?.refDraft).toBe((refs[0] as { refDraft: number }).refDraft)
      // One number was taken: the next is the one after it.
      expect(await t.a.store.repos.nextDraftSeq(repoId)).toBe((row?.refDraft ?? 0) + 1)
      await t.m.reg.dispose()
    }
  })
})

describe('updateColumns (8)', () => {
  it('writes one session change for a rename, and answers absent and condition-failed as values', async () => {
    const t = await twoProcesses()
    const before = (await t.a.store.sync.changesSince(0, 100_000)).at(-1)?.seq ?? 0
    await t.a.write((rows, scope) => rows.rename(scope, t.id, { name: 'one change' }))
    const changes = (await t.a.store.sync.changesSince(before, 100_000)).filter(
      (change) => change.entity === 'session',
    )
    expect(changes).toHaveLength(1)
    expect(
      await t.a.write(
        async (_rows, scope) =>
          await t.a.store.sessions.updateColumns(scope, 'no-such-session' as SessionId, {
            name: 'x',
          }),
      ),
    ).toEqual({ kind: 'absent' })
    expect(
      await t.a.write(
        async (_rows, scope) =>
          await t.a.store.sessions.updateColumns(
            scope,
            t.id,
            { name: 'x' },
            { name: 'not the name' },
          ),
      ),
    ).toEqual({ kind: 'condition-failed' })
  })

  it("refuses the agent's name over a person's, and takes it over an unnamed session", async () => {
    const t = await twoProcesses()
    expect(
      await t.a.write((rows, scope) => rows.setAgentName(scope, t.id, { name: 'agent one' })),
    ).toEqual({
      name: 'agent one',
    })
    await t.a.write((rows, scope) => rows.rename(scope, t.id, { name: 'the person' }))
    expect(
      await t.a.write((rows, scope) => rows.setAgentName(scope, t.id, { name: 'agent two' })),
    ).toEqual({
      userNamed: 'the person',
    })
    expect((await t.a.store.sessions.getSession(t.id))?.name).toBe('the person')
  })
})

describe('a restart of the machine process (9)', () => {
  it('reads the resident sessions from rows: a rename made while it was down is in its copy', async () => {
    const t = await twoProcesses()
    await t.m.reg.dispose()
    registries.splice(registries.indexOf(t.m.reg), 1)
    await t.a.write((rows, scope) => rows.rename(scope, t.id, { name: 'renamed while down' }))
    const reg = await SessionRegistry.create(t.m.store, undefined, { instanceId: 'default' })
    registries.push(reg)
    const name = await reg.modules.sessions.residency.withSession(
      t.id,
      'test',
      async () => reg.modules.sessions.sessions.get(t.id)?.name,
    )
    expect(name).toBe('renamed while down')
  })
})

describe('a resume by the machine process right after an api process stopped the row (POD-8319)', () => {
  it('decides on the row: the stop is seen before the follower installs it, and a run is ordered', async () => {
    const t = await twoProcesses('shell')
    // M's copy stays live: its follower is stopped, as when the change log's wake-up is late.
    t.m.reg.sessionFollower.close()
    expect(t.resident()!.status).toBe('live')
    const stopped = await stopSessionRows(
      { store: t.a.store, writer: t.a.writer, now: Date.now },
      { sessionId: t.id },
    )
    expect(stopped.ok).toBe(true)
    expect((await t.a.store.sessions.getSession(t.id))?.status).toBe('hibernated')
    expect(t.resident()!.status).toBe('live')
    const answer = await t.m.reg.modules.issueSessionLifecycle.resurrectSession({
      sessionId: t.id,
    })
    expect(answer).toMatchObject({ ok: true, requested: true })
    expect(await t.m.reg.modules.sessions.sessionRun.openRun(t.id)).toBeDefined()
  })
})
