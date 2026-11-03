/**
 * ASSISTANT CONNECTIONS (POD-6313, design §2.1) — the Podium-side record and
 * identity of an outside assistant (ChatGPT, Claude, Grok, any MCP client).
 *
 * There is one connection per (member, OAuth client). It is ADR 9's delegation
 * record, nothing new: it acts as `connection:<id>`, on behalf of its member,
 * with Podium's existing `subtree` scope rooted at its HOME ISSUE. The home
 * issue is an ordinary open top-level issue the member owns, titled after the
 * client; its sub-issues are the connection's tasks. Podium's existing rules do
 * the rest:
 *
 *  - an agent's sub-issue under an open, non-proposed parent may be created and
 *    started at once (registry.ts `create`, [spec:SP-6144]), so a connection
 *    starts its own tasks without a switch of its own;
 *  - its top-level creates become inert proposals, as any agent's do;
 *  - closing the home issue PAUSES the connection (a closed parent refuses new
 *    sub-issues, and {@link AssistantConnectionService.resolvePrincipal}
 *    refuses), and archiving or deleting it is a refusal that tells the person
 *    to restore it. Nothing ever recreates a home issue silently.
 *
 * THE API POD-6314 CALLS ON EVERY REQUEST is {@link resolvePrincipal}: it reads
 * the connection, the member's account and the home issue LIVE and returns the
 * command principal to run the call under, or a typed refusal. No rights are
 * stored anywhere (ADR 9 D5 A1); a revoke, a disabled member or a closed home
 * issue takes effect on the next request even while an OAuth token is valid.
 *
 * The management calls (`updateRepos`, `updateProfile`, `revoke`) take the
 * member asking and refuse a connection that is not theirs, so a Settings route
 * (POD-6317) needs no ownership check of its own.
 */

import {
  type AssistantConnectionId,
  type IssueId,
  newAssistantConnectionId,
  type UserId,
} from '@podium/model'
import {
  type ConnectionCommandPrincipal,
  connectionActor,
  userCommandPrincipal,
} from '../../command-principal'
import type {
  AssistantConnectionRecord,
  AssistantConnectionsRepository,
} from '../../store/assistant-connections'
import type { UserAccountRow } from '../../store/users'
import type { IssueCrudCapability, IssueReportsCapability } from '../issues/service'

export type { AssistantConnectionRecord } from '../../store/assistant-connections'

/** Why a connection may not act right now. Each has its own words for the person. */
export type ConnectionRefusalReason =
  /** The connection was revoked in Settings. */
  | 'revoked'
  /** The member's account is disabled or gone. */
  | 'member-disabled'
  /** The home issue is closed: the connection is paused until it is reopened. */
  | 'home-issue-closed'
  /** The home issue is archived: unarchive and reopen it to resume. */
  | 'home-issue-archived'
  /** The home issue was deleted (or never existed): restore it to resume. */
  | 'home-issue-missing'

export interface ConnectionRefusal {
  readonly ok: false
  readonly reason: ConnectionRefusalReason
  /** One sentence for the person, naming what to do. */
  readonly message: string
}

export type ResolvedConnection =
  | { readonly ok: true; readonly principal: ConnectionCommandPrincipal }
  | ConnectionRefusal

/** A management call naming a connection the member does not have. */
export class AssistantConnectionNotFound extends Error {
  constructor(readonly id: string) {
    super(`unknown assistant connection ${id}`)
    this.name = 'AssistantConnectionNotFound'
  }
}

export interface AssistantConnectionDeps {
  readonly store: {
    readonly assistantConnections: AssistantConnectionsRepository
    readonly users: { get(userId: UserId): Promise<UserAccountRow | undefined> }
  }
  readonly issues: {
    readonly crud: Pick<IssueCrudCapability, 'create'>
    readonly reports: Pick<IssueReportsCapability, 'getMeta'>
  }
  /**
   * The repo a NEW home issue is filed in when the caller names none. The home
   * issue never gets a worktree and its tasks may live in any repo (a sub-issue
   * takes its own `repoPath`), so this only decides the home issue's number and
   * the repo group it is listed under. The registry wiring answers with the
   * first registered repo.
   */
  defaultHomeRepoPath(member: UserId): Promise<string | undefined>
  readonly now: () => string
}

/** The home issue's description: what the issue is for, in the person's words. */
export function homeIssueDescription(clientName: string): string {
  return (
    `Tasks sent from ${clientName} are filed here as sub-issues. ` +
    `Close this issue to pause ${clientName}; reopen it to resume.`
  )
}

function revokedRefusal(): ConnectionRefusal {
  return {
    ok: false,
    reason: 'revoked',
    message: 'This assistant’s connection to Podium was revoked. Connect it again to continue.',
  }
}

