/**
 * WHAT PUTS SESSION IDS IN THE ACTIVITY FEED'S BATCHES (POD-8049), between processes: the
 * signals of the workspace wake-up and this store's local refresh. The relay hands it to the
 * feed's `listen`; the two-process test runs the same wiring. The feed listens only while it has
 * a subscriber.
 *
 * - `saved-reading`: a `session.activity` or `session.agentState` value committed in any process.
 *   After a transport reconnect the listener gets undefined and the feed catches up by `saved_at`.
 * - local refresh `session`: a session started, stopped, was deleted, or got a new owner or issue.
 * - `machine-link`: another process's link to a machine went down or came back.
 * - `visibility` and `member-access`: a person's access moved; no resume may span that batch.
 *
 * This process's own machine links reach the feed from the bus (`machine.conditionChanged`), not
 * from here.
 */

import type { ActivityFeedSourceStore } from '../hot-path-ports'
import { type LocalRefreshStore, localRefreshOf } from '../modules/local-refresh'
import { parseSavedReadingName } from '../saved-reading-name'
import type { ActivityFeedInputs } from './activity-feed'

export function activityFeedSources(
  store: ActivityFeedSourceStore & LocalRefreshStore,
): (inputs: ActivityFeedInputs) => () => void {
  return (inputs) => {
    const wakeUps = store.database.wakeUps
    const workspaceId = store.workspaceId
    const offs = [
      wakeUps.subscribeSavedReadings(workspaceId, (names) => {
        if (names === undefined) {
          inputs.activityChanged(undefined)
          return
        }
        const ids = names.flatMap((name) => {
          const parsed = parseSavedReadingName(name)
          return parsed?.topic === 'session.activity' || parsed?.topic === 'session.agentState'
            ? [parsed.recordId]
            : []
        })
        if (ids.length > 0) inputs.activityChanged(ids)
      }),
      localRefreshOf(store).on(['session'], (change) => {
        inputs.sessionsChanged('all' in change ? 'all' : change.ids)
      }),
      wakeUps.subscribeMachineLinks(workspaceId, (machineIds) => {
        inputs.machinesChanged(machineIds ?? 'all')
      }),
      wakeUps.subscribeVisibility(workspaceId, () => inputs.accessMoved()),
      wakeUps.subscribeMemberAccess(workspaceId, () => inputs.accessMoved()),
    ]
    return () => {
      for (const off of offs) off()
    }
  }
}
