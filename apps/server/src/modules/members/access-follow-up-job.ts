import { asUserId } from '@podium/model'
import { type JobKind, type JobKinds, jobKinds } from '../jobs/kinds'
import { MEMBER_ACCESS_FOLLOW_UP } from './access-follow-up'

/** An unlinked claim costs one second until POD-7880 authors the stop without a local link. */
const MEMBER_ACCESS_LINK_RETRY_MS = 1_000

export function defineMemberAccessFollowUp(registry: JobKinds): JobKind<undefined> {
  return registry.define({
    ...MEMBER_ACCESS_FOLLOW_UP,
    maxItems: 1,
    needsMachineLink: { removedBy: 'POD-7301' },
    run: async (ctx) => {
      if (!ctx.store) throw new Error(`${ctx.kind} requires a workspace`)
      const modules = ctx.modules
      const svc = modules?.credentialHealth
      if (!modules || !svc) return { again: { delayMs: 5_000 } }
      // Machine-link runners scan every workspace; a process's modules serve only their own.
      if (modules.workspaceId !== ctx.store.workspaceId) {
        return { again: { delayMs: MEMBER_ACCESS_LINK_RETRY_MS } }
      }
      const memberId = asUserId(ctx.key)
      // Re-read the current applied state: a burst of changes is one owed follow-up.
      const state = await ctx.store.users.accessState(memberId)
      // TEMPORARY (POD-7880; then POD-7301's Machine service lease): remove this guard when
      // the durable stop can be authored without a local session registry.
      // A machine-role process can hold no links. It must leave the stop for the linked
      // process, rather than finish from its empty running-session set. Stored enrollment
      // is conservative: presence is local until that lease exists, never inferred from age.
      // The stop's durable machine command must ultimately be authored without a local
      // session registry, then handed over when the machine connects, instead of checking links.
      if (modules.machines.onlineMachineIds().length === 0) {
        const enrolled = (await ctx.store.machines.listMachines()).some(
          (machine) => machine.revokedAt === null && machine.supersededBy === null,
        )
        if (enrolled) return { again: { delayMs: MEMBER_ACCESS_LINK_RETRY_MS } }
      }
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
