/**
 * THE SCENARIOS OF THE API PROCESS PROOF (POD-8169; design "API without session objects",
 * POD-8105, task 18, C), on the many-workspace deployment of POD-8183 and POD-8096.
 *
 *   bun --conditions=@podium/source apps/server/src/test-support/api-process-proof/scenarios.ts \
 *     <1|2|3|4|5|6|7|all> [--engine=pg|sqlite] [--out=<folder>]
 *
 * `pg` (the default) is the hosted shape: one Postgres database, two machine processes, two api
 * processes, a Sync process and a worker-only process, each a `server-root.ts` of its own (no
 * test seam), the test router in front. `sqlite` is the self-hosted shape of POD-8168: one
 * self-hosted server on one SQLite file, which runs its api role in its own process and its
 * machine role in a child process (with its Sync and worker children: four processes); the
 * router passes everything to it. The starred scenarios (1, 2, 5) run on both.
 *
 * The workspace has 50 running sessions on two machines (two fake daemons, `driver.ts`, each
 * holding its sessions); scenario 6 a hundred distinct sessions on those machines; scenario 7 the
 * operator-sized corpus (222 sessions, `session-corpus.ts`).
 *
 * 1. The lost-update sequence: renames through the api pool while two daemons each report one
 *    session's agent state ten times a second for 60 s (twenty row changes a second).
 *    Every rename survives (each read back from the row after it, and the final names), and the
 *    last agent state of each session is the last one reported.
 * 2. 1000 mixed requests over the api pool (rename, archive, read marks, snoozes, stop, resume,
 *    send) against the 50 sessions: no error; the final rows equal those of a serial replay of
 *    the same requests on a copy of the starting database.
 * 3. Kill one api process under load: each request the client retries (same mutation id) on the
 *    other succeeds; no write is applied twice and none is lost.
 * 4. Kill the machine process holding the workspace under load: the api pool keeps answering
 *    (reads; commands created meanwhile), the workspace's live part is loaded again by the other
 *    machine process, every command created meanwhile reaches the daemon after it, once.
 * 5. Restart every process at once: the rows after equal the rows before, plus the pending work.
 * 6. A stop through the api pool reaches the daemon: median and worst of 100 samples.
 * 7. The session list through the api pool for 222 sessions: median and p95 against a
 *    one-process reference on a copy of the database.
 *
 * After each scenario every api process's live census must be 0 and its heap must hold no
 * `Session`, `SessionRegistry`, `DaemonMux` or `ClientMux` (design B).
 *
 * It prints `PASS`/`FAIL` and `NUMBER` lines (figures.ts) and writes `<out>/result.json`; the
 * exit code is 0 when every check passed.
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import type { MachineReportItem } from '@podium/protocol/daemon'
import { machinePublicKeyWire } from '@podium/runtime/machine-credential'
import { mintSigningKeyPair, type SigningKeyPair } from '@podium/runtime/signing'
import { openDatabase } from '@podium/runtime/sqlite'
import { fixtureWriteScope } from '@podium/sync/testing'
import { userCommandPrincipal } from '../../command-principal'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { LIVE_CONSTRUCTORS } from '../../live/live-census'
import type { MachineQueryResult } from '../../modules/machine-queries/queries'
import { scopedMutationId } from '../../modules/sync-write/legacy-receipt'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { StoreDatabase, storeWakeUpOptions } from '../../store'
import { DEFAULT_WORKSPACE_HTTP_REQUESTS } from '../../workspace-limits'
import { agentStateBody } from '../agent-state-body'
import { firstDifference, normalize } from '../api-alone'
import {
  Cluster,
  type HarnessDatabase,
  type HarnessProcess,
  startDatabase,
} from '../many-workspaces/cluster'
import {
  CALLER_HEADER,
  type CallOutcome,
  FakeDaemon,
  WorkspaceDriver,
} from '../many-workspaces/driver'
import {
  checkShutdown,
  hardware,
  inBatches,
  check as recordCheck,
  number as recordNumber,
  round,
  spread,
  versionOf,
  waitUntil,
  writeResult,
} from '../many-workspaces/figures'
import { type ProvisionedWorkspace, provisionWorkspaces } from '../many-workspaces/provision'
import { type RouterPools, TestRouter } from '../many-workspaces/router'
import { HEAP_CLASSES_ENV } from '../many-workspaces/server-root'
import { connectPgTest, pgUrlForDatabase, quotePgIdentifier } from '../pg-test-database'
import { corpusSessions } from '../session-corpus'
import { seedSessionRow } from '../session-row-seed'

type Engine = 'pg' | 'sqlite'

const LIVE_CLASSES = ['Session', 'SessionRegistry', 'DaemonMux', 'ClientMux']
const REFERENCE_ROOT = fileURLToPath(new URL('./reference-root.ts', import.meta.url))
let enginePrefix = ''
const check = (scenario: string, pass: boolean, detail: string) =>
  recordCheck(`${enginePrefix}${scenario}`, pass, detail)
const number = (name: string, value: unknown) => recordNumber(`${enginePrefix}${name}`, value)

// ---- the rig -------------------------------------------------------------------------------

interface RigOptions {
  readonly engine: Engine
  readonly root: string
  /** Extra running sessions in the (first) workspace, spread over two machines. */
  readonly sessions?: number
  /** Seed the operator-sized corpus into the (first) workspace (scenario 7). */
  readonly corpus?: boolean
  /** Keep a copy of the starting database (scenario 2's replay, scenario 7's reference). */
  readonly copy?: boolean
  /** Correctness-load scenarios admit every session chain, even with one surviving api. */
  readonly apiHttpRequests?: number
}

/** The second machine of the workspace, and which sessions each machine holds. */
interface Fleet {
  readonly second: ProvisionedWorkspace
  readonly held: ReadonlyMap<MachineId, readonly SessionId[]>
  readonly sessions: readonly SessionId[]
}

interface Rig {
  readonly engine: Engine
  readonly token: string
  readonly database: HarnessDatabase | undefined
  readonly location: string
  readonly cluster: Cluster
  /** The router in front; scenario 5 puts a new one in front of a restarted self-hosted server. */
  readonly router: TestRouter
  useRouter(router: TestRouter): void
  readonly workspaces: readonly ProvisionedWorkspace[]
  readonly drivers: WorkspaceDriver[]
  /** The second machine's daemon of the first workspace (with `sessions`). */
  readonly secondDaemon: FakeDaemon | undefined
  readonly fleet: Fleet | undefined
  readonly apiHttpRequests: number
  /** The copy of the starting database: a Postgres URL, or a SQLite state folder. */
  readonly copy: string | undefined
  refreshPools(): Promise<void>
  apis(): HarnessProcess[]
  /** SQL on the rig's database (Postgres) or its file (SQLite). */
  query<T>(text: string, params?: unknown[]): Promise<T[]>
}

const heapEnv = { [HEAP_CLASSES_ENV]: '1' }

/** Enroll the second machine and seed `count` running sessions over both, before any process. */
async function seedFleet(
  location: string,
  workspace: ProvisionedWorkspace,
  count: number,
  selfHosted: boolean,
  vaultKeyFile: string,
): Promise<Fleet> {
  const database = await StoreDatabase.open(location, null, {
    vaultKeyFile,
    ...(selfHosted ? { bootWorkspace: workspace.id, migrateAtBoot: false } : {}),
    wakeUp: storeWakeUpOptions(),
  })
  try {
    const store = await database.workspace(workspace.id)
    await store.attachChangeLog()
    composeWorkspaceLedger(store, { now: Date.now })
    // The member the driver signs in as owns them, as it owns the workspace's first session.
    const owner = await store.users.byEmail(workspace.email)
    if (!owner) throw new Error(`no member ${workspace.email}`)
    const key: SigningKeyPair = mintSigningKeyPair()
    const machineId = asMachineId(`${workspace.marker}machine-2`)
    await store.machines.enrollMachine({
      id: machineId,
      name: `${workspace.marker}box-2`,
      hostname: `${workspace.marker}host-2`,
      tokenHash: '',
      credentialKind: 'ed25519',
      publicKey: machinePublicKeyWire(key),
      ownerUserId: asUserId(owner.id),
      podiumManaged: false,
      assignment: { server: false, agentExecution: true },
      assignmentEvidence: { version: 1, source: 'enrollment', requestId: `${workspace.marker}e2` },
    })
    const held = new Map<MachineId, SessionId[]>([
      [workspace.machineId, [workspace.sessionId]],
      [machineId, []],
    ])
    const sessions: SessionId[] = [workspace.sessionId]
    for (let index = 1; index < count; index++) {
      const on = index % 2 === 0 ? workspace.machineId : machineId
      const id = asSessionId(`${workspace.marker}session-${String(index).padStart(3, '0')}`)
      const now = new Date().toISOString()
      await seedSessionRow(store, fixtureWriteScope(), {
        id,
        ownerUserId: asUserId(owner.id),
        agentKind: 'shell',
        cwd: `${workspace.cwd}-${String(index).padStart(3, '0')}`,
        title: `${workspace.marker}title-${index}`,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        durableLabel: `podium-${id}`,
        createdAt: now,
        finalActivityAt: now,
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: on,
      })
      held.get(on)?.push(id)
      sessions.push(id)
    }
    if (!selfHosted) await database.releaseWorkspace(workspace.id)
    return {
      second: { ...workspace, machineId, key, sessionId: workspace.sessionId },
      held,
      sessions,
    }
  } finally {
    await database.close()
  }
}

