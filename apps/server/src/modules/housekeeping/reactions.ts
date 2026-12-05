/** A saved record is the reason to reconsider its deadline. The handler re-reads it. */
import { parseIssueUserStateRowId, parseSessionUserStateRowId } from '@podium/model'
import {
  automations,
  issues,
  issueUserState,
  sessions,
  sessionUserState,
} from '../../migrations/schema'
import { defineReaction, type ReactionChange, type ReactionDefinition } from '../reactions/define'
import { type HousekeepingName, scheduleHousekeeping } from './schedule'

/** No deadline is owed by a removed record. Older producers without a value remain conservative. */
function eligible(
  change: ReactionChange,
  test: (row: Record<string, unknown>) => boolean,
): boolean {
  if (change.op === 'remove') return false
  return change.value === undefined || test(change.value as Record<string, unknown>)
}

/** Shared execution; the capture descriptors stay literal at each declaration. */
function deadline(names: readonly HousekeepingName[]): ReactionDefinition['run'] {
  return async (ctx) => {
    const store = ctx.store
    if (!store) throw new Error('housekeeping requires a workspace')
    const key =
      ctx.recordKind === 'sessionUserState'
        ? parseSessionUserStateRowId(ctx.recordId).sessionId
        : ctx.recordKind === 'issueUserState'
          ? parseIssueUserStateRowId(ctx.recordId).entityId
          : ctx.recordId
    return await ctx.commit(async () => {
      for (const name of names)
        await scheduleHousekeeping(ctx.database, store.workspaceId, name, key)
    }, 'done')
  }
}

defineReaction({
  id: 'housekeeping.automation-deadline',
  description: 'Re-arm housekeeping when the saved reason changes.',
  on: {
    kind: 'automation',
    sources: [
      {
        table: automations,
        columns: [automations.enabled, automations.nextRunAt, automations.deletedAt],
      },
    ],
  },
  maxItems: 1,
  run: deadline(['automation-fires']),
})

defineReaction({
  id: 'housekeeping.issueProjection-deadline',
  description: 'Re-arm housekeeping when the saved reason changes.',
  when: (change) => eligible(change, (row) => row.stage === 'done' || row.closedReason != null),
  on: {
    kind: 'issueProjection',
    sources: [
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
  },
  maxItems: 1,
  run: deadline(['issue-auto-archive', 'worktree-gc']),
})

defineReaction({
  id: 'housekeeping.issueUserState-deadline',
  description: 'Re-arm housekeeping when the saved reason changes.',
  when: (change) => eligible(change, (row) => row.readAt != null),
  on: {
    kind: 'issueUserState',
    sources: [{ table: issueUserState, columns: [issueUserState.readAt] }],
  },
  maxItems: 1,
  run: deadline(['issue-auto-archive']),
})

defineReaction({
  id: 'housekeeping.session-deadline',
  description: 'Re-arm housekeeping when the saved reason changes.',
  when: (change) =>
    eligible(
      change,
      (row) => row.stoppedAt != null || (row.status !== 'live' && row.status !== 'starting'),
    ),
  on: {
    kind: 'session',
    sources: [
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
  },
  maxItems: 1,
  run: deadline(['session-auto-archive', 'queued-messages-expiry']),
})

defineReaction({
  id: 'housekeeping.sessionUserState-deadline',
  description: 'Re-arm housekeeping when the saved reason changes.',
  when: (change) => eligible(change, (row) => row.readAt != null),
  on: {
    kind: 'sessionUserState',
    sources: [{ table: sessionUserState, columns: [sessionUserState.readAt] }],
  },
  maxItems: 1,
  run: deadline(['session-auto-archive']),
})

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
