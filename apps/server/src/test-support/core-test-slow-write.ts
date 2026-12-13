/**
 * A SLOW WRITE FOR THE STOP OF AN API PROCESS (POD-8483): with `PODIUM_CORE_TEST_SLOW_WRITE=1` a
 * Core answers `POST /__core-test/slow-write?key=<key>&ms=<ms>` itself: it waits `ms`, then
 * writes the run marker `<key>|<pid>|0` (an install row of `test.mark`, read by the cluster's
 * `jobRuns`), then answers 200 with the key. A request in flight during a SIGTERM shows whether
 * the stop let it finish: the marker and the answer both arrive, or neither.
 */
import type { PodiumPlugin } from '../plugins'
import type { StoreDatabase } from '../store'
import { TEST_MARK } from './core-test-job-kinds'

/** Set to `1`: the Core starts with {@link slowWritePlugin}. */
export const CORE_TEST_SLOW_WRITE_ENV = 'PODIUM_CORE_TEST_SLOW_WRITE'
/** The path it answers. */
export const SLOW_WRITE_PATH = '/__core-test/slow-write'

let database: StoreDatabase | undefined

/** The database the write goes to: the Core's, once it started. */
export function bindSlowWriteDatabase(bound: StoreDatabase): void {
  database = bound
}

export const slowWritePlugin: PodiumPlugin = {
  name: 'core-test-slow-write',
  register: () => {},
  onRequest: async (request) => {
    const url = new URL(request.url)
    if (url.pathname !== SLOW_WRITE_PATH || request.method !== 'POST') return undefined
    const key = url.searchParams.get('key') ?? 'slow-write'
    const ms = Number(url.searchParams.get('ms') ?? '0')
    await new Promise((resolve) => setTimeout(resolve, ms))
    if (!database) return new Response('not started', { status: 503 })
    await database.jobs.schedule({
      workspace: '',
      kind: TEST_MARK,
      key: `${key}|${process.pid}|0`,
      lane: 'worker',
      delayMs: 3_600_000,
      payloadJson: null,
    })
    return Response.json({ written: key })
  },
}
