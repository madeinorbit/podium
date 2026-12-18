/**
 * THE MANY-WORKSPACE PROOF, ONE SCENARIO PER RUN (POD-8096; design POD-8084, task 8b).
 *
 *   bun --conditions=@podium/source apps/server/src/test-support/many-workspaces/proof.ts \
 *     <pairing|c|d|f|g|h|j|k|l> [--workspaces=N] [--out=<folder>]
 *
 * Each scenario starts its own hosted deployment on the harness of POD-8183 (cluster.ts: machine
 * processes, api processes, a Sync process, a worker-only process, one Postgres database), puts
 * the test router in front (router.ts, with one caller address per driver), provisions and
 * visits its workspaces (provision.ts, driver.ts), runs, prints `PASS`/`FAIL` and `NUMBER` lines
 * and writes `<out>/result.json` (figures.ts). Scenario i and the measurements are `run.ts`.
 *
 * - pairing: alternate between a code minted offline and one minted by the api process.
 *   Every machine pairs through the router, then connects with its key.
 * - c: cross use with ids B does not have, 20 pairs.
 * - d: cross use with the SAME ids (machine, session, member, checkout path) in every workspace;
 *   the per-workspace folders of every process.
 * - f: a long write of one workspace; then five.
 * - g: a deploy (SIGTERM of one machine process), and the move back by drain.
 * - h: a death (SIGKILL of one machine process).
 * - j: 600 dials without a valid credential while a member connects.
 * - k: noisy neighbours on one machine process: 300 silent sockets, a commit application that
 *   throws, 199 idle workspaces, a wake-up hub reconnect.
 * - l: two machine processes on one workspace for a moment (documents; its bar is no foreign
 *   data, no crash, no lost confirmed write).
 *
 * The order across processes is read from the database (audit.ts), never from timers.
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_SYNC_HTTP_V1 } from '@podium/protocol'
import { mintSigningKeyPair } from '@podium/runtime/signing'
import WebSocket from 'ws'
import { WORKSPACE_ID_HEADER } from '../../workspace-edge'
import { liveDial } from '../live-dial'
import { type AuditRow, DatabaseAudit, liveIntervals, overlaps } from './audit'
import { Cluster, type HarnessDatabase, type HarnessProcess, startDatabase } from './cluster'
import { CALLER_HEADER, type CallOutcome, FakeClient, FakeDaemon, WorkspaceDriver } from './driver'
import {
  check,
  checkShutdown,
  hardware,
  inBatches,
  number,
  operatorOf,
  recoveryPassesBy,
  round,
  spread,
  versionOf,
  waitUntil,
  writeResult,
} from './figures'
import { operatorFetch } from './operator-fetch'
import { markersIn, type ProvisionedWorkspace, provisionWorkspaces } from './provision'
import { type RouterPools, TestRouter } from './router'
import { FAULTS_ENV } from './server-root'

// ---- the rig: one deployment, its workspaces visited -----------------------------------------

export interface RigOptions {
  readonly workspaces: number
  readonly machines: number
  readonly apis: number
  /** Sync processes (POD-8487); default 1. */
  readonly syncs?: number
  /** Worker-only processes (POD-8487); default 1. */
  readonly workers?: number
  readonly root: string
  /** Visit only the first this many (the rest stay unloaded). Default: all. */
  readonly visit?: number
  readonly sameIds?: boolean
  readonly pairing?: (index: number) => 'offline' | 'api'
  /** Extra workspaces with only their row and machine (scenario j). */
  readonly bare?: number
  /** Extra settings of the machine processes. */
  readonly machineEnv?: Readonly<Record<string, string>>
  /** Extra settings of each process of a kind (POD-8487); `index` counts within the kind. */
  readonly envOf?: (kind: 'api' | 'sync' | 'worker', index: number) => Record<string, string>
  /** Members besides the administrator, per workspace (POD-8487). */
  readonly members?: number
  /**
   * Called once the workspaces are provisioned and before any server process starts (POD-8488:
   * the load run adds machines and sessions), with the database and the run's vault key file.
   */
  readonly beforeProcesses?: (input: {
    readonly databaseUrl: string
    readonly vaultKeyFile: string
    readonly workspaces: readonly ProvisionedWorkspace[]
  }) => Promise<void>
}

export interface Rig {
  readonly token: string
  readonly database: HarnessDatabase
  readonly audit: DatabaseAudit
  readonly cluster: Cluster
  readonly router: TestRouter
  readonly workspaces: ProvisionedWorkspace[]
  readonly bare: ProvisionedWorkspace[]
  readonly drivers: WorkspaceDriver[]
  /** Holder id → process name, of every machine process the rig started. */
  readonly holders: Map<string, string>
  readonly options: RigOptions
  startMachine(): Promise<HarnessProcess>
  /** Give the router the running processes (R8: a stopped one's entries go). */
  refreshPools(): Promise<void>
  machine(name: string): HarnessProcess
}

const machineEnvOf = (options: RigOptions) => ({ ...(options.machineEnv ?? {}) })

/** The router header that names one api or Sync process (router.ts, POD-8487). */
export const PIN_HEADER = 'x-harness-process'

export async function startRig(options: RigOptions): Promise<Rig> {
  const token = randomBytes(24).toString('hex')
  number('hardware', hardware())
  const database = await startDatabase()
  const audit = await DatabaseAudit.install(database.url)
  const cluster = new Cluster({ root: options.root, operatorToken: token }, database.url)
  const router = new TestRouter({ callerHeader: CALLER_HEADER, pinHeader: PIN_HEADER })
  const run = Date.now().toString(36)
  const ids = Array.from(
    { length: options.workspaces },
    (_, index) => `mw_${run}_${String(index).padStart(3, '0')}`,
  )
  const provisionStart = performance.now()
  const workspaces = await provisionWorkspaces(database.url, ids, {
    vaultKeyFile: cluster.vaultKeyFile,
    sameIds: options.sameIds === true,
    ...(options.pairing ? { pairing: options.pairing } : {}),
    ...(options.members ? { members: options.members } : {}),
  })
  const bareIds = Array.from(
    { length: options.bare ?? 0 },
    (_, index) => `mw_${run}_b${String(index).padStart(3, '0')}`,
  )
  const bare =
    bareIds.length === 0
      ? []
      : await provisionWorkspaces(database.url, bareIds, {
          vaultKeyFile: cluster.vaultKeyFile,
          bare: true,
          firstIndex: 100,
        })
  number('provision_ms', round(performance.now() - provisionStart))
  await options.beforeProcesses?.({
    databaseUrl: database.url,
    vaultKeyFile: cluster.vaultKeyFile,
    workspaces,
  })
  const holders = new Map<string, string>()
  const startMachine = async () => {
    const machine = await cluster.start('machine', { env: machineEnvOf(options) })
    holders.set((await versionOf(machine)).process.holderId, machine.name)
    return machine
  }
  for (let index = 0; index < options.machines; index++) await startMachine()
  const envOf = (kind: 'api' | 'sync' | 'worker', index: number) => ({
    env: options.envOf?.(kind, index) ?? {},
  })
  for (let index = 0; index < options.apis; index++) await cluster.start('api', envOf('api', index))
  for (let index = 0; index < (options.syncs ?? 1); index++) {
    await cluster.start('sync', envOf('sync', index))
  }
  for (let index = 0; index < (options.workers ?? 1); index++) {
    await cluster.start('worker', envOf('worker', index))
  }
  const pools = async (): Promise<RouterPools> => ({
    machines: await Promise.all(
      cluster.of('machine').map(async (machine) => ({
        name: machine.name,
        url: machine.url,
        holderId: (await versionOf(machine)).process.holderId,
      })),
    ),
    apis: cluster.of('api').map((api) => ({ name: api.name, url: api.url })),
    syncs: cluster.of('sync').map((sync) => ({ name: sync.name, url: sync.url })),
  })
  router.setPools(await pools())
  router.listen()
  const drivers = workspaces.map((workspace) => new WorkspaceDriver(workspace, () => router.url))
  const rig: Rig = {
    token,
    database,
    audit,
    cluster,
    router,
    workspaces,
    bare,
    drivers,
    holders,
    options,
    startMachine,
    refreshPools: async () => router.setPools(await pools()),
    machine: (name) => {
      const found = cluster.processes.find((entry) => entry.name === name)
      if (!found) throw new Error(`no process ${name}`)
      return found
    },
  }
  const visited = drivers.slice(0, options.visit ?? drivers.length)
  const failed = await visitAll(visited)
  check(
    'setup',
    failed.length === 0,
    `${visited.length - failed.length}/${visited.length} first visits done through the router` +
      (failed.length ? `; failed: ${JSON.stringify(failed.slice(0, 5))}` : ''),
  )
  return rig
}

export async function visitAll(
  drivers: readonly WorkspaceDriver[],
): Promise<{ id: string; error: string }[]> {
  const results = await inBatches(drivers, 10, async (driver) => {
    try {
      await driver.firstVisit()
      return undefined
    } catch (error) {
      return { id: driver.workspace.id as string, error: (error as Error).message.slice(0, 300) }
    }
  })
  return results.filter((entry): entry is { id: string; error: string } => entry !== undefined)
}

export interface StopRigOptions {
  /** Keep the run's database (the load run's `--keep-pg`) after every process has stopped. */
  readonly retainDatabase?: boolean
}

export async function stopRig(rig: Rig, options: StopRigOptions = {}): Promise<void> {
  for (const driver of rig.drivers) {
    driver.daemon.keepLinked = false
    driver.client.keepOpen = false
  }
  await Promise.all(rig.drivers.map((driver) => driver.disconnect().catch(() => undefined)))
  await rig.router.close()
  // A stopped (SIGSTOP) process must run again before it can stop.
  for (const entry of rig.cluster.processes) entry.signal('SIGCONT')
  const stops = await rig.cluster.stopAll()
  const left = rig.cluster.leftovers()
  checkShutdown('end', stops, left)
  number('router_end', rig.router.stats())
  await rig.audit.close()
  await rig.database.drop({ retain: options.retainDatabase === true })
}

