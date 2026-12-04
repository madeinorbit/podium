import { asUserId } from '@podium/model'
import { asSystemWrite } from '../../plain-command-scope'
import { DurableStops } from '../credentials/durable-stops'
import { CredentialHealth } from '../credentials/health'
import { PLACEMENT_REMOVAL_NUDGE } from '../credentials/placements'
import { type JobKind, type JobKinds, jobKinds } from '../jobs/kinds'
import { nudgeMachine } from '../machine-nudges'
import { MEMBER_ACCESS_FOLLOW_UP } from './access-follow-up'

/**
 * THE FOLLOW-UP OF A MEMBER'S ACCESS CHANGE (POD-7850; POD-7880).
 *
 * Runs after the membership change committed, on a background worker: it reads the store and
 * saves stops (`DurableStops`), which each machine takes when it connects, from whichever
 * process holds its link. Nothing here needs a machine link or a module of the serving process,
 * so an offline machine owes no retry: its stops wait for it.
 *
 * A removal also removes the member's credentials everywhere: their notices resolve, and their
 * placements are left `removal-pending` with a nudge to their machine: the process that holds
 * its link removes them at once (`Placements.retryPendingOn`), or when the machine connects.
 */
export function defineMemberAccessFollowUp(registry: JobKinds): JobKind<undefined> {
  return registry.define({
    ...MEMBER_ACCESS_FOLLOW_UP,
    maxItems: 1,
    run: async (ctx) => {
      if (!ctx.store) throw new Error(`${ctx.kind} requires a workspace`)
      const store = ctx.store
      const memberId = asUserId(ctx.key)
      const stops = new DurableStops({ store })
      // Re-read the current applied state: a burst of changes is one owed follow-up.
      const state = await store.users.accessState(memberId)
      if (state === 'removed') {
        // The member's own sessions first, so their stops say why: the member was removed. The
        // credentials' removal then stops every other session on them (it adds nothing where a
        // stop now is open), and runs even when the stops above failed.
        try {
          await stops.memberLeft(memberId, 'removed')
        } finally {
          await new CredentialHealth({
            store,
            durableStops: stops,
            nudgePlacementRemoval: async (machineId) =>
              await nudgeMachine(store, machineId, PLACEMENT_REMOVAL_NUDGE),
            // The removed credentials' open notices resolve; nothing new is raised here.
            notices: {
              emit: async () => {},
              resolve: async (key) => {
                const at = new Date().toISOString()
                await asSystemWrite(async () => await store.notices.resolveByKey(key, at))
              },
            },
          }).removeMemberCredentials(memberId)
        }
      } else if (state === 'disabled') {
        await stops.memberLeft(memberId, 'disabled')
      } else {
        await stops.memberReturned(memberId)
      }
      return 'done'
    },
  })
}

export const memberAccessFollowUp = defineMemberAccessFollowUp(jobKinds)
