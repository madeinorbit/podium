/**
 * THE MANY-WORKSPACE HARNESS, ONE COMMAND (POD-8183; design POD-8084, task 8a).
 *
 *   bun --conditions=@podium/source apps/server/src/test-support/many-workspaces/run.ts \
 *     [hosted|self-hosted] [--workspaces=50] [--machines=2] [--apis=2] [--commands=20] \
 *     [--idle-ms=<server idle time>] [--out=<folder>]
 *
 * `hosted` (the default) starts the hosted shape (cluster.ts) behind the test router (router.ts),
 * provisions the workspaces (provision.ts), drives them (driver.ts) and runs, in order:
 *
 * - a. Steady: every workspace's first visit; every client sees only its own workspace's
 *   records and its own daemon's bytes (counted); every api process built no registry.
 * - b. Machine commands: for `--commands` workspaces a `session.park` command row is created
 *   through the api pool (the session archived); each reaches its own daemon once, through the
 *   machine process that holds its link; the worker-only process served none of them.
 * - measurements of an idle live workspace with one daemon (during e's idle wait).
 * - e. Load and drop: half the workspaces disconnect; after the idle time each machine process's
 *   `/version` and operator route show them gone; they come back and work; no recovery pass ran.
 * - the full restart of the machine pool: every daemon and client redials; time until all are
 *   served again. Scenario i of POD-8096 rides it (run it with `--workspaces=200`): the loads
 *   running at once on each new process (sampled from `/version`) never exceed its gate; no
 *   workspace was loaded twice (the database's audit, audit.ts); every `workspace_loading`
 *   answer was retried and none ended in an error a person sees; the longest event-loop stall of
 *   each process against POD-8180's bounds (4 s: two timed-out holder calls; 30 s: a take-over).
 *
 * `self-hosted` is scenario m: one ordinary self-hosted server (SQLite, no role named) through the
 * same driver with one workspace, and the start time as POD-8101's report measured it.
 *
 * It prints `PASS <scenario>: …` and `FAIL <scenario>: …` lines and `NUMBER <name> <value>` lines,
 * writes everything to `<out>/result.json`, and stops every process (asserted: none left). The
 * exit code is 0 when every check passed.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { OperatorWorkspaceFigures } from '../../operator-routes'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { DatabaseAudit, liveLoads } from './audit'
import { Cluster, type HarnessProcess, startDatabase } from './cluster'
import { CALLER_HEADER, WorkspaceDriver } from './driver'
import {
  check,
  checks,
  hardware,
  inBatches,
  loopMinutes,
  number,
  type OperatorView,
  operatorOf,
  recoveryPasses,
  round,
  spread,
  versionOf,
  waitUntil,
  writeResult,
} from './figures'
import { type ProvisionedWorkspace, provisionWorkspaces } from './provision'
import { TestRouter } from './router'
import { START_PROBE_ENV, STATEMENT_FIGURES_ENV } from './server-root'

// ---- the hosted run ------------------------------------------------------------------------

interface HostedOptions {
  readonly workspaces: number
  readonly machines: number
  readonly apis: number
  readonly commands: number
  readonly idleMs: number | undefined
  readonly root: string
}

async function hostedRun(options: HostedOptions): Promise<void> {
  const token = randomBytes(24).toString('hex')
  number('hardware', hardware())
  const database = await startDatabase()
  number('migrate_ms', round(database.migrateMs))
  const audit = await DatabaseAudit.install(database.url)
  const cluster = new Cluster(
    {
      root: options.root,
      operatorToken: token,
      ...(options.idleMs === undefined ? {} : { idleDropMs: options.idleMs }),
    },
    database.url,
  )
  // One caller address per driver (router.ts): the sign-in limit per address waits no more.
  const router = new TestRouter({ callerHeader: CALLER_HEADER })
  const run = Date.now().toString(36)
  const ids = Array.from(
    { length: options.workspaces },
    (_, index) => `mw_${run}_${String(index).padStart(3, '0')}`,
  )
  let drivers: WorkspaceDriver[] = []
  try {
    const provisionStart = performance.now()
    const workspaces = await provisionWorkspaces(database.url, ids, {
      vaultKeyFile: cluster.vaultKeyFile,
    })
    number('provision_ms', round(performance.now() - provisionStart))

    // ACCEPTANCE 1: the shape.
    for (let index = 0; index < options.machines; index++) await cluster.start('machine')
    for (let index = 0; index < options.apis; index++) await cluster.start('api')
    await cluster.start('sync')
    await cluster.start('worker')
    const pools = async () => ({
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
    const shape = await Promise.all(
      cluster.processes.map(async (entry) => ({
        name: entry.name,
        kind: entry.kind,
        live: entry.kind === 'sync' ? null : (await versionOf(entry)).process.liveHost !== null,
        spawnToReadyMs: round(entry.spawnToReadyMs),
      })),
    )
    number('processes', shape)
    check(
      '1',
      shape.every((entry) =>
        entry.kind === 'machine'
          ? entry.live === true
          : entry.kind === 'sync'
            ? true
            : entry.live === false,
      ),
      `${shape.length} processes (${options.machines} machine, ${options.apis} api, sync, worker); ` +
        'only the machine processes have a live host, so none runs api and machine together',
    )

    // SCENARIO A: every workspace's first visit.
    const url = () => router.url
    drivers = workspaces.map((workspace) => new WorkspaceDriver(workspace, url))
    const visitStart = performance.now()
    const visits = await inBatches(drivers, 10, async (driver) => {
      const started = performance.now()
      try {
        await driver.firstVisit()
        // The waits for the sign-in limit per address are the harness's one address, not load.
        return {
          ok: true as const,
          ms: performance.now() - started - driver.client.signInWaitMs,
        }
      } catch (error) {
        return { ok: false as const, error: (error as Error).message, id: driver.workspace.id }
      }
    })
    number('a_first_visits_ms', round(performance.now() - visitStart))
    number('a_sign_in_limit_waits', {
      waits: drivers.reduce((sum, driver) => sum + driver.client.signInWaits, 0),
      waitedMs: drivers.reduce((sum, driver) => sum + driver.client.signInWaitMs, 0),
    })
    const failed = visits.filter((visit) => !visit.ok)
    check(
      'a',
      failed.length === 0,
      `${visits.length - failed.length}/${visits.length} first visits done (daemon link, sign-in, ` +
        `/client, /feed, attach, marked bytes, rename through the api pool, read back)` +
        (failed.length ? `; failed: ${JSON.stringify(failed.slice(0, 5))}` : ''),
    )
    number('a_first_visit_ms', spread(visits.flatMap((visit) => (visit.ok ? [visit.ms] : []))))
    // Every client prints once more, so each sees bytes after all are attached.
    const since = Date.now()
    for (const driver of drivers) driver.daemon.print()
    await Promise.all(
      drivers.map((driver) => driver.client.ownBytes(since, 15_000).catch(() => undefined)),
    )
    const isolation = drivers.reduce(
      (sum, driver) => ({
        foreignRecords: sum.foreignRecords + driver.isolation.foreignRecords,
        foreignBytes: sum.foreignBytes + driver.isolation.foreignBytes,
        foreignDaemonFrames: sum.foreignDaemonFrames + driver.isolation.foreignDaemonFrames,
      }),
      { foreignRecords: 0, foreignBytes: 0, foreignDaemonFrames: 0 },
    )
    number('a_isolation', isolation)
    const ownBytes = drivers.filter((driver) => driver.client.lastOwnBytesAt >= since).length
    check(
      'a',
      isolation.foreignRecords === 0 &&
        isolation.foreignBytes === 0 &&
        isolation.foreignDaemonFrames === 0,
      `records or bytes of another workspace seen: ${isolation.foreignRecords} in client ` +
        `frames and bodies, ${isolation.foreignBytes} in terminal bytes, ` +
        `${isolation.foreignDaemonFrames} in daemon frames`,
    )
    check(
      'a',
      ownBytes === drivers.length,
      `${ownBytes}/${drivers.length} clients got their own daemon's marked bytes`,
    )
    const apiTotals = await Promise.all(cluster.of('api').map(versionOf))
    check(
      'a',
      apiTotals.every((totals) => totals.process.registriesConstructed === 0),
      `registriesConstructed on the api processes: ${apiTotals
        .map((totals) => totals.process.registriesConstructed)
        .join(', ')}`,
    )
    const table = router.table()
    const perMachine: Record<string, number> = {}
    for (const target of table.values()) perMachine[target] = (perMachine[target] ?? 0) + 1
    number('a_workspaces_per_machine_process', perMachine)
    number('router', router.stats())
    // Each workspace is live in exactly the machine process the router's table names.
    const liveWhere = new Map<string, string[]>()
    const operatorViews = new Map<string, OperatorView>()
    for (const machine of cluster.of('machine')) {
      const view = await operatorOf(machine, token)
      operatorViews.set(machine.name, view)
      for (const figures of view.workspaces) {
        if (figures.live === null) continue
        liveWhere.set(figures.workspaceId, [
          ...(liveWhere.get(figures.workspaceId) ?? []),
          machine.name,
        ])
      }
    }
    const misplaced = ids.filter((id) => {
      const where = liveWhere.get(id) ?? []
      return where.length !== 1 || where[0] !== table.get(id)
    })
    check(
      'a',
      misplaced.length === 0,
      `every workspace live in exactly one machine process, the router's: ${
        ids.length - misplaced.length
      }/${ids.length}${misplaced.length ? ` (not: ${misplaced.slice(0, 5).join(', ')})` : ''}`,
    )
    const loads = [...operatorViews.values()].flatMap((view) =>
      view.workspaces.flatMap((figures) =>
        figures.live?.loadMs == null ? [] : [figures.live.loadMs],
      ),
    )
    const dataLoads = [...operatorViews.values()].flatMap((view) =>
      view.workspaces.flatMap((figures) =>
        figures.data?.loadMs == null ? [] : [figures.data.loadMs],
      ),
    )
    number('load_ms_live_first', spread(loads))
    number('load_ms_data_first', spread(dataLoads))
    number(
      'loop_delay_steady',
      Object.fromEntries(
        [...operatorViews].map(([name, view]) => [name, view.process.loopDelayMs]),
      ),
    )
    number('pg_connections_steady', await database.connections())

    // SCENARIO B: machine commands created through the api pool.
    const commanded = drivers.slice(0, Math.min(options.commands, drivers.length))
    const worker = cluster.of('worker')[0] as HarnessProcess
    const workerBefore = await versionOf(worker)
    const archived = await inBatches(commanded, 10, async (driver) => {
      try {
        await driver.client.archive()
        return true
      } catch (error) {
        console.log(`archive of ${driver.workspace.id}: ${(error as Error).message}`)
        return false
      }
    })
    for (const driver of commanded) driver.client.wantsTerminal = false
    const parkOf = (driver: WorkspaceDriver) =>
      [...driver.daemon.commands.values()].filter((command) => command.kind === 'session.park')
    const deliveredIn = await waitUntil(
      () => commanded.every((driver) => parkOf(driver).length > 0),
      'every park reached its daemon',
      60_000,
      100,
    ).catch(() => Number.NaN)
    number('b_delivery_wait_ms', deliveredIn)
    // Anything sent twice would have arrived by now.
    await delay(5_000)
    const once = commanded.filter((driver) => {
      const parks = parkOf(driver)
      return parks.length === 1 && parks[0]?.count === 1
    })
    check(
      'b',
      archived.every(Boolean) && once.length === commanded.length,
      `${commanded.length} archives through the api pool (${archived.filter(Boolean).length} ` +
        `answered); ${once.length}/${commanded.length} daemons got exactly one session.park, once`,
    )
    // Through the machine process holding the link: the daemon's socket goes through the
    // router's entry, and that process's operator route has the link.
    const holders = new Map<string, OperatorView>()
    for (const machine of cluster.of('machine')) {
      holders.set(machine.name, await operatorOf(machine, token))
    }
    const viaHolder = commanded.filter((driver) => {
      const target = router.table().get(driver.workspace.id)
      const figures = target
        ? holders.get(target)?.workspaces.find((entry) => entry.workspaceId === driver.workspace.id)
        : undefined
      return (figures?.live?.daemonLinks ?? 0) === 1
    })
    check(
      'b',
      viaHolder.length === commanded.length,
      `${viaHolder.length}/${commanded.length} delivered on the link held by the router's machine ` +
        'process (its operator route has the daemon link)',
    )
    const workerAfter = await versionOf(worker)
    const workerView = await operatorOf(worker, token)
    const commandedIds = new Set(commanded.map((driver) => driver.workspace.id))
    const workerTouched = workerView.workspaces.filter(
      (figures) =>
        commandedIds.has(figures.workspaceId) &&
        (figures.entries.frame.count > 0 || figures.live !== null),
    )
    number('b_worker', {
      registriesConstructed: workerAfter.process.registriesConstructed,
      dataLoadsBefore: workerBefore.process.dataHost.loads,
      dataLoadsAfter: workerAfter.process.dataHost.loads,
      liveHost: workerAfter.process.liveHost,
      workspacesWithJobRuns: workerView.workspaces
        .filter((figures) => commandedIds.has(figures.workspaceId) && figures.entries.job.count > 0)
        .map((figures) => figures.workspaceId),
    })
    check(
      'b',
      workerAfter.process.registriesConstructed === 0 &&
        workerAfter.process.liveHost === null &&
        workerTouched.length === 0,
      `the worker-only process built no registry, has no live host and served no frame of the ` +
        `commanded workspaces (${workerTouched.length} touched)`,
    )

    // SCENARIO E: half disconnect; dropped after the idle time; back again with no recovery.
    // Workspaces b did not park (their session still runs), the last half of all of them at most.
    const unparked = drivers.slice(commanded.length)
    const half = unparked.slice(Math.max(0, unparked.length - Math.floor(drivers.length / 2)))
    const halfIds = new Set(half.map((driver) => driver.workspace.id))
    // The idle measurement rides the wait: these keep their daemon and lose their client.
    const idleProbe = drivers
      .slice(commanded.length, commanded.length + 5)
      .filter((driver) => !halfIds.has(driver.workspace.id))
    const liveBefore = await Promise.all(cluster.of('machine').map(versionOf))
    const disconnectedAt = Date.now()
    await inBatches(half, 10, (driver) => driver.disconnect())
    await inBatches(idleProbe, 10, (driver) => driver.client.disconnect())
    const idleAt = Date.now()
    const figuresOf = async (ids: ReadonlySet<string>) => {
      const found: OperatorWorkspaceFigures[] = []
      for (const machine of cluster.of('machine')) {
        for (const figures of (await operatorOf(machine, token)).workspaces) {
          if (ids.has(figures.workspaceId)) found.push(figures)
        }
      }
      return found
    }
    const probeIds = new Set(idleProbe.map((driver) => driver.workspace.id))
    await delay(5_000)
    const idleStart = await figuresOf(probeIds)
    const liveGoneMs = await waitUntil(
      async () => (await figuresOf(halfIds)).every((figures) => figures.live === null),
      'the disconnected workspaces are no longer live',
      (options.idleMs ?? 60_000) * 3 + 60_000,
    )
    number('e_live_dropped_after_ms', Date.now() - disconnectedAt)
    number('e_live_gone_wait_ms', liveGoneMs)
    // The idle probe: a full minute after its start.
    await delay(Math.max(0, idleAt + 65_000 - Date.now()))
    const idleEnd = await figuresOf(probeIds)
    const idleRows = [...probeIds].map((id) => {
      const start = idleStart.find((figures) => figures.workspaceId === id)
      const end = idleEnd.find((figures) => figures.workspaceId === id)
      const wall = (figures: OperatorWorkspaceFigures | undefined) =>
        (figures?.entries.frame.wallMs ?? 0) +
        (figures?.entries.request.wallMs ?? 0) +
        (figures?.entries.job.wallMs ?? 0)
      return {
        workspaceId: id,
        statementsLastMinute: end?.statementsLastMinute ?? null,
        handlerWallMsInMinute: round(wall(end) - wall(start)),
        framesInMinute: (end?.entries.frame.count ?? 0) - (start?.entries.frame.count ?? 0),
        daemonLinks: end?.live?.daemonLinks ?? null,
        clientSockets: end?.live?.clientSockets ?? null,
      }
    })
    number('idle_live_workspace_one_daemon', idleRows)
    // The machine processes' own minute of loop accounting while these idled (utilisation only).
    number(
      'idle_machine_loop_minutes',
      cluster.of('machine').map((machine) => ({
        name: machine.name,
        minutes: machine
          .records()
          .filter(
            (record) =>
              record.msg === 'loop minute' &&
              // A minute record is named by its minute's start: every minute the window touches.
              Date.parse(String(record.at)) >= idleAt - 60_000 &&
              Date.parse(String(record.at)) < idleAt + 65_000,
          )
          .map((record) => ({
            at: record.at,
            utilizationPct: round(Number(record.utilizationPct)),
            stallP99Ms: record.stallP99Ms,
          })),
      })),
    )
    const goneMs = await waitUntil(
      async () => (await figuresOf(halfIds)).length === 0,
      'the operator route no longer lists the disconnected workspaces',
      (options.idleMs ?? 60_000) * 3 + 60_000,
    )
    number('e_fully_dropped_after_ms', Date.now() - disconnectedAt)
    const liveAfter = await Promise.all(cluster.of('machine').map(versionOf))
    const loadedBefore = liveBefore.reduce((sum, v) => sum + (v.process.liveHost?.loaded ?? 0), 0)
    const loadedAfter = liveAfter.reduce((sum, v) => sum + (v.process.liveHost?.loaded ?? 0), 0)
    check(
      'e',
      loadedBefore - loadedAfter === half.length && goneMs >= 0,
      `${half.length} disconnected: live workspaces on the machine processes' /version ` +
        `${loadedBefore} → ${loadedAfter}; the operator routes list none of them`,
    )
    // Back: the daemons first (the statements of a load with its link), then the clients.
    const reconnectAt = Date.now()
    const relinked = await inBatches(half, 10, async (driver) => {
      try {
        await driver.daemon.connect()
        return true
      } catch (error) {
        console.log(`relink of ${driver.workspace.id}: ${(error as Error).message}`)
        return false
      }
    })
    const afterLink = await figuresOf(halfIds)
    number(
      'statements_per_load_with_link',
      spread(afterLink.map((figures) => figures.statementsLastMinute)),
    )
    number(
      'load_ms_live_reload',
      spread(
        afterLink.flatMap((figures) => (figures.live?.loadMs == null ? [] : [figures.live.loadMs])),
      ),
    )
    const reopened = await inBatches(half, 10, async (driver) => {
      try {
        await driver.client.openSockets()
        await driver.client.attach()
        await driver.client.ownBytes(reconnectAt)
        return true
      } catch (error) {
        console.log(`reopen of ${driver.workspace.id}: ${(error as Error).message}`)
        return false
      }
    })
    const passes = recoveryPasses(
      cluster.processes.filter((p) => p.kind === 'machine'),
      halfIds,
    )
    check(
      'e',
      relinked.every(Boolean) && reopened.every(Boolean) && passes === 0,
      `${relinked.filter(Boolean).length}/${half.length} daemons linked again, ` +
        `${reopened.filter(Boolean).length}/${half.length} clients attached with their bytes; ` +
        `recovery passes for them: ${passes}`,
    )
    await inBatches(idleProbe, 10, async (driver) => {
      await driver.client.openSockets()
      await driver.client.attach()
    })

    // THE FULL RESTART of the machine pool: time until every workspace is served again.
    for (const driver of drivers) {
      driver.daemon.keepLinked = true
      driver.client.keepOpen = true
    }
    const connectionSamples: number[] = []
    let sampling = true
    const sampler = (async () => {
      while (sampling) {
        connectionSamples.push(await database.connections())
        await delay(1_000)
      }
    })()
    const retriedBefore = drivers.reduce((sum, driver) => sum + driver.client.retriedOpens, 0)
    const failedBefore = drivers.reduce((sum, driver) => sum + driver.client.failedOpens.length, 0)
    // THE STATEMENT FIGURES (POD-8545), before the restart replaces the machine processes: what
    // each process's connections prepared, its pipelines' p50/p95 and its resident memory.
    if (process.env[STATEMENT_FIGURES_ENV] === '1') {
      const answers = await Promise.all(
        (['machine', 'api', 'sync', 'worker'] as const)
          .flatMap((kind) => cluster.of(kind))
          .map(async (entry) => [entry.name, await entry.statementFigures()] as const),
      )
      number(
        'statement_figures',
        Object.fromEntries(
          answers.map(([name, answer]) => [
            name,
            { ...answer.figures, rssMb: round(answer.rssBytes / 1024 / 1024) },
          ]),
        ),
      )
    }
    const stopAt = Date.now()
    const oldMachines = cluster.of('machine')
    const ends = await Promise.all(oldMachines.map((machine) => machine.stop()))
    const stoppedAt = Date.now()
    router.setPools(await pools())
    // All machine processes start at once, as a deploy of the whole pool does.
    await Promise.all(Array.from({ length: options.machines }, () => cluster.start('machine')))
    // The gate, sampled from each new process's `/version` while the pool loads (i).
    const gate = new Map<
      string,
      { limit: number; maxRunning: number; maxQueued: number; samples: number }
    >()
    let gateSampling = true
    const gateSampler = (async () => {
      while (gateSampling) {
        await Promise.all(
          cluster.of('machine').map(async (machine) => {
            const totals = await versionOf(machine).catch(() => undefined)
            const live = totals?.process.liveHost
            if (!live) return
            const entry = gate.get(machine.name) ?? {
              limit: totals.process.limits?.loadConcurrency ?? Number.NaN,
              maxRunning: 0,
              maxQueued: 0,
              samples: 0,
            }
            entry.maxRunning = Math.max(entry.maxRunning, live.loadsRunning)
            entry.maxQueued = Math.max(entry.maxQueued, live.loadsQueued)
            entry.samples += 1
            gate.set(machine.name, entry)
          }),
        )
        await delay(50)
      }
    })()
    router.setPools(await pools())
    const readyAt = Date.now()
    const parked = new Set(commanded.map((driver) => driver.workspace.id))
    // Served, as the new machine pool sees it: the workspace's daemon link is in a new machine
    // process's operator route, both client sockets are open, and a running session's terminal
    // bytes arrived after the new pool was ready (they pass through the new process).
    let linkedNow = new Set<string>()
    const readLinks = async () => {
      const next = new Set<string>()
      for (const machine of cluster.of('machine')) {
        for (const figures of (await operatorOf(machine, token)).workspaces) {
          if ((figures.live?.daemonLinks ?? 0) > 0) next.add(figures.workspaceId)
        }
      }
      linkedNow = next
    }
    const served = (driver: WorkspaceDriver) =>
      linkedNow.has(driver.workspace.id) &&
      driver.client.socketOpen &&
      driver.client.feedOpen &&
      (parked.has(driver.workspace.id) || driver.client.lastOwnBytesAt >= readyAt)
    const allServedMs = await waitUntil(
      async () => {
        await readLinks()
        return drivers.every(served)
      },
      'every workspace is served after the restart',
      180_000,
      250,
    ).catch(() => Number.NaN)
    sampling = false
    await sampler
    gateSampling = false
    await gateSampler
    const servedCount = drivers.filter(served).length
    number(
      'restart_unserved',
      drivers
        .filter((driver) => !served(driver))
        .map((driver) => ({
          workspaceId: driver.workspace.id,
          daemonLinked: driver.daemon.linked,
          linkInOperatorRoute: linkedNow.has(driver.workspace.id),
          linkedAfterReady: driver.daemon.linkedAt >= readyAt - 1,
          clientOpen: driver.client.socketOpen,
          feedOpen: driver.client.feedOpen,
          bytesAfterReady: driver.client.lastOwnBytesAt >= readyAt,
          daemonCloses: driver.daemon.closes.slice(-3),
          clientCloses: driver.client.closes.slice(-3),
        })),
    )
    number('restart', {
      drainMs: stoppedAt - stopAt,
      cleanStops: ends.filter((end) => end.code === 0 && !end.killed).length,
      startMs: readyAt - stoppedAt,
      allServedAfterReadyMs: allServedMs,
      allServedAfterStopMs: Number.isNaN(allServedMs) ? Number.NaN : readyAt + allServedMs - stopAt,
      served: `${servedCount}/${drivers.length}`,
    })
    number('pg_connections_restart_max', Math.max(...connectionSamples))
    const restartViews = await Promise.all(
      cluster
        .of('machine')
        .map(async (machine) => [machine.name, await operatorOf(machine, token)] as const),
    )
    number(
      'loop_delay_after_restart',
      Object.fromEntries(restartViews.map(([name, view]) => [name, view.process.loopDelayMs])),
    )
    number(
      'load_ms_live_restart',
      spread(
        restartViews.flatMap(([, view]) =>
          view.workspaces.flatMap((figures) =>
            figures.live?.loadMs == null ? [] : [figures.live.loadMs],
          ),
        ),
      ),
    )
    const restartPasses = recoveryPasses(
      cluster.processes.filter((p) => p.kind === 'machine'),
      new Set(ids),
    )
    number('recovery_passes_all_run', restartPasses)
    check(
      'restart',
      servedCount === drivers.length,
      `${servedCount}/${drivers.length} workspaces served again after the machine pool restarted`,
    )
    // SCENARIO I: the thundering start.
    number('i_gate', Object.fromEntries(gate))
    check(
      'i',
      gate.size === options.machines &&
        [...gate.values()].every((entry) => entry.maxRunning <= entry.limit),
      `loads running at once on each new machine process, sampled every 50 ms: ` +
        [...gate]
          .map(
            ([name, entry]) =>
              `${name} max ${entry.maxRunning} (gate ${entry.limit}, ` +
              `queued max ${entry.maxQueued}, ${entry.samples} samples)`,
          )
          .join('; '),
    )
    const restartLoads = liveLoads(await audit.rows(stopAt))
    const twice = ids.filter((id) => (restartLoads.get(id) ?? 0) > 1)
    const never = ids.filter((id) => (restartLoads.get(id) ?? 0) === 0)
    check(
      'i',
      twice.length === 0 && never.length === 0,
      `live loads per workspace after the restart (the database's audit): ${ids.length - twice.length - never.length} ` +
        `loaded once, ${twice.length} twice or more, ${never.length} never` +
        (twice.length ? ` (twice: ${twice.slice(0, 5).join(', ')})` : ''),
    )
    // "Come back": a 503 workspace_loading or server_not_ready on the upgrade (retried by the
    // open), or a socket accepted and closed 4503 workspace_loading (the app redials at once).
    const loadingCloses = drivers.reduce(
      (sum, driver) =>
        sum +
        driver.client.closes.filter(
          (close) =>
            close.at >= stopAt && close.code === 4503 && close.reason === 'workspace_loading',
        ).length,
      0,
    )
    const retried =
      drivers.reduce((sum, driver) => sum + driver.client.retriedOpens, 0) - retriedBefore
    const sinceRestart = drivers.flatMap((driver) => driver.client.failedOpens).slice(failedBefore)
    // No machine process at all: the window of a full restart between the old pool's stop and
    // the new pool's start, answered by the router (a client app's dial fails and it redials).
    const noProcess = sinceRestart.filter((text) => /\b502\b.*no_process/.test(text))
    const shown = sinceRestart.filter((text) => !/\b502\b.*no_process/.test(text))
    number('i_opens', {
      retriedUpgrades: retried,
      loadingCloses,
      noProcessWhilePoolDown: noProcess.length,
      otherFailures: shown.length,
      failures: shown.slice(0, 5),
    })
    check(
      'i',
      shown.length === 0 && servedCount === drivers.length,
      `"come back" answers (workspace_loading, server_not_ready) retried: ${retried} upgrades, ` +
        `${loadingCloses} sockets closed 4503 workspace_loading and redialled; dials while no machine ` +
        `process ran (router 502 no_process, redialled): ${noProcess.length}; any other open that ended ` +
        `in an error a person would see: ${shown.length}`,
    )
    const stalls = cluster.of('machine').map((machine) => {
      const minutes = loopMinutes(machine, stopAt, Date.now() + 60_000)
      const longest = Math.max(0, ...minutes.map((minute) => Number(minute.stallMaxMs) || 0))
      return { name: machine.name, longestStallMs: longest, minutes }
    })
    number('i_stalls', stalls)
    const restartLoop = Object.fromEntries(
      restartViews.map(([name, view]) => [name, view.process.loopDelayMs]),
    )
    const worst = Math.max(
      ...stalls.map((entry) => entry.longestStallMs),
      ...Object.values(restartLoop).map((delay) => delay?.max ?? 0),
    )
    check(
      'i',
      worst < 4_000,
      `longest event-loop stall per machine process during the restart: ` +
        stalls
          .map(
            (entry) =>
              `${entry.name} ${round(entry.longestStallMs)} ms (minute records), ` +
              `${round(restartLoop[entry.name]?.max ?? Number.NaN)} ms (probe max)`,
          )
          .join('; ') +
        `; POD-8180's bounds: 4,000 ms (two timed-out holder calls), 30,000 ms (a take-over)`,
    )
    const queries: Record<string, number> = {}
    for (const driver of drivers) {
      for (const [kind, count] of Object.entries(driver.daemon.queries)) {
        queries[kind] = (queries[kind] ?? 0) + count
      }
    }
    number('daemon_queries_total', queries)
    number(
      'retried_opens_total',
      drivers.reduce((sum, driver) => sum + driver.client.retriedOpens, 0),
    )
    number('router_end', router.stats())
  } finally {
    for (const driver of drivers) {
      driver.daemon.keepLinked = false
      driver.client.keepOpen = false
    }
    await Promise.all(drivers.map((driver) => driver.disconnect().catch(() => undefined)))
    await router.close()
    const stops = await cluster.stopAll()
    const left = cluster.leftovers()
    check(
      '1',
      left.length === 0,
      `stopped: ${stops.filter((stop) => stop.clean).length}/${stops.length} exited 0 on SIGTERM; ` +
        `processes left: ${left.length}`,
    )
    await audit.close()
    await database.drop()
  }
}

// ---- the self-hosted control (m) -----------------------------------------------------------

async function selfHostedRun(root: string): Promise<void> {
  number('hardware', hardware())
  const cluster = new Cluster({ root, operatorToken: '' }, undefined)
  const stateName = 'self-hosted-state'
  const stateDir = cluster.stateDirOf(stateName)
  mkdirSync(stateDir, { recursive: true })
  // A fresh install starts once with nothing in it (it creates its keys before any machine can
  // have pinned one); its first workspace and machine come after.
  const first = await cluster.start('self-hosted', { stateName })
  number('m_first_start', {
    startMs: round(first.startMs),
    spawnToReadyMs: round(first.spawnToReadyMs),
  })
  await first.stop()
  // The provisioning reads the state folder as the server will.
  process.env.PODIUM_STATE_DIR = stateDir
  const [workspace] = (await provisionWorkspaces(
    join(stateDir, 'podium.db'),
    [SELF_HOSTED_WORKSPACE_ID],
    { selfHosted: true, vaultKeyFile: cluster.vaultKeyFile },
  )) as [ProvisionedWorkspace]
  delete process.env.PODIUM_STATE_DIR
  const router = new TestRouter()
  let driver: WorkspaceDriver | undefined
  try {
    // POD-8101's start-time probe: six fresh starts on the migrated state folder.
    const probes: number[] = []
    for (let index = 0; index < 6; index++) {
      const probe = await cluster.start('self-hosted', {
        stateName,
        env: { [START_PROBE_ENV]: '1' },
      })
      probes.push(round(probe.startMs))
      await probe.stop()
    }
    number('m_start_probe_ms', {
      runs: probes,
      mean: round(probes.reduce((a, b) => a + b, 0) / probes.length),
    })
    const server = await cluster.start('self-hosted', { stateName })
    number('m_server', {
      startMs: round(server.startMs),
      spawnToReadyMs: round(server.spawnToReadyMs),
    })
    const single = new TestRouter({ single: { name: server.name, url: server.url } })
    single.listen()
    driver = new WorkspaceDriver(workspace, () => single.url)
    try {
      await driver.firstVisit()
      check(
        'm',
        true,
        'the self-hosted server through the same driver: daemon link, sign-in, ' +
          '/client, /feed, attach, marked bytes, rename, read back',
      )
    } catch (error) {
      check('m', false, `the first visit failed: ${(error as Error).message}`)
    }
    number('m_isolation', driver.isolation)
    number('m_retried_opens', driver.client.retriedOpens)
    number('m_daemon_frames', driver.daemon.frameTypes)
    number('m_daemon_commands', [...driver.daemon.commands.values()])
    await driver.disconnect()
    await single.close()
  } finally {
    await driver?.disconnect().catch(() => undefined)
    await router.close()
    const stops = await cluster.stopAll()
    const left = cluster.leftovers()
    check(
      'm',
      left.length === 0 && stops.every((stop) => stop.clean),
      `stopped: ${stops.filter((stop) => stop.clean).length}/${stops.length} exited 0; ` +
        `processes left: ${left.length}`,
    )
  }
}

// ---- entry ---------------------------------------------------------------------------------

function flag(name: string): string | undefined {
  const prefix = `--${name}=`
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length)
}

if (import.meta.main) {
  const mode = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'hosted'
  const out = flag('out') ?? mkdtempSync(join(tmpdir(), 'many-workspaces-out-'))
  mkdirSync(out, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'mw-'))
  const started = Date.now()
  let crashed: unknown
  try {
    if (mode === 'self-hosted') await selfHostedRun(root)
    else {
      const idle = flag('idle-ms')
      await hostedRun({
        workspaces: Number(flag('workspaces') ?? 50),
        machines: Number(flag('machines') ?? 2),
        apis: Number(flag('apis') ?? 2),
        commands: Number(flag('commands') ?? 20),
        idleMs: idle === undefined ? undefined : Number(idle),
        root,
      })
    }
  } catch (error) {
    crashed = error
    check(mode, false, `the run stopped: ${(error as Error).stack ?? String(error)}`)
  }
  number('run_ms', Date.now() - started)
  const passed = writeResult(out, mode)
  // The run's logs stay only when something failed.
  const ok = crashed === undefined && passed
  if (ok) rmSync(root, { recursive: true, force: true })
  else console.log(`logs kept in ${root}`)
  console.log(
    `${ok ? 'ALL PASSED' : 'FAILED'}: ${checks.filter((c) => c.pass).length}/${checks.length} checks; result in ${join(out, 'result.json')}`,
  )
  process.exit(ok ? 0 : 1)
}