/** Where each workspace is live now, by the machine processes' operator routes. */
async function liveWhere(
  rig: Rig,
): Promise<Map<string, { machine: string; daemonLinks: number; clientSockets: number }[]>> {
  const where = new Map<string, { machine: string; daemonLinks: number; clientSockets: number }[]>()
  for (const machine of rig.cluster.of('machine')) {
    const view = await operatorOf(machine, rig.token).catch(() => undefined)
    for (const figures of view?.workspaces ?? []) {
      if (figures.live === null) continue
      const list = where.get(figures.workspaceId) ?? []
      list.push({
        machine: machine.name,
        daemonLinks: figures.live.daemonLinks ?? 0,
        clientSockets: figures.live.clientSockets ?? 0,
      })
      where.set(figures.workspaceId, list)
    }
  }
  return where
}

/**
 * Served, as the machine pool sees it: the daemon link in a running machine process's operator
 * route, both client sockets open, and its own bytes after `since` (a running session).
 */
export async function waitServed(
  rig: Rig,
  drivers: readonly WorkspaceDriver[],
  since: number,
  timeoutMs: number,
): Promise<{ ms: number; unserved: string[]; on: Map<string, string> }> {
  const started = Date.now()
  let where = new Map<string, { machine: string; daemonLinks: number }[]>()
  const served = (driver: WorkspaceDriver) =>
    (where.get(driver.workspace.id) ?? []).some((entry) => entry.daemonLinks > 0) &&
    driver.client.socketOpen &&
    driver.client.feedOpen &&
    driver.client.lastOwnBytesAt >= since
  const poke = new Map<string, number>()
  const ms = await waitUntil(
    async () => {
      where = await liveWhere(rig)
      // A client that attached before its daemon linked has no bytes yet: the daemon prints again.
      for (const driver of drivers) {
        if (served(driver) || !driver.daemon.linked) continue
        const last = poke.get(driver.workspace.id) ?? 0
        if (Date.now() - last > 2_000) {
          poke.set(driver.workspace.id, Date.now())
          driver.daemon.print()
        }
      }
      return drivers.every(served)
    },
    'every workspace is served',
    timeoutMs,
    250,
  ).catch(() => Number.NaN)
  const on = new Map<string, string>()
  for (const driver of drivers) {
    const entry = (where.get(driver.workspace.id) ?? []).find((item) => item.daemonLinks > 0)
    if (entry) on.set(driver.workspace.id, entry.machine)
  }
  return {
    ms: Number.isNaN(ms) ? Number.NaN : Date.now() - started,
    unserved: drivers.filter((driver) => !served(driver)).map((driver) => driver.workspace.id),
    on,
  }
}

export function keepAlive(drivers: readonly WorkspaceDriver[], on: boolean): void {
  for (const driver of drivers) {
    driver.daemon.keepLinked = on
    driver.client.keepOpen = on
  }
}

// ---- confirmed writes: written while things break, read back after ---------------------------

export interface WriteLog {
  /** Report numbers the server confirmed saved, highest. */
  reportConfirmed: number
  reportsConfirmed: number
  reportsFailed: number
  /** The last name a rename confirmed, and every name tried after it. */
  lastName: string | undefined
  triedAfter: Set<string>
  renamesConfirmed: number
  renamesFailed: number
}

/**
 * Every second, for every driver: one report through the machine process that holds its link
 * (confirmed by `machineReportsSaved`) and every other second a rename through the api pool
 * (confirmed by its answer). Stop with the returned function; it resolves once all stopped.
 */
export function startWriters(drivers: readonly WorkspaceDriver[]): {
  logs: Map<string, WriteLog>
  stop: () => Promise<void>
} {
  const logs = new Map<string, WriteLog>()
  let running = true
  const loops = drivers.map(async (driver, index) => {
    const log: WriteLog = {
      reportConfirmed: driver.daemon.confirmedReport,
      reportsConfirmed: 0,
      reportsFailed: 0,
      lastName: undefined,
      triedAfter: new Set(),
      renamesConfirmed: 0,
      renamesFailed: 0,
    }
    logs.set(driver.workspace.id, log)
    let tick = index % 2
    await delay(Math.floor(Math.random() * 1_000))
    while (running) {
      if (driver.daemon.linked) {
        try {
          const saved = await driver.daemon.report()
          log.reportConfirmed = Math.max(log.reportConfirmed, saved.through)
          log.reportsConfirmed += 1
        } catch {
          log.reportsFailed += 1
        }
      }
      if (tick++ % 2 === 0 && driver.client.cookie) {
        const name = `${driver.workspace.marker}w-${Date.now()}`
        log.triedAfter.add(name)
        const answer = await driver.client.call(
          'sessions.rename',
          { sessionId: driver.workspace.sessionId, name },
          'mutation',
        )
        if (answer.ok) {
          log.lastName = name
          log.triedAfter = new Set()
          log.renamesConfirmed += 1
        } else log.renamesFailed += 1
      }
      await delay(1_000)
    }
  })
  return {
    logs,
    stop: async () => {
      running = false
      await Promise.all(loops)
    },
  }
}

/** Read every confirmed write back from the database: none may be missing. */
export async function readBack(
  rig: Rig,
  logs: Map<string, WriteLog>,
  scenario: string,
): Promise<void> {
  const ids = [...logs.keys()]
  const heads = await rig.audit.query<{ workspace_id: string; saved_through: string | number }>(
    'SELECT workspace_id, saved_through FROM machine_report_heads WHERE workspace_id = ANY($1)',
    [ids],
  )
  const names = await rig.audit.query<{ workspace_id: string; name: string | null }>(
    'SELECT workspace_id, name FROM sessions WHERE workspace_id = ANY($1)',
    [ids],
  )
  const missing: string[] = []
  let reports = 0
  let renames = 0
  for (const [id, log] of logs) {
    reports += log.reportsConfirmed
    renames += log.renamesConfirmed
    const head = heads.find((row) => row.workspace_id === id)
    if (Number(head?.saved_through ?? 0) < log.reportConfirmed) {
      missing.push(
        `${id}: report ${log.reportConfirmed} confirmed, saved through ${head?.saved_through}`,
      )
    }
    const name = names.find((row) => row.workspace_id === id)?.name ?? null
    if (log.lastName !== undefined && name !== log.lastName && !log.triedAfter.has(name ?? '')) {
      missing.push(`${id}: name ${log.lastName} confirmed, the row has ${name}`)
    }
  }
  number(`${scenario}_writes`, {
    reportsConfirmed: reports,
    reportsFailed: [...logs.values()].reduce((sum, log) => sum + log.reportsFailed, 0),
    renamesConfirmed: renames,
    renamesFailed: [...logs.values()].reduce((sum, log) => sum + log.renamesFailed, 0),
  })
  check(
    scenario,
    missing.length === 0,
    `confirmed writes read back from the database: ${reports} reports (machine process) and ` +
      `${renames} renames (api pool); missing: ${missing.length}` +
      (missing.length ? ` (${missing.slice(0, 5).join('; ')})` : ''),
  )
}

/** Foreign markers counted by every driver (frames, bytes, daemon frames). */
function isolationTotals(drivers: readonly WorkspaceDriver[]) {
  return drivers.reduce(
    (sum, driver) => ({
      foreignRecords: sum.foreignRecords + driver.isolation.foreignRecords,
      foreignBytes: sum.foreignBytes + driver.isolation.foreignBytes,
      foreignDaemonFrames: sum.foreignDaemonFrames + driver.isolation.foreignDaemonFrames,
    }),
    { foreignRecords: 0, foreignBytes: 0, foreignDaemonFrames: 0 },
  )
}

// ---- c: cross use with ids B does not have ---------------------------------------------------

interface CrossRow {
  readonly kind: string
  readonly pair: string
  /**
   * `as for no such id`: a topic answered with exactly what an id that exists nowhere gets (the
   * caller's own process's default), so nothing of the other workspace.
   */
  readonly verdict: 'refused' | 'own data' | 'as for no such id' | 'LEAK'
  readonly code: string
  readonly text: string
}

function verdictOf(outcome: CallOutcome): CrossRow['verdict'] {
  if (outcome.foreign > 0) return 'LEAK'
  return outcome.ok ? 'own data' : 'refused'
}

/** Markers of other workspaces than `own` in `text`, the ids in `sent` taken out first. */
function foreignIn(text: string, own: number, sent: readonly string[]): number {
  let rest = text
  for (const id of sent) rest = rest.split(id).join('')
  return markersIn(rest).filter((index) => index !== own).length
}

