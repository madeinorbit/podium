import { issues, sessions } from '../../migrations/schema'
import { defineReaction } from '../reactions/define'

export const messagesRecheckAfterMove = defineReaction({
  id: 'messages.recheck-after-move',
  description: 'A session or an issue worktree moved: look at all waiting mail again.',
  on: [
    {
      kind: 'session',
      sources: [{ table: sessions, ops: ['u', 'd'], columns: [sessions.issueId, sessions.cwd] }],
    },
    {
      kind: 'issueProjection',
      sources: [{ table: issues, ops: ['u'], columns: [issues.worktreePath, issues.deletedAt] }],
    },
  ],
  key: 'workspace',
  maxItems: 1,
  needsMachineLink: { removedBy: 'POD-7344' },
  run: async (ctx) => {
    // Until the Machine service lease (POD-7344), a machine-link-capable process may have no
    // links for this workspace. Keep the saved sweep for a process that can hand the mail on.
    // There is no persisted online fact; an enrolled, non-revoked machine may be elsewhere.
    if (!ctx.modules?.machines.onlineMachineIds().length) {
      const enrolled = await ctx.store?.machines.listMachines()
      if (!enrolled?.some((machine) => machine.revokedAt === null && machine.supersededBy === null))
        return 'done'
      return {
        again: { delayMs: Math.min(30_000, 250 * 2 ** Math.max(0, Math.min(7, ctx.attempt - 1))) },
      }
    }
    await ctx.modules?.messages.sweep()
    return 'done'
  },
})