function closed(row: { stage: string; closedReason?: string | null }): boolean {
  return row.stage === 'done' || row.closedReason != null
}

export class AssistantConnectionService {
  /** Single-flight per (member, client) for {@link getOrCreate}: two first
   *  requests at once must not file two home issues. Holds in-flight promises
   *  only, never rows. */
  private readonly creating = new Map<string, Promise<AssistantConnectionRecord>>()

  constructor(private readonly deps: AssistantConnectionDeps) {}

  private get repo(): AssistantConnectionsRepository {
    return this.deps.store.assistantConnections
  }

  /**
   * The member's active connection for this client, made on first use.
   *
   * Idempotent: a second call for the same (member, client) returns the same
   * connection and home issue. A revoked connection is not reused — the next
   * call makes a new one with a new home issue, since revoking ends the old one.
   * The home issue is created with the MEMBER'S own principal (owner, actor and
   * on-behalf-of are the member), so it is human-facing and not a proposal.
   */
  async getOrCreate(
    member: UserId,
    clientId: string,
    clientName: string,
    opts: { repoPath?: string } = {},
  ): Promise<AssistantConnectionRecord> {
    const existing = await this.repo.activeFor(member, clientId)
    if (existing) return existing
    const key = JSON.stringify([member, clientId])
    const inFlight = this.creating.get(key)
    if (inFlight) return await inFlight
    const made = this.create(member, clientId, clientName, opts).finally(() =>
      this.creating.delete(key),
    )
    this.creating.set(key, made)
    return await made
  }

  private async create(
    member: UserId,
    clientId: string,
    clientName: string,
    opts: { repoPath?: string },
  ): Promise<AssistantConnectionRecord> {
    const again = await this.repo.activeFor(member, clientId)
    if (again) return again
    const account = await this.deps.store.users.get(member)
    if (!account)
      throw new Error(`member ${member} cannot connect an assistant: account disabled or missing`)
    const repoPath = opts.repoPath ?? (await this.deps.defaultHomeRepoPath(member))
    if (!repoPath)
      throw new Error('no repository is registered to file the assistant’s home issue in')
    const name = clientName.trim() || clientId
    // THE MEMBER'S OWN PRINCIPAL: the attribution pair is the member twice.
    const as = userCommandPrincipal(member, account.role).user
    const home = await this.deps.issues.crud.create({
      repoPath,
      title: name,
      description: homeIssueDescription(name),
      startNow: false,
      origin: 'human',
      audience: 'human',
      ownerUserId: as,
      visibility: 'personal',
      createdByActor: as,
      createdByOnBehalfOf: as,
    })
    const record: AssistantConnectionRecord = {
      id: newAssistantConnectionId(),
      memberId: member,
      clientId,
      clientName: name,
      homeIssueId: home.id as IssueId,
      repos: null,
      agentProfileId: null,
      createdAt: this.deps.now(),
      lastUsedAt: null,
      revokedAt: null,
    }
    await this.repo.insert(record)
    return record
  }

  /**
   * The connection an access token for (member, client) acts through — the MCP
   * endpoint's call (POD-6314, design §3.1 step 4).
   *
   * REVOKING STOPS ITS TOKENS, WHATEVER THE CLOCKS SAY (POD-6327). A token's
   * `iat` is never taken as proof of a new authorization: the issuer's clock may
   * run ahead of this server's inside the accepted skew, and then a token minted
   * before a revoke looks newer than it.
   *
   *  - A BOUND token (`binding.connectionId`, the `podium_connection` claim)
   *    acts only through that connection: it must exist, belong to this member
   *    and client, and not be revoked. It never creates one. Only a fresh
   *    consent makes the replacement connection, and the tokens minted after it
   *    are bound to the new id.
   *  - An UNBOUND token (an issuer that does not bind yet) may make the
   *    connection on first use, but only while this (member, client) has never
   *    had a connection revoked: with no binding, nothing can tell a token
   *    minted before a revoke from one minted after it, so it is refused.
   */
  async connectForToken(
    member: UserId,
    clientId: string,
    clientName: string,
    binding: { readonly connectionId?: string } = {},
  ): Promise<{ ok: true; connection: AssistantConnectionRecord } | ConnectionRefusal> {
    if (binding.connectionId !== undefined) {
      const row = await this.repo.get(binding.connectionId as AssistantConnectionId)
      if (!row || row.memberId !== member || row.clientId !== clientId || row.revokedAt !== null)
        return revokedRefusal()
      return { ok: true, connection: row }
    }
    for (const row of await this.repo.listForMember(member)) {
      if (row.clientId === clientId && row.revokedAt !== null) return revokedRefusal()
    }
    return { ok: true, connection: await this.getOrCreate(member, clientId, clientName) }
  }