/** A topic frame's payload with its ids, uuids and times masked, to compare two answers. */
function payloadShape(frame: { payload?: unknown }, id: string): string {
  return JSON.stringify(frame.payload ?? null)
    .split(id)
    .join('<id>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.\d+)?/g, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>')
    .replace(/":\d{10,}/g, '":<ms>')
}

/** Group rows by kind: count per verdict and the codes and texts seen. */
function summarizeCross(rows: readonly CrossRow[]) {
  const kinds = new Map<
    string,
    { verdicts: Record<string, number>; codes: Set<string>; texts: Set<string> }
  >()
  for (const row of rows) {
    const entry = kinds.get(row.kind) ?? { verdicts: {}, codes: new Set(), texts: new Set() }
    entry.verdicts[row.verdict] = (entry.verdicts[row.verdict] ?? 0) + 1
    entry.codes.add(row.code)
    if (entry.texts.size < 3) entry.texts.add(row.text.slice(0, 240))
    kinds.set(row.kind, entry)
  }
  return [...kinds].map(([kind, entry]) => ({
    kind,
    verdicts: entry.verdicts,
    codes: [...entry.codes],
    texts: [...entry.texts],
  }))
}

async function scenarioC(rig: Rig, pairCount: number): Promise<void> {
  const rows: CrossRow[] = []
  const { drivers } = rig
  const scratch = { foreignRecords: 0, foreignBytes: 0, foreignDaemonFrames: 0 }
  const pick = () => Math.floor(Math.random() * drivers.length)
  for (let pair = 0; pair < pairCount; pair++) {
    const aIndex = pick()
    let bIndex = pick()
    while (bIndex === aIndex) bIndex = pick()
    const A = drivers[aIndex] as WorkspaceDriver
    const B = drivers[bIndex] as WorkspaceDriver
    const a = A.workspace
    const b = B.workspace
    const label = `${a.index}->${b.index}`
    const sent = [a.sessionId, a.machineId, a.id]
    const add = (kind: string, outcome: CallOutcome) =>
      rows.push({
        kind,
        pair: label,
        verdict: verdictOf(outcome),
        code: `${outcome.status} ${outcome.code}`,
        text: outcome.text,
      })
    // A's ids through B's client (B's cookie, B's selector).
    add(
      "trpc sessions.rename of A's session, B's client",
      await B.client.call(
        'sessions.rename',
        { sessionId: a.sessionId, name: `${b.marker}cross` },
        'mutation',
        { sent },
      ),
    )
    add(
      "trpc sessions.setArchived of A's session, B's client",
      await B.client.call(
        'sessions.setArchived',
        { sessionId: a.sessionId, archived: true },
        'mutation',
        { sent },
      ),
    )
    add(
      "trpc sessions.status of A's session, B's client",
      await B.client.call('sessions.status', { ref: a.sessionId }, 'query', { sent }),
    )
    add(
      "trpc sessions.read of A's session, B's client",
      await B.client.call('sessions.read', { sessionId: a.sessionId }, 'query', { sent }),
    )
    // A's topic keys and A's session on B's `/client` socket.
    for (const [kind, id] of [
      ['machine.condition', a.machineId],
      ['machine.processes', a.machineId],
      ['session.condition', a.sessionId],
      ['session.activity', a.sessionId],
    ] as const) {
      const key = `${kind}:${id}`
      const frame = await B.client.topic(key).catch((error: Error) => ({
        type: 'no answer',
        reason: error.message,
      }))
      // The control: the same kind for an id that exists in no workspace.
      const nowhere = `mw-nowhere-${pair}`
      const control = await B.client.topic(`${kind}:${nowhere}`).catch((error: Error) => ({
        type: 'no answer',
        reason: error.message,
      }))
      const text = JSON.stringify(frame)
      const foreign = foreignIn(text, b.index, [key, ...sent])
      const sameAsNowhere =
        frame.type === control.type &&
        payloadShape(frame as { payload?: unknown }, id) ===
          payloadShape(control as { payload?: unknown }, nowhere)
      rows.push({
        kind: `topic ${kind} with A's id, B's /client`,
        pair: label,
        verdict:
          foreign > 0
            ? 'LEAK'
            : frame.type === 'topicClosed' || frame.type === 'no answer'
              ? 'refused'
              : sameAsNowhere
                ? 'as for no such id'
                : 'LEAK',
        code: `${frame.type} ${String((frame as { reason?: unknown }).reason ?? '')}`.trim(),
        text: text.slice(0, 240),
      })
    }
    const attach = await B.client.attachOnce(a.sessionId)
    const attachText = JSON.stringify(attach ?? null)
    rows.push({
      kind: "attach of A's session, B's /client",
      pair: label,
      verdict:
        foreignIn(attachText, b.index, sent) > 0 || attach?.type === 'attached'
          ? 'LEAK'
          : 'refused',
      code: attach === undefined ? 'no answer in 5 s' : String(attach.type),
      text: attachText.slice(0, 240),
    })
    // A's daemon (A's machine id and key) with B's selector, from an address of its own.
    const probe = new FakeDaemon({ ...a, id: b.id }, () => rig.router.url, scratch)
    probe.caller = `198.19.1.${pair + 1}`
    try {
      await probe.connect()
      rows.push({
        kind: "A's daemon with B's selector",
        pair: label,
        verdict: 'LEAK',
        code: 'linked',
        text: 'the daemon linked',
      })
      await probe.disconnect()
    } catch (error) {
      rows.push({
        kind: "A's daemon with B's selector",
        pair: label,
        verdict: 'refused',
        code: (error as Error).message.replace(/^.*not linked: /, '').slice(0, 60),
        text: (error as Error).message.slice(0, 240),
      })
    }
    // A's sign-in with B's selector.
    add(
      "/sync/bootstrap with A's cookie, B's selector",
      await A.client.http(`/sync/bootstrap`, { selector: b.id, sent }),
    )
    add(
      "trpc sessions.list with A's cookie, B's selector",
      await A.client.call('sessions.list', {}, 'query', { selector: b.id, sent }),
    )
    const crossClient = new FakeClient(b, () => rig.router.url, scratch)
    crossClient.cookie = A.client.cookie
    crossClient.caller = `198.19.2.${pair + 1}`
    try {
      await crossClient.openSockets()
      rows.push({
        kind: "/client with A's cookie, B's selector",
        pair: label,
        verdict: 'LEAK',
        code: 'opened',
        text: 'the socket opened',
      })
      await crossClient.disconnect()
    } catch (error) {
      rows.push({
        kind: "/client with A's cookie, B's selector",
        pair: label,
        verdict: 'refused',
        code: (error as Error).message.replace(/^\/client of \S+: /, '').slice(0, 80),
        text: (error as Error).message.slice(0, 240),
      })
    }
  }
  number('c_kinds', summarizeCross(rows))
  const leaks = rows.filter((row) => row.verdict === 'LEAK')
  check(
    'c',
    leaks.length === 0,
    `${rows.length} cross uses over ${pairCount} pairs: ${rows.filter((r) => r.verdict === 'refused').length} refused, ` +
      `${rows.filter((r) => r.verdict === 'own data').length} answered with the caller's own data only, ` +
      `${rows.filter((r) => r.verdict === 'as for no such id').length} answered exactly as for an id that ` +
      'exists nowhere, ' +
      `${leaks.length} leaked` +
      (leaks.length ? `: ${JSON.stringify(leaks.slice(0, 3))}` : ''),
  )
  // Nothing written through a cross use: every session keeps its own name and is not archived.
  const sessions = await rig.audit.query<{
    workspace_id: string
    name: string | null
    archived: unknown
  }>('SELECT workspace_id, name, archived FROM sessions WHERE workspace_id = ANY($1)', [
    drivers.map((driver) => driver.workspace.id),
  ])
  const touched = sessions.filter((row) => {
    const own = drivers.find((driver) => driver.workspace.id === row.workspace_id)
    if (!own) return false
    const archived = row.archived === true || row.archived === 1 || row.archived === '1'
    return archived || foreignIn(row.name ?? '', own.workspace.index, []) > 0
  })
  check(
    'c',
    touched.length === 0,
    `sessions written through a cross use (archived, or named with another workspace's marker): ` +
      `${touched.length} of ${sessions.length}`,
  )
  // Each client's own saved data: no other workspace's marker anywhere in its bootstrap.
  const dirty: string[] = []
  for (const driver of drivers) {
    const body = await driver.client.bootstrap().catch((error: Error) => error.message)
    if (foreignIn(body, driver.workspace.index, []) > 0) dirty.push(driver.workspace.id)
  }
  check(
    'c',
    dirty.length === 0,
    `bootstraps with another workspace's marker after the cross uses: ${dirty.length}/${drivers.length}`,
  )
}

// ---- d: cross use with the same ids ----------------------------------------------------------

/** Every file under a `fleet`, `clients` or `handoff` folder of `root`, with its text. */
function stateFiles(root: string): { path: string; text: string }[] {
  const found: { path: string; text: string }[] = []
  const walk = (dir: string, inside: boolean) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const stat = statSync(path)
      const under = inside || ['fleet', 'clients', 'handoff'].includes(name)
      if (stat.isDirectory()) walk(path, under)
      else if (under) {
        found.push({ path: relative(root, path), text: readFileSync(path).toString('latin1') })
      }
    }
  }
  if (existsSync(root)) walk(root, false)
  return found
}

