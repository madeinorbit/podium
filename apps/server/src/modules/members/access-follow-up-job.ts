import { asUserId } from '@podium/model'
import { type JobKind, type JobKinds, jobKinds } from '../jobs/kinds'
import { MEMBER_ACCESS_FOLLOW_UP } from './access-follow-up'

export function defineMemberAccessFollowUp(registry: JobKinds): JobKind<undefined> {
  return registry.define({
    ...MEMBER_ACCESS_FOLLOW_UP,
    maxItems: 1,
    needsMachineLink: { removedBy: 'POD-7301' },
    run: async (ctx) => {
      if (!ctx.store) throw new Error(`${ctx.kind} requires a workspace`)
      const svc = ctx.modules?.credentialHealth
      if (!svc) return { again: { delayMs: 5_000 } }
      const memberId = asUserId(ctx.key)
      // Re-read the current applied state: a burst of changes is one owed follow-up.
      const state = await ctx.store.users.accessState(memberId)
      if (state === 'removed') {
        await svc.removeMemberCredentials(memberId)
        await svc.afterMemberLeft(memberId, 'removed')
      } else if (state === 'disabled') {
        await svc.afterMemberLeft(memberId, 'disabled')
      } else {
        await svc.afterMemberReturned(memberId)
      }
      return 'done'
    },
  })
}

export const memberAccessFollowUp = defineMemberAccessFollowUp(jobKinds)
