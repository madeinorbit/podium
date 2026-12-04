/** A saved record is the reason to reconsider its deadline. The handler re-reads it. */
import { parseIssueUserStateRowId, parseSessionUserStateRowId } from '@podium/model'
import {
  automations,
  issues,
  issueUserState,
  sessions,
  sessionUserState,
} from '../../migrations/schema'
import { defineReaction, type ReactionSourceFilter } from '../reactions/define'
import { type HousekeepingName, scheduleHousekeeping } from './schedule'

const deadlines = [
  ['automation', ['automation-fires']],
  ['issueProjection', ['issue-auto-archive', 'worktree-gc']],
  ['issueUserState', ['issue-auto-archive']],
  ['session', ['session-auto-archive', 'queued-messages-expiry']],
  ['sessionUserState', ['session-auto-archive']],
] as const
const deadlineSources = {
  automation: [
    {
      table: automations,
      columns: [automations.enabled, automations.nextRunAt, automations.deletedAt],
    },
  ],
  issueProjection: [
    {
      table: issues,
      columns: [
        issues.stage,
        issues.closedReason,
        issues.closedAt,
        issues.archived,
        issues.deletedAt,
        issues.parentId,
        issues.worktreePath,
        issues.ownerUserId,
      ],
    },
  ],
  issueUserState: [{ table: issueUserState, columns: [issueUserState.readAt] }],
  session: [
    {
      table: sessions,
      columns: [
        sessions.status,
        sessions.stoppedAt,
        sessions.archived,
        sessions.deletedAt,
        sessions.ownerUserId,
      ],
    },
  ],
  sessionUserState: [{ table: sessionUserState, columns: [sessionUserState.readAt] }],
} satisfies Record<(typeof deadlines)[number][0], readonly ReactionSourceFilter[]>

for (const [kind, names] of deadlines) {
  defineReaction({
    id: `housekeeping.${kind}-deadline`,
    description: 'Re-arm housekeeping when the saved reason changes.',
    on: { kind, sources: deadlineSources[kind] },
    maxItems: 1,
    run: async (ctx) => {
      if (!ctx.store) throw new Error('housekeeping requires a workspace')
      const key =
        kind === 'sessionUserState'
          ? parseSessionUserStateRowId(ctx.recordId).sessionId
          : kind === 'issueUserState'
            ? parseIssueUserStateRowId(ctx.recordId).entityId
            : ctx.recordId
      return await ctx.commit(async () => {
        for (const name of names)
          await scheduleHousekeeping(
            ctx.database,
            ctx.store!.workspaceId,
            name as HousekeepingName,
            key,
          )
      }, 'done')
    },
  })
}

defineReaction({
  id: 'housekeeping.policy-changed',
  description: 'Re-arm housekeeping after a policy change.',
  on: { kind: 'instancePreferences' },
  key: 'workspace',
  run: async (ctx) => {
    if (!ctx.store) throw new Error('housekeeping requires a workspace')
    return await ctx.commit(async () => {
      await scheduleHousekeeping(ctx.database, ctx.store!.workspaceId, 'steward-poll')
      await scheduleHousekeeping(ctx.database, ctx.store!.workspaceId, 'worktree-gc', '@')
    }, 'done')
  },
})
