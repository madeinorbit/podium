/**
 * THE OPERATOR PATHS ARE NEVER SERVED TO THE FRONT (POD-9106; design "Direct machine
 * connections", POD-9105, section 8).
 *
 * The operator's routes (`/operator/*`), the platform's operator routes (`/platform/operator/*`)
 * and `/metrics` are reached on each process's own private address. The front (Caddy) answers
 * 404 for them too, but this is the rule that counts: every process refuses them when the peer
 * is one of the front's addresses (`PODIUM_ROUTER_ADDRESSES`), whatever spelling the path came
 * in, so it does not depend on how the front decodes a path.
 */
import { getPath } from 'hono/utils/url'
import type { TrustedRouterAddresses } from '../admission-refusals'

/** The path prefixes no request from the front may reach. */
export const FRONT_REFUSED_PATHS = ['/operator', '/platform/operator', '/metrics'] as const

/**
 * The spelling a path is judged in: decoded as the router decodes it (Hono's `getPath`), then
 * again until it no longer changes, runs of slashes and dot segments folded, lower case. Broader
 * than any router reads it, so no spelling a router would route to one of these paths escapes.
 */
export function judgedPath(request: Request): string {
  let path: string
  try {
    path = getPath(request)
  } catch {
    path = new URL(request.url).pathname
  }
  for (let round = 0; round < 4; round++) {
    let decoded: string
    try {
      decoded = decodeURIComponent(path)
    } catch {
      break
    }
    if (decoded === path) break
    path = decoded
  }
  path = path.replace(/\\/g, '/').replace(/\/+/g, '/')
  const segments: string[] = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') segments.pop()
    else segments.push(segment)
  }
  return `/${segments.join('/')}`.toLowerCase()
}

/** Whether a request from `peer` must be refused: the front asked for an operator path. */
export function refusedToFront(
  request: Request,
  peer: string | undefined,
  front: TrustedRouterAddresses,
): boolean {
  if (peer === undefined || !front.has(peer)) return false
  const path = judgedPath(request)
  return FRONT_REFUSED_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}

/** The answer to a refused request: what an unknown path answers. */
export function frontRefusal(): Response {
  return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
}