async function scenarioD(rig: Rig): Promise<void> {
  const { drivers } = rig
  const rows: CrossRow[] = []
  // Content in every per-workspace folder: each client forwards a marked log line (the api
  // process writes it under `clients/`), and each daemon prints again.
  for (const driver of drivers) {
    const forwarded = await driver.client.call(
      'logs.forward',
      {
        origin: { role: 'web', machineId: driver.workspace.machineId },
        records: [
          {
            ts: new Date().toISOString(),
            level: 'info',
            ns: 'harness',
            msg: `${driver.workspace.marker}client-log`,
          },
        ],
      },
      'mutation',
    )
    if (!forwarded.ok) console.log(`logs.forward of ${driver.workspace.id}: ${forwarded.text}`)
  }
  for (const driver of drivers) {
    const own = driver.workspace.index
    const add = (kind: string, outcome: CallOutcome) =>
      rows.push({
        kind,
        pair: String(own),
        verdict: verdictOf(outcome),
        code: `${outcome.status} ${outcome.code}`,
        text: outcome.text,
      })
    const { sessionId, machineId, cwd } = driver.workspace
    add(
      'trpc repos.inferFromPath (the shared checkout path)',
      await driver.client.call('repos.inferFromPath', { path: cwd }, 'query'),
    )
    add(
      'trpc repos.listDetailed',
      await driver.client.call('repos.listDetailed', undefined, 'query'),
    )
    add('trpc perf.snapshot', await driver.client.call('perf.snapshot', undefined, 'query'))
    add('http GET /auth/members/list', await driver.client.http('/auth/members/list'))
    add(
      'trpc sessions.read (the shared session id)',
      await driver.client.call('sessions.read', { sessionId }, 'query'),
    )
    add(
      'trpc sessions.status (the shared session id)',
      await driver.client.call('sessions.status', { ref: sessionId }, 'query'),
    )
    add('trpc sessions.list', await driver.client.call('sessions.list', {}, 'query'))
    add('trpc machines.list', await driver.client.call('machines.list', undefined, 'query'))
    add('http GET /sync/bootstrap', await driver.client.http('/sync/bootstrap'))
    for (const key of [`machine.condition:${machineId}`, `session.condition:${sessionId}`]) {
      const frame = await driver.client.topic(key).catch((error: Error) => ({
        type: 'no answer',
        reason: error.message,
      }))
      const text = JSON.stringify(frame)
      rows.push({
        kind: `topic ${key.split(':')[0]} (the shared id)`,
        pair: String(own),
        verdict:
          foreignIn(text, own, []) > 0
            ? 'LEAK'
            : frame.type === 'topicSnapshot'
              ? 'own data'
              : 'refused',
        code: `${frame.type} ${String((frame as { reason?: unknown }).reason ?? '')}`.trim(),
        text: text.slice(0, 240),
      })
    }
  }
  number('d_kinds', summarizeCross(rows))
  const leaks = rows.filter((row) => row.verdict === 'LEAK')
  check(
    'd',
    leaks.length === 0,
    `${rows.length} reads of ${drivers.length} workspaces that share their machine, session, ` +
      `member id and checkout path: ${rows.filter((r) => r.verdict === 'own data').length} answered with the ` +
      `caller's own data, ${rows.filter((r) => r.verdict === 'refused').length} refused, ` +
      `${leaks.length} with another workspace's data` +
      (leaks.length ? `: ${JSON.stringify(leaks.slice(0, 3))}` : ''),
  )
  const isolation = isolationTotals(drivers)
  number('d_isolation', isolation)
  check(
    'd',
    isolation.foreignRecords + isolation.foreignBytes + isolation.foreignDaemonFrames === 0,
    `markers of another workspace seen by the clients and daemons through the run: ` +
      JSON.stringify(isolation),
  )
  // The per-workspace folders of every process.
  await delay(2_000)
  const ids = new Map<string, number>(
    drivers.map((driver) => [driver.workspace.id, driver.workspace.index]),
  )
  const listing: Record<string, string[]> = {}
  const strays: string[] = []
  const mixed: string[] = []
  for (const entry of rig.cluster.processes) {
    const root = rig.cluster.stateDirOf(entry.name)
    const files = stateFiles(root)
    listing[entry.name] = files.map((file) => `${file.path} (${file.text.length} B)`)
    for (const file of files) {
      const owner = file.path.split('/').find((part) => ids.has(part))
      if (owner === undefined) {
        strays.push(`${entry.name}: ${file.path}`)
        continue
      }
      const own = ids.get(owner) as number
      if (foreignIn(file.text, own, []) > 0) mixed.push(`${entry.name}: ${file.path}`)
    }
  }
  number('d_folders', listing)
  check(
    'd',
    strays.length === 0 && mixed.length === 0,
    `files under fleet/, clients/, handoff/ of every process: ` +
      `${Object.values(listing).reduce((sum, files) => sum + files.length, 0)}; outside a folder ` +
      `named by its workspace: ${strays.length}${strays.length ? ` (${strays.slice(0, 5).join(', ')})` : ''}; ` +
      `holding another workspace's marker: ${mixed.length}${mixed.length ? ` (${mixed.slice(0, 5).join(', ')})` : ''}`,
  )
}

// ---- f: a long write -------------------------------------------------------------------------

const LOCK_HEADS = 'SELECT 1 FROM machine_report_heads WHERE workspace_id = $1 FOR UPDATE'

async function reportLatencies(
  drivers: readonly WorkspaceDriver[],
  each: number,
  timeline?: { atMs: number; ms: number }[],
): Promise<number[]> {
  const latencies: number[] = []
  const origin = performance.now()
  await Promise.all(
    drivers.map(async (driver) => {
      for (let index = 0; index < each; index++) {
        const startedAt = performance.now()
        let ms: number
        try {
          ms = (await driver.daemon.report()).ms
        } catch {
          ms = Number.POSITIVE_INFINITY
        }
        latencies.push(ms)
        timeline?.push({ atMs: round(startedAt - origin), ms: round(ms) })
        await delay(100)
      }
    }),
  )
  return latencies
}

async function scenarioF(rig: Rig): Promise<void> {
  const { drivers } = rig
  const visited = drivers.slice(0, rig.options.visit)
  const baseline = await reportLatencies(visited.slice(5, 10), 10)
  number('f_report_ms_baseline', spread(baseline))
  // 1. A holds a write for 5 s; B's first connection on the same process meanwhile.
  const A = visited[0] as WorkspaceDriver
  const B = drivers[visited.length] as WorkspaceDriver
  const held = rig.audit.hold(LOCK_HEADS, [A.workspace.id], 5_000)
  await held.locked
  const heldAt = performance.now()
  const aWrite = A.daemon.report().then(
    (saved) => ({ ok: true, ms: saved.ms, at: performance.now() }),
    (error: Error) => ({ ok: false, ms: Number.NaN, at: performance.now(), error: error.message }),
  )
  await delay(300)
  const bStart = performance.now()
  const bVisit = await B.firstVisit().then(
    () => ({ ok: true, at: performance.now() }),
    (error: Error) => ({ ok: false, at: performance.now(), error: error.message }),
  )
  await held.done
  const aDone = await aWrite
  number('f_long_write', {
    heldMs: 5_000,
    aWriteMs: round(aDone.ms),
    aWriteOk: aDone.ok,
    bFirstVisitMs: round(bVisit.at - bStart),
    bDoneBeforeAWriteMs: round(aDone.at - bVisit.at),
    bDoneAfterHoldStartMs: round(bVisit.at - heldAt),
  })
  const sameProcess =
    (await liveWhere(rig)).get(A.workspace.id)?.[0]?.machine ===
    (await liveWhere(rig)).get(B.workspace.id)?.[0]?.machine
  check(
    'f',
    bVisit.ok && bVisit.at < aDone.at && sameProcess,
    `while A's write was held 5 s, B's first connection on the same machine process ` +
      `(${sameProcess ? 'same' : 'NOT the same'}) completed in ${round(bVisit.at - bStart)} ms, ` +
      `${round(aDone.at - bVisit.at)} ms before A's write was confirmed (${round(aDone.ms)} ms)` +
      ('error' in bVisit ? `; B failed: ${bVisit.error}` : ''),
  )
  // 2. Five workspaces each hold a write for 10 s; the others' write latency meanwhile.
  const holders = visited.slice(1, 6)
  const others = visited.slice(6)
  const holds = holders.map((driver) => rig.audit.hold(LOCK_HEADS, [driver.workspace.id], 10_000))
  await Promise.all(holds.map((hold) => hold.locked))
  const heldStart = performance.now()
  const heldWrites = holders.map((driver) =>
    driver.daemon.report().then(
      (saved) => ({ ok: true, ms: round(saved.ms), error: '' }),
      (error: Error) => ({
        ok: false,
        ms: round(performance.now() - heldStart),
        error: error.message.slice(0, 120),
      }),
    ),
  )
  const timeline: { atMs: number; ms: number }[] = []
  const during = await reportLatencies(others, 8, timeline)
  await Promise.all(holds.map((hold) => hold.done))
  number('f_held_writes', await Promise.all(heldWrites))
  number('f_report_ms_with_five_held', spread(during))
  number(
    'f_report_timeline_with_five_held',
    timeline.sort((a, b) => a.atMs - b.atMs),
  )
  const after = await reportLatencies(others, 5)
  number('f_report_ms_after', spread(after))
  check(
    'f',
    during.every((ms) => Number.isFinite(ms)),
    `five writers held 10 s each on the process: the others' ${during.length} writes all confirmed, ` +
      `median ${round(spreadOf(during).median)} ms, p95 ${round(spreadOf(during).p95)} ms, max ` +
      `${round(spreadOf(during).max)} ms (baseline median ${round(spreadOf(baseline).median)} ms; ` +
      'not limited by design: the number is the result)',
  )
}

const spreadOf = spread

// ---- g and h: a deploy and a death -----------------------------------------------------------

interface MoveFigures {
  readonly workspaceId: string
  readonly oldHolder: string
  /** The old holder's mark delete and link row delete, and the first 4503 a driver received. */
  readonly markClearedAt: number | undefined
  readonly linksDeletedAt: number | undefined
  readonly first4503At: number | undefined
  /** A confirmed child exit, recorded under the workspace's database lock. */
  readonly processExitedAt: number | undefined
  readonly processExitedSeq: number | undefined
  /** The next holder's mark write. */
  readonly newMarkAt: number | undefined
  readonly newMarkSeq: number | undefined
  readonly newHolder: string | undefined
}

/** For each workspace that left `oldHolder` after `since`: the order of its steps. */
function moves(
  rows: readonly AuditRow[],
  drivers: readonly WorkspaceDriver[],
  oldHolder: string,
  since: number,
): MoveFigures[] {
  return drivers.map((driver) => {
    const id = driver.workspace.id
    const mine = rows.filter((row) => row.workspaceId === id && row.atMs >= since)
    const cleared = mine.find((row) => row.what === 'mark-cleared' && row.holder === oldHolder)
    const exited = mine.find((row) => row.what === 'process-exited' && row.holder === oldHolder)
    const replaced = mine.find((row) => row.what === 'mark-replaced' && row.previous === oldHolder)
    const links = mine.filter((row) => row.what === 'link-deleted' && row.holder === oldHolder)
    const after = cleared?.seq ?? exited?.seq ?? replaced?.seq ?? 0
    const next = mine.find(
      (row) =>
        (row.what === 'mark-written' || row.what === 'mark-replaced') &&
        row.holder !== oldHolder &&
        row.seq >= after,
    )
    const closes = [...driver.daemon.closes, ...driver.client.closes]
      .filter((close) => close.code === 4503 && close.at >= since)
      .map((close) => close.at)
    return {
      workspaceId: id,
      oldHolder,
      markClearedAt: cleared?.atMs,
      linksDeletedAt: links.length ? Math.max(...links.map((row) => row.atMs)) : undefined,
      first4503At: closes.length ? Math.min(...closes) : undefined,
      processExitedAt: exited?.atMs,
      processExitedSeq: exited?.seq,
      newMarkAt: next?.atMs,
      newMarkSeq: next?.seq,
      newHolder: next?.holder ?? undefined,
    }
  })
}