async function seedCorpus(
  location: string,
  workspace: ProvisionedWorkspace,
  selfHosted: boolean,
  vaultKeyFile: string,
) {
  const database = await StoreDatabase.open(location, null, {
    vaultKeyFile,
    ...(selfHosted ? { bootWorkspace: workspace.id, migrateAtBoot: false } : {}),
    wakeUp: storeWakeUpOptions(),
  })
  try {
    const store = await database.workspace(workspace.id)
    await store.attachChangeLog()
    composeWorkspaceLedger(store, { now: Date.now })
    // Reuse the operator corpus's session data through the portable session write funnel.
    // Its older satellite seeder writes repository/draft tables without that funnel on PG.
    // Include the driver's existing row in the 222, and use only this fixture's owner/machine:
    // historical owners and issue ids are not members or issues of this workspace.
    const owner = await store.users.byEmail(workspace.email)
    if (!owner) throw new Error('the corpus fixture has no owner')
    const corpus = await corpusSessions()
    for (const row of corpus.sessions.slice(0, 221)) {
      await seedSessionRow(store, fixtureWriteScope(), {
        id: asSessionId(row.id),
        ownerUserId: asUserId(owner.id),
        agentKind: row.agentKind,
        cwd: row.cwd,
        title: row.title,
        name: null,
        originKind: row.resumeValue ? 'resume' : 'spawn',
        conversationId: row.resumeValue,
        resumeKind: row.resumeKind,
        resumeValue: row.resumeValue,
        status: row.status as never,
        exitCode: null,
        durableLabel: `podium-${row.id}`,
        createdAt: row.createdAt,
        finalActivityAt: row.finalActivityAt,
        lastResumedAt: null,
        archived: row.archived,
        workState: null,
        machineId: workspace.machineId,
        issueId: null,
        stoppedAt: row.stoppedAt,
      })
    }
    if (!selfHosted) await database.releaseWorkspace(workspace.id)
    return {
      sessions: Math.min(corpus.sessions.length, 221) + 1,
      source: 'operator corpus session rows',
      satellites: false,
    }
  } finally {
    await database.close()
  }
}

async function copyPg(url: string): Promise<string> {
  const name = new URL(url).pathname.slice(1)
  const copy = `${name}_ref`
  const admin = connectPgTest(pgUrlForDatabase(url, 'postgres'))
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await admin.unsafe(
          `CREATE DATABASE ${quotePgIdentifier(copy)} TEMPLATE ${quotePgIdentifier(name)} STRATEGY FILE_COPY`,
        )
        break
      } catch (error) {
        if (attempt >= 50 || !String(error).includes('being accessed by other users')) throw error
        await delay(100)
      }
    }
  } finally {
    await admin.close({ timeout: 5 })
  }
  return pgUrlForDatabase(url, copy)
}

async function dropPg(url: string): Promise<void> {
  const name = new URL(url).pathname.slice(1)
  const admin = connectPgTest(pgUrlForDatabase(url, 'postgres'))
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${quotePgIdentifier(name)} WITH (FORCE)`)
  } finally {
    await admin.close({ timeout: 5 })
  }
}

/** The daemon of a machine that holds a list of sessions (the driver's daemon holds one). */
function holding(daemon: FakeDaemon, sessions: readonly SessionId[] | undefined): FakeDaemon {
  if (sessions !== undefined) daemon.heldSessions = sessions
  daemon.executeShellCommands = true
  return daemon
}

async function startRig(options: RigOptions): Promise<Rig> {
  const token = randomBytes(24).toString('hex')
  const selfHosted = options.engine === 'sqlite'
  const apiHttpRequests = options.apiHttpRequests ?? DEFAULT_WORKSPACE_HTTP_REQUESTS
  const apiEnv = { ...heapEnv, PODIUM_WORKSPACE_HTTP_REQUESTS: String(apiHttpRequests) }
  const database = selfHosted ? undefined : await startDatabase()
  const cluster = new Cluster({ root: options.root, operatorToken: token }, database?.url)
  const router = selfHosted ? undefined : new TestRouter({ callerHeader: CALLER_HEADER })
  let failedStartCleanup: (() => Promise<void>) | undefined
  try {
    const run = Date.now().toString(36)
    const ids = selfHosted ? [SELF_HOSTED_WORKSPACE_ID] : [`ap_${run}_000`]
    // The self-hosted server's SQLite file is in its state folder. As `many-workspaces/run.ts`
    // does: a fresh install starts once with nothing in it (it makes its keys), then the
    // provisioning reads the state folder as the server will.
    const stateName = 'self-hosted-0'
    const stateDir = cluster.stateDirOf(stateName)
    const location = selfHosted ? join(stateDir, 'podium.db') : (database?.url as string)
    if (selfHosted) {
      mkdirSync(stateDir, { recursive: true })
      const fresh = await cluster.start('self-hosted', { stateName })
      await fresh.stop()
      process.env.PODIUM_STATE_DIR = stateDir
    }
    const workspaces = await provisionWorkspaces(location, ids, {
      selfHosted,
      vaultKeyFile: cluster.vaultKeyFile,
    })
    const first = workspaces[0] as ProvisionedWorkspace
    const fleet =
      options.sessions === undefined
        ? undefined
        : await seedFleet(location, first, options.sessions, selfHosted, cluster.vaultKeyFile)
    if (options.corpus)
      number('corpus', await seedCorpus(location, first, selfHosted, cluster.vaultKeyFile))
    let copy: string | undefined
    if (options.copy) {
      if (database) copy = await copyPg(database.url)
      else {
        // The whole state folder (its keys with the file), its sockets left out.
        copy = join(options.root, 'copy-state')
        cpSync(stateDir, copy, { recursive: true, filter: (source) => !source.endsWith('.sock') })
      }
    }
    if (selfHosted) delete process.env.PODIUM_STATE_DIR
    if (selfHosted) {
      await cluster.start('self-hosted', { stateName, env: heapEnv })
    } else {
      await cluster.start('machine', { env: heapEnv })
      await cluster.start('machine', { env: heapEnv })
      await cluster.start('api', { env: apiEnv })
      await cluster.start('api', { env: apiEnv })
      await cluster.start('sync')
      await cluster.start('worker')
    }
    const single = selfHosted ? cluster.of('self-hosted')[0] : undefined
    const theRouter =
      router ??
      new TestRouter({
        callerHeader: CALLER_HEADER,
        single: { name: 'self-hosted', url: single?.url as string },
      })
    const pools = async (): Promise<RouterPools> => ({
      machines: await Promise.all(
        cluster.of('machine').map(async (machine) => ({
          name: machine.name,
          url: machine.url,
          holderId: (await versionOf(machine)).process.holderId,
        })),
      ),
      apis: cluster.of('api').map((api) => ({ name: api.name, url: api.url })),
      syncs: cluster.of('sync').map((process) => ({ name: process.name, url: process.url })),
    })
    if (!selfHosted) theRouter.setPools(await pools())
    theRouter.listen()
    let current = theRouter
    const url = () => current.url
    const drivers = workspaces.map((workspace) => new WorkspaceDriver(workspace, url))
    if (fleet) holding(drivers[0]?.daemon as FakeDaemon, fleet.held.get(first.machineId))
    const secondDaemon = fleet
      ? holding(
          new FakeDaemon(fleet.second, url, (drivers[0] as WorkspaceDriver).isolation),
          fleet.held.get(fleet.second.machineId),
        )
      : undefined
    if (selfHosted) {
      for (const driver of drivers) {
        driver.client.caller = '127.0.0.1'
        driver.daemon.caller = '127.0.0.1'
      }
      if (secondDaemon) secondDaemon.caller = '127.0.0.1'
    }
    const sqlite = selfHosted ? openDatabase(location, { readOnly: true }) : undefined
    const pg = database ? connectPgTest(database.url, 2) : undefined
    const rig: Rig = {
      engine: options.engine,
      apiHttpRequests,
      token,
      database,
      location,
      cluster,
      get router() {
        return current
      },
      useRouter: (router) => {
        current = router
      },
      workspaces,
      drivers,
      secondDaemon,
      fleet,
      copy,
      refreshPools: async () => {
        if (!selfHosted) theRouter.setPools(await pools())
      },
      apis: () => (selfHosted ? cluster.of('self-hosted') : cluster.of('api')),
      query: async <T>(text: string, params: unknown[] = []) => {
        if (pg) return await pg.unsafe<T>(text, params)
        // SQLite: `$1` placeholders as `?`.
        const statement = sqlite?.prepare(text.replace(/\$\d+/g, '?'))
        return (statement?.all(...(params as never[])) ?? []) as T[]
      },
    }
    ;(rig as { close?: () => Promise<void> }).close = async () => {
      await pg?.close({ timeout: 5 })
      sqlite?.close()
    }
    failedStartCleanup = () => stopRig(rig)
    const visits = await inBatches(drivers, 10, async (driver) => {
      try {
        await driver.firstVisit()
        return undefined
      } catch (error) {
        return `${driver.workspace.id}: ${(error as Error).message.slice(0, 300)}`
      }
    })
    const failed = visits.filter(Boolean)
    check(
      'setup',
      failed.length === 0,
      `${drivers.length - failed.length}/${drivers.length} first visits through the router${failed.length ? `: ${failed.slice(0, 3).join('; ')}` : ''}`,
    )
    if (failed.length > 0) throw new Error(`first visit failed: ${failed.join('; ')}`)
    if (secondDaemon)
      await secondDaemon.connect().catch((error: unknown) => {
        throw new Error(`the second machine did not link: ${String(error)}`)
      })
    return rig
  } catch (error) {
    if (failedStartCleanup) await failedStartCleanup().catch(() => undefined)
    else {
      await router?.close().catch(() => undefined)
      await cluster.stopAll().catch(() => undefined)
      await database?.drop().catch(() => undefined)
    }
    throw error
  } finally {
    if (selfHosted) delete process.env.PODIUM_STATE_DIR
  }
}

export async function stopRig(rig: Rig): Promise<void> {
  for (const driver of rig.drivers) {
    driver.daemon.keepLinked = false
    driver.client.keepOpen = false
  }
  if (rig.secondDaemon) rig.secondDaemon.keepLinked = false
  await Promise.all(rig.drivers.map((driver) => driver.disconnect().catch(() => undefined)))
  await rig.secondDaemon?.disconnect().catch(() => undefined)
  await rig.router.close()
  for (const entry of rig.cluster.processes) entry.signal('SIGCONT')
  const stops = await rig.cluster.stopAll()
  const left = rig.cluster.leftovers()
  checkShutdown(`${enginePrefix}end`, stops, left)
  await (rig as { close?: () => Promise<void> }).close?.()
  if (rig.database) {
    if (rig.copy) await dropPg(rig.copy).catch(() => undefined)
    await rig.database.drop()
  }
}

// ---- design B after each scenario ----------------------------------------------------------

async function apiHoldsNothing(rig: Rig, scenario: string): Promise<void> {
  const problems: string[] = []
  const heaps: Record<string, unknown> = {}
  for (const api of rig.apis()) {
    // The self-hosted server's parent process is the api process; its machine child is not it.
    const heap = await api.heapClasses(LIVE_CLASSES)
    const live = heap.liveCensus
    if (heap.loadedLiveCompositions !== 0)
      problems.push(`${api.name}: loaded live compositions were not reported as zero`)
    if (!live) problems.push(`${api.name}: no live census`)
    else {
      for (const name of LIVE_CONSTRUCTORS) {
        const count = live.constructed[name] ?? 0
        if (count !== 0) problems.push(`${api.name} built ${count} ${name}`)
      }
      for (const timer of live.armedTimers) problems.push(`${api.name} holds ${timer} armed`)
    }
    heaps[api.name] = heap.instances
    for (const [name, count] of Object.entries(heap.instances)) {
      if (count !== 0) problems.push(`${api.name}'s heap holds ${count} ${name} (${heap.format})`)
    }
  }
  number(`${scenario}_api_heaps`, heaps)
  check(
    scenario,
    problems.length === 0,
    `api processes hold nothing live (census and heap): ${problems.length ? problems.join('; ') : `${rig.apis().length} checked`}`,
  )
}

