/**
 * WHO A CAPABILITY IS, AND WHO OWNS A SESSION (POD-8187; was part of `SessionAuthz`).
 *
 * The capability a relayed agent session presents, the principal behind a capability, the owner
 * of a session and whether a caller may reach it: every authorization check that takes a
 * session reads these. ONE implementation for both processes. The machine process builds it
 * with its resident sessions (`SessionAuthz`); an api process builds it with none
 * (`api-services.ts`), where every answer comes from the session's row, exactly as for a
 * parked session.
 */

import { createLogger } from '@podium/logger'
import type { IssueId, MachineId, SessionId, UserId, WorkspaceId } from '@podium/model'
import { spawnedByParentSessionId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { memberIn } from '../../capability-principal'
import {
  type CommandPrincipal,
  capabilityActsInOrReport,
  foreignPrincipalRefusal,
  onBehalfOfUser,
  resolvePrincipalAsync,
} from '../../command-principal'
import { type Capability, mayReachPrivate } from '../../issue-authz'
import { LogRate } from '../../log-rate'
import { spanOpen } from '../../store/executor/executor'
import { type InboxPrincipalReference, inboxPrincipalFromCommand } from './inbox'
import type { SessionRecords } from './records'
import type { SessionAuthzStorePort } from './session-authz'
import type { SessionOwnerFacts, SessionOwnerMemo } from './session-state/service'

const log = createLogger('server:session-principals')
/** One line per miss, rate-limited (POD-7036): a pass over many parked
 *  sessions wrote one per session, 200k lines in six days on the live server. */
const registryMissLog = new LogRate()

export interface SessionPrincipalPorts {
  readonly store: SessionAuthzStorePort
  /** Who a session acts for, read from the database where it is not resident (POD-6160). */
  readonly records: Pick<SessionRecords, 'ownershipOf'>
  /** The sessions this process holds in memory; none in an api process. */
  readonly residents: { get(sessionId: SessionId): SessionOwnerFacts | undefined }
  /** The issue whose worktree holds `cwd` on the session's machine, from the issue rows. */
  issueForCwd(input: { cwd: string; machineId: MachineId }): Promise<IssueId | null | undefined>
}

export class SessionPrincipals {
  constructor(private readonly ports: SessionPrincipalPorts) {}

  /** The capability a relayed agent session presents: worker, scoped to the issue whose
   *  worktree it runs in (subtree), else 'none' (may read + create, but writing an existing
   *  issue needs --outside-scope). Trusted internal calls retain the restricted
   *  unknown-session fallback; daemon calls must bind the authenticated sender. */
  async capabilityForSession(
    sessionId: SessionId,
    senderMachineId?: MachineId,
    /**
     * The workspace the sending daemon's socket was bound to (POD-7558). The
     * capability is stamped with it, so the checks it meets downstream compare
     * the edge's binding with their store. A binding that is not this store's
     * is a routing defect and is refused here, before any row is read. Absent
     * for the in-process link and trusted internal callers, which are this
     * store's own: those are stamped from the store.
     */
    boundWorkspace?: WorkspaceId,
  ): Promise<Capability> {
    const ownWorkspace = this.ports.store.workspaceId
    if (
      boundWorkspace !== undefined &&
      !capabilityActsInOrReport({ workspaceId: boundWorkspace }, ownWorkspace, 'relay-mint')
    ) {
      throw foreignPrincipalRefusal()
    }
    const workspaceId = boundWorkspace ?? ownWorkspace
    // The durable placement and the authority below come from ONE row. A live
    // object or transport binding can still name the old machine after a handoff;
    // checking it separately and then resolving ownership would split the snapshot.
    const relaySession =
      senderMachineId === undefined
        ? undefined
        : await this.ports.store.sessions.loadSession(sessionId)
    if (
      senderMachineId !== undefined &&
      (!relaySession || relaySession.deletedAt || relaySession.machineId !== senderMachineId)
    ) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'not authorized' })
    }
    const s = relaySession ?? (await this.ports.records.ownershipOf(sessionId, 'capability'))
    if (!s) return { workspaceId, role: 'worker', scope: { kind: 'none' } }
    // A DELEGATION ACTS ONLY WHILE ITS HUMAN CAN (POD-6293; design §2.3, §4.5).
    // A disabled or removed owner's agents keep running (POD-4152 lets them
    // finish), but every call they make answers like an unknown session's.
    if (s.ownerUserId && !(await this.ports.store.users.get(s.ownerUserId))) {
      return { workspaceId, role: 'worker', scope: { kind: 'none' } }
    }
    const attribution = { workspaceId, onBehalfOf: s.ownerUserId }
    // Explicit attachment wins over cwd containment (issue-as-workspace): an
    // attached / draft-bound session is scoped to ITS issue even when its cwd
    // sits in another issue's worktree (or none).
    const issueId =
      s.issueId ?? (await this.ports.issueForCwd({ cwd: s.cwd, machineId: s.machineId }))
    return issueId
      ? {
          role: 'worker',
          scope: { kind: 'subtree', rootId: issueId },
          actorSessionId: sessionId,
          ...attribution,
        }
      : { role: 'worker', scope: { kind: 'none' }, actorSessionId: sessionId, ...attribution }
  }

  /**
   * THE OWNER of a session: the person who started it, or on whose behalf an
   * agent started it (design §2.3, POD-6283). Sessions are private, so this is
   * the whole authorization fact: no task owner stands in for it and no grant
   * widens it. A session on Alice's task that Bob started is Bob's.
   *
   * `undefined` means the session does not exist or has no owner, which every
   * caller treats exactly as a denial (§3.1.5's consistent-error rule).
   */
  async sessionOwner(
    sessionId: SessionId,
    /** Per-pass read-through memo [POD-1618]. Absent = read the row, the
     *  behaviour every single-session caller keeps. */
    memo?: SessionOwnerMemo,
  ): Promise<{ owner: UserId } | undefined> {
    const owner = (await this.ownershipOf(sessionId, memo))?.ownerUserId
    return owner ? { owner } : undefined
  }

  /**
   * THE PRINCIPAL BEHIND A CAPABILITY, IN THIS STORE (POD-7558): the one
   * store-bound resolver every capability-taking path uses. A capability of
   * another workspace, a person who is not a member here, and an agent whose
   * root session has no owner here (or one who is no longer a member) are
   * refused; the delegation chain and its human are read from this store's
   * rows at every call.
   */
  async principalFor(
    capability: Capability,
    /** Who reads the session rows, for the registry-miss log. */
    reader = 'capability',
  ): Promise<CommandPrincipal> {
    return await resolvePrincipalAsync(this.ports.store.workspaceId, capability, {
      parentSessionOf: async (id) =>
        spawnedByParentSessionId((await this.ports.records.ownershipOf(id, reader))?.spawnedBy),
      onBehalfOfFor: async (id) => (await this.sessionOwner(id))?.owner,
      isMember: memberIn(this.ports.store.users),
    })
  }

  /**
   * MAY THE CALLER BEHIND `capability` REACH THIS SESSION (design §2.3)? Only
   * when its human (the person, or the root of an agent's delegation chain,
   * read live) owns it. The one answer for paths that take a capability rather
   * than a resolved principal: relayed session reads and stops, and delivering
   * an answer to an agent's question. An unresolvable caller reaches nothing.
   */
  async mayReachSession(capability: Capability, sessionId: SessionId): Promise<boolean> {
    let human: UserId | null
    try {
      human = onBehalfOfUser(await this.principalFor(capability))
    } catch {
      return false
    }
    return mayReachPrivate(human, {
      id: sessionId,
      owner: (await this.sessionOwner(sessionId))?.owner,
    })
  }

  /**
   * Fill a pass's memo with the rows of the sessions that are not in memory, in
   * one batched read (POD-6160: a parked session is not in memory), so a
   * full-list pass asks the database once rather than once per session.
   * A MISSING id is recorded as `null`, because `ownershipOf` reads a miss in the
   * memo as "not looked up yet" and would query it again.
   */
  async primeOwnerMemo(memo: SessionOwnerMemo, sessionIds: readonly SessionId[]): Promise<void> {
    // A memo prepared before an in-span write is not an authority fact.
    if (spanOpen()) memo.sessions?.clear()
    const missing = sessionIds.filter(
      (id) => this.ports.residents.get(id) === undefined && !memo.sessions?.has(id),
    )
    if (missing.length === 0) return
    const rows = await this.ports.store.sessions.getSessions(missing)
    memo.sessions ??= new Map()
    const owners = memo.sessions
    for (const id of missing) owners.set(id, rows.get(id) ?? null)
  }

  /** A session's owner and issue: in memory, else the pass's memo, else its row. */
  private async ownershipOf(
    sessionId: SessionId,
    memo?: SessionOwnerMemo,
  ): Promise<SessionOwnerFacts | undefined> {
    const resident = this.ports.residents.get(sessionId)
    if (resident) return resident
    const memoised = memo?.sessions?.get(sessionId)
    if (memoised !== undefined) return memoised ?? undefined
    return await this.storedOwnershipRecord(sessionId)
  }

  /** Through the operation's session loader (POD-6210): the lease that restores
   *  a parked session for the write this check admits reuses the row. */
  private async storedOwnershipRecord(sessionId: SessionId) {
    const fields = registryMissLog.take()
    if (fields)
      log.debug('session ownership registry miss; reading durable row', { sessionId, ...fields })
    return this.ports.store.sessions.loadSession(sessionId)
  }

  /**
   * Server-stamped inbox identity for an authenticated capability. The
   * delegation chain and owning human are read from live session rows each time;
   * callers receive only the opaque reference that the inbox persists.
   */
  async inboxPrincipalForCapability(capability: Capability): Promise<InboxPrincipalReference> {
    return inboxPrincipalFromCommand(await this.principalFor(capability, 'inboxPrincipal'))
  }
}
