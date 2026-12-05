/**
 * THE REACTIONS SCHEDULER: THE WRITE PATH'S ONE STEP AFTER THE APPEND (POD-7842; POD-7833
 * design D3, D6, D11, D13).
 *
 * The Authority's commit hands it every row it appended, inside the commit's transaction.
 * For each row it looks the record type up in the registry: no reaction, nothing (one map
 * lookup, no statement). Otherwise it applies each reaction's filter (source, operation and,
 * for an update, the named columns that changed: from the capture detail), computes its key,
 * and collects one job row per (reaction, key); when two changes of the commit give one key,
 * the larger log number wins. Then ONE statement saves them all (`jobs.scheduleMany`), with
 * the job table's upsert: the earlier due time wins, and a row being run keeps the new reason
 * pending. One job wake-up after the commit.
 *
 * THE DEPTH BRAKE (design D11): inside a reaction's handler (`depth.ts`) the rows it saves
 * carry the handler's depth plus one. Past {@link REACTION_DEPTH_LIMIT} a row is still saved
 * (nothing is lost) but due {@link REACTION_LOOP_DELAY_MS} later, an error names both
 * reactions, and the running reaction's `loopBraked` counter rises.
 */

import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { AppendedRecordRow, ReactionsPort } from '@podium/sync'
import type { StoreDatabase } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type { ScheduleJobRow } from '../../store/jobs'
import type { Reaction, ReactionChange, ReactionPayload, ReactionRegistry } from './define'
import { currentReaction, REACTION_DEPTH_LIMIT, REACTION_LOOP_DELAY_MS } from './depth'

const log = createLogger('server:reactions')

/** What the scheduler writes through: the store's database and its workspace. */
export interface ReactionTarget {
  readonly database: Pick<StoreDatabase, 'jobs' | 'wakeUps'>
  readonly workspaceId: WorkspaceId
}

/** Whether `reaction`'s filter takes `change`. */
export function reactionMatches(reaction: Reaction, change: ReactionChange): boolean {
  if (!reaction.triggers.has(change.recordKind)) return false
  if (reaction.when !== undefined && !reaction.when(change)) return false
  const filter = reaction.triggers.get(change.recordKind)
  if (filter === undefined) return true
  // A source that cannot tell which of its sources changed: run (at least once).
  if (change.detail === undefined) return true
  return change.detail.some((entry) => {
    const match = filter.get(entry.source)
    if (match === undefined || !match.ops.has(entry.op)) return false
    // An insert or a delete changes every column; an update whose changed columns the capture
    // did not say may have changed any (POD-7844).
    if (entry.op !== 'u' || match.updateColumns === undefined || entry.changed === undefined) {
      return true
    }
    return entry.changed.some((column) => match.updateColumns?.has(column) === true)
  })
}

/** `reaction`'s job key for `change`. */
export function reactionKey(reaction: Reaction, change: ReactionChange): string {
  const rule = reaction.key
  if (rule === 'record') return change.recordId
  if (rule === 'workspace') return ''
  return rule(change)
}

/** The Authority's reactions port over `target`, with `registry`'s reactions. */
export function reactionScheduler(
  target: ReactionTarget,
  registry: ReactionRegistry,
): ReactionsPort {
  return {
    detailKinds: () => registry.detailKinds(),
    schedule: async (rows) => {
      await scheduleReactions(target, registry, rows)
    },
  }
}

/** Save the job rows of `rows`' reactions in the open transaction: one statement, or none. */
export async function scheduleReactions(
  target: ReactionTarget,
  registry: ReactionRegistry,
  rows: readonly AppendedRecordRow[],
): Promise<number> {
  const scope = currentReaction()
  const depth = scope === undefined ? 0 : scope.depth + 1
  const jobs = new Map<string, { reaction: Reaction; seq: number; row: ScheduleJobRow }>()
  for (const row of rows) {
    const candidates = registry.forKind(row.entity)
    if (candidates.length === 0) continue
    const change: ReactionChange = {
      recordKind: row.entity,
      recordId: row.entityId,
      op: row.op,
      seq: row.seq,
      ...(row.value === undefined ? {} : { value: row.value }),
      ...(row.detail === undefined ? {} : { detail: row.detail }),
    }
    for (const reaction of candidates) {
      if (!reactionMatches(reaction, change)) continue
      const key = reactionKey(reaction, change)
      const id = `${reaction.jobKind.kind}\u0000${key}`
      const existing = jobs.get(id)
      if (existing !== undefined && existing.seq >= change.seq) continue
      const payload: ReactionPayload = {
        recordKind: change.recordKind,
        recordId: change.recordId,
        seq: change.seq,
        op: change.op,
        depth,
      }
      const braked = depth > REACTION_DEPTH_LIMIT
      jobs.set(id, {
        reaction,
        seq: change.seq,
        row: {
          workspace: target.workspaceId,
          kind: reaction.jobKind.kind,
          key,
          lane: reaction.jobKind.lane,
          delayMs: braked ? Math.max(reaction.delayMs, REACTION_LOOP_DELAY_MS) : reaction.delayMs,
          payloadJson: JSON.stringify(payload),
        },
      })
    }
  }
  if (jobs.size === 0) return 0
  if (scope !== undefined && depth > REACTION_DEPTH_LIMIT) {
    const scheduled = [...new Set([...jobs.values()].map((job) => job.reaction.jobKind.kind))]
    scope.braked += jobs.size
    log.error('a chain of reactions passed the depth limit: its next run is held back', {
      running: scope.reaction,
      scheduled: scheduled.join(','),
      depth,
      limit: REACTION_DEPTH_LIMIT,
      delayMs: REACTION_LOOP_DELAY_MS,
    })
  }
  await target.database.jobs.scheduleMany([...jobs.values()].map((job) => job.row))
  const workspace = target.workspaceId
  afterCommit(() => target.database.wakeUps.publishJob(workspace), 'reaction job wake-up')
  return jobs.size
}