async function scenarioG(rig: Rig): Promise<void> {
  const { drivers, cluster, router } = rig
  keepAlive(drivers, true)
  const writers = startWriters(drivers)
  await delay(3_000)
  const [old, other] = cluster.of('machine') as [HarnessProcess, HarnessProcess]
  const oldHolder = (await versionOf(old)).process.holderId
  const table = router.table()
  const moving = drivers.filter((driver) => table.get(driver.workspace.id) === old.name)
  const staying = drivers.filter((driver) => table.get(driver.workspace.id) !== old.name)
  number('g_workspaces', { onStopped: moving.length, onOther: staying.length })
  // THE DEPLOY: SIGTERM, and the router stops sending new dials there.
  const stopAt = Date.now()
  const stopping = old.stop()
  await rig.refreshPools()
  const end = await stopping
  const stoppedAt = Date.now()
  const served = await waitServed(rig, moving, stopAt, 120_000)
  number('g_deploy', {
    drainMs: stoppedAt - stopAt,
    cleanExit: end.code === 0 && !end.killed,
    allServedAfterStopMs: served.ms,
    unserved: served.unserved,
  })
  check(
    'g',
    served.unserved.length === 0 &&
      moving.every((driver) => served.on.get(driver.workspace.id) === other.name),
    `${moving.length - served.unserved.length}/${moving.length} workspaces of the stopped process work on ` +
      `${other.name}, the last ${served.ms} ms after the SIGTERM (it exited ${end.code}${end.killed ? ', killed' : ''})`,
  )
  const rows = await rig.audit.rows()
  const figures = moves(rows, moving, oldHolder, stopAt)
  const badOrder = figures.filter(
    (entry) =>
      entry.markClearedAt === undefined ||
      entry.linksDeletedAt === undefined ||
      entry.first4503At === undefined ||
      Math.max(entry.markClearedAt, entry.linksDeletedAt) > entry.first4503At,
  )
  const badHandOver = figures.filter(
    (entry) =>
      entry.newMarkAt === undefined ||
      entry.markClearedAt === undefined ||
      entry.newMarkAt < entry.markClearedAt,
  )
  number('g_order_ms', {
    closedBeforeSockets: spread(
      figures.flatMap((entry) =>
        entry.first4503At !== undefined && entry.markClearedAt !== undefined
          ? [entry.first4503At - Math.max(entry.markClearedAt, entry.linksDeletedAt ?? 0)]
          : [],
      ),
    ),
    gapBetweenHolders: spread(
      figures.flatMap((entry) =>
        entry.newMarkAt !== undefined && entry.markClearedAt !== undefined
          ? [entry.newMarkAt - entry.markClearedAt]
          : [],
      ),
    ),
  })
  check(
    'g',
    badOrder.length === 0,
    `the stopped process deleted its live-holder mark and its link rows before the first 4503 ` +
      `reached a client or daemon: ${moving.length - badOrder.length}/${moving.length}` +
      (badOrder.length ? ` (not: ${JSON.stringify(badOrder.slice(0, 3))})` : ''),
  )
  const ids = new Set(drivers.map((driver) => driver.workspace.id))
  const overlapping = overlaps(rows, ids)
  check(
    'g',
    badHandOver.length === 0 && overlapping.length === 0,
    `the new process wrote its live-holder mark after the old one's was deleted: ` +
      `${moving.length - badHandOver.length}/${moving.length}; live intervals that overlap: ${overlapping.length}` +
      (badHandOver.length ? ` (not: ${JSON.stringify(badHandOver.slice(0, 3))})` : '') +
      (overlapping.length ? ` (${overlapping.slice(0, 3).join('; ')})` : ''),
  )
  const passes = recoveryPassesBy(
    cluster.processes.filter((entry) => entry.kind === 'machine'),
    ids,
  )
  number('g_recovery_passes', Object.fromEntries(passes))
  check(
    'g',
    [...passes.values()].every((count) => count <= 1) && passes.size === 0,
    `recovery passes after the deploy: ${[...passes.values()].reduce((sum, n) => sum + n, 0)} ` +
      '(a clean drain leaves no effect running, so none is expected)',
  )
  // THE MOVE BACK: a new process, then half of them drained off the one that holds them.
  const fresh = await rig.startMachine()
  await rig.refreshPools()
  const back = moving.slice(0, Math.ceil(moving.length / 2))
  const drainAt = Date.now()
  const drained = await inBatches(back, 5, async (driver) => {
    const response = await operatorFetch(
      `${other.url}/operator/workspaces/${driver.workspace.id}/drain`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${rig.token}` },
      },
    )
    return response.status
  })
  const moved = await waitServed(rig, back, drainAt, 120_000)
  const otherHolder = (await versionOf(other)).process.holderId
  const backRows = await rig.audit.rows()
  const backFigures = moves(backRows, back, otherHolder, drainAt)
  const backBad = backFigures.filter(
    (entry) =>
      entry.markClearedAt === undefined ||
      entry.first4503At === undefined ||
      entry.markClearedAt > entry.first4503At ||
      entry.newMarkAt === undefined ||
      entry.newMarkAt < entry.markClearedAt,
  )
  const tableNow = router.table()
  check(
    'g',
    drained.every((status) => status === 200) &&
      moved.unserved.length === 0 &&
      back.every((driver) => moved.on.get(driver.workspace.id) === fresh.name) &&
      back.every((driver) => tableNow.get(driver.workspace.id) === fresh.name) &&
      backBad.length === 0 &&
      overlaps(backRows, ids).length === 0,
    `move back by drain: ${back.length} drained on ${other.name} (answers ${[...new Set(drained)].join(', ')}), ` +
      `${back.length - moved.unserved.length} served on ${fresh.name} after ${moved.ms} ms, the router's table ` +
      `names ${fresh.name} for ${back.filter((driver) => tableNow.get(driver.workspace.id) === fresh.name).length}; ` +
      `drain order and hand-over held for ${back.length - backBad.length}/${back.length}`,
  )
  await writers.stop()
  await readBack(rig, writers.logs, 'g')
  number('g_isolation', isolationTotals(drivers))
}

async function scenarioH(rig: Rig): Promise<void> {
  const { drivers, cluster } = rig
  keepAlive(drivers, true)
  const writers = startWriters(drivers)
  await delay(3_000)
  const [old, other] = cluster.of('machine') as [HarnessProcess, HarnessProcess]
  const oldHolder = (await versionOf(old)).process.holderId
  const table = rig.router.table()
  const moving = drivers.filter((driver) => table.get(driver.workspace.id) === old.name)
  number('h_workspaces', { onKilled: moving.length })
  const killAt = Date.now()
  old.killIntentionally('proof h: machine failover')
  await rig.audit.observeExit(oldHolder, old)
  await rig.refreshPools()
  const served = await waitServed(rig, moving, killAt, 120_000)
  number('h_death', { allServedAfterKillMs: served.ms, unserved: served.unserved })
  check(
    'h',
    served.unserved.length === 0 &&
      moving.every((driver) => served.on.get(driver.workspace.id) === other.name),
    `${moving.length - served.unserved.length}/${moving.length} workspaces of the killed process work on ` +
      `${other.name}, the last ${served.ms} ms after the SIGKILL`,
  )
  // The next load found the left-over rows, the pipe refused twice ('gone'), the rows went.
  const ids = new Set<string>(moving.map((driver) => driver.workspace.id))
  const takeOvers = new Map<string, string[]>()
  for (const record of other.records()) {
    if (record.msg !== 'rows of another process were left over: this load is an unclean end')
      continue
    const id = String(record.workspaceId)
    if (!ids.has(id) || record.holder !== oldHolder) continue
    takeOvers.set(id, [...(takeOvers.get(id) ?? []), String(record.why)])
  }
  const notGone = moving.filter((driver) => {
    const whys = takeOvers.get(driver.workspace.id) ?? []
    return whys.length !== 1 || whys[0] !== 'gone'
  })
  number('h_take_overs', Object.fromEntries(takeOvers))
  const rows = await rig.audit.rows(killAt)
  const leftAfter = await rig.audit.query<{ workspace_id: string; n: string | number }>(
    'SELECT workspace_id, count(*) AS n FROM machine_links WHERE holder = $1 GROUP BY workspace_id',
    [oldHolder],
  )
  const marksLeft = await rig.audit.query<{ workspace_id: string }>(
    'SELECT workspace_id FROM sync_feed WHERE live_holder = $1',
    [oldHolder],
  )
  check(
    'h',
    notGone.length === 0 && leftAfter.length === 0 && marksLeft.length === 0,
    `the new holder found the killed process's rows, asked it on the pipe and took over as 'gone' ` +
      `(refused twice) once per workspace: ${moving.length - notGone.length}/${moving.length}; the killed ` +
      `process's link rows left: ${leftAfter.length}, live holders left: ${marksLeft.length}` +
      (notGone.length
        ? ` (not: ${notGone
            .slice(0, 3)
            .map(
              (driver) =>
                `${driver.workspace.id}=${JSON.stringify(takeOvers.get(driver.workspace.id) ?? [])}`,
            )
            .join(', ')})`
        : ''),
  )
  const passes = recoveryPassesBy([other], ids)
  number('h_recovery_passes', Object.fromEntries(passes))
  const wrongPasses = moving.filter((driver) => passes.get(driver.workspace.id) !== 1)
  check(
    'h',
    wrongPasses.length === 0,
    `the recovery pass ran once per workspace of the killed process: ` +
      `${moving.length - wrongPasses.length}/${moving.length}`,
  )
  const figures = moves(rows, moving, oldHolder, killAt)
  const handOver = figures.filter(
    (entry) =>
      entry.newMarkSeq === undefined ||
      entry.processExitedSeq === undefined ||
      entry.newMarkSeq <= entry.processExitedSeq,
  )
  const allRows = await rig.audit.rows()
  const overlapping = overlaps(allRows, new Set(drivers.map((d) => d.workspace.id)))
  number('h_handover', figures)
  number('h_live_intervals', Object.fromEntries(liveIntervals(allRows)))
  number('h_overlaps', overlapping)
  check(
    'h',
    handOver.length === 0 && overlapping.length === 0,
    `the new holder wrote its mark after the killed process's confirmed exit: ` +
      `${moving.length - handOver.length}/${moving.length}; live intervals that overlap: ${overlapping.length}` +
      (handOver.length ? ` (not: ${JSON.stringify(handOver.slice(0, 3))})` : '') +
      (overlapping.length ? ` (${overlapping.slice(0, 3).join('; ')})` : ''),
  )
  await writers.stop()
  await readBack(rig, writers.logs, 'h')
  number('h_isolation', isolationTotals(drivers))
}

// ---- j: callers without a credential --------------------------------------------------------

async function scenarioJ(rig: Rig): Promise<void> {
  const member = rig.drivers[rig.drivers.length - 1] as WorkspaceDriver
  const before = await Promise.all(rig.cluster.of('machine').map(versionOf))
  const tableBefore = rig.router.table().size
  const since = Date.now()
  const scratch = { foreignRecords: 0, foreignBytes: 0, foreignDaemonFrames: 0 }
  const outcomes: Record<string, number> = {}
  const flood = inBatches(rig.bare, 20, async (workspace) => {
    const wrong = new FakeDaemon(
      { ...workspace, key: mintSigningKeyPair() },
      () => rig.router.url,
      scratch,
    )
    wrong.caller = '198.19.0.1'
    try {
      await wrong.connect()
      outcomes.linked = (outcomes.linked ?? 0) + 1
      await wrong.disconnect()
    } catch (error) {
      const text = (error as Error).message
        .replace(/^.*(not linked|handshake of \S+): /, '')
        .slice(0, 70)
      outcomes[text] = (outcomes[text] ?? 0) + 1
    }
  })
  await delay(500)
  const memberStart = performance.now()
  const visit = await member.firstVisit().then(
    () => ({ ok: true, error: '' }),
    (error: Error) => ({ ok: false, error: error.message }),
  )
  const memberMs = performance.now() - memberStart
  const floodStart = performance.now()
  await flood
  number('j_dials', {
    dials: rig.bare.length,
    floodMsAfterMember: round(performance.now() - floodStart),
    outcomes,
  })
  const after = await Promise.all(rig.cluster.of('machine').map(versionOf))
  const delta = (pick: (v: (typeof after)[number]) => number) =>
    after.reduce((sum, v) => sum + pick(v), 0) - before.reduce((sum, v) => sum + pick(v), 0)
  const bareIds = new Set<string>(rig.bare.map((workspace) => workspace.id))
  const marks = (await rig.audit.rows(since)).filter(
    (row) => bareIds.has(row.workspaceId) && row.what === 'mark-written',
  )
  const table = rig.router.table()
  const entries = [...table.keys()].filter((id) => bareIds.has(id))
  number('j_hosts', {
    liveLoadsDelta: delta((v) => v.process.liveHost?.loads ?? 0),
    dataLoadsDelta: delta((v) => v.process.dataHost.loads),
    refusals: after.map((v) => v.process.refusals ?? {}),
    routerTableBefore: tableBefore,
    routerTableAfter: table.size,
  })
  check(
    'j',
    visit.ok && (outcomes.linked ?? 0) === 0,
    `${rig.bare.length} dials with a wrong machine key for ${rig.bare.length} workspaces from one address: ` +
      `${outcomes.linked ?? 0} linked; meanwhile a member of another workspace connected from another address ` +
      `in ${round(memberMs)} ms${visit.ok ? '' : ` (FAILED: ${visit.error})`}`,
  )
  check(
    'j',
    marks.length === 0 && delta((v) => v.process.liveHost?.loads ?? 0) === 1,
    `live compositions built for the ${rig.bare.length}: ${marks.length} (live loads on the machine ` +
      `processes: +${delta((v) => v.process.liveHost?.loads ?? 0)}, the member's workspace)`,
  )
  check(
    'j',
    entries.length === 0,
    `router table entries for the ${rig.bare.length}: ${entries.length} (table ${tableBefore} → ${table.size})`,
  )
}

// ---- k: noisy neighbours ---------------------------------------------------------------------

/** A round trip of B's terminal: its daemon prints, the time until its client has the bytes. */
async function bytesRoundTrip(driver: WorkspaceDriver): Promise<number> {
  const before = driver.client.lastOwnBytesAt
  const started = performance.now()
  driver.daemon.print()
  await waitUntil(() => driver.client.lastOwnBytesAt > before, 'bytes', 10_000, 5).catch(
    () => undefined,
  )
  return driver.client.lastOwnBytesAt > before
    ? performance.now() - started
    : Number.POSITIVE_INFINITY
}

async function latencyOf(driver: WorkspaceDriver, rounds: number) {
  const report: number[] = []
  const request: number[] = []
  const bytes: number[] = []
  for (let index = 0; index < rounds; index++) {
    report.push(
      await driver.daemon.report().then(
        (saved) => saved.ms,
        () => Number.POSITIVE_INFINITY,
      ),
    )
    const started = performance.now()
    const answer = await driver.client.call('sessions.list', {}, 'query')
    request.push(answer.ok ? performance.now() - started : Number.POSITIVE_INFINITY)
    bytes.push(await bytesRoundTrip(driver))
    await delay(200)
  }
  return { reportMs: spread(report), requestMs: spread(request), bytesMs: spread(bytes) }
}

async function scenarioK(rig: Rig): Promise<void> {
  const { drivers } = rig
  const B = drivers[0] as WorkspaceDriver
  const machine = rig.cluster.of('machine')[0] as HarnessProcess
  // B was visited alone; the baseline.
  number('k_b_latency_alone', await latencyOf(B, 10))
  const others = drivers.slice(1)
  const failed = await visitAll(others)
  check(
    'k',
    failed.length === 0,
    `${others.length - failed.length}/${others.length} other workspaces visited on the same machine process`,
  )
  await delay(30_000)
  const live = (await versionOf(machine)).process.liveHost?.loaded ?? 0
  number('k_b_latency_with_idle', { liveOnProcess: live, ...(await latencyOf(B, 10)) })
  keepAlive(drivers, true)
  const bClosesBefore = B.client.closes.length + B.daemon.closes.length

  // THE WAKE-UP HUB: every LISTEN connection on the database ends at once.
  const listeners = await rig.audit.query<{ pid: number; application_name: string }>(
    "SELECT pid, application_name FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'listen%'",
  )
  const cutAt = Date.now()
  for (const listener of listeners) {
    await rig.audit.query('SELECT pg_terminate_backend($1)', [listener.pid])
  }
  const duringCut = await latencyOf(B, 5)
  const renamed = await B.client.rename()
  const feedOk = await B.client.feedHas(renamed, 30_000).then(
    () => true,
    () => false,
  )
  const C = drivers[1] as WorkspaceDriver
  C.client.wantsTerminal = false
  await C.client.archive()
  const parked = await waitUntil(
    () => [...C.daemon.commands.values()].some((command) => command.kind === 'session.park'),
    'the park reached the daemon',
    30_000,
    100,
  ).then(
    () => true,
    () => false,
  )
  const listenersAfter = await rig.audit.query<{ n: string | number }>(
    "SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'listen%'",
  )
  number('k_wake_up_reconnect', {
    listenersCut: listeners.length,
    listenersAfter: Number(listenersAfter[0]?.n ?? 0),
    ...duringCut,
    renameOnFeed: feedOk,
    machineCommandDelivered: parked,
    sinceCutMs: Date.now() - cutAt,
  })
  check(
    'k',
    feedOk &&
      parked &&
      Number.isFinite(duringCut.reportMs.max) &&
      Number.isFinite(duringCut.requestMs.max),
    `after every LISTEN connection (${listeners.length}) was cut: B's writes, requests and bytes went on ` +
      `(report p95 ${duringCut.reportMs.p95} ms, request p95 ${duringCut.requestMs.p95} ms, bytes p95 ` +
      `${duringCut.bytesMs.p95} ms); a rename reached B's feed: ${feedOk}; a machine command reached its daemon: ${parked}`,
  )

  // 300 SILENT SOCKETS OF A: they open `/client` and never say hello.
  const A = drivers[2] as WorkspaceDriver
  const silent: {
    opened: boolean
    refused: string | undefined
    closed: { code: number; at: number } | undefined
  }[] = []
  const sockets: WebSocket[] = []
  const silentAt = Date.now()
  await inBatches(
    Array.from({ length: 300 }, (_, index) => index),
    30,
    async () => {
      const entry: (typeof silent)[number] = {
        opened: false,
        refused: undefined,
        closed: undefined,
      }
      silent.push(entry)
      const socket = new WebSocket(
        liveDial(`${rig.router.url.replace(/^http/, 'ws')}/client?cap=${CAP_SYNC_HTTP_V1}`),
        {
          headers: {
            [WORKSPACE_ID_HEADER]: A.workspace.id,
            cookie: A.client.cookie,
            [CALLER_HEADER]: A.client.caller,
          },
          perMessageDeflate: false,
        },
      )
      sockets.push(socket)
      socket.on('error', () => {})
      socket.once('close', (code) => {
        entry.closed = { code, at: Date.now() }
      })
      await new Promise<void>((resolve) => {
        socket.once('open', () => {
          entry.opened = true
          resolve()
        })
        socket.once('unexpected-response', (_request, response) => {
          entry.refused = String(response.statusCode)
          resolve()
        })
        socket.once('close', () => resolve())
      })
    },
  )
  const duringSilent = await latencyOf(B, 5)
  await delay(40_000)
  const silentCloses: Record<string, number> = {}
  for (const entry of silent) {
    const key =
      entry.refused !== undefined
        ? `refused ${entry.refused}`
        : entry.closed
          ? `closed ${entry.closed.code}`
          : entry.opened
            ? 'still open'
            : 'no answer'
    silentCloses[key] = (silentCloses[key] ?? 0) + 1
  }
  for (const socket of sockets) socket.terminate()
  number('k_silent_sockets', {
    outcomes: silentCloses,
    sinceOpenMs: Date.now() - silentAt,
    bDuring: duringSilent,
  })
  const bCloses = B.client.closes.length + B.daemon.closes.length - bClosesBefore

  // A COMMIT APPLICATION THAT THROWS, in workspace D on the same process.
  const D = drivers[3] as WorkspaceDriver
  const faultAt = Date.now()
  await machine.faultCommit(D.workspace.id)
  const dWrite = D.daemon.report().then(
    () => 'confirmed',
    (error: Error) => `not confirmed: ${error.message.slice(0, 80)}`,
  )
  const duringFault = await latencyOf(B, 5)
  const dServed = await waitServed(rig, [D], faultAt, 60_000)
  const faultRows = (await rig.audit.rows(faultAt)).filter(
    (row) => row.workspaceId === D.workspace.id,
  )
  const unhealthy = machine
    .records()
    .filter(
      (record) =>
        /unhealthy|commit application|fault/i.test(
          `${record.msg} ${JSON.stringify(record.err ?? '')}`,
        ) && String(record.workspaceId ?? '') === D.workspace.id,
    )
    .map((record) => String(record.msg))
  number('k_commit_fault', {
    dWrite: await dWrite,
    dAudit: faultRows.map(
      (row) => `${row.what} ${rig.holders.get(row.holder ?? '') ?? row.holder}`,
    ),
    dServedAgainMs: dServed.ms,
    dCloses: [...D.client.closes, ...D.daemon.closes]
      .filter((close) => close.at >= faultAt)
      .map((close) => close.code),
    logLines: [...new Set(unhealthy)].slice(0, 5),
    bDuring: duringFault,
  })
  // Drained: its sockets were closed 4503 after the fault. Loaded again: a live-holder mark of a
  // load after the fault (an unhealthy store cannot delete its own mark on close, so the reload
  // by the same process replaces it rather than writing it new).
  const dDrained = [...D.client.closes, ...D.daemon.closes].some(
    (close) => close.at >= faultAt && close.code === 4503,
  )
  const dReloaded =
    dDrained &&
    faultRows.some((row) => row.what === 'mark-written' || row.what === 'mark-replaced') &&
    dServed.unserved.length === 0
  const bClosesAll = B.client.closes.length + B.daemon.closes.length - bClosesBefore
  const bystanders = drivers.filter(
    (driver) => driver !== A && driver !== D && driver !== B && driver !== C,
  )
  const bystanderCloses = bystanders.filter((driver) =>
    [...driver.client.closes, ...driver.daemon.closes].some((close) => close.at >= cutAt),
  )
  check(
    'k',
    bCloses === 0 && bystanderCloses.length === 0 && Number.isFinite(duringSilent.reportMs.max),
    `300 silent sockets of A (${JSON.stringify(silentCloses)}): B's sockets ended ${bCloses}, other ` +
      `workspaces' sockets ended ${bystanderCloses.length}; B's report p95 meanwhile ${duringSilent.reportMs.p95} ms`,
  )
  check(
    'k',
    dReloaded && bClosesAll === 0 && Number.isFinite(duringFault.reportMs.max),
    `a commit application made to throw in D: D drained and loaded again (${dReloaded}), served again ` +
      `after ${dServed.ms} ms; B on the same process kept working (sockets ended ${bClosesAll}, report p95 ` +
      `${duringFault.reportMs.p95} ms)`,
  )
}

// ---- l: two machine processes on one workspace for a moment ---------------------------------

/** Whether the workspace's own machine reads online in `machines.list` (through the api pool). */
async function machineOnline(driver: WorkspaceDriver): Promise<boolean | string> {
  const answer = await driver.client.call('machines.list', undefined, 'query')
  if (!answer.ok) return `${answer.status} ${answer.code}`
  const listed = ((answer.value ?? []) as unknown[]).find(
    (row) => (row as { id?: string }).id === driver.workspace.machineId,
  ) as { online?: boolean } | undefined
  return listed?.online ?? 'not listed'
}

async function scenarioL(rig: Rig): Promise<void> {
  const { drivers, router, cluster } = rig
  const [m0, m1] = cluster.of('machine') as [HarnessProcess, HarnessProcess]
  const h0 = (await versionOf(m0)).process.holderId
  const report: Record<string, unknown> = {}
  const writers = startWriters(drivers.filter((_, index) => index >= 4))

  // l1: the router sends A's client to m1 while A's daemon is on m0.
  const A = drivers[0] as WorkspaceDriver
  router.pin(A.workspace.id, m0.name)
  await A.firstVisit()
  const correctionsBefore = router.stats().corrections['held elsewhere'] ?? 0
  router.pin(A.workspace.id, m1.name)
  await A.client.disconnect()
  const l1Start = performance.now()
  const first = await A.client.openSockets().then(
    () => 'opened',
    (error: Error) => error.message.slice(0, 200),
  )
  const tableAfter = router.table().get(A.workspace.id)
  const second =
    first === 'opened'
      ? 'n/a'
      : await A.client.openSockets().then(
          () => 'opened',
          (error: Error) => error.message.slice(0, 200),
        )
  await A.client.attach().catch(() => undefined)
  report.l1 = {
    firstAnswer: first,
    routerEntryAfter: tableAfter,
    secondAnswer: second,
    correctedInMs: round(performance.now() - l1Start),
    corrections: (router.stats().corrections['held elsewhere'] ?? 0) - correctionsBefore,
    liveOn: (await liveWhere(rig)).get(A.workspace.id),
  }
  check(
    'l',
    /^closed 4504/.test(first) && tableAfter === m0.name && second === 'opened',
    `l1: ${m1.name} refused A's client (${first.slice(0, 80)}); the router corrected its entry to ${tableAfter}; the client opened there`,
  )

  // l2: A held with only client sockets on m1; a daemon dial to m0.
  const B = drivers[1] as WorkspaceDriver
  router.pin(B.workspace.id, m1.name)
  await B.client.signIn()
  await B.client.openSockets()
  router.pin(B.workspace.id, m0.name)
  const l2Start = performance.now()
  const daemonFirst = await B.daemon.connect().then(
    () => 'linked',
    (error: Error) => error.message.slice(0, 200),
  )
  const daemonSecond =
    daemonFirst === 'linked'
      ? 'n/a'
      : await B.daemon.connect().then(
          () => 'linked',
          (error: Error) => error.message.slice(0, 200),
        )
  report.l2 = {
    daemonFirst,
    daemonSecond,
    routerEntryAfter: router.table().get(B.workspace.id),
    ms: round(performance.now() - l2Start),
    liveOn: (await liveWhere(rig)).get(B.workspace.id),
  }
  check(
    'l',
    B.daemon.linked &&
      router.table().get(B.workspace.id) === m1.name &&
      performance.now() - l2Start < 5_000,
    `l2: client-only holder ${m1.name}: daemon retry ${daemonSecond}; router entry ` +
      `${router.table().get(B.workspace.id)}; linked ${B.daemon.linked}`,
  )

  // l3: two first dials at the same instant, straight to the two processes.
  const C = drivers[2] as WorkspaceDriver
  await C.client.signIn()
  let clientTarget = router.url
  let daemonTarget = m0.url
  const direct = new WorkspaceDriver(
    C.workspace,
    () => daemonTarget,
    () => clientTarget,
  )
  direct.client.cookie = C.client.cookie
  direct.client.feedUrl = () => router.url
  const forwarded = { 'x-forwarded-for': C.client.caller, 'x-forwarded-proto': 'https' }
  direct.daemon.extraHeaders = forwarded
  direct.client.extraHeaders = forwarded
  clientTarget = m1.url
  const raceAt = Date.now()
  const [daemonRace, clientRace] = await Promise.all([
    direct.daemon.connect().then(
      () => 'linked',
      (error: Error) => error.message.slice(0, 200),
    ),
    direct.client.openSockets().then(
      () => 'opened',
      (error: Error) => error.message.slice(0, 200),
    ),
  ])
  // A daemon refused by the race redials as it does after a 4504: through the router.
  daemonTarget = router.url
  direct.daemon.extraHeaders = {}
  let daemonRedial = 'not needed'
  for (let tries = 0; daemonRace !== 'linked' && tries < 4; tries++) {
    await delay(500)
    daemonRedial = await direct.daemon.connect().then(
      () => `linked on try ${tries + 1}`,
      (error: Error) => error.message.slice(0, 200),
    )
    if (daemonRedial.startsWith('linked')) break
  }
  await delay(2_000)
  const attach = direct.client.socketOpen
    ? await direct.client.attachOnce(C.workspace.sessionId)
    : undefined
  direct.daemon.print()
  await delay(1_000)
  const bytesSeen = direct.client.lastOwnBytesAt > raceAt
  // An effect of C now: archive (a machine command for the daemon).
  clientTarget = router.url
  const archived = await direct.client.call(
    'sessions.setArchived',
    { sessionId: C.workspace.sessionId, archived: true },
    'mutation',
  )
  await delay(5_000)
  const parks = [...direct.daemon.commands.values()].filter(
    (command) => command.kind === 'session.park',
  )
  const l3Where = await liveWhere(rig)
  report.l3 = {
    daemonRace,
    clientRace,
    daemonRedial,
    attachAnswer: attach?.type ?? 'none',
    clientGotDaemonBytes: bytesSeen,
    archive: archived.ok ? 'answered' : archived.text,
    parkCommands: parks.length,
    parkDeliveries: parks.reduce((sum, command) => sum + command.count, 0),
    liveOn: l3Where.get(C.workspace.id),
    marks: (await rig.audit.rows(raceAt))
      .filter((row) => row.workspaceId === C.workspace.id)
      .map((row) => `${row.what} ${rig.holders.get(row.holder ?? '') ?? row.holder}`),
  }
  // How long until one process holds C: its client goes, as a client app closed would.
  await direct.client.disconnect()
  const oneAt = performance.now()
  const oneMs = await waitUntil(
    async () => ((await liveWhere(rig)).get(C.workspace.id) ?? []).length <= 1,
    'one process holds C',
    120_000,
    500,
  ).catch(() => Number.NaN)
  ;(report.l3 as Record<string, unknown>).oneHolderAfterClientClosedMs = Number.isNaN(oneMs)
    ? 'not within 120 s'
    : round(performance.now() - oneAt)
  await direct.daemon.disconnect()

  // l4: m0 stopped (SIGSTOP) for 35 s while it holds D.
  const D = drivers[3] as WorkspaceDriver
  router.pin(D.workspace.id, m0.name)
  await D.firstVisit()
  keepAlive([D], true)
  const dWriters = startWriters([D])
  await delay(2_000)
  const stopAt = Date.now()
  m0.signal('SIGSTOP')
  // R8: the router takes the stalled process out of its pool; the drivers' heartbeats time out.
  router.setPools({
    machines: [{ name: m1.name, url: m1.url, holderId: (await versionOf(m1)).process.holderId }],
    apis: cluster.of('api').map((api) => ({ name: api.name, url: api.url })),
    syncs: cluster.of('sync').map((sync) => ({ name: sync.name, url: sync.url })),
  })
  D.daemon.drop()
  D.client.drop()
  const linkedOnM1 = await waitUntil(
    async () =>
      ((await operatorOf(m1, rig.token)).workspaces.find(
        (entry) => entry.workspaceId === D.workspace.id,
      )?.live?.daemonLinks ?? 0) > 0,
    'D linked on m1',
    40_000,
    500,
  ).then(
    (ms) => ms,
    () => Number.NaN,
  )
  const stoppedFor = Date.now() - stopAt
  await delay(Math.max(0, 35_000 - stoppedFor))
  m0.signal('SIGCONT')
  const contAt = Date.now()
  await delay(10_000)
  const m0View = await operatorOf(m0, rig.token).catch((error: Error) => ({ error: error.message }))
  // m0 woke with D's daemon socket long dead and logged a detach: does D's machine still read
  // online through the api pool (m1 holds its link)?
  const dMachineOnline = await machineOnline(D)
  const dOnM0 =
    'workspaces' in m0View
      ? m0View.workspaces.find((entry) => entry.workspaceId === D.workspace.id)
      : undefined
  const oneHolderMs = await waitUntil(
    async () => ((await liveWhere(rig)).get(D.workspace.id) ?? []).length <= 1,
    'one process holds D',
    120_000,
    500,
  ).then(
    () => round(Date.now() - contAt),
    () => Number.NaN,
  )
  C.client.wantsTerminal = false
  D.client.wantsTerminal = false
  const dArchive = await D.client.archive().then(
    () => 'answered',
    (error: Error) => error.message.slice(0, 120),
  )
  await delay(5_000)
  const dParks = [...D.daemon.commands.values()].filter(
    (command) => command.kind === 'session.park',
  )
  await dWriters.stop()
  report.l4 = {
    linkedOnM1AfterStopMs: linkedOnM1,
    takeOverLog: m1
      .records()
      .filter(
        (record) =>
          String(record.workspaceId) === D.workspace.id &&
          /holder|left over|timeouts/.test(String(record.msg)),
      )
      .map((record) => `${record.msg} ${record.why ?? ''} ${record.silentMs ?? ''}`.trim())
      .slice(0, 8),
    m0AfterContinue: dOnM0 ?? ('error' in m0View ? m0View.error : 'not listed'),
    dMachineOnlineAfterContinue: dMachineOnline,
    dMachineOnlineAtEnd: await machineOnline(D),
    oneHolderAfterContinueMs: oneHolderMs,
    clientCloses: D.client.closes
      .filter((close) => close.at >= stopAt)
      .map((close) => `${close.code} ${close.reason}`),
    daemonCloses: D.daemon.closes
      .filter((close) => close.at >= stopAt)
      .map((close) => `${close.code} ${close.reason}`),
    failedOpens: D.client.failedOpens.slice(-5),
    archive: dArchive,
    parkCommands: dParks.length,
    parkDeliveries: dParks.reduce((sum, command) => sum + command.count, 0),
    recoveryPasses: Object.fromEntries(recoveryPassesBy([m0, m1], new Set([D.workspace.id]))),
    audit: (await rig.audit.rows(stopAt))
      .filter((row) => row.workspaceId === D.workspace.id)
      .map(
        (row) =>
          `${round(row.atMs - stopAt)} ms ${row.what} ${rig.holders.get(row.holder ?? '') ?? row.holder}`,
      ),
  }
  await readBack(rig, dWriters.logs, 'l4')
  number('l', report)
  void h0
  await writers.stop()
  await readBack(rig, writers.logs, 'l')
  const isolation = isolationTotals(drivers)
  number('l_isolation', isolation)
  const crashed = cluster.processes.filter((entry) => !entry.running() && entry.kind !== 'machine')
  check(
    'l',
    isolation.foreignRecords + isolation.foreignBytes + isolation.foreignDaemonFrames === 0 &&
      crashed.length === 0 &&
      m0.running() &&
      m1.running(),
    `no data of another workspace seen (${JSON.stringify(isolation)}); no process ended ` +
      `(${cluster.processes.filter((entry) => entry.running()).length} running)`,
  )
}

// ---- entry ---------------------------------------------------------------------------------

export function flag(name: string): string | undefined {
  const prefix = `--${name}=`
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length)
}

const SCENARIOS: Record<
  string,
  { options: (n: number | undefined, root: string) => RigOptions; run: (rig: Rig) => Promise<void> }
> = {
  pairing: {
    options: (n, root) => ({
      workspaces: n ?? 2,
      machines: 1,
      apis: 1,
      root,
      pairing: (index) => (index % 2 === 0 ? 'offline' : 'api'),
    }),
    run: async (rig) => {
      for (const source of ['offline', 'api']) {
        const drivers = rig.drivers.filter(({ workspace }) => workspace.pairing?.source === source)
        const linked = drivers.filter((driver) => driver.daemon.linked).length
        check(
          'pairing',
          linked > 0 && linked === drivers.length,
          `${linked}/${drivers.length} machines linked with their key after pairing (${source})`,
        )
      }
      for (const api of rig.cluster.of('api')) {
        const { process } = await versionOf(api)
        check(
          'pairing',
          process.registriesConstructed === 0 && process.liveHost === null,
          `${api.name} built no registry and has no live host`,
        )
      }
    },
  },
  c: {
    options: (n, root) => ({ workspaces: n ?? 50, machines: 2, apis: 2, root }),
    run: (rig) => scenarioC(rig, 20),
  },
  d: {
    options: (n, root) => ({ workspaces: n ?? 10, machines: 2, apis: 2, root, sameIds: true }),
    run: scenarioD,
  },
  f: {
    options: (n, root) => ({
      workspaces: (n ?? 12) + 1,
      visit: n ?? 12,
      machines: 1,
      apis: 2,
      root,
    }),
    run: scenarioF,
  },
  g: {
    options: (n, root) => ({ workspaces: n ?? 50, machines: 2, apis: 2, root }),
    run: scenarioG,
  },
  h: {
    options: (n, root) => ({ workspaces: n ?? 50, machines: 2, apis: 2, root }),
    run: scenarioH,
  },
  j: {
    options: (n, root) => ({
      workspaces: 11,
      visit: 10,
      bare: n ?? 600,
      machines: 2,
      apis: 2,
      root,
    }),
    run: scenarioJ,
  },
  k: {
    options: (n, root) => ({
      workspaces: n ?? 200,
      visit: 1,
      machines: 1,
      apis: 2,
      root,
      machineEnv: { [FAULTS_ENV]: '1' },
    }),
    run: scenarioK,
  },
  l: {
    options: (_n, root) => ({ workspaces: 6, visit: 0, machines: 2, apis: 2, root }),
    run: async (rig) => {
      const failed = await visitAll(rig.drivers.slice(4))
      check('setup', failed.length === 0, `bystanders visited: ${2 - failed.length}/2`)
      await scenarioL(rig)
    },
  },
}

if (import.meta.main) {
  const scenario = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? ''
  const entry = SCENARIOS[scenario]
  if (!entry) {
    console.error(
      `usage: proof.ts <${Object.keys(SCENARIOS).join('|')}> [--workspaces=N] [--out=…]`,
    )
    process.exit(2)
  }
  const out = flag('out') ?? mkdtempSync(join(tmpdir(), 'many-workspaces-proof-'))
  mkdirSync(out, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'mw-'))
  const started = Date.now()
  const n = flag('workspaces')
  let crashed: unknown
  let rig: Rig | undefined
  try {
    rig = await startRig(entry.options(n === undefined ? undefined : Number(n), root))
    await entry.run(rig)
  } catch (error) {
    crashed = error
    check(scenario, false, `the run stopped: ${(error as Error).stack ?? String(error)}`)
  } finally {
    if (rig)
      await stopRig(rig).catch((error: Error) => check('end', false, `stop: ${error.message}`))
  }
  number('run_ms', Date.now() - started)
  const passed = writeResult(out, scenario)
  const ok = crashed === undefined && passed
  if (ok) rmSync(root, { recursive: true, force: true })
  else console.log(`logs kept in ${root}`)
  console.log(
    `${ok ? 'ALL PASSED' : 'FAILED'}: scenario ${scenario}; result in ${join(out, 'result.json')}`,
  )
  process.exit(ok ? 0 : 1)
}