  async get(id: AssistantConnectionId): Promise<AssistantConnectionRecord | undefined> {
    return await this.repo.get(id)
  }

  /** Every connection the member made, revoked ones included, newest first. */
  async listForMember(member: UserId): Promise<AssistantConnectionRecord[]> {
    return await this.repo.listForMember(member)
  }

  /** Set the repo allowlist; `null` = every repo the member can use. */
  async updateRepos(
    member: UserId,
    id: AssistantConnectionId,
    repos: readonly string[] | null,
  ): Promise<AssistantConnectionRecord> {
    await this.owned(member, id)
    const clean =
      repos === null ? null : [...new Set(repos.map((r) => r.trim()).filter((r) => r !== ''))]
    const updated = await this.repo.setRepos(id, clean)
    if (!updated) throw new AssistantConnectionNotFound(id)
    return updated
  }

  /** Set the profile a task starts with; `null` = the member's default. */
  async updateProfile(
    member: UserId,
    id: AssistantConnectionId,
    agentProfileId: string | null,
  ): Promise<AssistantConnectionRecord> {
    await this.owned(member, id)
    const updated = await this.repo.setAgentProfile(id, agentProfileId)
    if (!updated) throw new AssistantConnectionNotFound(id)
    return updated
  }

  /** Revoke: every later request is refused. The home issue and its tasks stay. */
  async revoke(member: UserId, id: AssistantConnectionId): Promise<AssistantConnectionRecord> {
    await this.owned(member, id)
    await this.repo.revoke(id, this.deps.now())
    const after = await this.repo.get(id)
    if (!after) throw new AssistantConnectionNotFound(id)
    return after
  }

  /** Record a use, for Settings' "last used". */
  async touchLastUsed(id: AssistantConnectionId): Promise<void> {
    await this.repo.touchLastUsed(id, this.deps.now())
  }

  /** Whether `issueId` is the home of a connection that is not revoked — the
   *  auto-archive sweep's question. */
  async isActiveHomeIssue(issueId: string): Promise<boolean> {
    return await this.repo.isActiveHomeIssue(issueId)
  }

  /**
   * THE PER-REQUEST CALL. Read the connection, its member and its home issue
   * live, and return the principal to run this request under — or why not.
   *
   * The principal is ADR 9's agent shape: actor `connection:<id>`, on behalf of
   * the member, capability `worker` scoped to the home issue's subtree, plus the
   * member's CURRENT capability (from the account row read here) for the
   * intersection the issue guard applies on every command.
   */
  async resolvePrincipal(
    connection: AssistantConnectionRecord | AssistantConnectionId,
  ): Promise<ResolvedConnection> {
    const record =
      typeof connection === 'string'
        ? await this.repo.get(connection)
        : await this.repo.get(connection.id)
    if (!record || record.revokedAt !== null) return revokedRefusal()
    const name = record.clientName
    const account = await this.deps.store.users.get(record.memberId)
    if (!account) {
      return {
        ok: false,
        reason: 'member-disabled',
        message: `The Podium account ${name} acts for is disabled, so ${name} cannot act.`,
      }
    }
    const home = await this.deps.issues.reports.getMeta(record.homeIssueId)
    if (!home || home.deletedAt) {
      return {
        ok: false,
        reason: 'home-issue-missing',
        message: `The "${name}" issue in Podium was deleted. Restore it to let ${name} work again.`,
      }
    }
    if (home.archived) {
      return {
        ok: false,
        reason: 'home-issue-archived',
        message: `The "${name}" issue in Podium is archived. Unarchive and reopen it to let ${name} work again.`,
      }
    }
    if (closed(home)) {
      return {
        ok: false,
        reason: 'home-issue-closed',
        message: `The "${name}" issue in Podium is closed, so ${name} is paused. Reopen it to resume.`,
      }
    }
    const member = userCommandPrincipal(record.memberId, account.role)
    return {
      ok: true,
      principal: {
        kind: 'connection',
        connectionId: record.id,
        onBehalfOf: record.memberId,
        capability: {
          role: 'worker',
          scope: { kind: 'subtree', rootId: record.homeIssueId },
          // The "actor that is not an agent session" slot (issue-authz.ts):
          // `capabilityAttribution` reads the connection from here.
          actorUser: connectionActor(record.id),
          onBehalfOf: record.memberId,
        },
        memberCapability: member.capability,
        homeIssueId: record.homeIssueId,
        repos: record.repos,
        agentProfileId: record.agentProfileId,
      },
    }
  }

  private async owned(
    member: UserId,
    id: AssistantConnectionId,
  ): Promise<AssistantConnectionRecord> {
    const record = await this.repo.get(id)
    if (!record || record.memberId !== member) throw new AssistantConnectionNotFound(id)
    return record
  }
}
