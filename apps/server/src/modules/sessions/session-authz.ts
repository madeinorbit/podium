/**
 * Session apply-time authorization and ownership (POD-1396).
 * Queued-input authorize-at-apply, drive gate, machine use, session owner.
 * Dispose: none.
 */

import type { MachineId, SessionId, UserId, WorkspaceId } from '@podium/model'
import { asUserId } from '@podium/model'
import { type CommandPrincipal, userCommandPrincipal } from '../../command-principal'
import type { ClientPrincipal } from '../../gateway/client-principal'
import type { Capability } from '../../issue-authz'
import { machineUseDecision, ownershipSnapshotFromMachines } from '../../machine-access'
import type { SessionStore } from '../../store'
import type { InboxPrincipalReference } from './inbox'
import { authorizeQueuedInput, type QueuedInputAuthzInput } from './queued-input-authz'
import type { SessionRecords } from './records'
import type { Session } from './session'
import type { SessionAccessDeps } from './session-access'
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
  machines: import('../../machine-access').AsyncMachineRowSource & {
    /** The machines' edges less those of members who may not act (POD-8449), in one read. */
    actingGrantsForMachines(
      machineIds: readonly MachineId[],
    ): Promise<ReadonlyMap<string, readonly { grantee: string; verb: string; custody?: boolean }[]>>
  }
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
      issueForCwd: async ({ cwd, machineId }) =>
        await ports.deps.issueAccess.issueForCwd(cwd, machineId),
    })
  }

  async authorizeQueuedInputAtApply(
    input: QueuedInputAuthzInput,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return await authorizeQueuedInput(
      {
        principals: this.principals,
        records: this.ports.records,
        authorizeQueuedMessage: (messageId) => this.ports.deps.authorizeQueuedMessage?.(messageId),
        issueAccess: this.ports.deps.issueAccess,
        sessionById: (sessionId) => this.ports.sessionById(sessionId),
        machines: this.ports.machines,
        store: this.ports.store,
      },
      input,
    )
  }

  /**
   * Machine `use` for a browser principal against the session's host
   * (POD-1081 §4). Independent of session grants — share is not a back door.
   *
   * Judged on the edges of members who may act (POD-8449): a removal deletes the member's edges
   * and a disable leaves them in place, and both commit before this process's member-access
   * follower ends the member's sockets. This read is the full check; controller input frames are
   * answered from this process's drive verdicts while they hold an allow (POD-8862,
   * `drive-verdicts.ts`), so a terminal frame that races that close is refused from the first
   * frame after this process's local refresh has heard either commit (the workspace wake-up,
   * healed by its poll), the window of the member-access follower itself.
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
    const machines = this.ports.machines
    const ownership = await ownershipSnapshotFromMachines({
      ownershipRows: () => machines.ownershipRows(),
      grantsForMachines: (machineIds) => machines.actingGrantsForMachines(machineIds),
    })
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
