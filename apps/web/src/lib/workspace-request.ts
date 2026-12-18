import { WorkspaceAccess } from '@podium/client-core/live-connection'
import { workspaceSlug } from '@podium/client-core/router'
import { workspaceRequestInit as requestForWorkspace } from '@podium/client-core/transport'

export { workspaceSlug } from '@podium/client-core/router'

/** The page's hosted workspace selector for browser-visible URLs. */
export function currentWorkspaceSlug(
  pathname = globalThis.location?.pathname ?? '',
): string | undefined {
  return workspaceSlug(pathname)
}

export function workspaceRequestInit(
  input: RequestInfo | URL,
  init?: RequestInit,
): RequestInit | undefined {
  // A move names the immutable workspace id. Keep that selector on the
  // replica and tRPC requests as well as the login probe and sockets.
  return globalThis.location ? requestForWorkspace(input, init) : init
}

export const webWorkspace = new WorkspaceAccess()

export const workspaceFetch: typeof fetch = (input, init) =>
  webWorkspace.observe(fetch(input, workspaceRequestInit(input, init)))

export function workspaceSocketUrl(url: string, pathname: string): string {
  const slug = currentWorkspaceSlug(pathname)
  if (!slug) return url
  const parsed = new URL(url)
  parsed.searchParams.set('workspace', slug)
  return parsed.href
}