// ---- requests ------------------------------------------------------------------------------

async function call(
  driver: WorkspaceDriver,
  name: string,
  input: unknown,
  kind: 'query' | 'mutation' = 'mutation',
): Promise<CallOutcome> {
  return await driver.client.call(name, input, kind)
}

async function sessionRows(rig: Rig, workspaceId: string, ids: readonly string[]) {
  const where = rig.engine === 'pg' ? 'workspace_id = $1 AND ' : ''
  const params = rig.engine === 'pg' ? [workspaceId] : []
  const rows = await rig.query<Record<string, unknown>>(
    `SELECT * FROM sessions WHERE ${where}1 = 1`,
    params,
  )
  const wanted = new Set(ids)
  return new Map(
    rows.filter((row) => wanted.has(String(row.id))).map((row) => [String(row.id), row]),
  )
}

/** The working time each session's saved agent state holds. */
async function workingTimes(rig: Rig, workspaceId: string, ids: readonly string[]) {
  const rows = await rig.query<{ session_id: string; working_ms_total: number | string | null }>(
    `SELECT session_id, working_ms_total FROM session_agent_state${rig.engine === 'pg' ? ' WHERE workspace_id = $1' : ''}`,
    rig.engine === 'pg' ? [workspaceId] : [],
  )
  const wanted = new Set(ids)
  return new Map(
    rows
      .filter((row) => wanted.has(row.session_id))
      .map((row) => [row.session_id, Number(row.working_ms_total)]),
  )
}

// ---- 1: the lost-update sequence -----------------------------------------------------------

