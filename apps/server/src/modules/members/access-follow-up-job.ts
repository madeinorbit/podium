import { asUserId } from '@podium/model'
import { type JobKind, type JobKinds, jobKinds } from '../jobs/kinds'
import { MEMBER_ACCESS_FOLLOW_UP } from './access-follow-up'

/** An unlinked claimant yields to a linked process without spinning while machines are offline. */
export const memberAccessRetryMs = (attempt: number): number =>
  Math.min(30_000, 250 * 2 ** Math.max(0, Math.min(7, attempt - 1)))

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
        return { again: { delayMs: memberAccessRetryMs(ctx.attempt) } }
      }
      const memberId = asUserId(ctx.key)
      // Re-read the current applied state: a burst of changes is one owed follow-up.
      const state = await ctx.store.users.accessState(memberId)
      // TEMPORARY (POD-7301): the per-workspace Machine service lease removes this guard.
      // A machine-role process can hold no links. It must leave the stop for the linked
      // process, rather than finish from its empty running-session set. Stored enrollment
      // is conservative: presence is local until that lease exists, never inferred from age.
      // The stop's durable machine command must ultimately be authored without a local
      // session registry, then handed over when the machine connects, instead of checking links.
      if (state !== 'active' && modules.machines.onlineMachineIds().length === 0) {
        const enrolled = (await ctx.store.machines.listMachines()).some(
          (machine) => machine.revokedAt === null && machine.supersededBy === null,
        )
        if (enrolled) return { again: { delayMs: memberAccessRetryMs(ctx.attempt) } }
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
