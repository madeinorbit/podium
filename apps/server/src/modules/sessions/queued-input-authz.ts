/**
 * MAY A QUEUED ROW'S SENDER STILL SEND IT (POD-1081, POD-6293; rows only since POD-8383).
 *
 * The check a queued input passes at every apply: when a parked session is woken for it, and when
 * it is handed to the machine. It reads rows and the workspace's people and grants only, so the
 * machine process (`SessionAuthz`) and an api process (a message that wakes a parked agent,
 * `agent-turn-rows.ts`) run the same check.
 */
import { describeError } from '@podium/logger'
import type { SessionId, WorkspaceId } from '@podium/model'
import { asSessionId, asUserId } from '@podium/model'
import { type CommandPrincipal, userCommandPrincipal } from '../../command-principal'
import {
  type AsyncMachineRowSource,
  machineUseDecision,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { SessionStore } from '../../store'
import type { InboxAuthorizationDecision, InboxPrincipalReference } from './inbox'
import type { SessionRecords } from './records'
import type { SessionAccessDeps } from './session-access'
import {
  ambiguousSessionPrefixMessage,
  assertMayCommandSession,
  resolveSessionTarget,
} from './session-access'
import type { SessionLifecycleDeps } from './session-lifecycle-types'
import type { SessionPrincipals } from './session-principals'

/** What the check reads: rows, through the serving process's services. */
export interface QueuedInputAuthzPorts {
  readonly principals: Pick<
    SessionPrincipals,
    'sessionOwner' | 'principalFor' | 'capabilityForSession'
  >
  /** Who a session acts for, read from its row. */
  readonly records: Pick<SessionRecords, 'ownershipOf'>
  /** The message's own apply check, when the row carries one (`QueuedMessageApply.authorize`). */
  authorizeQueuedMessage?(messageId: string): Promise<InboxAuthorizationDecision> | undefined
  readonly issueAccess: SessionLifecycleDeps['issueAccess']
  sessionById: SessionAccessDeps['sessionById']
  readonly machines: AsyncMachineRowSource
  readonly store: {
    readonly workspaceId: WorkspaceId
    readonly users: Pick<SessionStore['users'], 'get' | 'roleOf' | 'queuedBeforeAuthorityChange'>
  }
}

/** One queued input to check: who sent it, for which session, and when it was queued. */
export interface QueuedInputAuthzInput {
  sessionId: SessionId
  principal: InboxPrincipalReference
  sourceMessageId: string | null
  /** Epoch ms the row was queued; absent for a live (not queued) apply. */
  queuedAt?: number
}

/** Whether the queued input may still be applied, with the refusal's reason when not. */
export async function authorizeQueuedInput(
  ports: QueuedInputAuthzPorts,
  input: QueuedInputAuthzInput,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const refused = { ok: false, reason: 'session no longer exists' } as const
  const target = await ports.records.ownershipOf(input.sessionId, 'queuedInputAtApply')
  const ownership = await ports.principals.sessionOwner(input.sessionId)
  if (!target || !ownership) return refused

  if (input.sourceMessageId) {
    const authorization: Promise<import('./inbox').InboxAuthorizationDecision> | undefined =
      ports.authorizeQueuedMessage?.(input.sourceMessageId)
    const source = await authorization
    if (source && !source.ok) return source
  }

  if (input.principal.kind === 'system') return { ok: true }

  let principal: CommandPrincipal
  if (input.principal.kind === 'user') {
    const user = asUserId(input.principal.principalRef)
    if (
      !(await ports.store.users.get(user)) ||
      input.principal.attribution.actor.kind !== 'user' ||
      input.principal.attribution.actor.id !== user ||
      input.principal.attribution.onBehalfOf !== user
    ) {
      return refused
    }
    const role = await ports.store.users.roleOf(user)
    if (!role) return refused
    principal = userCommandPrincipal(ports.store.workspaceId, user, role)
  } else {
    const actorSessionId = asSessionId(input.principal.principalRef)
    if (
      String(input.principal.delegation) !== actorSessionId ||
      input.principal.attribution.actor.kind !== 'agent' ||
      String(input.principal.attribution.actor.id) !== actorSessionId
    ) {
      return refused
    }
    /**
     * AND THE BOUNDARY RETURNS A VERDICT, WHATEVER HAPPENS (POD-2838).
     *
     * `resolvePrincipal` throws on two reachable inputs — a delegation naming
     * no live session, and a live session with no owner — and the throw does
     * not fail closed. It escapes `deliverNext` into `tick`, killing the drain
     * pass with the row neither delivered, nor removed, nor handed to
     * `authorization.rejected`: the exact silent loss the durable queue exists
     * to prevent, reached through the guard meant to prevent it. An
     * unresolvable principal carries no authority, so it refuses — and a
     * refusal is VISIBLE, because the caller removes the row and reports it.
     */
    let delegated: CommandPrincipal
    try {
      delegated = await ports.principals.principalFor(
        await ports.principals.capabilityForSession(actorSessionId),
      )
    } catch {
      return refused
    }
    principal = delegated
    if (
      principal.kind !== 'agent' ||
      !(await ports.store.users.get(principal.onBehalfOf)) ||
      principal.onBehalfOf !== input.principal.attribution.onBehalfOf
    ) {
      return refused
    }
  }

  // STALE QUEUED WORK (POD-6293; design §4.5). Input queued before its
  // human's authority changed (disabled, re-enabled, role change, signed out
  // everywhere) was authorized under rights that no longer hold. It is
  // refused, never replayed because it happened to be in the queue.
  const human = principal.kind === 'user' ? principal.user : principal.onBehalfOf
  if (
    input.queuedAt !== undefined &&
    (await ports.store.users.queuedBeforeAuthorityChange(human, input.queuedAt))
  ) {
    return { ok: false, reason: 'access changed after this was queued' }
  }

  // Private (design §2.3): only the session's own human may queue input into
  // it. A grant on it, or on the task it sits on, carries nothing.
  if (ownership.owner !== (principal.kind === 'user' ? principal.user : principal.onBehalfOf)) {
    return refused
  }
  if (
    machineUseDecision(
      principal,
      target.machineId,
      await ownershipSnapshotFromMachines(ports.machines),
    ) !== 'granted'
  ) {
    return refused
  }

  // Every apply — including outbox replay — re-runs the session gate against
  // CURRENT rights. The source message proves intent and ordering, never rights.
  const access = {
    sessionById: (sessionId: SessionId) => ports.sessionById(sessionId),
    ownerOf: async (sessionId: SessionId) =>
      (await ports.principals.sessionOwner(sessionId))?.owner,
    issues: ports.issueAccess,
  }
  const resolved = await resolveSessionTarget(principal, input.sessionId, access)
  if (resolved.kind === 'absent') return refused
  if (resolved.kind === 'ambiguous') {
    return {
      ok: false,
      reason: ambiguousSessionPrefixMessage(resolved.prefix, resolved.candidates),
    } as const
  }
  /**
   * RIGHTS ARE RE-CHECKED; THE SCOPE CONFIRMATION IS NOT RE-ASKED (POD-3226).
   *
   * `assertMayCommandSession` carries two different answers. `forbidden` is a
   * rights boundary (a viewer role, an issueless target that only its parent
   * or the operator may command) and D8 says a row that lost its rights is
   * rejected — so that half still runs here. `confirm-required` is ADR 3 D2's
   * scope-crossing footgun guard: the sender may always satisfy it, and the
   * gate that ACCEPTED this row already did (`--outside-scope` on a command
   * send, or a mail rule that never asks — a worker replying to its
   * coordinator on the parent issue, `issue mail send` to any visible box).
   * A queued row carries no confirmation envelope, so re-asking here could
   * only refuse what was already allowed. It did: a worker's reply to its
   * coordinator died whenever the coordinator was busy or had a queued row,
   * and landed whenever it was idle, because only the queued path re-asks.
   * `overrideScope` answers the confirmation the send gate already took. It
   * is applied to EVERY queued row, not only mail: every producer of an
   * agent row (command send, mail send/reply, issue mail, wake) ran its own
   * scope policy before the row existed, and none of them can re-present a
   * confirmation here.
   *
   * A refusal on a target that EXISTS and passed the owner and machine
   * checks above names its rule. Those checks are the collapse that protects
   * the existence oracle; past them the target has nothing left to hide, and "session no
   * longer exists" sent two agents hunting for a coordinator that was alive.
   */
  try {
    await assertMayCommandSession(principal, resolved.session, 'sessions.sendText', access, true)
  } catch (error) {
    const detail = describeError(error)
    return { ok: false, reason: `not authorized: ${detail}` }
  }
  return { ok: true }
}
