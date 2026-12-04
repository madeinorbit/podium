import { issues, sessions } from '../../migrations/schema'
import { defineReaction } from '../reactions/define'

export const messagesRecheckAfterMove = defineReaction({
  id: 'messages.recheck-after-move',
  description: 'A session or an issue worktree moved: look at all waiting mail again.',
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
  needsMachineLink: { removedBy: 'POD-7344' },
  run: async (ctx) => {
    if (!ctx.store) throw new Error(`${ctx.kind} requires a workspace`)
    const modules = ctx.modules
    // The lane scans every workspace; a process's modules serve only their own.
    if (!modules || modules.workspaceId !== ctx.store.workspaceId)
      return { again: { delayMs: 1_000 } }
    // Until the Machine service lease (POD-7344), a machine-link-capable process may have no
    // links for this workspace. Keep the saved sweep for a process that can hand the mail on.
    // There is no persisted online fact; an enrolled, non-revoked machine may be elsewhere.
    if (!modules.machines.onlineMachineIds().length) {
      const enrolled = await ctx.store.machines.listMachines()
      if (!enrolled.some((machine) => machine.revokedAt === null && machine.supersededBy === null))
        return 'done'
      return { again: { delayMs: 1_000 } }
    }
    await modules.messages.sweep()
    return 'done'
  },
})
