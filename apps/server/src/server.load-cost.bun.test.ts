/**
 * WHAT A LOAD COSTS (POD-8102 acceptance 16), on Postgres: the statements and milliseconds of one
 * data load and one live load of an empty workspace and of one with 200 sessions, counted at the
 * driver seam (the statement probe) in a hosted process with every role and no workspace named.
 * It prints one `LOAD_COST` line per load for the report; it pins nothing but that a load runs.
 * No memory figure (operator).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId, asWorkspaceId } from '@podium/model'

const { startServer } = await import('./server')
const { DATABASE_URL_ENV, StoreDatabase, storeLocation } = await import('./store')
const { bunPgTestDatabase } = await import('./test-support/pg-test-host')
const { seedAgentSessions } = await import('./test-support/agent-session-rows')
const { probeStatements } = await import('./store/executor/statement-probe')

const EMPTY = asWorkspaceId('ws_load_empty')
const FULL = asWorkspaceId('ws_load_200')

describe('the cost of a load on Postgres', () => {
  const prior = {
    stateDir: process.env.PODIUM_STATE_DIR,
    databaseUrl: process.env[DATABASE_URL_ENV],
    mode: process.env.PODIUM_MODE,
    polling: process.env.PODIUM_UPDATE_FEED_POLLING,
  }
  let stateDir: string
  let database: Awaited<ReturnType<typeof bunPgTestDatabase>>
  let server: Awaited<ReturnType<typeof startServer>>

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-load-cost-'))
    process.env.PODIUM_STATE_DIR = stateDir
    process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
    process.env.PODIUM_MODE = 'server'
    database = await bunPgTestDatabase()
    process.env[DATABASE_URL_ENV] = database.url
    const provisioning = await StoreDatabase.open(storeLocation(), null, { bootWorkspace: EMPTY })
    await provisioning.provisionWorkspace(FULL)
    await provisioning.close()
    server = await startServer({ port: 0, mode: 'hosted', skipSyncWorkerForTests: true })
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
    const started = Date.now()
    while (server.hosts.data.loaded(FULL) !== undefined) {
      if (Date.now() - started > 30_000) throw new Error('the seeded workspace did not drop')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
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

  it('measures one data load and one live load of each workspace', async () => {
    const live = server.hosts.live
    if (!live) throw new Error('this process has no live host')
    for (const [label, id] of [
      ['empty', EMPTY],
      ['200 sessions', FULL],
    ] as const) {
      const dataHold = {
        current: undefined as { release(o?: { linger?: boolean }): void } | undefined,
      }
      const data = await measured(async () => {
        dataHold.current = await server.hosts.data.acquire(id, 'request')
      })
      const liveHold = {
        current: undefined as { release(o?: { linger?: boolean }): void } | undefined,
      }
      const liveLoad = await measured(async () => {
        liveHold.current = await live.acquire(id, 'client-socket')
      })
      console.log(`LOAD_COST ${JSON.stringify({ workspace: label, kind: 'data', ...data })}`)
      console.log(`LOAD_COST ${JSON.stringify({ workspace: label, kind: 'live', ...liveLoad })}`)
      expect(data.statements).toBeGreaterThan(0)
      expect(liveLoad.statements).toBeGreaterThan(0)
      liveHold.current?.release({ linger: false })
      dataHold.current?.release({ linger: false })
    }
  }, 120_000)
})
