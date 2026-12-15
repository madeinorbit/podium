/**
 * THE OPERATOR ROUTES (POD-8104, acceptance 5): the token, the figures, the drain's order, and
 * when they exist at all. The hosted process's own answers are `server.operator-routes.bun.test.ts`.
 */
import { addSink, createRingBufferSink } from '@podium/logger'
import { asMachineId, asWorkspaceId, type WorkspaceId } from '@podium/model'
import type { PerfSnapshot } from '@podium/protocol'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { linkHolderPipeFor } from './modules/machine-queries/pipe'
import { perfSnapshot } from './modules/perf/queries'
import { PerfRegistry } from './modules/perf/registry'
import {
  hasOperatorToken,
  OPERATOR_TOKEN_ENV,
  OPERATOR_TOKENS_ENV,
  type OperatorHosts,
  type OperatorRouteDeps,
  operatorTokenFor,
  operatorTokensFor,
  registerOperatorRoutes,
} from './operator-routes'
import { ProcessRuntimeHealth } from './runtime-health'
import type { SessionStore } from './store'
import { executeRaw } from './store/executor/sync-drizzle'
import { openTestStore } from './test-support/open-test-store'
import {
  configureWorkspaceActivity,
  countWorkspaceStatement,
  recordWorkspaceEntry,
  recordWorkspaceLoopTime,
  resetWorkspaceActivity,
} from './workspace-activity'
import type { HostedWorkspaceFigures } from './workspace-host'
import type { SuspensionChange } from './workspace-lifecycle'

const A = asWorkspaceId('ws_operator_a')
const B = asWorkspaceId('ws_operator_b')
const TOKEN = 'operator-test-token'
const SECOND_TOKEN = 'operator-second-test-token'

beforeEach(() => resetWorkspaceActivity())
afterEach(() => resetWorkspaceActivity())

function hosts(events: string[]): OperatorHosts {
  const data: HostedWorkspaceFigures[] = [
    { id: A, state: 'serving', holds: { live: 1, request: 2 }, loadMs: 12, loadedAt: 1 },
    { id: B, state: 'serving', holds: { request: 1 }, loadMs: 7, loadedAt: 1 },
  ]
  const live: HostedWorkspaceFigures[] = [
    {
      id: A,
      state: 'serving',
      holds: { 'client-socket': 2, 'daemon-socket': 1 },
      loadMs: 40,
      loadedAt: 2,
    },
  ]
  return {
    data: {
      figures: () => data,
      drain: async (id, reason) => void events.push(`data ${id} ${reason}`),
    },
    live: {
      figures: () => live,
      drain: async (id, reason) => void events.push(`live ${id} ${reason}`),
      liveFigures: (id: WorkspaceId) =>
        id === A ? { clientSockets: 2, daemonLinks: 1, sessionsInMemory: 3 } : undefined,
    },
  }
}

/** The lifecycle of a test that does not reach the state routes. */
const NO_LIFECYCLE: OperatorRouteDeps['lifecycle'] = {
  usageOf: () => Promise.reject(new Error('no lifecycle in this test')),
  stateOf: () => Promise.reject(new Error('no lifecycle in this test')),
  suspend: () => Promise.reject(new Error('no lifecycle in this test')),
  scheduleDeletion: () => Promise.reject(new Error('no lifecycle in this test')),
  cancelDeletion: () => Promise.reject(new Error('no lifecycle in this test')),
  lift: () => Promise.reject(new Error('no lifecycle in this test')),
  recordDrain: async () => {},
}

function app(events: string[] = [], lifecycle = NO_LIFECYCLE): Hono {
  const hono = new Hono()
  registerOperatorRoutes(hono, {
    tokens: [
      { id: 'op_1', token: TOKEN },
      { id: 'op_2', token: SECOND_TOKEN },
    ],
    holderId: 'holder-1',
    hosts: hosts(events),
    lifecycle,
  })
  return hono
}

