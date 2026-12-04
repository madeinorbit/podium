/**
 * @podium/server — session registry + Hono/ws/tRPC server. Exports the tRPC AppRouter type.
 */

export type {
  MemberOfRequest,
  MemberRefusal,
  MemberResolution,
} from './identity/member-of-request'
export { createMemberOfRequest, refusalAnswer } from './identity/member-of-request'
// The identity seam of a hosted composition root (docs/design/people-and-sign-in.md, section 3).
export type { ExistingMember, IdentitySeam, IdentitySeamDeps } from './identity/server-identity'
export type { PodiumPlugin, PodiumPluginHooks } from './plugins'
export * from './relay'
export type { ServerRoleConfig } from './roles'
export type { AppRouter } from './router'
export type { ServerHandle } from './server'
export { startServer } from './server'
export { startServerProcess } from './server-process'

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
