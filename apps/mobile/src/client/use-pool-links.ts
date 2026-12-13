import type { IssueReferenceModel } from '@podium/client-core/values'
import { headerView } from '@podium/client-graph/header-views'
import { machineFacts } from '@podium/client-graph/machine-facts'
import { mobileInboxViews } from '@podium/client-graph/mobile-inbox'
import type { HostMetricsWire, MachineFacts } from '@podium/model'
import type { PodiumTarget } from '@podium/protocol'
import { useCallback, useEffect, useRef } from 'react'
import { useMobilePool, useMobilePoolProjection } from './mobile-pool'

const EMPTY_CHIP: { known: boolean; model: IssueReferenceModel | null } = {
  known: false,
  model: null,
}
const EMPTY_LIVE: { machines: readonly MachineFacts[]; hosts: readonly HostMetricsWire[] } = {
  machines: [],
  hosts: [],
}
const EMPTY_LINK = {
  booting: true,
  route: null as string | null,
  sessions: [] as import('@podium/client-core/session-values').SessionView[],
}
type Pool = Parameters<typeof mobileInboxViews>[0]
/** My fleet as plain values: new when a machine's facts move, never on a
 *  health sample (POD-6644; Pulse memoizes on this array). */
const readMachines = (pool: Pool): MachineFacts[] => headerView(pool).machines().map(machineFacts)
const readHosts = (pool: Pool) => headerView(pool).metrics()
/** This account's quota, pushed by the server (LiveStore, POD-5798). */
const readQuota = (pool: Pool) => headerView(pool).quotas()
/** This account's usage: reading it while Pulse is mounted is what holds `account.usage`. */
const readUsage = (pool: Pool) => pool.live?.usage()

/**
 * The phone's pool readers for references, links and Pulse. The inbox and
 * sessions screens these sat beside were never routed and are gone
 * (POD-7088); their all-sessions readers with them.
 */
export function usePoolRefChip(token: string, refKind: 'issue' | 'session', prefix: string) {
  const read = useCallback(
    (pool: Pool) => mobileInboxViews(pool)?.chip(token, refKind, prefix) ?? EMPTY_CHIP,
    [token, refKind, prefix],
  )
  return useMobilePoolProjection(read, EMPTY_CHIP)
}

/** My machines alone: a host sample does not re-render the reader (Pulse's
 *  root reads only these; host samples subscribe where they are drawn). */
export function usePulseMachines(): readonly MachineFacts[] {
  return useMobilePoolProjection(readMachines, EMPTY_LIVE.machines)
}

export function usePulseLive() {
  // Independent projections preserve the machine array identity when only a
  // health sample moves; Pulse's polling effect depends on that identity.
  const machines = useMobilePoolProjection(readMachines, EMPTY_LIVE.machines)
  const hosts = useMobilePoolProjection(readHosts, EMPTY_LIVE.hosts)
  const quota = useMobilePoolProjection(readQuota, [])
  const usage = useMobilePoolProjection(readUsage, undefined)
  return { machines, hosts, quota, usage }
}

/** Pending handoffs observe their addressed target. Ordinary taps read the
 * same current pool at dispatch and asynchronously wait only for LOADING. */
export function usePoolLinkData(target: PodiumTarget | null) {
  const pool = useMobilePool()
  const current = useRef(pool)
  current.current = pool
  const waiting = useRef(
    new Set<{ target: PodiumTarget; resolve: (route: string | null) => void }>(),
  )
  const read = useCallback(
    (current: Pool) => {
      const views = mobileInboxViews(current)
      const route = target && views ? views.route(target) : null
      const session =
        target?.kind === 'session' && views ? views.session(target.session) : undefined
      return {
        booting:
          !views || views.booting() || typeof route === 'symbol' || typeof session === 'symbol',
        route: typeof route === 'string' ? route : null,
        sessions: session && typeof session !== 'symbol' ? [session] : [],
      }
    },
    [target],
  )
  const data = useMobilePoolProjection(read, EMPTY_LINK)
  // biome-ignore lint/correctness/useExhaustiveDependencies: readiness retriggers early taps after the source is registered on the same pool
  useEffect(() => {
    const views = pool && mobileInboxViews(pool)
    if (!views) return
    for (const request of waiting.current) {
      waiting.current.delete(request)
      void Promise.resolve(views.resolveRoute(request.target)).then(request.resolve)
    }
  }, [pool, data.booting])
  useEffect(
    () => () => {
      for (const request of waiting.current) request.resolve(null)
      waiting.current.clear()
    },
    [],
  )
  // Keep the activator stable while null becomes a pool: an early tap waits
  // for this owner, and teardown cancels it through the host's active guard.
  const resolveRoute = useCallback((next: PodiumTarget) => {
    const views = current.current && mobileInboxViews(current.current)
    if (views) return views.resolveRoute(next)
    return new Promise<string | null>((resolve) => {
      waiting.current.add({ target: next, resolve })
    })
  }, [])
  return { ...data, resolveRoute }
}

export { reconcileScreeningIds } from '@podium/client-graph/mobile-triage'
