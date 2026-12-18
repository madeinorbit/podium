/**
 * HOW LONG A STOPPING POOL PROCESS LETS ITS WORK FINISH (POD-8483).
 *
 * A rolling deploy stops each process of a pool with SIGTERM. Each kind of process finishes what
 * it is doing before it closes, within a bound of its own:
 *
 * - `api` ({@link API_STOP_GRACE_ENV}): it answers every new request 503 at once (`/ready` and
 *   `/version`, which the front probes, included) and lets the requests in flight finish, then closes.
 * - `sync` ({@link SYNC_STOP_WINDOW_ENV}): it answers `/health` 503 at once and closes its feed
 *   sockets with 1012 in batches spread evenly over the window, so the client apps it served do
 *   not all reconnect and catch up in the same second.
 * - `worker` ({@link WORKER_STOP_GRACE_ENV}): it claims nothing new and lets the runs in flight
 *   finish; then it aborts the rest and hands their rows back in one statement, due at once.
 *
 * The defaults are for a pool process: a process with a role list, and a Sync process on a public
 * listener. A self-hosted server with no role list, and its Sync and background worker children,
 * stop at once as before (a grace of 0): an update stops the old server with SIGTERM and kills it
 * three seconds later, so a longer wait would end in a kill before its state is saved.
 *
 * The deployment's kill timeout must cover the grace plus the close that follows it (report of
 * POD-8483; podium-cloud `infra/machine-settings.ts`).
 */

/** The api's bound on requests in flight at a stop, in ms. */
export const API_STOP_GRACE_ENV = 'PODIUM_API_STOP_GRACE_MS'
/** The Sync process's window over which it closes its feed sockets at a stop, in ms. */
export const SYNC_STOP_WINDOW_ENV = 'PODIUM_SYNC_STOP_WINDOW_MS'
/** The background worker's bound on runs in flight at a stop, in ms. */
export const WORKER_STOP_GRACE_ENV = 'PODIUM_WORKER_STOP_GRACE_MS'

export const DEFAULT_API_STOP_GRACE_MS = 20_000
export const DEFAULT_SYNC_STOP_WINDOW_MS = 10_000
export const DEFAULT_WORKER_STOP_GRACE_MS = 20_000

/** The longest grace a setting may name: Fly's longest kill timeout. */
const MAX_STOP_GRACE_MS = 300_000

type StopGraceEnv =
  | typeof API_STOP_GRACE_ENV
  | typeof SYNC_STOP_WINDOW_ENV
  | typeof WORKER_STOP_GRACE_ENV

/**
 * The grace `name` sets, or `poolDefault` in a pool process and 0 elsewhere. A value that is not
 * a whole number of milliseconds from 0 to 300000 refuses the start.
 */
export function stopGraceMs(
  name: StopGraceEnv,
  pool: boolean,
  poolDefault: number,
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[name]?.trim()
  if (!raw) return pool ? poolDefault : 0
  const ms = Number(raw)
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_STOP_GRACE_MS) {
    throw new Error(`${name} must be a whole number of milliseconds from 0 to ${MAX_STOP_GRACE_MS}`)
  }
  return ms
}

/** The api's grace: {@link DEFAULT_API_STOP_GRACE_MS} in a pool process. */
export const apiStopGraceMs = (pool: boolean, env?: Record<string, string | undefined>) =>
  stopGraceMs(API_STOP_GRACE_ENV, pool, DEFAULT_API_STOP_GRACE_MS, env)

/** The Sync window: {@link DEFAULT_SYNC_STOP_WINDOW_MS} in a pool process. */
export const syncStopWindowMs = (pool: boolean, env?: Record<string, string | undefined>) =>
  stopGraceMs(SYNC_STOP_WINDOW_ENV, pool, DEFAULT_SYNC_STOP_WINDOW_MS, env)

/** The worker's grace: {@link DEFAULT_WORKER_STOP_GRACE_MS} in a pool process. */
export const workerStopGraceMs = (pool: boolean, env?: Record<string, string | undefined>) =>
  stopGraceMs(WORKER_STOP_GRACE_ENV, pool, DEFAULT_WORKER_STOP_GRACE_MS, env)
