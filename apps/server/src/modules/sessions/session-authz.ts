/**
 * Session apply-time authorization and ownership (POD-1396).
 * Queued-input authorize-at-apply, drive gate, machine use, session owner.
 * Dispose: none.
 */

import { describeError } from '@podium/logger'
import type { MachineId, SessionId, UserId, WorkspaceId } from '@podium/model'
import { asSessionId, asUserId } from '@podium/model'
import { type CommandPrincipal, userCommandPrincipal } from '../../command-principal'
import type { ClientPrincipal } from '../../gateway/client-principal'
import type { Capability } from '../../issue-authz'
import { machineUseDecision, ownershipSnapshotFromMachines } from '../../machine-access'
import type { SessionStore } from '../../store'
import type { InboxPrincipalReference } from './inbox'
import type { SessionRecords } from './records'
import type { Session } from './session'
import type { SessionAccessDeps } from './session-access'
import {
  ambiguousSessionPrefixMessage,
  assertMayCommandSession,
  resolveSessionTarget,
} from './session-access'
import type { SessionLifecycleDeps } from './session-lifecycle-types'
import { SessionPrincipals } from './session-principals'
import type { SessionOwnerMemo } from './session-state/service'

/** Derive database signatures from the store so async changes reach every read. */
export interface SessionAuthzStorePort {
  /** The store's workspace: every principal this gate makes names it (POD-7483). */
  readonly workspaceId: WorkspaceId
  readonly users: Pick<
    SessionStore['users'],
    'get' | 'roleOf' | 'earliestAdmin' | 'queuedBeforeAuthorityChange'
  >
  readonly sessions: Pick<SessionStore['sessions'], 'loadSession' | 'getSessions'>
}

export interface SessionAuthzPorts {
  clientControl: import('./client-control').SessionClientControl
  deps: Pick<SessionLifecycleDeps, 'issueAccess' | 'authorizeQueuedMessage'>
  sessionById: SessionAccessDeps['sessionById']
  machines: import('../../machine-access').AsyncMachineRowSource
  /** Complete session registry, including parked sessions; the same map the
   * view projects. A missing id may still be resolved from durable storage. */
  sessions: { get(sessionId: SessionId): Session | undefined }
  /** Who a session acts for, read from the database where it is not resident
   *  (POD-6160): one row read per operation, never the whole map. */
  records: Pick<SessionRecords, 'ownershipOf'>
  store: SessionAuthzStorePort
}

export class SessionAuthz {
  private readonly principals: SessionPrincipals

  constructor(private readonly ports: SessionAuthzPorts) {
    this.principals = new SessionPrincipals({
      store: ports.store,
      records: ports.records,
      residents: ports.sessions,
      issueForCwd: async (cwd) => await ports.deps.issueAccess.issueForCwd(cwd),
    })
  }

