import { type AgentNow, agentNowOf } from '@podium/client-core/live'
import type { SessionView } from '@podium/client-core/session-values'
import { compareStructural } from 'mobx'
import { omitGone } from './lookup'
import type { MobxPool } from './pool'
import { LOADING, type Loaded } from './worklist/rollup'

interface Joined {
  readonly now: AgentNow
  readonly online: boolean | undefined
  readonly value: SessionView
}
/** The last value made for a stored row: a reader that compares by identity sees no change. */
const joined = new WeakMap<object, Joined>()

/**
 * A SESSION AS A PLAIN VALUE, for a reader that holds a stored row and not the shared model (a
 * menu, a plain React prop). A stored row says nothing of a running agent, so what the shared
 * model answers (`agentNow`) is joined to it here (POD-9450): its state, whether that is current,
 * and the link to its machine. A new value when one of them or the row changes, never for a tick
 * of activity.
 */
export function sessionRow(pool: MobxPool, id: string): Loaded<SessionView> {
  const row = omitGone(pool.row('session', id)) as Loaded<SessionView>
  const { live } = pool
  if (!live || !row || row === LOADING || (row.status !== 'live' && row.status !== 'starting'))
    return row
  const now = agentNowOf(row, live.sessionActivityOf(id))
  const online = row.machineId ? live.onlineOf(row.machineId) : undefined
  const last = joined.get(row)
  if (last && last.online === online && compareStructural(last.now, now)) return last.value
  const value = {
    ...row,
    agentState: now.state,
    agentStateLive: now.live,
    machineOnline: online,
  } as SessionView
  joined.set(row, { now, online, value })
  return value
}
