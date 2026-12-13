import type { Hono } from 'hono'
import { type NativeServeOptions, serveNative } from './gateway/native-socket'
import type { JobRunnerDiagnostics } from './modules/jobs/runner'
import { boundsMs, DurationHistogram, type ProcessRuntimeHealth } from './runtime-health'
import type { LifecycleHealthFigures } from './store/lifecycle-health-reads'
import { SUSPENSION_KINDS, SUSPENSION_LEVELS } from './store/workspace-lifecycle'

interface Sources {
  ready(): boolean
  data(): number
  sockets(): { client: number; daemon: number; feed: number }
  health: ProcessRuntimeHealth
  runners: readonly { diagnostics(): Pick<JobRunnerDiagnostics, 'kinds' | 'lag'> }[]
  probe(): Promise<unknown>
  lifecycle?(): Promise<LifecycleHealthFigures>
  pluginGauges?(): Promise<Readonly<Record<string, number>>>
}

const nativePaths = new Set([
  '/ready',
  '/health',
  '/version',
  '/feed',
  '/client',
  '/daemon',
  '/machine',
])
const outcomes = ['done', 'again', 'failed', 'parked', 'dropped', 'lost', 'released'] as const

function histogram(lines: string[], name: string, value: DurationHistogram, route?: string) {
  const labels = route === undefined ? '' : `route=${JSON.stringify(route)}`
  const prefix = labels ? `${labels},` : ''
  const suffix = labels ? `{${labels}}` : ''
  for (const [i, bound] of boundsMs.entries()) {
    lines.push(`${name}_bucket{${prefix}le="${bound / 1000}"} ${value.buckets[i]}`)
  }
  lines.push(`${name}_bucket{${prefix}le="+Inf"} ${value.count}`)
  lines.push(
    `${name}_sum${suffix} ${value.totalMs / 1000}`,
    `${name}_count${suffix} ${value.count}`,
  )
}

/** One listener per pool process. No services forward to it. Never register a scrape
 * route in Hono (including its plugin, auth and workspace middleware). */