describe('the operator routes', () => {
  it('reports immediate-job waiting time in operator diagnostics and the minute log', async () => {
    const store = await openTestStore(':memory:')
    let now = Date.now()
    const health = new ProcessRuntimeHealth({
      jobLag: () => store.database.jobs.lag('worker'),
      commandAge: async () => [],
      live: () => ({ liveWorkspaces: 0, sessionsInMemory: 0 }),
      now: () => now,
    })
    const ring = createRingBufferSink({ capacity: 8 })
    const removeSink = addSink(ring)
    const routes = new Hono()
    registerOperatorRoutes(routes, {
      tokens: [{ id: 'op_1', token: TOKEN }],
      holderId: 'holder-1',
      hosts: hosts([]),
      lifecycle: NO_LIFECYCLE,
      diagnostics: async () => ({ ...(await health.diagnostics()), components: {} }),
    })
    try {
      await store.database.jobs.schedule({
        workspace: store.workspaceId,
        lane: 'worker',
        kind: 'test.immediate',
        key: '',
        dueAt: 0,
        payloadJson: null,
      })
      const response = await routes.request('/operator/version', {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(response.status).toBe(200)
      const body = await response.json()
      const lag = body.runtime.jobLag.find(
        (row: { kind: string }) => row.kind === 'test.immediate',
      )
      expect(lag).toMatchObject({ lane: 'worker', depth: 1 })
      expect.soft(lag.lagMs, 'authenticated operator immediate-job lag (ms)').toBeLessThan(10_000)
      expect(lag.lagMs).toBeGreaterThanOrEqual(0)
      const snapshot = await health.diagnostics()
      now += 60_000
      await health.summary(snapshot)
      const record = ring
        .snapshot()
        .find((entry) => entry.ns === 'server:runtime' && entry.msg === 'runtime health')
      expect(record?.runtime).toEqual(body.runtime)
    } finally {
      removeSink()
      health.close()
      await store.close()
    }
  })

  it('reads process diagnostics only after operator authentication', async () => {
    for (const legacy of [false, true]) {
      const diagnostics = vi.fn(async () => ({
        process: { holderId: 'private-holder' },
        components: { backgroundWorker: { state: 'running' } },
      }))
      const routes = new Hono()
      registerOperatorRoutes(routes, {
        ...(legacy ? { token: TOKEN } : { tokens: [{ id: 'op_1', token: TOKEN }] }),
        holderId: 'private-holder',
        hosts: hosts([]),
        lifecycle: NO_LIFECYCLE,
        diagnostics,
      })
      for (const token of [undefined, 'wrong']) {
        const response = await routes.request('/operator/version', {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        })
        expect(response.status).toBe(401)
        expect(response.headers.get('cache-control')).toBe('no-store')
      }
      expect(diagnostics).not.toHaveBeenCalled()
      const response = await routes.request('/operator/version', {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({
        process: { holderId: 'private-holder' },
        components: { backgroundWorker: { state: 'running' } },
      })
      expect(diagnostics).toHaveBeenCalledTimes(1)
    }
  })

  it('keeps the old shared token read-only', async () => {
    const routes = new Hono()
    registerOperatorRoutes(routes, {
      token: TOKEN,
      hosts: hosts([]),
      holderId: 'holder',
      lifecycle: NO_LIFECYCLE,
    })
    const headers = { authorization: `Bearer ${TOKEN}` }
    expect((await routes.request('/operator/workspaces', { headers })).status).toBe(200)
    for (const [path, method] of [
      ['drain', 'POST'],
      ['deletion', 'POST'],
      ['deletion', 'DELETE'],
      ['suspensions/abuse', 'PUT'],
      ['suspensions/abuse', 'DELETE'],
      ['support-grants', 'POST'],
    ]) {
      const response = await routes.request(`/operator/workspaces/${A}/${path}`, {
        method,
        headers,
      })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'operator_identity_required' })
    }
  })

  it('loads distinct named tokens and refuses invalid or ambiguous credentials without exposing secrets', () => {
    const alpha = 'a'.repeat(32)
    const beta = 'b'.repeat(32)
    const env = { [OPERATOR_TOKENS_ENV]: JSON.stringify({ alice: alpha, bob: beta }) }
    expect(operatorTokensFor('hosted', env)).toEqual([
      { id: 'alice', token: alpha },
      { id: 'bob', token: beta },
    ])
    expect(operatorTokensFor('self-hosted', env)).toEqual([])
    expect(operatorTokensFor('hosted', {})).toEqual([])
    for (const value of [
      '{',
      '[]',
      '{}',
      'null',
      JSON.stringify({ 'bad:name': alpha }),
      JSON.stringify({ alice: 'short' }),
      JSON.stringify({ alice: alpha, bob: alpha }),
    ]) {
      expect(() => operatorTokensFor('hosted', { [OPERATOR_TOKENS_ENV]: value })).toThrow(
        `${OPERATOR_TOKENS_ENV} must map`,
      )
    }
    try {
      operatorTokensFor('hosted', { [OPERATOR_TOKENS_ENV]: alpha })
    } catch (error) {
      expect(String(error)).not.toContain(alpha)
    }
  })
  it('answer 401 without the token and with a wrong one', async () => {
    const routes = app()
    const refused: Record<string, string>[] = [
      {},
      { authorization: 'Bearer not-the-token' },
      { authorization: TOKEN },
      { authorization: `Basic ${TOKEN}` },
    ]
    for (const headers of refused) {
      const listed = await routes.request('/operator/workspaces', { headers })
      expect(listed.status).toBe(401)
      const drained = await routes.request(`/operator/workspaces/${A}/drain`, {
        method: 'POST',
        headers,
      })
      expect(drained.status).toBe(401)
    }
  })

  it('list the figures of each workspace with the token', async () => {
    recordWorkspaceEntry(A, 'request', 30)
    recordWorkspaceEntry(A, 'frame', 4)
    recordWorkspaceEntry(A, 'job', 100)
    countWorkspaceStatement(A)
    countWorkspaceStatement(A)
    recordWorkspaceEntry(B, 'request', 5)
    const response = await app().request('/operator/workspaces', {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as {
      process: { holderId: string; loopDelayMs: unknown }
      workspaces: Record<string, unknown>[]
    }
    expect(body.process).toEqual({ holderId: 'holder-1', loopDelayMs: null, topLoopTime: [] })
    expect(body.workspaces).toEqual([
      {
        workspaceId: A,
        pipe: { inFlight: 0, busy: 0 },
        // No lifecycle here: no level read (POD-8491).
        level: null,
        data: { state: 'serving', holds: { live: 1, request: 2 }, loadMs: 12 },
        live: {
          state: 'serving',
          holds: { 'client-socket': 2, 'daemon-socket': 1 },
          loadMs: 40,
          clientSockets: 2,
          daemonLinks: 1,
          sessionsInMemory: 3,
        },
        entries: {
          request: { count: 1, wallMs: 30 },
          frame: { count: 1, wallMs: 4 },
          job: { count: 1, wallMs: 100 },
        },
        statementsLastMinute: 2,
        loopMsLastMinute: 0,
      },
      {
        workspaceId: B,
        pipe: { inFlight: 0, busy: 0 },
        level: null,
        data: { state: 'serving', holds: { request: 1 }, loadMs: 7 },
        live: null,
        entries: {
          request: { count: 1, wallMs: 5 },
          frame: { count: 0, wallMs: 0 },
          job: { count: 0, wallMs: 0 },
        },
        statementsLastMinute: 0,
        loopMsLastMinute: 0,
      },
    ])
  })

  it("show each workspace's suspension level, in one read for all of them (POD-8491)", async () => {
    recordWorkspaceEntry(A, 'request', 1)
    recordWorkspaceEntry(B, 'request', 1)
    const asked: string[][] = []
    const lifecycle: OperatorRouteDeps['lifecycle'] = {
      ...NO_LIFECYCLE,
      statesOf: async (ids) => {
        asked.push([...ids])
        return new Map(
          ids.map((id) => [
            id,
            {
              exists: true,
              deletedAt: null,
              suspensions: [],
              level: id === A ? ('suspended' as const) : ('none' as const),
            },
          ]),
        )
      },
    }
    const response = await app([], lifecycle).request('/operator/workspaces', {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      workspaces: { workspaceId: string; level: unknown }[]
    }
    expect(body.workspaces.map((entry) => [entry.workspaceId, entry.level])).toEqual([
      [A, 'suspended'],
      [B, 'none'],
    ])
    expect(asked).toEqual([[A, B]])
  })

  it('name the workspaces that took the most loop time in the last minute, most first (POD-8459)', async () => {
    let now = 1_000_000
    configureWorkspaceActivity({ now: () => now })
    // Twelve workspaces; A takes the most, B next, and the eleventh and twelfth the least.
    recordWorkspaceLoopTime(A, 900)
    recordWorkspaceLoopTime(B, 400)
    const others = Array.from({ length: 10 }, (_, i) => asWorkspaceId(`ws_other_${i}`))
    for (const [i, id] of others.entries()) recordWorkspaceLoopTime(id, 100 - i)
    const read = async () => {
      const response = await app().request('/operator/workspaces', {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      return (await response.json()) as {
        process: { topLoopTime: { workspaceId: string; loopMs: number }[] }
        workspaces: { workspaceId: string; loopMsLastMinute: number }[]
      }
    }
    const first = await read()
    expect(first.process.topLoopTime).toHaveLength(10)
    expect(first.process.topLoopTime.slice(0, 3)).toEqual([
      { workspaceId: A, loopMs: 900 },
      { workspaceId: B, loopMs: 400 },
      { workspaceId: others[0], loopMs: 100 },
    ])
    expect(first.process.topLoopTime.map((entry) => entry.workspaceId)).not.toContain(others[9])
    expect(first.workspaces.find((entry) => entry.workspaceId === A)?.loopMsLastMinute).toBe(900)
    // A minute later the loop time has aged out.
    now += 61_000
    recordWorkspaceLoopTime(B, 5)
    expect((await read()).process.topLoopTime).toEqual([{ workspaceId: B, loopMs: 5 }])
  })

  it('lists live control in flight and a busy query even with no other workspace activity', async () => {
    const pipe = linkHolderPipeFor({
      env: { PODIUM_INTERNAL_MAX_IN_FLIGHT: '1' },
      listens: true,
      holder: 'holder',
      platform: 'win32',
      stateDir: 'unused',
    })
    const routes = new Hono()
    registerOperatorRoutes(routes, {
      token: TOKEN,
      holderId: 'holder',
      hosts: { data: { figures: () => [], drain: async () => {} }, pipeInFlight: pipe.inFlight },
      lifecycle: NO_LIFECYCLE,
    })
    const read = async () => {
      const response = await routes.request('/operator/workspaces', {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      return ((await response.json()) as { workspaces: unknown[] }).workspaces
    }
    const query = {
      workspaceId: B,
      machineId: asMachineId('machine'),
      kind: 'test.echo',
      request: {},
      timeoutMs: 1000,
    }
    const options = { signal: new AbortController().signal }
    try {
      await pipe.listen(
        async (call) => {
          if (!call.callId) return { ok: true, answer: 'sent' }
          const second = await pipe.call(pipe.address as string, query, options)
          return { ok: true, answer: { second, during: await read() } }
        },
        () => ({ holder: 'holder', loaded: false }),
      )
      const result = await pipe.call(
        pipe.address as string,
        {
          ...query,
          workspaceId: A,
          callId: crypto.randomUUID(),
          kind: 'test.control',
        },
        options,
      )
      expect(result).toMatchObject({
        ok: true,
        answer: {
          second: { ok: false, reason: 'busy' },
          during: [
            { workspaceId: A, pipe: { inFlight: 1, busy: 0 } },
            { workspaceId: B, pipe: { inFlight: 0, busy: 1 } },
          ],
        },
      })
      expect(await read()).toMatchObject([
        { workspaceId: A, pipe: { inFlight: 0, busy: 0 } },
        { workspaceId: B, pipe: { inFlight: 0, busy: 1 } },
      ])
    } finally {
      await pipe.close()
    }
  })

  it('drain a workspace from the live host first, then the data host, reason moved', async () => {
    const events: string[] = []
    const response = await app(events).request(`/operator/workspaces/${A}/drain`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ workspaceId: A, drained: { live: true, data: true } })
    expect(events).toEqual([`live ${A} moved`, `data ${A} moved`])
  })

  it('are registered only on a hosted process with a token', () => {
    expect(operatorTokenFor('hosted', { [OPERATOR_TOKEN_ENV]: TOKEN })).toBe(TOKEN)
    expect(operatorTokenFor('hosted', { [OPERATOR_TOKEN_ENV]: '  ' })).toBeUndefined()
    expect(operatorTokenFor('hosted', {})).toBeUndefined()
    expect(operatorTokenFor('self-hosted', { [OPERATOR_TOKEN_ENV]: TOKEN })).toBeUndefined()
  })

  it('compare the token whatever its length', () => {
    const request = (authorization: string) =>
      new Request('http://x/operator/workspaces', { headers: { authorization } })
    expect(hasOperatorToken(request(`Bearer ${TOKEN}`), TOKEN)).toBe(true)
    expect(hasOperatorToken(request(`bearer ${TOKEN}`), TOKEN)).toBe(true)
    expect(hasOperatorToken(request(`Bearer ${TOKEN}x`), TOKEN)).toBe(false)
    expect(hasOperatorToken(request('Bearer '), TOKEN)).toBe(false)
  })
})

describe("a member's perf snapshot", () => {
  it('carries none of these figures and no other workspace', () => {
    recordWorkspaceEntry(A, 'request', 30)
    recordWorkspaceEntry(B, 'job', 30)
    countWorkspaceStatement(B)
    recordWorkspaceLoopTime(B, 50)
    const snapshot: PerfSnapshot = perfSnapshot({
      perf: new PerfRegistry(),
      workspaceId: A,
      loopAccounting: undefined,
      loopMinutes: () => [],
    } as never)
    const text = JSON.stringify(snapshot)
    expect(text).not.toContain(B)
    for (const key of [
      'statementsLastMinute',
      'wallMs',
      'requestWallMs',
      'sessionsInMemory',
      'loopMsLastMinute',
      'topLoopTime',
    ])
      expect(text).not.toContain(key)
  })
})

describe('the operator suspension routes (POD-8490)', () => {
  let store: SessionStore | undefined
  afterEach(async () => {
    await store?.close()
    store = undefined
  })

  const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

  it('records each authenticated operator for lifecycle changes and drain, ignoring payload attribution', async () => {
    store = await openTestStore(':memory:')
    const id = store.workspaceId
    await store.database.workspaceLifecycle.provision(id)
    const routes = app([], store.database.workspaceLifecycle)
    const change = async (path: string, method: string, second: boolean, body?: unknown) => {
      const response = await routes.request(`/operator/workspaces/${id}/${path}`, {
        method,
        headers: { ...auth, authorization: `Bearer ${second ? SECOND_TOKEN : TOKEN}` },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      expect(response.status).toBe(200)
    }
    await change('suspensions/billing', 'PUT', false, {
      level: 'read_only',
      reason: 'billing',
      by: 'operator:forged',
    })
    await change('suspensions/billing', 'DELETE', true)
    await change('deletion', 'POST', false, { graceMs: 0, by: 'operator:forged' })
    await change('deletion', 'DELETE', true)
    await change('drain', 'POST', true)
    const events = await executeRaw(
      store.database.queries.rootDb.all<{ event: string; by: string; detail: string | null }>(
        sql`SELECT event, "by", detail FROM workspace_lifecycle_events WHERE workspace_id = ${id}`,
      ),
    )
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'suspended', by: 'operator:op_1' }),
        expect.objectContaining({ event: 'suspension lifted', by: 'operator:op_2' }),
        expect.objectContaining({ event: 'deletion scheduled', by: 'operator:op_1' }),
        expect.objectContaining({ event: 'deletion cancelled', by: 'operator:op_2' }),
        expect.objectContaining({
          event: 'drain requested',
          by: 'operator:op_2',
          detail: 'holder-1',
        }),
      ]),
    )
    expect(events.some((event) => event.by === 'operator:forged')).toBe(false)
    const missing = await routes.request('/operator/workspaces/ws_missing/drain', {
      method: 'POST',
      headers: auth,
    })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: 'workspace_not_provisioned' })
  })

  it('requires explicit operator grace, allows zero and cancels until purge starts', async () => {
    store = await openTestStore(':memory:', undefined, undefined, {
      workspace: asWorkspaceId('ws_operator_delete'),
    })
    const id = store.workspaceId
    const lifecycle = store.database.workspaceLifecycle
    await lifecycle.provision(id)
    const routes = app([], lifecycle)
    const path = `/operator/workspaces/${id}/deletion`
    const post = (graceMs?: number) =>
      routes.request(path, { method: 'POST', headers: auth, body: JSON.stringify({ graceMs }) })
    const cancel = () => routes.request(path, { method: 'DELETE', headers: auth })
    expect((await routes.request(path, { method: 'DELETE' })).status).toBe(401)
    expect((await post()).status).toBe(400)
    expect((await post(-1)).status).toBe(400)
    expect(await (await post(0)).json()).toMatchObject({
      changed: true,
      suspensions: [{ kind: 'deletion', setBy: 'operator:op_1' }],
    })
    expect(await (await cancel()).json()).toMatchObject({ changed: true, level: 'none' })
    await post(0)
    const [job] = await store.database.jobs.ofKind(id, 'workspace.purge')
    await lifecycle.startPurge(id, job!.key)
    expect((await cancel()).status).toBe(409)
  })

  it('set and lift an abuse suspension, and refuse kind deletion', async () => {
    store = await openTestStore(':memory:', undefined, undefined, {
      workspace: asWorkspaceId('ws_operator_suspend'),
    })
    const id = store.workspaceId
    await store.database.workspaceLifecycle.provision(id)
    const routes = app([], store.database.workspaceLifecycle)

    const before = await routes.request(`/operator/workspaces/${id}/state`, { headers: auth })
    expect(before.status).toBe(200)
    expect(await before.json()).toMatchObject({ workspaceId: id, exists: true, level: 'none' })

    const set = await routes.request(`/operator/workspaces/${id}/suspensions/abuse`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ level: 'suspended', reason: 'spam' }),
    })
    expect(set.status).toBe(200)
    expect(await set.json()).toMatchObject({
      changed: true,
      level: 'suspended',
      suspensions: [{ kind: 'abuse', level: 'suspended', reason: 'spam', setBy: 'operator:op_1' }],
    })

    for (const method of ['PUT', 'DELETE']) {
      const deletion = await routes.request(`/operator/workspaces/${id}/suspensions/deletion`, {
        method,
        headers: auth,
        body: method === 'PUT' ? JSON.stringify({ level: 'suspended', reason: 'x' }) : undefined,
      })
      expect(deletion.status).toBe(400)
      expect(await deletion.json()).toMatchObject({ error: 'suspension_kind_refused' })
    }
    const badLevel = await routes.request(`/operator/workspaces/${id}/suspensions/billing`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ level: 'deleting', reason: 'x' }),
    })
    expect(badLevel.status).toBe(400)

    const lifted = await routes.request(`/operator/workspaces/${id}/suspensions/abuse`, {
      method: 'DELETE',
      headers: auth,
    })
    expect(lifted.status).toBe(200)
    expect(await lifted.json()).toMatchObject({ changed: true, level: 'none', suspensions: [] })

    const unknown = await routes.request('/operator/workspaces/ws_never_made/suspensions/abuse', {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ level: 'suspended', reason: 'x' }),
    })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ error: 'workspace_not_provisioned' })
  })

  it('answer 401 without the token', async () => {
    const routes = app()
    const id = 'ws_operator_suspend'
    expect((await routes.request(`/operator/workspaces/${id}/state`)).status).toBe(401)
    for (const method of ['PUT', 'DELETE']) {
      const answer = await routes.request(`/operator/workspaces/${id}/suspensions/abuse`, {
        method,
      })
      expect(answer.status).toBe(401)
    }
  })

  it('queues an abuse notice with its lifecycle event once, preserving the reason', async () => {
    store = await openTestStore(':memory:', undefined, undefined, {
      workspace: asWorkspaceId('ws_notice'),
    })
    const id = store.workspaceId
    const lifecycle = store.database.workspaceLifecycle
    await lifecycle.provision(id)
    lifecycle.queueSuspensionChanges('abuse', {
      kind: 'test.abuse-notice',
      lane: 'worker',
      payload: { safeParse: (value) => ({ success: true, data: value as SuspensionChange }) },
    })
    const routes = app([], lifecycle)
    const reason = '  Spam report\nfrom an owner  '
    const set = () =>
      routes.request(`/operator/workspaces/${id}/suspensions/abuse`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ level: 'suspended', reason }),
      })
    expect(await (await set()).json()).toMatchObject({
      changed: true,
      notification: { status: 'queued' },
      suspensions: [{ reason }],
    })
    expect(await (await set()).json()).toMatchObject({
      changed: false,
      notification: { status: 'unchanged' },
    })
    const due = await store.database.jobs.due('worker', 100)
    const jobs = due.filter((job) => job.kind === 'test.abuse-notice')
    expect(jobs).toHaveLength(1)
    const row = await store.database.jobs.get('', 'test.abuse-notice', jobs[0]!.key)
    expect(JSON.parse(row!.payloadJson!)).toMatchObject({
      id: jobs[0]!.key,
      workspaceId: id,
      event: 'suspended',
      kind: 'abuse',
      reason,
    })
    expect(
      await (
        await routes.request(`/operator/workspaces/${id}/suspensions/abuse`, {
          method: 'DELETE',
          headers: auth,
        })
      ).json(),
    ).toMatchObject({ changed: true, notification: { status: 'queued' } })
    expect(
      (await store.database.jobs.due('worker', 100)).filter(
        (job) => job.kind === 'test.abuse-notice',
      ),
    ).toHaveLength(2)
  })
})