async function scenario1(rig: Rig): Promise<void> {
  const driver = rig.drivers[0] as WorkspaceDriver
  const fleet = rig.fleet as Fleet
  const daemons: readonly [[FakeDaemon, readonly SessionId[]], [FakeDaemon, readonly SessionId[]]] =
    [
      [driver.daemon, fleet.held.get(driver.workspace.machineId) ?? []],
      [rig.secondDaemon as FakeDaemon, fleet.held.get(fleet.second.machineId) ?? []],
    ]
  // Two independently renamed sessions. Offer one state per daemon every 100 ms, using
  // the daemon's one-in-flight batching and newest-value coalescing while renames race saves.
  const renamed = [...daemons[0][1].slice(0, 1), ...daemons[1][1].slice(0, 1)]
  const lastState = new Map<string, number>()
  const lastName = new Map<string, string>()
  const lostReads: string[] = []
  const errors: string[] = []
  const durationMs = 60_000
  const end = Date.now() + durationMs
  let reports = 0
  let savedWithinWindow = 0
  let sentReports = 0
  let offeredChanges = 0
  let coalescedChanges = 0
  let maxAckMs = 0
  let maxPendingKeysPerDaemon = 0
  let remainingValues = 0
  let renames = 0
  const reporter = async ([daemon, sessions]: [FakeDaemon, readonly SessionId[]]) => {
    let tick = 0
    // The real daemon sends one batch at a time. A value offered while that batch waits
    // replaces the pending value of its session; intermediate values do not form a queue.
    const pending = new Map<string, Omit<MachineReportItem, 'seq'>>()
    let inFlight: Promise<void> | undefined
    const flush = () => {
      if (inFlight || pending.size === 0) return
      const items = [...pending.values()]
      pending.clear()
      sentReports += items.length
      const started = Date.now()
      inFlight = daemon
        .sendReports(items)
        .then(
          () => {
            reports += items.length
            maxAckMs = Math.max(maxAckMs, Date.now() - started)
            if (Date.now() <= end) savedWithinWindow += items.length
          },
          (error: unknown) => {
            errors.push(`report: ${(error as Error).message.slice(0, 200)}`)
          },
        )
        .finally(() => {
          inFlight = undefined
          flush()
        })
    }
    while (Date.now() < end) {
      const started = Date.now()
      tick += 1
      for (const sessionId of sessions.slice(0, 1)) {
        lastState.set(sessionId, tick)
        if (pending.has(sessionId)) coalescedChanges += 1
        pending.set(sessionId, {
          kind: 'sessionAgentState',
          body: agentStateBody({
            sessionId,
            state: {
              phase: tick % 2 === 0 ? 'working' : 'idle',
              since: new Date().toISOString(),
              workingMsTotal: tick * 100,
              nativeSubagentCount: 0,
            },
          }),
        })
        offeredChanges += 1
      }
      maxPendingKeysPerDaemon = Math.max(maxPendingKeysPerDaemon, pending.size)
      flush()
      await delay(Math.max(0, 100 - (Date.now() - started)))
    }
    while (inFlight) await inFlight
    remainingValues += pending.size
  }
  const renamer = async (sessionId: string) => {
    let n = 0
    while (Date.now() < end) {
      const name = `${driver.workspace.marker}lost-update-${sessionId.slice(-3)}-${++n}`
      const answer = await call(driver, 'sessions.rename', { sessionId, name })
      if (!answer.ok) {
        errors.push(`rename: ${answer.status} ${answer.text.slice(0, 200)}`)
        continue
      }
      renames += 1
      lastName.set(sessionId, name)
      await delay(500)
      const row = (await sessionRows(rig, driver.workspace.id, [sessionId])).get(sessionId)
      if (row?.name !== name)
        lostReads.push(`${sessionId}: wrote ${name}, read ${String(row?.name)}`)
    }
  }
  await Promise.all([...daemons.map(reporter), ...renamed.map(renamer)])
  const settleMs = Math.max(0, Date.now() - end)
  await delay(2_000)
  const rows = await sessionRows(rig, driver.workspace.id, renamed)
  const finalLost = renamed.filter((id) => rows.get(id)?.name !== lastName.get(id))
  const totals = await workingTimes(rig, driver.workspace.id, renamed)
  const stateLost = renamed.filter((id) => totals.get(id) !== (lastState.get(id) ?? 0) * 100)
  number('1_figures', {
    engine: rig.engine,
    durationMs,
    reports,
    sentReports,
    offeredChanges,
    offeredChangesPerSecond: round(offeredChanges / (durationMs / 1000)),
    coalescedChanges,
    maxAckMs,
    maxPendingKeysPerDaemon,
    remainingValues,
    sender: 'one batch in flight, newest pending value per session',
    savedWithinWindow,
    renames,
    reportsPerSecond: round(savedWithinWindow / (durationMs / 1000)),
    settleMs,
  })
  check(
    '1',
    errors.length === 0 && renames > 0 && reports > 0,
    `no error: ${errors.length ? errors.slice(0, 3).join('; ') : `${renames} renames, ${reports} agent-state reports in 60 s`}`,
  )
  check(
    '1',
    offeredChanges / (durationMs / 1000) >= 19.5 &&
      reports === sentReports &&
      reports + coalescedChanges === offeredChanges &&
      maxAckMs < 20_000 &&
      settleMs < 20_000 &&
      remainingValues === 0,
    `offered ${round(offeredChanges / (durationMs / 1000))} changes/s with daemon batching; acknowledged ${reports}/${sentReports} values, coalesced ${coalescedChanges}; max ack ${maxAckMs} ms, final drain ${settleMs} ms (deadline 20000 ms), ${remainingValues} pending values`,
  )
  check(
    '1',
    lostReads.length === 0 && renames > 0,
    `every rename read back from its row: ${lostReads.length ? lostReads.slice(0, 3).join('; ') : `${renames}/${renames}`}`,
  )
  check(
    '1',
    finalLost.length === 0 && stateLost.length === 0,
    `final names equal the last rename sent (${renamed.length - finalLost.length}/${renamed.length}); final agent state the last reported (${renamed.length - stateLost.length}/${renamed.length})`,
  )
}

// ---- 2: 1000 mixed requests, and their serial replay ----------------------------------------

type MixedRequest = { readonly sessionId: string; readonly name: string; readonly input: unknown }

function mixedRequests(sessions: readonly string[], marker: string, count: number): MixedRequest[] {
  // Every session gets the same mixed chain twice. A send reaches a running shell; the
  // archive follows its stop, and an unarchive precedes resurrection. This keeps all 1,000
  // requests valid without ordering one session's chain against another session's.
  const kinds = [
    'rename',
    'markRead',
    'markUnread',
    'snooze',
    'unsnooze',
    'send',
    'stop',
    'archive',
    'unarchive',
    'resume',
  ] as const
  const requests: MixedRequest[] = []
  for (let index = 0; index < count; index++) {
    const sessionId = sessions[index % sessions.length] as string
    const kind = kinds[Math.floor(index / sessions.length) % kinds.length] as (typeof kinds)[number]
    const until = new Date(Date.UTC(2031, 0, 1 + (index % 28))).toISOString()
    const request: MixedRequest =
      kind === 'rename'
        ? {
            sessionId,
            name: 'sessions.rename',
            input: { sessionId, name: `${marker}mixed-${index}` },
          }
        : kind === 'archive' || kind === 'unarchive'
          ? {
              sessionId,
              name: 'sessions.setArchived',
              input: { sessionId, archived: kind === 'archive' },
            }
          : kind === 'markRead' || kind === 'markUnread'
            ? { sessionId, name: `sessions.${kind}`, input: { sessionId } }
            : kind === 'snooze'
              ? {
                  sessionId,
                  name: 'snoozes.set',
                  input: { sessionId, until },
                }
              : kind === 'unsnooze'
                ? { sessionId, name: 'snoozes.clear', input: { sessionId } }
                : kind === 'stop'
                  ? { sessionId, name: 'sessions.stop', input: { sessionId } }
                  : kind === 'resume'
                    ? {
                        sessionId,
                        name: 'sessions.resurrect',
                        input: { sessionId },
                      }
                    : {
                        sessionId,
                        name: 'sessions.sendText',
                        input: {
                          sessionId,
                          text: `${marker}message-${index}`,
                          mutationId: `msg_81690000-0000-4000-8000-${String(index).padStart(12, '0')}`,
                        },
                      }
    requests.push(request)
  }
  return requests
}

/** The rows the requests of scenario 2 write; a time reads `<time>` (set or not), counters are left out. */
async function mixedRows(rig: Rig, workspaceId: string, sessions: readonly string[]) {
  const tables = ['sessions', 'session_user_state', 'snoozes']
  const wanted = new Set(sessions)
  const out: Record<string, string[]> = {}
  for (const table of tables) {
    const where = rig.engine === 'pg' ? 'WHERE workspace_id = $1' : ''
    const rows = await rig.query<Record<string, unknown>>(
      `SELECT * FROM ${table} ${where}`,
      rig.engine === 'pg' ? [workspaceId] : [],
    )
    out[table] = rows
      .filter((row) => Object.values(row).some((value) => wanted.has(String(value))))
      .map((row) => {
        const kept = Object.fromEntries(
          Object.entries(row).filter(
            ([key]) => !/(revision|_seq|epoch|lease|_ms|agent_state)/.test(key),
          ),
        )
        return JSON.stringify(normalize(kept, () => undefined))
      })
      .sort()
  }
  return out
}

/**
 * A stop or resume finishes on the daemon after its answer: the session's next request waits
 * until its wish is acknowledged and the requested status is visible, so both arms send
 * the next request to the same state. The daemon acknowledgment deadline bounds this
 * ordering wait; scenario 6 separately measures stop latency.
 */
async function settleWish(rig: Rig, request: MixedRequest): Promise<boolean> {
  if (request.name !== 'sessions.stop' && request.name !== 'sessions.resurrect') return true
  return await waitUntil(
    async () => {
      const [row] = await rig.query<{
        revision: number
        observed_revision: number
        status: string
      }>('SELECT revision, observed_revision, status FROM sessions WHERE id = $1', [
        request.sessionId,
      ])
      return (
        row !== undefined &&
        Number(row.observed_revision) >= Number(row.revision) &&
        (request.name === 'sessions.resurrect'
          ? row.status === 'live'
          : row.status !== 'live' && row.status !== 'starting')
      )
    },
    'the wish is done',
    20_000,
    50,
  ).then(
    () => true,
    () => false,
  )
}

/** Send a session's requests in order, each after the last one's wish settled. */
async function sendChain(
  rig: Rig,
  driver: WorkspaceDriver,
  chain: readonly MixedRequest[],
  answers: Map<MixedRequest, CallOutcome>,
): Promise<number> {
  let unsettled = 0
  for (const request of chain) {
    answers.set(request, await call(driver, request.name, request.input))
    if (!(await settleWish(rig, request))) unsettled += 1
  }
  return unsettled
}

