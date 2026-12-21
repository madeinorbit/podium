/**
 * WHICH WORKSPACE A LOG LINE IS FOR (POD-8104), at each entry point and each process-level thing
 * of `workspace-log-context.ts`'s checklist, in one process with workspaces A and B.
 *
 * - acceptance 1: a job run, a wake-up callback, a timer of a composition and a bound HTTP
 *   request of A name A, interleaved with B's; a request of A whose handler spins after an
 *   `await` moves A's summed request wall time and not B's;
 * - acceptance 2: the hub's poll and publish batch, a heartbeat, a job scan, a host timer, the
 *   first write of a lazily opened log sink and the versions file's interval name nobody, though
 *   A's work started each of them;
 * - acceptance 3: the job runner every lane and the background worker use: its runs of A name A,
 *   its scan nobody.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger, type LogRecord } from '@podium/logger'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLIENT_PLANE_LIVENESS } from './gateway/plane-liveness'
import { createJobKinds, NO_PAYLOAD } from './modules/jobs/kinds'
import { JobRunner } from './modules/jobs/runner'
import { scheduleJob } from './modules/jobs/schedule'
import { QueuedRecordWriter } from './modules/logs/queued-writer'
import type { SessionStore } from './store'
import { currentQueryRoute, type QueryRoute, runWithQueryRoute } from './store/executor/query-tags'
import { inProcessWakeUpTransport, WakeUpHub } from './store/workspace-wake-up'
import { type CapturedLogs, captureLogs } from './test-support/capture-logs'
import { memberResolution, stubMemberOfRequest } from './test-support/test-identity'
import { openWorkspaceStores } from './test-support/workspace-stores'
import type { Context } from './trpc'
import {
  configureWorkspaceActivity,
  resetWorkspaceActivity,
  workspaceActivityFigures,
} from './workspace-activity'
import { createWorkspaceEdge, WORKSPACE_ID_HEADER } from './workspace-edge'
import { type HostClock, WorkspaceHost } from './workspace-host'
import { loggedWorkspace, REQUEST_ID_HEADER, runInWorkspaceLog } from './workspace-log-context'

const A = asWorkspaceId('ws_log_a')
const B = asWorkspaceId('ws_log_b')
const log = createLogger('server:log-context-test')

let logs: CapturedLogs
beforeEach(() => {
  logs = captureLogs()
  resetWorkspaceActivity()
})
afterEach(() => {
  logs.restore()
  resetWorkspaceActivity()
  vi.restoreAllMocks()
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const withMsg = (msg: string): LogRecord[] => logs.records.filter((record) => record.msg === msg)
async function until(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await sleep(5)
  }
}

describe('the wake-up hub', () => {
  it("calls a listener back in its subscriber's workspace; its poll and publish batch name none", async () => {
    let failReads = true
    const transport = inProcessWakeUpTransport()
    const hub = new WakeUpHub({
      transport: {
        ...transport,
        // The publish batch's own line: a send that fails.
        send: async (keys, signal) => {
          if (signal === 'machine-nudge') throw new Error('the transport is away')
          await transport.send(keys, signal)
        },
      },
      read: async () => {
        if (failReads) throw new Error('the database is away')
        return { heads: new Map(), nudges: [] }
      },
      pollIntervalMs: 10,
    })
    try {
      // A subscribes first: its call starts the hub's listener and poll timer.
      runInWorkspaceLog(A, () => hub.subscribe(A, () => log.warn('A woken')))
      runInWorkspaceLog(B, () => hub.subscribe(B, () => log.warn('B woken')))
      await until(() => withMsg('workspace wake-up poll failed').length > 0, 'the poll fails')
      failReads = false
      // Signals for A and B, published while serving the other workspace.
      runInWorkspaceLog(B, () => hub.publish(A))
      runInWorkspaceLog(A, () => hub.publish(B))
      runInWorkspaceLog(A, () => hub.publishMachineNudge(A))
      await until(
        () =>
          withMsg('A woken').length > 0 &&
          withMsg('B woken').length > 0 &&
          withMsg('workspace wake-up send failed').length > 0,
        'both are woken and the nudge send fails',
      )
      for (const record of withMsg('A woken')) expect(record.workspaceId).toBe(A)
      for (const record of withMsg('B woken')) expect(record.workspaceId).toBe(B)
      for (const record of withMsg('workspace wake-up poll failed'))
        expect(record.workspaceId).toBeUndefined()
      for (const record of withMsg('workspace wake-up send failed'))
        expect(record.workspaceId).toBeUndefined()
    } finally {
      await hub.close()
    }
  })
})

describe('the job runner (every lane, the background worker too)', () => {
  let stores: readonly [SessionStore, SessionStore]
  beforeEach(async () => {
    stores = await openWorkspaceStores([A, B])
  })
  afterEach(async () => {
    await stores[0].close()
  })

  it("names the job's workspace on its run's records, and none on its scan's", async () => {
    const database = stores[0].database
    const routes: QueryRoute[] = []
    const kinds = createJobKinds()
    const kind = kinds.define({
      kind: 'test.logs',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => {
        await sleep(1)
        log.warn('job ran', { ran: ctx.workspaceId })
        routes.push(currentQueryRoute())
        return 'done'
      },
    })
    for (const workspaceId of [A, B, A, B])
      await scheduleJob(database, kind, {
        workspaceId,
        key: `${workspaceId}-${Math.random()}`,
        payload: undefined,
      })
    // A row of a kind this runner does not know: its scan says so, for no workspace.
    await database.jobs.schedule({
      workspace: A,
      kind: 'test.unknown-kind',
      key: '',
      lane: 'worker',
      delayMs: 0,
      payloadJson: null,
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker', pollMs: 20 })
    // A's work starts the runner: its scan loop must still name nobody.
    runInWorkspaceLog(A, () => runner.start())
    try {
      await until(() => withMsg('job ran').length === 4, 'four runs')
      await until(
        () => withMsg('a due job of a kind this process does not know').length > 0,
        'the scan reports the unknown kind',
      )
    } finally {
      await runner.close()
    }
    for (const record of withMsg('job ran')) expect(record.workspaceId).toBe(record.ran)
    // POD-8545: a job run is the system's, and its statements name the worker role and its kind.
    for (const record of withMsg('job ran')) expect(record.principal).toBe('system')
    expect(routes).toEqual(Array(4).fill({ role: 'worker', route: 'job.test.logs' }))
    for (const record of withMsg('a due job of a kind this process does not know'))
      expect(record.workspaceId).toBeUndefined()
    // Each run counts toward its own workspace's job runs.
    expect(workspaceActivityFigures(A)?.entries.job.count).toBe(2)
    expect(workspaceActivityFigures(B)?.entries.job.count).toBe(2)
  })
})

describe('the workspace host', () => {
  /** A clock whose timers are real, and which notes the log context each one is set in. */
  function noting(contexts: (WorkspaceId | undefined)[]): HostClock {
    return {
      now: () => Date.now(),
      setTimeout: (run, ms) => {
        contexts.push(loggedWorkspace())
        return setTimeout(run, ms)
      },
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
  }

  it("loads and closes in the workspace's context; its idle timer is set in none", async () => {
    const contexts: (WorkspaceId | undefined)[] = []
    const timers: ReturnType<typeof setInterval>[] = []
    const host = new WorkspaceHost({
      exists: async () => true,
      idleDropMs: 30,
      clock: noting(contexts),
      compose: async (id) => {
        // A timer the composition starts: it names its workspace, whoever caused the load.
        timers.push(setInterval(() => log.warn('composition timer', { owner: id }), 5))
        return { id, close: async () => log.warn('composition closed', { owner: id }) }
      },
    })
    try {
      // B's request causes A's load, and A's causes B's.
      const heldA = await runInWorkspaceLog(B, () => host.acquire(A, 'request'))
      const heldB = await runInWorkspaceLog(A, () => host.acquire(B, 'request'))
      await until(
        () =>
          withMsg('composition timer').some((r) => r.owner === A) &&
          withMsg('composition timer').some((r) => r.owner === B),
        'both timers fired',
      )
      // The last hold ends inside the other workspace's work: the idle timer is the host's.
      runInWorkspaceLog(B, () => heldA.release())
      runInWorkspaceLog(A, () => heldB.release())
      await until(() => withMsg('composition closed').length === 2, 'both dropped idle')
    } finally {
      for (const timer of timers) clearInterval(timer)
      await host.close()
    }
    for (const record of [...withMsg('composition timer'), ...withMsg('composition closed')])
      expect(record.workspaceId).toBe(record.owner)
    expect(contexts.length).toBeGreaterThan(0)
    expect(contexts.every((context) => context === undefined)).toBe(true)
  })
})

