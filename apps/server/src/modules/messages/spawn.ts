/**
 * Spawn-on-wake wiring (#237): a wake-class message
 * addressed to an issue with nothing resumable spawns a FRESH agent on that
 * issue. The spawn is a `session.launch` record created on rows (POD-8388), as
 * an agent's spawn is (POD-8161): any process creates it, and the machine
 * process runs it under the session id minted here. The record names the
 * message that woke it; the delivery service hands that message to the new
 * session in the same commit, and the start queues it as the child's first
 * turn in its own commit.
 *
 * Ordering is enforced upstream of this factory: gate authz (write access to
 * the target issue, gate.send) → per-issue spawn budget → wake cooldown, all
 * in MessageDeliveryService.trySpawn. This module only knows how to spawn.
 */

import { createLogger } from '@podium/logger'
import type { SessionId, UserId } from '@podium/model'
import { type SpawnedByRef, spawnedByTag } from '@podium/model'
import { failureTextLogged } from '../../client-error-diagnostics'
import type { MessageRow } from '../../store'
import type { IssueService } from '../issues/service'
import type { DirectSpawn } from '../sessions/launch-submit'
import type { SpawnOnWake } from './service'
import type { MessageWriter } from './writer'

const log = createLogger('server:messages:spawn')

export interface SpawnOnWakeDeps {
  issues: IssueService
  /**
   * Create the spawn's `session.launch` record in `writer`'s unit
   * (`spawnThroughLaunchRecord`): the session id it targets. Nothing starts here.
   */
  launch(writer: MessageWriter, spawn: DirectSpawn): Promise<{ sessionId: SessionId }>
}

/** A stored issue agent/model/effort as a launch pick: `auto` (or empty) is no pick. */
function stored(value: string | null | undefined): string | undefined {
  return value && value !== 'auto' ? value : undefined
}

/** Provenance for the spawned child, derived from the triggering message's
 *  sender. A session-identified agent sender becomes the child's PARENT
 *  (`session:<id>` — the same spawnedBy shape the clamp matrix and the
 *  session-target authz gate already read), so the waker gets parent-grade
 *  rights over what it woke. */
export function spawnedByForMessage(m: MessageRow): string {
  return spawnedByTag(spawnedByRefForMessage(m))
}

/** The sender's provenance as the union arm, before it is written as a tag. Split
 *  out so the mapping is a `switch` over closed arms rather than four returns of
 *  hand-built strings — a new arm fails to compile here (POD-1133). */
function spawnedByRefForMessage(m: MessageRow): SpawnedByRef {
  switch (m.fromKind) {
    case 'agent':
      if (m.fromSession) return { kind: 'session', id: m.fromSession }
      if (m.fromIssue) return { kind: 'issue', id: m.fromIssue }
      return { kind: 'agent' }
    case 'operator':
      return { kind: 'user' }
    case 'system':
      return { kind: 'system' }
  }
}

/**
 * WHO A WOKEN SESSION ACTS FOR (design §2.3, POD-6286): the human behind the
 * mail that woke it, the way a session someone starts is theirs. Bob's mail to
 * Alice's task wakes a session of Bob's, never one acting with Alice's rights.
 * Only mail no human sent (a server job's) falls back to the task's owner, the
 * task's one accountable human.
 */
export function wokenSessionOwner(
  message: MessageRow,
  taskOwner: UserId | null | undefined,
): UserId {
  const sender = message.attribution?.onBehalfOf
  if (sender) return sender
  if (taskOwner) return taskOwner
  throw new Error('issue has no accountable owner')
}

export function makeSpawnOnWake(deps: SpawnOnWakeDeps): SpawnOnWake {
  return {
    async spawn({ writer, issueId, message }) {
      if (!issueId) return { ok: false, reason: 'no target issue to spawn on' }
      const issue = await deps.issues.reports.getMeta(issueId)
      if (!issue) return { ok: false, reason: `unknown issue ${issueId}` }
      // Started issue: spawn alongside its work. Unstarted: the repo root —
      // starting the issue (worktree + branch) stays a deliberate action.
      const cwd = issue.worktreePath ?? issue.repoPath
      if (!cwd) return { ok: false, reason: 'issue has no working directory' }
      const agentKind = stored(issue.defaultAgent)
      const model = stored(issue.defaultModel)
      const effort = stored(issue.defaultEffort)
      try {
        const { sessionId } = await deps.launch(writer, {
          cwd,
          ...(agentKind ? { agentKind } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          issueId: issue.id,
          spawnedBy: spawnedByForMessage(message),
          ownerUserId: wokenSessionOwner(message, issue.ownerUserId),
          ...(issue.machineId ? { machineId: issue.machineId } : {}),
          ...(issue.agentProfileId ? { agentProfileId: issue.agentProfileId } : {}),
          wakeMessageId: message.id,
        })
        return { ok: true, sessionId }
      } catch (error) {
        // A refusal's words, or for a fault a reference to the log (POD-7617):
        // the reason is shown to people as an attention item and a mail result.
        return { ok: false, reason: failureTextLogged(error, log, 'spawn on wake failed') }
      }
    },
  }
}