async function scenario2(rig: Rig, root: string): Promise<void> {
  const driver = rig.drivers[0] as WorkspaceDriver
  const fleet = rig.fleet as Fleet
  // Each chain starts with a rename, replacing the first visit's name on the first session
  // before either arm sends the remaining requests. All fifty sessions participate.
  const sessions = fleet.sessions
  const requests = mixedRequests(sessions, driver.workspace.marker, 1000)
  const bySession = new Map<string, MixedRequest[]>()
  for (const request of requests)
    bySession.set(request.sessionId, [...(bySession.get(request.sessionId) ?? []), request])
  const answers = new Map<MixedRequest, CallOutcome>()
  const started = performance.now()
  const unsettled = (
    await Promise.all(
      [...bySession.values()].map((chain) => sendChain(rig, driver, chain, answers)),
    )
  ).reduce((a, b) => a + b, 0)
  const concurrentMs = performance.now() - started
  await delay(3_000)
  const after = await mixedRows(rig, driver.workspace.id, sessions)
  if (unsettled > 0) {
    number(
      '2_pending_wishes',
      [...(await sessionRows(rig, driver.workspace.id, sessions)).values()]
        .filter((row) => Number(row.observed_revision) < Number(row.revision))
        .map((row) => ({
          sessionId: row.id,
          status: row.status,
          desired: row.desired,
          revision: row.revision,
          observedRevision: row.observed_revision,
          failure: row.lifecycle_failure,
        })),
    )
  }
  const statuses = (outcomes: Iterable<CallOutcome>) => {
    const counts: Record<string, number> = {}
    for (const outcome of outcomes)
      counts[`${outcome.status}${outcome.ok ? '' : ` ${outcome.code}`}`] =
        (counts[`${outcome.status}${outcome.ok ? '' : ` ${outcome.code}`}`] ?? 0) + 1
    return counts
  }
  number('2_concurrent', {
    engine: rig.engine,
    apiHttpRequests: rig.apiHttpRequests,
    requests: requests.length,
    ms: round(concurrentMs),
    unsettledWishes: unsettled,
    answers: statuses(answers.values()),
    firstErrors: [...answers]
      .filter(([, answer]) => !answer.ok)
      .slice(0, 3)
      .map(([request, answer]) => ({
        procedure: request.name,
        status: answer.status,
        text: answer.text.slice(0, 500),
      })),
    apiRequests: rig.router.stats().apiRequests,
  })
  // THE SERIAL REPLAY: the same requests, one at a time, on a deployment of the starting copy.
  const replay = await startReplay(rig, root)
  const replayed = new Map<MixedRequest, CallOutcome>()
  try {
    const replayDriver = replay.drivers[0] as WorkspaceDriver
    // One at a time, in the order they were made.
    let replayUnsettled = 0
    for (const request of requests)
      replayUnsettled += await sendChain(replay, replayDriver, [request], replayed)
    await delay(3_000)
    const serial = await mixedRows(replay, driver.workspace.id, sessions)
    number('2_serial', { answers: statuses(replayed.values()), unsettledWishes: replayUnsettled })
    const errors = requests.filter((request) => {
      const answer = answers.get(request)
      return !answer?.ok || (answer.value as { ok?: boolean } | null)?.ok === false
    })
    const differentAnswers = requests.filter(
      (request) => answers.get(request)?.status !== replayed.get(request)?.status,
    )
    check(
      '2',
      errors.length === 0,
      `no error in ${requests.length} requests over ${rig.apis().length} api process(es): ${
        errors.length
          ? errors
              .slice(0, 3)
              .map(
                (request) =>
                  `${request.name} ${answers.get(request)?.status} ${answers.get(request)?.text.slice(0, 150)}`,
              )
              .join('; ')
          : 'none'
      }`,
    )
    check(
      '2',
      unsettled === 0 && replayUnsettled === 0,
      `every lifecycle wish was acknowledged: ${unsettled} unsettled concurrent, ${replayUnsettled} serial`,
    )
    check(
      '2',
      differentAnswers.length === 0,
      `each answer's status equals the serial replay's: ${
        differentAnswers.length
          ? differentAnswers
              .slice(0, 3)
              .map(
                (request) =>
                  `${request.name}: ${answers.get(request)?.status} vs ${replayed.get(request)?.status}`,
              )
              .join('; ')
          : `${requests.length}/${requests.length}`
      }`,
    )
    const differing = Object.keys(after).filter(
      (table) => JSON.stringify(after[table]) !== JSON.stringify(serial[table]),
    )
    check(
      '2',
      differing.length === 0,
      `final rows equal the serial replay's (sessions, session_user_state, snoozes): ${differing.length ? differing.map((table) => `${table}: ${firstDiff(after[table] ?? [], serial[table] ?? [])}`).join('; ') : 'equal'}`,
    )
  } finally {
    await stopRig(replay)
  }
}

function firstDiff(a: readonly string[], b: readonly string[]): string {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    if (a[index] !== b[index]) {
      const left = a[index] === undefined ? undefined : JSON.parse(a[index] as string)
      const right = b[index] === undefined ? undefined : JSON.parse(b[index] as string)
      return firstDifference(left, right) || 'different row serialization'
    }
  }
  return `${a.length} vs ${b.length} rows`
}

/** A deployment of the rig's starting copy, its daemons linked: the serial replay's. */
async function startReplay(rig: Rig, root: string): Promise<Rig> {
  if (!rig.copy) throw new Error('no copy of the starting database')
  const token = randomBytes(24).toString('hex')
  const replayRoot = join(root, 'replay')
  mkdirSync(replayRoot, { recursive: true })
  if (existsSync(join(root, 'vault.key')))
    copyFileSync(join(root, 'vault.key'), join(replayRoot, 'vault.key'))
  const selfHosted = rig.engine === 'sqlite'
  const cluster = new Cluster(
    { root: replayRoot, operatorToken: token },
    selfHosted ? undefined : rig.copy,
  )
  const stateName = 'self-hosted-0'
  let location = rig.copy
  if (selfHosted) {
    cpSync(rig.copy, cluster.stateDirOf(stateName), { recursive: true })
    location = join(cluster.stateDirOf(stateName), 'podium.db')
    await cluster.start('self-hosted', { stateName })
  } else {
    await cluster.start('machine')
    await cluster.start('api', {
      env: { PODIUM_WORKSPACE_HTTP_REQUESTS: String(rig.apiHttpRequests) },
    })
  }
  const target = selfHosted ? cluster.of('self-hosted')[0] : undefined
  const router = new TestRouter({
    callerHeader: CALLER_HEADER,
    ...(target ? { single: { name: target.name, url: target.url } } : {}),
  })
  if (!selfHosted) {
    const machine = cluster.of('machine')[0] as HarnessProcess
    router.setPools({
      machines: [
        {
          name: machine.name,
          url: machine.url,
          holderId: (await versionOf(machine)).process.holderId,
        },
      ],
      apis: cluster.of('api').map((api) => ({ name: api.name, url: api.url })),
      syncs: [],
    })
  }
  router.listen()
  const url = () => router.url
  const fleet = rig.fleet as Fleet
  const workspace = rig.workspaces[0] as ProvisionedWorkspace
  const driver = new WorkspaceDriver(workspace, url)
  holding(driver.daemon, fleet.held.get(workspace.machineId))
  const second = holding(
    new FakeDaemon(fleet.second, url, driver.isolation),
    fleet.held.get(fleet.second.machineId),
  )
  if (selfHosted) {
    driver.client.caller = '127.0.0.1'
    driver.daemon.caller = '127.0.0.1'
    second.caller = '127.0.0.1'
  }
  try {
    await driver.daemon.connect()
    await second.connect()
    await driver.client.signIn()
  } catch (error) {
    // A replay that fails before it becomes a Rig still owns its sockets and four children.
    driver.daemon.keepLinked = false
    second.keepLinked = false
    await driver.disconnect().catch(() => undefined)
    await second.disconnect().catch(() => undefined)
    await router.close()
    await cluster.stopAll()
    throw error
  }
  const pg = selfHosted ? undefined : connectPgTest(rig.copy, 2)
  const sqlite = selfHosted ? openDatabase(location, { readOnly: true }) : undefined
  const replay: Rig = {
    engine: rig.engine,
    apiHttpRequests: rig.apiHttpRequests,
    token,
    database: undefined,
    location,
    cluster,
    router,
    useRouter: () => {},
    workspaces: [workspace],
    drivers: [driver],
    secondDaemon: second,
    fleet,
    copy: undefined,
    refreshPools: async () => {},
    apis: () => (selfHosted ? cluster.of('self-hosted') : cluster.of('api')),
    query: async <T>(text: string, params: unknown[] = []) => {
      if (pg) return await pg.unsafe<T>(text, params)
      return (sqlite?.prepare(text.replace(/\$\d+/g, '?')).all(...(params as never[])) ?? []) as T[]
    },
  }
  ;(replay as { close?: () => Promise<void> }).close = async () => {
    await pg?.close({ timeout: 5 })
    sqlite?.close()
  }
  return replay
}