describe('the lazily opened log sinks', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-log-context-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('open and first write outside the workspace whose batch arrived first', async () => {
    const opened: (WorkspaceId | undefined)[] = []
    const writer = new QueuedRecordWriter({
      dir,
      kind: 'fleet',
      maxFiles: 8,
      maxPending: 100,
      createSink: (path) => {
        opened.push(loggedWorkspace())
        log.warn('sink opened', { path })
        return {
          name: 'test',
          write: () => log.warn('sink wrote'),
          flush: async () => undefined,
          close: async () => undefined,
          degraded: false,
          bytes: 0,
        } as never
      },
    })
    const record = { ts: new Date().toISOString(), level: 'warn', ns: 'daemon:x', msg: 'm' }
    runInWorkspaceLog(A, () => writer.enqueue(`${A}/workstation`, record as LogRecord))
    await until(() => withMsg('sink wrote').length > 0, 'the drain wrote')
    await writer.close()
    expect(opened).toEqual([undefined])
    for (const line of [...withMsg('sink opened'), ...withMsg('sink wrote')])
      expect(line.workspaceId).toBeUndefined()
  })
})

describe('the socket heartbeat and the versions interval', () => {
  it('start in no workspace, though a workspace started them', async () => {
    const contexts: (WorkspaceId | undefined)[] = []
    let tick: ReturnType<typeof setTimeout> | undefined
    const heartbeat = runInWorkspaceLog(A, () =>
      CLIENT_PLANE_LIVENESS.startHeartbeat(
        [],
        new WeakSet(),
        {
          setInterval: (fn) => {
            contexts.push(loggedWorkspace())
            tick = setTimeout(fn, 1)
            return tick
          },
          clearInterval: () => clearTimeout(tick),
        },
        () => log.warn('heartbeat tick'),
      ),
    )
    await until(() => withMsg('heartbeat tick').length > 0, 'the heartbeat ticked')
    heartbeat.stop()
    expect(contexts).toEqual([undefined])
    expect(withMsg('heartbeat tick')[0]?.workspaceId).toBeUndefined()

    const { MobileClientVersions } = await import('./gateway/mobile-client-versions')
    const dir = mkdtempSync(join(tmpdir(), 'podium-versions-'))
    const set = globalThis.setInterval
    const intervalContexts: (WorkspaceId | undefined)[] = []
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      ...args: Parameters<typeof setInterval>
    ) => {
      intervalContexts.push(loggedWorkspace())
      return set(...args)
    }) as typeof setInterval)
    try {
      const versions = runInWorkspaceLog(
        A,
        () => new MobileClientVersions(join(dir, 'versions.json')),
      )
      versions.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(intervalContexts).toEqual([undefined])
  })
})