  async authorizeQueuedInputAtApply(input: {
    sessionId: SessionId
    principal: InboxPrincipalReference
    sourceMessageId: string | null
    /** Epoch ms the row was queued; absent for a live (not queued) apply. */
    queuedAt?: number
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const refused = { ok: false, reason: 'session no longer exists' } as const
    const target = await this.ports.records.ownershipOf(input.sessionId, 'queuedInputAtApply')
    const ownership = await this.sessionOwner(input.sessionId)
    if (!target || !ownership) return refused

    if (input.sourceMessageId) {
      const authorization: Promise<import('./inbox').InboxAuthorizationDecision> | undefined =
        this.ports.deps.authorizeQueuedMessage?.(input.sourceMessageId)
      const source = await authorization
      if (source && !source.ok) return source
    }

    if (input.principal.kind === 'system') return { ok: true }

    let principal: CommandPrincipal
    if (input.principal.kind === 'user') {
      const user = asUserId(input.principal.principalRef)
      if (
        !(await this.ports.store.users.get(user)) ||
        input.principal.attribution.actor.kind !== 'user' ||
        input.principal.attribution.actor.id !== user ||
        input.principal.attribution.onBehalfOf !== user
      ) {
        return refused
      }
      const role = await this.ports.store.users.roleOf(user)
      if (!role) return refused
      principal = userCommandPrincipal(this.ports.store.workspaceId, user, role)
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
        delegated = await this.principalFor(await this.capabilityForSession(actorSessionId))
      } catch {
        return refused
      }
      principal = delegated
      if (
        principal.kind !== 'agent' ||
        !(await this.ports.store.users.get(principal.onBehalfOf)) ||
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
      (await this.ports.store.users.queuedBeforeAuthorityChange(human, input.queuedAt))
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
        await ownershipSnapshotFromMachines(this.ports.machines),
      ) !== 'granted'
    ) {
      return refused
    }

    // Every apply — including outbox replay — re-runs the session gate against
    // CURRENT rights. The source message proves intent and ordering, never rights.
    const access = {
      sessionById: (sessionId: SessionId) => this.ports.sessionById(sessionId),
      ownerOf: async (sessionId: SessionId) => (await this.sessionOwner(sessionId))?.owner,
      issues: this.ports.deps.issueAccess,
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

  /**
   * Machine `use` for a browser principal against the session's host
   * (POD-1081 §4). Independent of session grants — share is not a back door.
   */
  async machineUseForClient(
    principal: ClientPrincipal,
    sessionId: SessionId,
  ): Promise<'granted' | 'denied' | 'absent'> {
    const session =
      this.ports.sessions.get(sessionId) ?? (await this.ports.store.sessions.loadSession(sessionId))
    if (!session) return 'absent'
    const command = userCommandPrincipal(
      this.ports.store.workspaceId,
      asUserId(principal.user),
      principal.role,
    )
    const ownership = await ownershipSnapshotFromMachines(this.ports.machines)
    // machineUseDecision collapses absent+denied to 'denied' when the principal
    // cannot see the machine; attach maps both to terminalOutcome unauthorized.
    return machineUseDecision(command, session.machineId, ownership) === 'granted'
      ? 'granted'
      : 'denied'
  }

  /** Live drive gate for requestControl / controller input (POD-1081 §3). */
  authorizeClientDrive(principal: ClientPrincipal, sessionId: SessionId): Promise<boolean> {
    return this.ports.clientControl.authorizeDrive(principal, sessionId)
  }

  /** Set (replace) a session's agent action offer. A subsequent
   *  offer replaces the previous one. Persisted in the `offers` table (off-row,
   *  like snooze) and broadcast so every client's chat bar updates. */

  // ---- WHO A CAPABILITY IS, AND WHO OWNS A SESSION: `SessionPrincipals` (POD-8187) ----
  // One implementation, which the api services build on rows alone.

  /** {@link SessionPrincipals.capabilityForSession}. */
  async capabilityForSession(
    sessionId: SessionId,
    senderMachineId?: MachineId,
    boundWorkspace?: WorkspaceId,
  ): Promise<Capability> {
    return await this.principals.capabilityForSession(sessionId, senderMachineId, boundWorkspace)
  }

  /** {@link SessionPrincipals.sessionOwner}. */
  async sessionOwner(
    sessionId: SessionId,
    memo?: SessionOwnerMemo,
  ): Promise<{ owner: UserId } | undefined> {
    return await this.principals.sessionOwner(sessionId, memo)
  }

  /** {@link SessionPrincipals.principalFor}. */
  async principalFor(capability: Capability, reader = 'capability'): Promise<CommandPrincipal> {
    return await this.principals.principalFor(capability, reader)
  }

  /** {@link SessionPrincipals.mayReachSession}. */
  async mayReachSession(capability: Capability, sessionId: SessionId): Promise<boolean> {
    return await this.principals.mayReachSession(capability, sessionId)
  }

  /** {@link SessionPrincipals.primeOwnerMemo}. */
  async primeOwnerMemo(memo: SessionOwnerMemo, sessionIds: readonly SessionId[]): Promise<void> {
    await this.principals.primeOwnerMemo(memo, sessionIds)
  }

  /** {@link SessionPrincipals.inboxPrincipalForCapability}. */
  async inboxPrincipalForCapability(capability: Capability): Promise<InboxPrincipalReference> {
    return await this.principals.inboxPrincipalForCapability(capability)
  }

  /** In-process agent identity; absence fails closed instead of inventing one. */

  /**
   * Model + effort flags for a spawn message; 'auto' means no override.
   * Shared by every spawn path (fresh spawn AND resurrect) so a resumed session
   * keeps the configured model when it uses the configured coding harness.
   * `override` (from an issue's per-ticket model/effort) wins independently over
   * settings defaults — 'auto' inherits them for the configured coding harness
   * and means "no flag" for any other harness. Missing values follow the same
   * rule; selecting a different harness must not inherit that harness's model or effort
   */
  // ---- the sessions FEATURE PORT for client frames (live/gateway/client-mux.ts) ----
  /**
   * A client connection was admitted: send it the world it is owed.
   *
   * This used to be the tail of `attachClient`, which also minted the id,
   * registered the socket and sent `welcome`. Those are the gateway's now
   * (POD-390) and this is what remains: the session/issue/conversation/machine
   * bootstrap, byte-for-byte and in the same order.
   *
   * The `principal` is carried, not consulted — the bootstrap is NOT scoped by it
   * today (the publication AUTHORITY is what narrows a scoped socket, exactly as
   * before). POD-1077 is where a principal starts deciding content.
   */
}