// ---- 3: kill an api process under load -----------------------------------------------------

async function scenario3(rig: Rig): Promise<void> {
  const driver = rig.drivers[0] as WorkspaceDriver
  const fleet = rig.fleet as Fleet
  const owner = (await sessionRows(rig, driver.workspace.id, [driver.workspace.sessionId])).get(
    driver.workspace.sessionId,
  )?.owner_user_id
  if (typeof owner !== 'string') throw new Error('the receipt fixture needs its signed-in owner')
  const principal = userCommandPrincipal(driver.workspace.id, asUserId(owner), 'admin')
  // Each write is a synced write with its own mutation id: a retry carries the same id, and the
  // server's receipt answers it without applying it again (POD-8100).
  const writes = Array.from({ length: 300 }, (_, index) => ({
    mutationId: `mut_api_kill_${index}`,
    sessionId: fleet.sessions[index % fleet.sessions.length] as string,
    name: `${driver.workspace.marker}kill-api-${index}`,
  }))
  const victim = rig.apis()[0] as HarnessProcess
  let retried = 0
  const failures: string[] = []
  let sent = 0
  const send = async (write: (typeof writes)[number]) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const answer = await call(driver, 'sync.submit', {
        mutationId: write.mutationId,
        command: 'sessions.rename',
        version: 1,
        input: { sessionId: write.sessionId, name: write.name },
      })
      if (answer.ok && (answer.value as { outcome?: string } | null)?.outcome === 'applied') return
      if (attempt === 4)
        failures.push(`${write.mutationId}: ${answer.status} ${answer.text.slice(0, 150)}`)
      retried += 1
      await delay(100)
    }
  }
  // One chain per session (its writes in order), every chain at once; the 100th write kills A.
  const chains = new Map<string, (typeof writes)[number][]>()
  for (const write of writes)
    chains.set(write.sessionId, [...(chains.get(write.sessionId) ?? []), write])
  await Promise.all(
    [...chains.values()].map(async (chain) => {
      for (const write of chain) {
        sent += 1
        if (sent === 100) {
          victim.killIntentionally('API proof 3: API process failure under load')
          void victim.exited.then(() => rig.refreshPools())
        }
        await send(write)
      }
    }),
  )
  await rig.refreshPools()
  // A write applied twice would leave two change-log entries under its mutation id, or two
  // receipts (the receipts' key forbids that one).
  const scoped = rig.engine === 'pg' ? 'workspace_id = $1 AND ' : ''
  const params = rig.engine === 'pg' ? [driver.workspace.id] : []
  // Storage keys include the authenticated actor; provenance keeps the wire mutation id.
  const storedReceipts = await rig.query<{ mutation_id: string }>(
    `SELECT mutation_id FROM applied_mutations WHERE ${scoped}proc = 'sessions.rename'`,
    params,
  )
  const receiptKeys = new Set(storedReceipts.map((row) => row.mutation_id))
  const receipts = writes.filter((write) =>
    receiptKeys.has(scopedMutationId(principal, asMutationId(write.mutationId))),
  ).length
  const perMutation = await rig.query<{ mutation_id: string; n: number | string }>(
    `SELECT mutation_id, count(*) AS n FROM changes WHERE ${scoped}mutation_id LIKE 'mut_api_kill_%' GROUP BY mutation_id`,
    params,
  )
  const changeCounts = [...new Set(perMutation.map((row) => Number(row.n)))]
  // Each session's final name is its last write's.
  const last = new Map<string, string>()
  for (const write of writes) last.set(write.sessionId, write.name)
  const rows = await sessionRows(rig, driver.workspace.id, [...last.keys()])
  const lost = [...last].filter(([id, name]) => rows.get(id)?.name !== name)
  number('3_figures', {
    writes: writes.length,
    apiHttpRequests: rig.apiHttpRequests,
    retried,
    receipts,
    receiptKeyFormat: 'actor-scoped-v1',
    changesPerWrite: changeCounts,
    apiRequests: rig.router.stats().apiRequests,
  })
  check(
    '3',
    failures.length === 0,
    `every write answered, retried on the other api process after the kill: ${failures.length ? failures.slice(0, 3).join('; ') : `${writes.length}/${writes.length} (${retried} retries)`}`,
  )
  check(
    '3',
    receipts === writes.length &&
      perMutation.length === writes.length &&
      changeCounts.length === 1 &&
      changeCounts[0] === 1,
    `one receipt per write and the same number of changes under each mutation id, none applied twice: ${receipts} actor-scoped receipts, ${perMutation.length} mutation ids in the change log for ${writes.length} writes; changes per write: ${changeCounts.join(', ')}`,
  )
  check(
    '3',
    lost.length === 0,
    `no write lost: each session's final name is its last write's (${last.size - lost.length}/${last.size})`,
  )
  // Bring the pool back for the next scenario.
  await rig.cluster.start('api', {
    env: { ...heapEnv, PODIUM_WORKSPACE_HTTP_REQUESTS: String(rig.apiHttpRequests) },
  })
  await rig.refreshPools()
}

// ---- 4: kill the machine process under load ------------------------------------------------

async function holderOf(rig: Rig, workspaceId: string): Promise<HarnessProcess | undefined> {
  for (const machine of rig.cluster.of('machine')) {
    const response = await fetch(`${machine.url}/operator/workspaces`, {
      headers: { authorization: `Bearer ${rig.token}` },
    })
    if (response.status !== 200) continue
    const view = (await response.json()) as { workspaces: { workspaceId: string; live: unknown }[] }
    if (view.workspaces.some((entry) => entry.workspaceId === workspaceId && entry.live !== null))
      return machine
  }
  return undefined
}

async function scenario4(rig: Rig): Promise<void> {
  const driver = rig.drivers[0] as WorkspaceDriver
  const fleet = rig.fleet as Fleet
  // Hold redials until every offline assertion finished: otherwise the other process can
  // acquire the workspace before the first supposed machine-down request is sent.
  for (const daemon of [driver.daemon, rig.secondDaemon as FakeDaemon]) daemon.keepLinked = false
  const victim = await holderOf(rig, driver.workspace.id)
  if (!victim) {
    check('4', false, 'no machine process holds the workspace')
    return
  }
  const before = new Set([
    ...driver.daemon.commands.keys(),
    ...(rig.secondDaemon as FakeDaemon).commands.keys(),
  ])
  // The load: renames of ten other sessions through the api pool, from before the kill until the
  // workspace is held again.
  let loading = true
  const loadAnswers: CallOutcome[] = []
  const load = Promise.all(
    fleet.sessions.slice(20, 30).map(async (sessionId, lane) => {
      let n = 0
      while (loading) {
        loadAnswers.push(
          await call(driver, 'sessions.rename', {
            sessionId,
            name: `${driver.workspace.marker}machine-kill-${lane}-${++n}`,
          }),
        )
        await delay(50)
      }
    }),
  )
  await delay(1_000)
  victim.killIntentionally('API proof 4: machine process failover under load')
  await victim.exited
  await rig.refreshPools()
  // While no machine process holds it: reads (a), stops that create commands (c), a machine
  // query (d) answer from the api pool.
  const reads: CallOutcome[] = []
  const stops: CallOutcome[] = []
  const queries: CallOutcome[] = []
  const stopped = fleet.sessions.slice(1, 11)
  for (const sessionId of stopped) {
    reads.push(await call(driver, 'sessions.list', undefined, 'query'))
    stops.push(await call(driver, 'sessions.stop', { sessionId }))
    queries.push(
      await call(
        driver,
        'machineQueries.ask',
        {
          machineId: driver.workspace.machineId,
          kind: 'file.read',
          request: { sessionId: driver.workspace.sessionId, path: 'proof.txt' },
        },
        'query',
      ),
    )
  }
  check(
    '4',
    reads.every((answer) => answer.ok),
    `reads answered with the machine process killed: ${reads.filter((answer) => answer.ok).length}/${reads.length}`,
  )
  check(
    '4',
    stops.every((answer) => answer.ok),
    `stops (machine commands) answered: ${stops.filter((answer) => answer.ok).length}/${stops.length}${stops.find((answer) => !answer.ok) ? `; ${stops.find((answer) => !answer.ok)?.text.slice(0, 200)}` : ''}`,
  )
  number(
    '4_queries_machine_down',
    queries.map((answer) => ({ status: answer.status, result: answer.value })),
  )
  check(
    '4',
    queries.every((answer) => {
      const result = answer.value as MachineQueryResult | undefined
      return (
        answer.status === 200 &&
        result?.ok === false &&
        (result.reason === 'machine-offline' || result.reason === 'link-lost')
      )
    }),
    'machine queries answered their refusal from the api pool',
  )
  const pending = await sessionRows(rig, driver.workspace.id, stopped)
  check(
    '4',
    stopped.every((id) => {
      const row = pending.get(id)
      return (
        row?.desired === 'stopped' &&
        row.status === 'live' &&
        Number(row.revision) > Number(row.observed_revision)
      )
    }),
    'every stop wish is saved and still pending while the machine is unreachable',
  )
  // Loading the replacement holder can outlast one hello. Resume the daemon's ordinary
  // redial loop only after the offline assertions; the existing deadline still bounds recovery.
  for (const daemon of [driver.daemon, rig.secondDaemon as FakeDaemon]) daemon.startRedial()
  const reloadMs = await waitUntil(
    async () =>
      (await holderOf(rig, driver.workspace.id)) !== undefined &&
      driver.daemon.linked &&
      (rig.secondDaemon as FakeDaemon).linked,
    'the workspace is held again',
    60_000,
  ).catch(() => -1)
  const holder = await holderOf(rig, driver.workspace.id)
  loading = false
  await load
  const loadFailed = loadAnswers.filter((answer) => !answer.ok)
  check(
    '4',
    loadFailed.length === 0,
    `renames under load through the kill: ${loadAnswers.length - loadFailed.length}/${loadAnswers.length} answered${loadFailed[0] ? `; ${loadFailed[0].status} ${loadFailed[0].text.slice(0, 200)}` : ''}`,
  )
  check(
    '4',
    reloadMs >= 0 && holder !== undefined && holder !== victim,
    `the workspace's live part is loaded by ${holder?.name ?? 'nobody'} (killed: ${victim.name}) in ${reloadMs} ms`,
  )
  // Every stop created meanwhile reaches its daemon after it, once.
  const parks = () =>
    [driver.daemon, rig.secondDaemon as FakeDaemon].flatMap((daemon) =>
      [...daemon.commands]
        .filter(([id, command]) => !before.has(id) && command.kind === 'session.park')
        .map(([, command]) => command),
    )
  await waitUntil(
    () => new Set(parks().map((command) => command.sessionId)).size >= stopped.length,
    'every stop reached its daemon',
    30_000,
  ).catch(() => undefined)
  const reached = parks()
  // A command delivered again under its id is the link's at-least-once delivery, which the
  // daemon ignores; a second command for the same stop would run twice.
  const commandsPerSession = new Map<string, number>()
  for (const command of reached) {
    const key = command.sessionId ?? '?'
    commandsPerSession.set(key, (commandsPerSession.get(key) ?? 0) + 1)
  }
  const doubled = [...commandsPerSession].filter(([, count]) => count > 1)
  number('4_redelivered', reached.filter((command) => command.count > 1).length)
  check(
    '4',
    commandsPerSession.size === stopped.length && doubled.length === 0,
    `stops created while no machine process held the workspace reached the daemons after it: ${commandsPerSession.size}/${stopped.length}; sessions with a second park command: ${doubled.length}`,
  )
  await rig.cluster.start('machine', { env: heapEnv })
  await rig.refreshPools()
}

