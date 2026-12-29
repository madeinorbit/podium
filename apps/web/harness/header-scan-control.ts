/** Capture-only control: the pre-delta header algorithms, with their original
 * memo boundaries. Injected by header-session-speed.ts; never app-imported. */
import type { SessionView } from '@podium/client-core/session-values'
import { residencyBucket } from '@podium/client-core/values'
import { LOADING, type MobxPool } from '@podium/client-graph'
import { headerModel } from '@podium/client-graph/header-companion'
import { headerEntities } from '@podium/client-graph/header-entities'
import { EMPTY_HOST_AGGREGATE, headerHostSession, headerWorkingSession } from '@podium/client-graph/header-session'
import { omitGone } from '@podium/client-graph/lookup'
import type { MachineId } from '@podium/model/browser'

type Memo = <T>(key: string, read: () => T) => T
/** The control scans every known session, as the pre-delta header did. */
const knownSessionIds = (pool: MobxPool) => pool.queries.ids({ kind: 'commandSessions' })
const coldSessionIds = (pool: MobxPool) => knownSessionIds(pool).filter(id => !pool.tables.session.has(id))
export function createScanningHeaderSessions(pool: MobxPool, memo: Memo) {
  const coldSummary = (id: string) => {
    if (omitGone(pool.row('session', id, 'mark')) !== LOADING) return undefined
    const value = omitGone(pool.row('session', id)) as SessionView | typeof LOADING | undefined
    return value === LOADING || !value ? undefined : { ...value, machineOnline: pool.sessionObject(id).machineOnline }
  }
  return {
    working: () => memo('sessionKeys', () => knownSessionIds(pool)).flatMap(id => {
      const cold = coldSummary(id)
      const member = cold ? (cold.archived !== true
        ? memo(`coldWorking:${id}`, () => headerWorkingSession(coldSummary(id))) : null)
        : headerModel(pool).session(pool.sessionObject(id)).headerWorking
      return member ? [member] : []
    }),
    aggregate: (machineId: MachineId | undefined) => {
      const result = structuredClone(EMPTY_HOST_AGGREGATE)
      if (!machineId) return result
      const members = headerEntities(pool).members('machine', machineId, 'sessions').map(id => headerModel(pool).session(pool.sessionObject(id)).headerHost)
      for (const id of coldSessionIds(pool)) {
        const summary = coldSummary(id)
        if (summary?.machineId === machineId) members.push(memo(`coldHost:${id}`, () => headerHostSession(coldSummary(id))))
      }
      for (const member of members) {
        if (!member || member.archived) continue
        result.count++
        const word = member.word
        result.phases[residencyBucket[word]]++
        if (member.status !== 'live' || !['idle', 'done', 'needs-you'].includes(word)) continue
        result.idleSplit.idle++
        if (word === 'needs-you' || !member.resumable) result.idleSplit.protected++
        else result.idleSplit.parkable++
      }
      return result
    },
    dispose() {},
  }
}