describe('a bound HTTP request', () => {
  const member = (id: WorkspaceId) =>
    stubMemberOfRequest(() => memberResolution('mem_user', 'member', null, id))

  it("names its workspace, and its wall time to settle counts toward that workspace's requests", async () => {
    let clock = 0
    configureWorkspaceActivity({ now: () => clock })
    const edge = createWorkspaceEdge({
      mode: 'hosted',
      host: {
        acquire: async (id) => ({
          workspace: { id, memberOfRequest: member(id) },
          release: () => undefined,
        }),
      },
    })
    const app = new Hono()
    app.use('*', edge.middleware)
    app.get('/sync/probe', async (c) => {
      const spin = c.req.query('spin') === '1'
      await sleep(1)
      // Spins AFTER an await: the synchronous slice before it would not show it.
      if (spin) {
        const until = performance.now() + 50
        while (performance.now() < until) {
          // Busy.
        }
      }
      log.warn('request handled', { serving: c.req.header(WORKSPACE_ID_HEADER) })
      return c.text('ok')
    })
    const ask = async (id: WorkspaceId, spin: boolean) => {
      const response = await app.request(`/sync/probe${spin ? '?spin=1' : ''}`, {
        headers: { [WORKSPACE_ID_HEADER]: id },
      })
      expect(response.status).toBe(200)
      await response.text()
    }
    await Promise.all([ask(A, false), ask(B, false)])
    const before = {
      a: workspaceActivityFigures(A)?.entries.request.wallMs ?? 0,
      b: workspaceActivityFigures(B)?.entries.request.wallMs ?? 0,
    }
    await ask(A, true)
    clock += 1
    const after = {
      a: workspaceActivityFigures(A)?.entries.request.wallMs ?? 0,
      b: workspaceActivityFigures(B)?.entries.request.wallMs ?? 0,
    }
    expect(after.a - before.a).toBeGreaterThanOrEqual(50)
    expect(after.b).toBe(before.b)
    expect(workspaceActivityFigures(A)?.entries.request.count).toBe(2)
    expect(workspaceActivityFigures(B)?.entries.request.count).toBe(1)
    const handled = withMsg('request handled')
    expect(handled).toHaveLength(3)
    for (const record of handled) expect(record.workspaceId).toBe(record.serving)
  })

  it("names its request id, the router's when it sent one, and the caller its entry is for (POD-8545)", async () => {
    const membershipRoutes: QueryRoute[] = []
    const edge = createWorkspaceEdge({
      mode: 'hosted',
      host: {
        acquire: async (id) => ({
          workspace: {
            id,
            memberOfRequest: stubMemberOfRequest(() => {
              membershipRoutes.push(currentQueryRoute())
              return memberResolution('mem_user', 'member', null, id)
            }),
          },
          release: () => undefined,
        }),
      },
    })
    const app = new Hono()
    app.use('*', edge.middleware)
    const routes: QueryRoute[] = []
    app.get('/sync/probe', async (c) => {
      await sleep(1)
      routes.push(currentQueryRoute())
      log.warn('request named', { sentId: c.req.header(REQUEST_ID_HEADER) ?? null })
      return c.text('ok')
    })
    app.get('/version', (c) => {
      log.warn('unbound request named')
      return c.text('ok')
    })
    const ask = async (path: string, requestId?: string) => {
      const response = await app.request(path, {
        headers: {
          [WORKSPACE_ID_HEADER]: A,
          ...(requestId === undefined ? {} : { [REQUEST_ID_HEADER]: requestId }),
        },
      })
      expect(response.status).toBe(200)
      await response.text()
    }
    await ask('/sync/probe', 'router-7f3a')
    await ask('/sync/probe')
    // Not an id a router sends: replaced, never written to the log as sent.
    await ask('/sync/probe', `${'x'.repeat(200)}`)
    await ask('/version')
    const named = withMsg('request named')
    expect(named).toHaveLength(3)
    for (const record of named) {
      expect(record.workspaceId).toBe(A)
      expect(record.principal).toBe('member')
    }
    expect(named[0]?.requestId).toBe('router-7f3a')
    expect(named[1]?.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(named[2]?.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(named[1]?.requestId).not.toBe(named[2]?.requestId)
    // Its statements name the api role and the entry point.
    expect(routes).toEqual(Array(3).fill({ role: 'api', route: 'http /sync/' }))
    expect(membershipRoutes).toEqual(routes)
    // An unbound request has an id too, and no workspace; nobody proved who called /version.
    const unbound = withMsg('unbound request named')[0]
    expect(unbound?.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(unbound?.workspaceId).toBeUndefined()
    expect(unbound?.principal).toBeUndefined()
  })
})

describe('a tRPC procedure (POD-8545)', () => {
  it('narrows the principal to the one it resolved and names itself as the route', async () => {
    const { t } = await import('./trpc')
    const router = t.router({
      probe: t.procedure.query(() => {
        log.warn('procedure ran')
        return currentQueryRoute()
      }),
    })
    const caller = t.createCallerFactory(router)({
      principal: { kind: 'agent', workspaceId: A },
    } as unknown as Context)
    const route = await runWithQueryRoute('api', 'http /trpc/', () =>
      runInWorkspaceLog(A, () => caller.probe(), { requestId: 'r-1', principal: 'member' }),
    )
    expect(route).toEqual({ role: 'api', route: 'trpc.probe' })
    const [record] = withMsg('procedure ran')
    expect(record).toMatchObject({ workspaceId: A, requestId: 'r-1', principal: 'agent' })
  })
})
