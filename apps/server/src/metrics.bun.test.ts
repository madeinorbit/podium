import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { serveNative } from './gateway/native-socket'
import { processMetrics } from './metrics'
import { ProcessRuntimeHealth, RuntimeCounters } from './runtime-health'

test('all metric labels are bounded, including job outcomes and matched route parameters', async () => {
  const app = new Hono()
  const metrics = processMetrics(true, app)
  app.get('/files/:id', (c) => c.text('failed', 503))
  const counters = new RuntimeCounters()
  counters.delivered(0, false, 5000)
  counters.poolWait.record(200)
  const health = new ProcessRuntimeHealth({
    counters,
    live: () => ({ liveWorkspaces: 2, sessionsInMemory: 0 }),
    commandAge: async () => [],
    jobLag: async () => [],
  })
  const sources = {
    ready: () => false,
    probe: async () => {
      throw new Error('offline')
    },
    sockets: () => ({ client: 2, daemon: 1, feed: 0 }),
    data: () => 4,
    health,
    runners: [
      {
        diagnostics: () => ({
          lag: [{ kind: 'task', lane: 'worker', lagMs: 15, depth: 3 }],
          kinds: {
            task: {
              runs: 2,
              done: 1,
              failed: 1,
              dropped: 0,
              parked: 0,
              again: 0,
              lost: 0,
              released: 0,
              totalMs: 5,
              maxLoopBlockMs: 0,
              overBudget: 0,
              loopBraked: 0,
              lastError: 'ws_secret',
            },
          },
        }),
      },
    ],
  }
  expect(processMetrics(false).listen(sources)).toBeUndefined()
  const previous = process.env.PODIUM_METRICS_PORT
  process.env.PODIUM_METRICS_PORT = '0'
  const server = serveNative({
    port: 0,
    hostname: '127.0.0.1',
    fetch: metrics.publicFetch((request) => app.fetch(request)),
  })
  const scrape = metrics.listen(sources)
  try {
    for (const id of ['ws_first', 'ws_second'])
      await fetch(`http://127.0.0.1:${server.port}/files/${id}`)
    const body = await (await fetch(`http://127.0.0.1:${scrape?.port}/metrics`)).text()
    expect(body).toContain('podium_http_requests_total{route="/files/:id",status_class="5xx"} 2')
    expect(body).toContain('podium_http_request_seconds_count{route="/files/:id"} 2')
    expect(body).toContain('podium_wakeup_lag_seconds_bucket{le="5"} 1')
    expect(body).toContain('podium_db_pool_wait_seconds_sum 0.2')
    expect(body).toContain('podium_db_reachable 0')
    expect(body).toContain('podium_jobs_queue_depth 3')
    expect(body).toContain('podium_jobs_run_total{kind="task",outcome="failed"} 1')
    expect(body).not.toContain('ws_')
    const labels = new Set([...body.matchAll(/[{,](\w+)="/g)].map((match) => match[1]))
    expect([...labels].sort()).toEqual(['kind', 'layer', 'le', 'outcome', 'route', 'status_class'])
  } finally {
    if (previous === undefined) delete process.env.PODIUM_METRICS_PORT
    else process.env.PODIUM_METRICS_PORT = previous
    health.close()
    await scrape?.stop(true)
    await server.stop(true)
  }
})
