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
    await ctx.modules?.messages.sweep()
    return 'done'
  },
})
