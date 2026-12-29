import { asUserId } from '@podium/model'
import { asSystemWrite } from '../../plain-command-scope'
import { endConnectionsOf, recheckRepliesOf } from '../assistant-connections/ending'
import { DurableStops } from '../credentials/durable-stops'
import { CredentialHealth } from '../credentials/health'
import { Placements } from '../credentials/placements'
import { type JobKind, type JobKinds, jobKinds } from '../jobs/kinds'
import { forgetSandboxSetup } from '../machines/sandbox-setup'
import { MEMBER_ACCESS_FOLLOW_UP } from './access-follow-up'

/**
 * THE FOLLOW-UP OF A MEMBER'S ACCESS CHANGE (POD-7850; POD-7880).
 *
 * Runs after the membership change committed, on a background worker: it reads the store and
 * saves stops (`DurableStops`), which each machine takes when it connects, from whichever
 * process holds its link. Nothing here needs a machine link or a module of the serving process,
 * so an offline machine owes no retry: its stops wait for it.
 *
 * A removal also removes the member's credentials everywhere: their notices resolve, and each of
 * their placements becomes `removal-pending` with its removal's machine command, created here in
 * the placement's own transaction (POD-8075): the command waits for its machine, however long it
 * is offline, and nothing asks again on a connect.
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
          await store.transact(async () => await forgetSandboxSetup(store, memberId))
          await stops.memberLeft(memberId, 'removed')
          // The assistants they connected are refused already, since they are no member. The
          // connections end for good here, so the platform deletes the tokens (POD-9275).
          await endConnectionsOf(store, memberId, new Date())
        } finally {
          await new CredentialHealth({
            store,
            durableStops: stops,
            placements: new Placements({ store }),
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
        // Their assistants are refused now; replies a machine already holds are taken back by a
        // job of its own, so a stop that fails here does not delay it (POD-9295).
        await recheckRepliesOf(store, memberId)
        await stops.memberLeft(memberId, 'disabled')
      } else {
        await stops.memberReturned(memberId)
      }
      return 'done'
    },
  })
}

export const memberAccessFollowUp = defineMemberAccessFollowUp(jobKinds)
