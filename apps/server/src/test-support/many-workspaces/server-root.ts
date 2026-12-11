/**
 * ONE SERVER PROCESS OF THE MANY-WORKSPACE HARNESS (POD-8183; design POD-8084, task 8a).
 *
 * The composition root a hosted deployment has, and nothing more: `startServerProcess` with
 * `mode: 'hosted'`, the roles from `PODIUM_SERVER_ROLES`, every other setting from the
 * environment the harness gives it (the database, the operator token, the private path of
 * POD-8030, the router's address). No test-only option and no test seam: the harness controls
 * the process only through its operator route and `/version`, and reads its log (NDJSON on
 * stdout). With `MANY_WORKSPACES_SELF_HOSTED=1` it is an ordinary self-hosted server instead
 * (SQLite, no role named), as `podium server` starts one.
 *
 * It tells its parent its port over IPC once it serves, and stops on SIGTERM.
 */
import { addSink } from '@podium/logger'
import { createStdoutSink } from '@podium/logger/node'
import { startServerProcess } from '../../server-process'

/** Set to `1`: an ordinary self-hosted server, not a hosted process. */
export const SELF_HOSTED_ENV = 'MANY_WORKSPACES_SELF_HOSTED'
/** How long a workspace with no hold stays loaded, in ms; unset: the server's default. */
export const IDLE_DROP_MS_ENV = 'MANY_WORKSPACES_IDLE_DROP_MS'
/**
 * Set to `1` with {@link SELF_HOSTED_ENV}: the start-time probe of POD-8101's report (its
 * acceptance 7), `startServer({ port: 0, backgroundWorker: 'off', syncChild: 'off' })` to its
 * answer on a migrated SQLite state folder. The harness stops it once it has reported.
 */
export const START_PROBE_ENV = 'MANY_WORKSPACES_START_PROBE'

/** What the process tells its parent once it serves. */
export interface ServerRootReady {
  readonly type: 'ready'
  readonly port: number
  /** From the call of `startServerProcess` to its answer, in ms (the module load excluded). */
  readonly startMs: number
}

if (import.meta.main) {
  addSink(createStdoutSink({ minLevel: 'info' }))
  const selfHosted = process.env[SELF_HOSTED_ENV] === '1'
  const probe = selfHosted && process.env[START_PROBE_ENV] === '1'
  const idleDropMs = Number(process.env[IDLE_DROP_MS_ENV])
  const before = performance.now()
  const handle = await startServerProcess({
    port: 0,
    ...(selfHosted ? {} : { mode: 'hosted' as const, trustedProxyHops: 1 }),
    ...(probe ? { backgroundWorker: 'off' as const, syncChild: 'off' as const } : {}),
    ...(Number.isFinite(idleDropMs) && idleDropMs >= 0 ? { idleDropMs } : {}),
  })
  const startMs = performance.now() - before
  const stop = () => {
    void handle.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error)
        process.exit(1)
      },
    )
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  process.send?.({ type: 'ready', port: handle.port, startMs } satisfies ServerRootReady)
}
