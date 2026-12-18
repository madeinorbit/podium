/**
 * @podium/server — session registry + Hono/ws/tRPC server. Exports the tRPC AppRouter type.
 */

// A plugin's per-workspace hooks (POD-8184): what `onWorkspace` and `onMachineWorkspace` are given.
export type { ApiServices } from './api-services'
export type { DataEventMap, DataEvents } from './data-events'
export type {
  MemberOfRequest,
  MemberRefusal,
  MemberResolution,
} from './identity/member-of-request'
export { createMemberOfRequest, refusalAnswer } from './identity/member-of-request'
// The identity seam of a hosted composition root (docs/design/people-and-sign-in.md, section 3).
export type { ExistingMember, IdentitySeam, IdentitySeamDeps } from './identity/server-identity'
export * from './live/relay'
// What the hosted front and its generated config read of the live directory (POD-9106).
export { CONNECT_KEY_ENV, CONNECT_KEY_PREVIOUS_ENV } from './live-directory/connect-token'
export { FRONT_CONTRACT, type FrontBodyLimit } from './live-directory/front-contract'
export { LIVE_SLOTS_ENV, type LiveSlot } from './live-directory/slots'
export type { EventBus, EventMap } from './modules/bus'
export type { JobKindRef, JobOutcome, JobRunContext } from './modules/jobs/kinds'
export type { NoticeMailPort } from './modules/notify/mail'
export type {
  PluginJobKindDefinition,
  PluginJobKinds,
  PluginJobs,
  PluginMachineWorkspace,
  PluginWorkspace,
  PodiumPlugin,
  PodiumPluginHooks,
  ServerErrorReport,
  WorkspaceLimits,
} from './plugins'
export type { ServerRoleConfig } from './roles'
export type { AppRouter } from './router'
export type { ServerHandle } from './server'
export { startServer } from './server'
export { startServerProcess } from './server-process'
// A plugin's route reads the parts of its request's workspace here (POD-8091): the data
// composition the edge bound the request to, never one kept beyond it.
export type { DataComposition } from './workspace-composition'
export { workspaceOf } from './workspace-edge'
export type { SuspensionChange } from './workspace-lifecycle'

/**
 * A background worker process (POD-7291), for a hosted root's own worker command: given the
 * identity seam it also follows a separate identity database (POD-7947).
 */
export async function startBackgroundWorker(
  ...args: Parameters<typeof import('./background-worker').startBackgroundWorker>
): ReturnType<typeof import('./background-worker').startBackgroundWorker> {
  const { startBackgroundWorker: start } = await import('./background-worker')
  return await start(...args)
}

/**
 * The Sync process, loaded when it is started: only a Sync process builds the serving edge
 * (`gateway/feed-serving.ts`, `gateway/feed-tail.ts`), so no other role's process loads it
 * (POD-7769).
 */
export async function startSyncProcess(
  ...args: Parameters<typeof import('./sync-process').startSyncProcess>
): ReturnType<typeof import('./sync-process').startSyncProcess> {
  const { startSyncProcess: start } = await import('./sync-process')
  return await start(...args)
}
