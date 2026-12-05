import { issues, sessions } from '../../migrations/schema'
import { defineReaction } from '../reactions/define'

export const messagesRecheckAfterMove = defineReaction({
  id: 'messages.recheck-after-move',
  description: 'A session or an issue worktree moved: try all waiting mail again.',
  on: [
    {
      kind: 'session',
      sources: [
        {
          table: sessions,
          ops: ['u', 'd'],
          columns: [sessions.issueId, sessions.cwd, sessions.deletedAt],
        },
      ],
    },
    {
      kind: 'issueProjection',
      sources: [{ table: issues, ops: ['u'], columns: [issues.worktreePath, issues.deletedAt] }],
    },
  ],
  key: 'workspace',
  maxItems: 1,
  // Rows only (POD-7917): every target with waiting mail gets its delivery job, due now, in
  // pages of two statements. The jobs run where the message service is; this needs only the
  // store, so it runs in the background worker. A run stopped between pages starts again.
  run: async (ctx) => {
    if (!ctx.store) throw new Error(`${ctx.kind} requires a workspace`)
    const finished = await ctx.store.messages.scheduleEveryWaitingTarget({
      stop: () => ctx.signal.aborted,
    })
    return finished ? 'done' : 'more'
  },
})