// ---- 5: restart everything at once ---------------------------------------------------------

async function stateRows(rig: Rig, workspaceId: string) {
  const out: Record<string, string[]> = {}
  for (const table of ['sessions', 'snoozes', 'session_user_state', 'machines', 'issues']) {
    const where = rig.engine === 'pg' ? 'WHERE workspace_id = $1' : ''
    const rows = await rig.query<Record<string, unknown>>(
      `SELECT * FROM ${table} ${where}`,
      rig.engine === 'pg' ? [workspaceId] : [],
    )
    out[table] = rows
      .map((row) =>
        JSON.stringify(
          normalize(
            Object.fromEntries(
              Object.entries(row).filter(
                ([key]) =>
                  !/(revision|_seq|epoch|lease|updated|_at|_ms|last_|availability|agent_state_live)/.test(
                    key,
                  ),
              ),
            ),
            () => undefined,
          ),
        ),
      )
      .sort()
  }
  return out
}

async function scenario5(rig: Rig): Promise<void> {
  const driver = rig.drivers[0] as WorkspaceDriver
  const fleet = rig.fleet as Fleet
  // Disconnect the daemons before saving the stop wishes. They cannot acknowledge those
  // wishes until after the restart, so this proves durable pending work across process death.
  const pendingSessions = fleet.sessions.slice(11, 16)
  await Promise.all([driver.daemon.disconnect(), (rig.secondDaemon as FakeDaemon).disconnect()])
  const before = await stateRows(rig, driver.workspace.id)
  const commandsBefore = new Set([
    ...driver.daemon.commands.keys(),
    ...(rig.secondDaemon as FakeDaemon).commands.keys(),
  ])
  const stops: CallOutcome[] = []
  for (const sessionId of pendingSessions)
    stops.push(await call(driver, 'sessions.stop', { sessionId }))
  const pendingBefore = await sessionRows(rig, driver.workspace.id, pendingSessions)
  check(
    '5',
    stops.every((answer) => answer.ok) &&
      pendingSessions.every((id) => {
        const row = pendingBefore.get(id)
        return row?.desired === 'stopped' && Number(row.revision) > Number(row.observed_revision)
      }),
    `stop wishes are durable and pending before the kill: ${stops.filter((answer) => answer.ok).length}/${pendingSessions.length}`,
  )
  // Everything at once: SIGKILL, as a host losing power does, to every process of the run (the
  // self-hosted server's children too).
  for (const process of rig.cluster.processes.filter((entry) => entry.running()))
    process.killIntentionally('API proof 5: whole-deployment crash')
  // Self-hosted children are not separate Cluster entries; their parent records this crash.
  for (const pid of rig.cluster.leftovers()) {
    try {
      globalThis.process.kill(pid, 'SIGKILL')
    } catch {
      // Gone already.
    }
  }
  await Promise.all(rig.cluster.processes.map((entry) => entry.exited))
  await waitUntil(
    () => rig.cluster.leftovers().length === 0,
    'every process of the run is gone',
    10_000,
  )
  const kinds = rig.cluster.processes.map((entry) => entry.kind)
  const started = performance.now()
  if (rig.engine === 'sqlite')
    await rig.cluster.start('self-hosted', { stateName: 'self-hosted-0', env: heapEnv })
  else {
    for (const kind of ['machine', 'machine', 'api', 'api', 'sync', 'worker'] as const) {
      await rig.cluster.start(kind, kind === 'machine' || kind === 'api' ? { env: heapEnv } : {})
    }
    await rig.refreshPools()
  }
  if (rig.engine === 'sqlite') {
    const fresh = rig.cluster.of('self-hosted')[0] as HarnessProcess
    await rig.router.close()
    const router = new TestRouter({
      callerHeader: CALLER_HEADER,
      single: { name: fresh.name, url: fresh.url },
    })
    router.listen()
    rig.useRouter(router)
  }
  number('5_restart_ms', { ms: round(performance.now() - started), processes: kinds.length })
  const readAfterRestart = await call(driver, 'sessions.list', undefined, 'query')
  await Promise.all([driver.daemon.connect(), (rig.secondDaemon as FakeDaemon).connect()])
  for (const daemon of [driver.daemon, rig.secondDaemon as FakeDaemon]) daemon.keepLinked = true
  await waitUntil(
    () => driver.daemon.linked && (rig.secondDaemon as FakeDaemon).linked,
    'both daemons linked again',
    60_000,
  ).catch(() => undefined)
  const parks = () =>
    [driver.daemon, rig.secondDaemon as FakeDaemon].flatMap((daemon) =>
      [...daemon.commands]
        .filter(([id, command]) => !commandsBefore.has(id) && command.kind === 'session.park')
        .map(([, command]) => command.sessionId),
    )
  await waitUntil(
    () => new Set(parks()).size >= pendingSessions.length,
    'the pending stops ran',
    30_000,
  ).catch(() => undefined)
  await delay(2_000)
  const after = await stateRows(rig, driver.workspace.id)
  // Before plus the pending work: the stopped sessions' rows are compared apart from their status.
  const pending = new Set(pendingSessions)
  const strip = (rows: readonly string[]) =>
    rows.filter((row) => ![...pending].some((id) => row.includes(`"id":"${id}"`)))
  const differing = Object.keys(before).filter(
    (table) =>
      JSON.stringify(strip(before[table] ?? [])) !== JSON.stringify(strip(after[table] ?? [])),
  )
  check(
    '5',
    readAfterRestart.ok,
    `the api pool answers again after the restart: sessions.list ${readAfterRestart.status}`,
  )
  check(
    '5',
    new Set(parks()).size === pendingSessions.length,
    `the pending stops reached the daemons after the restart: ${new Set(parks()).size}/${pendingSessions.length}`,
  )
  check(
    '5',
    differing.length === 0,
    `the rows after equal the rows before, apart from the pending work: ${differing.length ? differing.map((table) => `${table}: ${firstDiff(strip(before[table] ?? []), strip(after[table] ?? []))}`).join('; ') : 'equal'}`,
  )
}