export function processMetrics(enabled: boolean, app?: Hono) {
  const routes = new WeakMap<Request, string>()
  const requests = new Map<string, { latency: DurationHistogram; statuses: Map<number, number> }>()
  if (enabled) {
    app?.use('*', async (c, next) => {
      await next()
      // Hono's registered pattern, including wildcard fallbacks. Never use req.path.
      routes.set(c.req.raw, c.req.routePath || 'unmatched')
    })
  }

  async function scrape(sources: Sources) {
    // One cheap indexed read even on a process with no jobs or loaded workspaces.
    // The last runner scan already measured queue depth. Do not query each workspace.
    const reachable = await sources.probe().then(
      () => 1,
      () => 0,
    )
    const { delay, live, counters } = sources.health.metrics()
    const lines: string[] = []
    const gauge = (name: string, value: number) =>
      lines.push(`# TYPE ${name} gauge`, `${name} ${value}`)
    gauge('podium_ready', Number(sources.ready()))
    gauge('podium_db_reachable', reachable)
    gauge('podium_db_pool_in_use', counters.poolInUse)
    lines.push(
      '# TYPE podium_workspaces_loaded gauge',
      `podium_workspaces_loaded{layer="data"} ${sources.data()}`,
      `podium_workspaces_loaded{layer="live"} ${live}`,
      '# TYPE podium_open_sockets gauge',
    )
    for (const [kind, count] of Object.entries(sources.sockets())) {
      lines.push(`podium_open_sockets{kind="${kind}"} ${count}`)
    }
    for (const [name, values] of Object.entries({
      podium_wakeup_lag_seconds: counters.wakeUpLatency,
      podium_db_pool_wait_seconds: counters.poolWait,
      podium_event_loop_delay_seconds: delay,
    })) {
      lines.push(`# TYPE ${name} histogram`)
      histogram(lines, name, values)
    }
    lines.push('# TYPE podium_http_requests_total counter')
    for (const [route, { statuses }] of requests) {
      for (const [status, count] of statuses) {
        lines.push(
          `podium_http_requests_total{route=${JSON.stringify(route)},status_class="${status}xx"} ${count}`,
        )
      }
    }
    lines.push('# TYPE podium_http_request_seconds histogram')
    for (const [route, { latency }] of requests)
      histogram(lines, 'podium_http_request_seconds', latency, route)
    lines.push('# TYPE podium_jobs_run_total counter')
    let depth = 0
    for (const runner of sources.runners) {
      const { lag, kinds } = runner.diagnostics()
      for (const row of lag) depth += row.depth
      for (const [kind, stats] of Object.entries(kinds)) {
        let refused = stats.runs
        for (const outcome of outcomes) {
          refused -= stats[outcome]
          lines.push(
            `podium_jobs_run_total{kind=${JSON.stringify(kind)},outcome="${outcome}"} ${stats[outcome]}`,
          )
        }
        lines.push(
          `podium_jobs_run_total{kind=${JSON.stringify(kind)},outcome="refused"} ${refused}`,
        )
      }
    }
    gauge('podium_jobs_queue_depth', depth)
    if (sources.lifecycle) {
      try {
        const figures = await sources.lifecycle()
        gauge('podium_lifecycle_figures_readable', 1)
        lines.push('# TYPE podium_workspaces_suspended gauge')
        for (const kind of SUSPENSION_KINDS) {
          for (const level of SUSPENSION_LEVELS) {
            const count =
              figures.suspensions.find((row) => row.kind === kind && row.level === level)?.count ??
              0
            lines.push(`podium_workspaces_suspended{kind="${kind}",level="${level}"} ${count}`)
          }
        }
        lines.push('# TYPE podium_workspace_purge_jobs gauge')
        for (const kind of ['workspace.purge', 'workspace.purge-blobs']) {
          for (const status of ['parked', 'overdue']) {
            const count =
              figures.purgeJobs.find((row) => row.kind === kind && row.status === status)?.count ??
              0
            lines.push(`podium_workspace_purge_jobs{kind="${kind}",status="${status}"} ${count}`)
          }
        }
        gauge('podium_workspace_blob_removals_overdue', figures.overdueBlobRemovals)
      } catch {
        // A failed read is unavailable, never a healthy zero or the last scrape's rows.
        gauge('podium_lifecycle_figures_readable', 0)
      }
    }
    if (sources.pluginGauges) {
      try {
        const gauges = await sources.pluginGauges()
        for (const [name, value] of Object.entries(gauges)) {
          if (!/^podium_[a-z][a-z0-9_]*$/.test(name) || !Number.isFinite(value))
            throw new Error('Invalid plugin gauge')
        }
        for (const [name, value] of Object.entries(gauges)) gauge(name, value)
        gauge('podium_plugin_metrics_readable', 1)
      } catch {
        gauge('podium_plugin_metrics_readable', 0)
      }
    }
    return `${lines.join('\n')}\n`
  }

  return {
    listen(sources: Sources) {
      if (!enabled) return
      // Fly scrapes IPv4 inside the Machine. Outside Fly stay on loopback.
      return serveNative({
        hostname: process.env.FLY_PRIVATE_IP ? '0.0.0.0' : '127.0.0.1',
        port: Number(process.env.PODIUM_METRICS_PORT ?? 9091),
        development: false,
        async fetch(request) {
          if (request.method !== 'GET' || new URL(request.url).pathname !== '/metrics') {
            return new Response(null, { status: 404 })
          }
          return new Response(await scrape(sources), {
            headers: {
              'content-type': 'text/plain; version=0.0.4; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        },
      })
    },
    publicFetch<T>(
      handler: NativeServeOptions<T>['fetch'],
      observed?: (request: Request) => Request,
    ): NativeServeOptions<T>['fetch'] {
      return async (request, server) => {
        const path = new URL(request.url).pathname
        if (path === '/metrics') return new Response(null, { status: 404 })
        if (!enabled) return handler(request, server)
        const start = performance.now()
        let status = 500
        try {
          const result = await handler(request, server)
          status = result?.status ?? 101
          return result
        } finally {
          const route = nativePaths.has(path)
            ? path
            : (routes.get(observed?.(request) ?? request) ?? 'unmatched')
          let counts = requests.get(route)
          if (!counts) {
            counts = { latency: new DurationHistogram(), statuses: new Map() }
            requests.set(route, counts)
          }
          const group = Math.floor(status / 100)
          counts.statuses.set(group, (counts.statuses.get(group) ?? 0) + 1)
          counts.latency.record(performance.now() - start)
        }
      }
    },
  }
}
