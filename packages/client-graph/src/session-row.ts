import type { AgentNow } from '@podium/client-core/live'
import type { SessionView } from '@podium/client-core/session-values'
import { compareStructural } from 'mobx'
import { omitGone } from './lookup'
import type { SessionModel } from './models'
import type { MobxPool } from './pool'
import { LOADING, type Loaded } from './worklist/rollup'

interface Joined {
  readonly session: SessionModel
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
  if (!row || row === LOADING) return row
  const session = pool.sessionObject(id)
  const now = session.agentNow
  const online = row.machineId ? pool.live?.onlineOf(row.machineId) : undefined
  const last = joined.get(row)
  if (last?.session === session && last.online === online && compareStructural(last.now, now))
    return last.value
  const value = {
    ...row,
    agentState: now.state,
    agentStateLive: now.live,
    machineOnline: online,
    turnFinishedAt: session.turnFinishedAt,
    unread: session.needsReadMark,
    // Only consumers of this time should wake for a tick of activity.
    get activityAt() {
      return session.activityAt
    },
  } as SessionView
  joined.set(row, { session, now, online, value })
  return value
}
