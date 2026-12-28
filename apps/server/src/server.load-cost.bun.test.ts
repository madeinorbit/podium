/**
 * WHAT A LOAD COSTS, AND WHAT A DROPPED WORKSPACE LEAVES (POD-8102 acceptance 16, POD-8103), on
 * both engines, in a hosted process with every role and no workspace named. Statements are counted
 * at the driver seam (the statement probe).
 *
 * - One data load and one live load of an empty workspace: statements pinned as upper bounds.
 *   The same for one with 200 sessions, printed only. Times go to the report, never to a bound.
 * - A load runs none of the old repair steps: the `data_migration:` receipt read and write, the
 *   birth-ref backfill and the membership repair are never called (spies on their methods), and
 *   the load's statements (the probe) hold no delete of `jobs`, the idle delivery-job drop. An
 *   issue-site stack cannot name them: the statement is issued after an await, where the stack
 *   no longer holds its caller.
 * - One live workspace with one idle daemon link and no client app: statements in one minute,
 *   pinned; its event-loop time printed.
 * - 300 different workspaces loaded and dropped: every per-workspace entry of
 *   `process-state.ts` has its start size after them (`ServerHandle.processStateSizes`). Prints
 *   the table.
 *
 * Each line it prints starts `LOAD_COST`. No memory figure (operator).
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { asMachineId, asUserId, asWorkspaceId, type WorkspaceId } from '@podium/model'

const { startServer } = await import('./server')
const { DATABASE_URL_ENV, StoreDatabase, storeLocation } = await import('./store')
const { bunPgTestDatabase } = await import('./test-support/pg-test-host')
const { seedAgentSessions } = await import('./test-support/agent-session-rows')
const { attachHostDaemon } = await import('./test-support/host-daemon')
const { probeStatements } = await import('./store/executor/statement-probe')
const { SettingsRepository } = await import('./store/settings')
const { SessionRepository } = await import('./modules/sessions/repository')
const { PROCESS_STATE, PROCESS_STATE_BY_HAND } = await import('./process-state')

const EMPTY = asWorkspaceId('ws_load_empty')
const FULL = asWorkspaceId('ws_load_200')
const REPAIR = asWorkspaceId('ws_load_repair')
const CYCLES = 300

/**
 * THE PINNED BOUNDS (POD-8103 acceptance 6), statements, a little above what the agent VM
 * measured (report.md): empty data load 16, empty live load 35. Design 3.4's budgets are a load
 * under 100 statements and an idle live workspace under 30 a minute. The idle minute measured 50
 * when the feed-head poll and the machine-nudge poll took 20 each; since POD-8303 one statement
 * every 5 s reads both (12 a minute), so its bound is the design budget. A rise fails here.
 */
const BOUNDS = { emptyData: 20, emptyLive: 42, idleMinute: 30 }

/** The statement of the idle delivery-job drop the migration replaced. */
const JOB_DELETE = /^\s*delete\s+from\s+"?jobs"?/i

type Hold = { release(o?: { linger?: boolean }): void }
type DataHold = Awaited<ReturnType<Awaited<ReturnType<typeof startServer>>['hosts']['data']['acquire']>>