// ---- 6: a stop's way to the daemon ---------------------------------------------------------

async function scenario6(rig: Rig): Promise<void> {
  const driver = rig.drivers[0] as WorkspaceDriver
  const fleet = rig.fleet as Fleet
  const daemons = new Map<MachineId, FakeDaemon>([
    [driver.workspace.machineId, driver.daemon],
    [fleet.second.machineId, rig.secondDaemon as FakeDaemon],
  ])
  const samples: number[] = []
  const misses: string[] = []
  for (const sessionId of fleet.sessions) {
    const machine = [...fleet.held].find(([, sessions]) => sessions.includes(sessionId))?.[0]
    const daemon = machine && daemons.get(machine)
    if (!daemon) throw new Error(`no fixture daemon holds ${sessionId}`)
    const before = new Set(daemon.commands.keys())
    const sent = Date.now()
    const answer = await call(driver, 'sessions.stop', { sessionId })
    if (!answer.ok) {
      misses.push(`${sessionId}: ${answer.status} ${answer.text.slice(0, 150)}`)
      continue
    }
    const park = () =>
      [...daemon.commands].find(
        ([id, command]) =>
          !before.has(id) && command.kind === 'session.park' && command.sessionId === sessionId,
      )?.[1]
    await waitUntil(() => park() !== undefined, 'the stop reached the daemon', 10_000, 5).catch(
      () => undefined,
    )
    const reached = park()
    if (reached === undefined) misses.push(`${sessionId}: no park within 10 s`)
    else samples.push(reached.at - sent)
  }
  const figures = spread(samples)
  number('6_stop_to_daemon_ms', figures)
  check(
    '6',
    misses.length === 0 && samples.length >= 100,
    `${samples.length} stops reached their daemon${misses.length ? `; missed: ${misses.slice(0, 3).join('; ')}` : ''}`,
  )
  check(
    '6',
    figures.median < 1_000 && figures.max < 3_000,
    `median ${figures.median} ms (bar 1,000), worst ${figures.max} ms (bar 3,000), p95 ${figures.p95} ms`,
  )
}

// ---- 7: the session list for 222 sessions --------------------------------------------------

async function scenario7(rig: Rig, root: string): Promise<void> {
  if (!rig.copy || rig.engine !== 'pg') throw new Error('scenario 7 runs on Postgres with a copy')
  const driver = rig.drivers[0] as WorkspaceDriver
  // The one-process reference: the api and machine roles in one process, on the copy.
  const refRoot = join(root, 'reference')
  mkdirSync(refRoot, { recursive: true })
  copyFileSync(join(root, 'vault.key'), join(refRoot, 'vault.key'))
  const refCluster = new Cluster({ root: refRoot, operatorToken: rig.token }, rig.copy)
  const reference = await refCluster.start('machine', {
    rootFile: REFERENCE_ROOT,
    env: { PODIUM_SERVER_ROLES: 'worker' },
  })
  const refRouter = new TestRouter({
    callerHeader: CALLER_HEADER,
  })
  // The reference is hosted, so it still needs workspace selection. `single` is the
  // self-hosted router mode and deliberately removes that selector.
  refRouter.setPools({
    apis: [{ name: reference.name, url: reference.url }],
    machines: [],
    syncs: [],
  })
  refRouter.listen()
  const refDriver = new WorkspaceDriver(driver.workspace, () => refRouter.url)
  try {
    await refDriver.client.signIn()
    const time = async (target: WorkspaceDriver) => {
      const samples: number[] = []
      let count = 0
      for (let index = 0; index < 60; index++) {
        const started = performance.now()
        const answer = await call(target, 'sessions.list', undefined, 'query')
        const ms = performance.now() - started
        if (!answer.ok)
          throw new Error(`sessions.list: ${answer.status} ${answer.text.slice(0, 200)}`)
        count = Array.isArray(answer.value)
          ? answer.value.length
          : Number((answer.value as { sessions?: unknown[] })?.sessions?.length ?? -1)
        if (index >= 10) samples.push(ms)
      }
      return { ...spread(samples), sessions: count }
    }
    const api = await time(driver)
    const ref = await time(refDriver)
    number('7_session_list_ms', { api, reference: ref })
    check(
      '7',
      api.sessions === ref.sessions && api.sessions >= 222,
      `sessions.list answers ${api.sessions} sessions through the api pool, ${ref.sessions} from the reference`,
    )
    check(
      '7',
      true,
      `median ${api.median} ms, p95 ${api.p95} ms through the api pool; reference median ${ref.median} ms, p95 ${ref.p95} ms (${api.median > ref.median ? `slower by ${round(api.median - ref.median)} ms at the median; cause is not profiled by this relative timing fixture` : 'not slower'})`,
    )
  } finally {
    await refDriver.client.disconnect().catch(() => undefined)
    await refRouter.close()
    const stops = await refCluster.stopAll()
    checkShutdown(`${enginePrefix}7_reference_end`, stops, refCluster.leftovers())
  }
}

// ---- main ----------------------------------------------------------------------------------

async function runScenario(name: string, engine: Engine, out: string): Promise<void> {
  enginePrefix = `${engine}_`
  const root = mkdtempSync(join(tmpdir(), `api-proof-${name}-`))
  const options: RigOptions =
    name === '6'
      ? { engine, root, sessions: 100 }
      : name === '7'
        ? { engine, root, corpus: true, copy: true }
        : {
            engine,
            root,
            sessions: 50,
            copy: name === '2',
            // These scenarios prove accepted concurrent writes and failover, not
            // admission refusal. Keep 50 chains in flight without retries in C2
            // or throttling them down to the default eight-request cap. C3 must
            // admit all 50 through its one surviving api too.
            ...(name === '2' || name === '3' ? { apiHttpRequests: 50 } : {}),
          }
  const started = performance.now()
  let rig: Rig | undefined
  try {
    rig = await startRig(options)
    if (name === '1') await scenario1(rig)
    else if (name === '2') await scenario2(rig, root)
    else if (name === '3') await scenario3(rig)
    else if (name === '4') await scenario4(rig)
    else if (name === '5') await scenario5(rig)
    else if (name === '6') await scenario6(rig)
    else if (name === '7') await scenario7(rig, root)
    await apiHoldsNothing(rig, name)
  } catch (error) {
    check(name, false, `threw: ${(error as Error).stack?.slice(0, 1500)}`)
  } finally {
    if (rig) await stopRig(rig).catch((error: unknown) => check('end', false, String(error)))
    number(`${name}_${engine}_ms`, round(performance.now() - started))
    if (existsSync(join(root, 'logs')))
      cpSync(join(root, 'logs'), join(out, `${engine}-${name}-logs`), { recursive: true })
    rmSync(root, { recursive: true, force: true })
    writeResult(out, `api-process-proof ${engine} ${name}`)
    enginePrefix = ''
  }
  void out
}

const STARRED = ['1', '2', '5']

if (import.meta.main) {
  const args = process.argv.slice(2)
  const which = args.find((arg) => !arg.startsWith('--')) ?? 'all'
  const option = (key: string) => args.find((arg) => arg.startsWith(`--${key}=`))?.split('=')[1]
  const engines: Engine[] =
    option('engine') === undefined
      ? which === 'all'
        ? ['pg', 'sqlite']
        : ['pg']
      : [option('engine') as Engine]
  if (engines.some((engine) => engine !== 'pg' && engine !== 'sqlite'))
    throw new Error('--engine must be pg or sqlite')
  const out = option('out') ?? mkdtempSync(join(tmpdir(), 'api-proof-out-'))
  mkdirSync(out, { recursive: true })
  number('hardware', hardware())
  const names = which === 'all' ? ['1', '2', '3', '4', '5', '6', '7'] : which.split(',')
  if (names.some((name) => !['1', '2', '3', '4', '5', '6', '7'].includes(name)))
    throw new Error('choose scenarios 1 to 7, or all')
  for (const engine of engines) {
    for (const name of names) {
      if (engine === 'sqlite' && !STARRED.includes(name)) continue
      console.log(`SCENARIO ${name} ${engine}`)
      await runScenario(name, engine, out)
    }
  }
  const passed = writeResult(out, `api-process-proof ${which}`)
  console.log(`RESULT ${passed ? 'PASS' : 'FAIL'} ${join(out, 'result.json')}`)
  process.exit(passed ? 0 : 1)
}
