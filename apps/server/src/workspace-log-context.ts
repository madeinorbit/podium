/**
 * WHICH WORKSPACE A LOG LINE IS FOR (POD-8104; design POD-8084, task 5b).
 *
 * Every record written while this process works for a workspace carries `workspaceId`, and a
 * record of the process itself carries none. The field comes from the call context of
 * `@podium/logger/node` (an `AsyncLocalStorage`): no `log.*` call site names it. A call that
 * names `workspaceId` itself keeps its own (an operator route writing about B while serving A).
 *
 * WHERE THE CONTEXT IS ENTERED ({@link runInWorkspaceLog}):
 * - `composeData` (workspace-composition.ts) and `composeLive` (live/live-composition.ts), and the
 *   workspace host's load and close of a composition (workspace-host.ts): every timer, promise
 *   and subscription a composition starts carries its workspace;
 * - the workspace edge's HTTP middleware, for a bound request (workspace-edge.ts);
 * - the socket plane's `open`, `message` and `close` of a socket bound to a workspace, its
 *   upgrade once bound, and the heartbeat's per-composition member check (gateway/ws-server.ts);
 * - a job run of a workspace, in every lane and in the background worker
 *   (modules/jobs/runner.ts);
 * - a wake-up listener, fixed to the context it subscribed in with `bindLogContext`
 *   (store/workspace-wake-up.ts).
 *
 * PROCESS-LEVEL THINGS ARE CREATED OUTSIDE ANY CONTEXT ({@link runOutsideLogContext}). Each is
 * created lazily by whatever call needs it first, often while serving a workspace, and would
 * otherwise name that workspace on every line it writes for the rest of the process. THE
 * CHECKLIST FOR A REVIEWER; a new one belongs here:
 * 1. the wake-up hub's poll timer, its listener start and its transport's reconnect, and its
 *    publish batch (store/workspace-wake-up.ts; the Postgres listener in
 *    store/workspace-wake-up-pg.ts and the local one in store/workspace-wake-up-local.ts are
 *    started from the hub's listener start);
 * 2. the two socket heartbeats (gateway/plane-liveness.ts);
 * 3. the job runner's scan loop, its poll and renewal timers and its summary interval
 *    (modules/jobs/runner.ts);
 * 4. the Postgres driver's pool: its connections are opened by the reservation queue
 *    (store/executor/pg-driver.ts); and the database's change capture, attached by the first
 *    workspace that loads (store.ts `attachChangeLog`);
 * 5. the workspace hosts' idle timers (workspace-host.ts);
 * 6. the lazily opened file sinks of `LogIngestService` and `FleetLogStore`: their writer's
 *    drain, which opens them (modules/logs/queued-writer.ts);
 * 7. the interval of `MobileClientVersions` (gateway/mobile-client-versions.ts);
 * 8. the background worker child's supervisor, which a workspace's registry restarts after a
 *    server move's pause (installation.ts `backgroundFileWork.resume`).
 *
 * The per-workspace activity line (workspace-activity.ts) needs no timer: it is written by a
 * workspace's own entries, so it is in that workspace's context or names it itself.
 */
import {
  bindLogContext,
  currentLogContext,
  runOutsideLogContext,
  runWithLogContext,
} from '@podium/logger/node'
import type { WorkspaceId } from '@podium/model'

export { bindLogContext, runOutsideLogContext }

/** Run `fn` as work for `workspaceId`: its records, and those of what it starts, name it. */
export function runInWorkspaceLog<T>(workspaceId: WorkspaceId | string, fn: () => T): T {
  return runWithLogContext({ workspaceId }, fn)
}

/** The workspace the current call works for, or undefined for the process's own work. */
export function loggedWorkspace(): WorkspaceId | undefined {
  const id = currentLogContext()?.workspaceId
  return typeof id === 'string' ? (id as WorkspaceId) : undefined
}