describe.each(['sqlite', 'pg'] as const)('the cost of a load (%s)', (engine) => {
  const prior = {
    stateDir: process.env.PODIUM_STATE_DIR,
    databaseUrl: process.env[DATABASE_URL_ENV],
    mode: process.env.PODIUM_MODE,
    polling: process.env.PODIUM_UPDATE_FEED_POLLING,
  }
  let stateDir: string
  let database: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
  let server: Awaited<ReturnType<typeof startServer>>

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-load-cost-'))
    process.env.PODIUM_STATE_DIR = stateDir
    process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
    process.env.PODIUM_MODE = 'server'
    if (engine === 'pg') {
      database = await bunPgTestDatabase()
      process.env[DATABASE_URL_ENV] = database.url
    } else delete process.env[DATABASE_URL_ENV]
    const provisioning = await StoreDatabase.open(storeLocation(), null, { bootWorkspace: EMPTY })
    for (const id of [FULL, REPAIR]) await provisioning.provisionWorkspace(id)
    // A hosted start refuses an install secret in plain text; SQLite's migrations mint one so.
    await provisioning.sealInstallSecrets()
    await provisioning.close()
    // The start of an empty process: hosted, no workspace loaded. For the report only.
    const startedAt = performance.now()
    // A release drops at once: the 300 cycles and every measured load start cold.
    server = await startServer({
      port: 0,
      mode: 'hosted',
      // Keep the live composition in the probed process, as the original pin did.
      apiAndMachineInOneProcessForTests: true,
      identityWithoutSeamForTests: true,
      skipSyncWorkerForTests: true,
      idleDropMs: 0,
    })
    report({ kind: 'start', ms: Math.round(performance.now() - startedAt) })
    // Seeded through the server's own data composition (its store writes through the change
    // capture the process attached), then dropped, so the measured loads start cold.
    const seeding = await server.hosts.data.acquire(FULL, 'request')
    const full = seeding.workspace.store
    await seedAgentSessions(
      full,
      Array.from({ length: 200 }, (_, index) => `load-session-${index}`),
      // A provisioned workspace has no member yet: the rows name an owner the load never reads.
      asUserId((await full.users.earliestAdmin())?.id ?? 'u-load-cost-owner'),
      { machineId: asMachineId('m-load-cost') },
    )
    seeding.release({ linger: false })
    await dropped(FULL)
  }, 180_000)

  afterAll(async () => {
    await server?.close()
    await database?.drop()
    for (const [key, value] of [
      ['PODIUM_STATE_DIR', prior.stateDir],
      [DATABASE_URL_ENV, prior.databaseUrl],
      ['PODIUM_MODE', prior.mode],
      ['PODIUM_UPDATE_FEED_POLLING', prior.polling],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(stateDir, { recursive: true, force: true })
  }, 60_000)

  function report(line: Record<string, unknown>): void {
    console.log(`LOAD_COST ${JSON.stringify({ engine, ...line })}`)
  }

  /** Resolves once `id` has left the data host. */
  async function dropped(id: WorkspaceId): Promise<void> {
    const started = Date.now()
    while (server.hosts.data.loaded(id) !== undefined) {
      if (Date.now() - started > 30_000) throw new Error(`${id} did not drop`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  /** Statements and milliseconds of `load`, every statement of the process counted. */
  async function measured(
    load: () => Promise<unknown>,
  ): Promise<{ statements: number; ms: number }> {
    let statements = 0
    const detach = probeStatements(server.database, () => {
      statements += 1
    })
    const started = performance.now()
    try {
      await load()
    } finally {
      detach()
    }
    return { statements, ms: Math.round(performance.now() - started) }
  }

  function liveHost() {
    const live = server.hosts.live
    if (!live) throw new Error('this process has no live host')
    return live
  }

  it('measures one data load and one live load of each workspace, the empty one within its bounds', async () => {
    const live = liveHost()
    for (const [label, id] of [
      ['empty', EMPTY],
      ['200 sessions', FULL],
    ] as const) {
      const holds: { data?: Hold; live?: Hold } = {}
      const data = await measured(async () => {
        holds.data = await server.hosts.data.acquire(id, 'request')
      })
      const liveLoad = await measured(async () => {
        holds.live = await live.acquire(id, 'client-socket')
      })
      report({ workspace: label, kind: 'data', ...data })
      report({ workspace: label, kind: 'live', ...liveLoad })
      if (id === EMPTY) {
        expect(data.statements).toBeLessThanOrEqual(BOUNDS.emptyData)
        expect(liveLoad.statements).toBeLessThanOrEqual(BOUNDS.emptyLive)
      }
      expect(data.statements).toBeGreaterThan(0)
      expect(liveLoad.statements).toBeGreaterThan(0)
      holds.live?.release({ linger: false })
      holds.data?.release({ linger: false })
      await dropped(id)
    }
  }, 120_000)

  it('runs none of the old repair steps in a load', async () => {
    // The issue service's class is not exported: its prototype, from a loaded composition.
    const warmData = await server.hosts.data.acquire(EMPTY, 'request')
    const warmLive = await liveHost().acquire(EMPTY, 'client-socket')
    const issuesPrototype = Object.getPrototypeOf(warmLive.workspace.registry.services.issues) as {
      recoverLegacyMembership(): Promise<void>
    }
    warmLive.release({ linger: false })
    warmData.release({ linger: false })
    await dropped(EMPTY)
    const spies = [
      spyOn(SettingsRepository.prototype, 'dataMigrationComplete'),
      spyOn(SettingsRepository.prototype, 'completeDataMigration'),
      spyOn(SessionRepository.prototype, 'backfillBirthRefs'),
      spyOn(issuesPrototype, 'recoverLegacyMembership'),
    ]
    const keys: string[] = []
    const detach = probeStatements(server.database, (observation) => {
      keys.push(observation.key)
    })
    const holds: { data?: DataHold; live?: Hold } = {}
    try {
      holds.data = await server.hosts.data.acquire(REPAIR, 'request')
      holds.live = await liveHost().acquire(REPAIR, 'client-socket')
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
      expect(keys.length).toBeGreaterThan(0)
      expect(keys.filter((key) => JOB_DELETE.test(key))).toEqual([])
      // The spies see a call when one is made.
      await holds.data.workspace.store.settings.dataMigrationComplete('load-cost-canary')
      expect(spies[0]).toHaveBeenCalledTimes(1)
    } finally {
      detach()
      for (const spy of spies) spy.mockRestore()
      holds.live?.release({ linger: false })
      holds.data?.release({ linger: false })
    }
    await dropped(REPAIR)
  }, 120_000)

  it('counts the statements of one idle minute of a live workspace with one daemon link', async () => {
    const dataHold = await server.hosts.data.acquire(EMPTY, 'request')
    const liveHold = await liveHost().acquire(EMPTY, 'client-socket')
    try {
      await attachHostDaemon(liveHold.workspace.registry, () => {}, {
        machine: { id: asMachineId('m-load-cost-idle'), owner: asUserId('u-load-cost-owner') },
      })
      // Let the attach's own work settle before the minute starts.
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      const byQuery = new Map<string, number>()
      let statements = 0
      const detach = probeStatements(server.database, (observation) => {
        statements += 1
        byQuery.set(observation.key, (byQuery.get(observation.key) ?? 0) + 1)
      })
      // Bun reports no event-loop utilization: report the process's CPU time over the minute.
      const cpuBefore = process.cpuUsage()
      await new Promise((resolve) => setTimeout(resolve, 60_000))
      const cpu = process.cpuUsage(cpuBefore)
      detach()
      const top = [...byQuery]
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => ({ count, sql: key.slice(0, 240) }))
      report({
        kind: 'idle-minute',
        statements,
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
        top,
      })
      expect(statements).toBeLessThanOrEqual(BOUNDS.idleMinute)
    } finally {
      liveHold.release({ linger: false })
      dataHold.release({ linger: false })
    }
    await dropped(EMPTY)
  }, 120_000)

  it(`leaves every per-workspace entry at its start size after ${CYCLES} workspaces loaded and dropped`, async () => {
    const sizesOf = () => {
      const read = server.processStateSizes
      if (!read) throw new Error('the server reads no process state sizes')
      return read()
    }
    // Every entry the list marks as growing per workspace has a reader.
    const listed = [...PROCESS_STATE, ...PROCESS_STATE_BY_HAND]
      .filter((entry) => entry.perWorkspace)
      .map((entry) => `${entry.file} ${entry.symbol}`)
      .sort()
    expect(Object.keys(sizesOf()).sort()).toEqual(listed)

    const ids = Array.from({ length: CYCLES + 1 }, (_, index) =>
      asWorkspaceId(`ws_cycle_${String(index).padStart(3, '0')}`),
    )
    for (const id of ids) await server.database.provisionWorkspace(id)
    // The most each entry held while a workspace was loaded: an entry the loads never touch
    // would prove nothing by coming back to its start size.
    const peak: Record<string, number> = {}
    const cycle = async (id: WorkspaceId) => {
      const data = await server.hosts.data.acquire(id, 'request')
      const live = await liveHost().acquire(id, 'client-socket')
      for (const [entry, size] of Object.entries(sizesOf()))
        peak[entry] = Math.max(peak[entry] ?? 0, size)
      live.release({ linger: false })
      data.release({ linger: false })
      await dropped(id)
    }
    // One warm-up load and drop: what a first load starts once per process is not a leak.
    await cycle(ids[0]!)
    // The provisioning above signalled workspaces this process holds none of: the one receive
    // window they share closes a second after it opened, and is no start size.
    const windows = 'apps/server/src/store/workspace-wake-up.ts WakeUpHub.receiveWindows'
    const windowsClosedBy = Date.now() + 10_000
    while (sizesOf()[windows] !== 0) {
      if (Date.now() > windowsClosedBy) throw new Error('the receive window stayed open')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const start = sizesOf()
    const started = performance.now()
    for (const id of ids.slice(1)) await cycle(id)
    const cyclesMs = Math.round(performance.now() - started)
    // A drop's release ends just after the host forgets the workspace: give it its turn.
    const settledBy = Date.now() + 10_000
    let after = sizesOf()
    while (JSON.stringify(after) !== JSON.stringify(start) && Date.now() < settledBy) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      after = sizesOf()
    }
    const table = Object.keys(start)
      .sort()
      .map((entry) => ({ entry, start: start[entry], loaded: peak[entry], after: after[entry] }))
    console.log(
      `LOAD_COST cycles=${CYCLES} ms=${cyclesMs} (start, peak while loaded, after)\n${table
        .map(
          (row) =>
            `  ${String(row.start).padStart(4)} ${String(row.loaded).padStart(4)} ${String(row.after).padStart(4)}  ${row.entry}`,
        )
        .join('\n')}`,
    )
    expect(after).toEqual(start)
  }, 600_000)
})
