/**
 * ASSISTANT CONNECTIONS (POD-9275): the record and the identity of an outside assistant
 * (ChatGPT, Claude, Grok, any OAuth client a member connected to this workspace).
 *
 * One live connection per (workspace, member, client). It is ADR 9's delegation record: it acts
 * as `connection:<id>`, on behalf of its member, with the `subtree` scope of its HOME ISSUE.
 * The home issue is an ordinary open top-level issue the member owns, named after the client;
 * its sub-issues are the assistant's tasks. The rules agents already have do the rest:
 *
 *  - a sub-issue under an open parent may start at once, so an assistant starts its own tasks;
 *  - closing the home issue PAUSES the assistant: a closed parent takes no new sub-issue, and
 *    {@link AssistantConnectionService.resolvePrincipal} refuses;
 *  - an archived or deleted home is a refusal that tells the person to restore it. Nothing
 *    makes a new one behind their back.
 *
 * NOTHING IS REMEMBERED BETWEEN CALLS. Every answer reads the connection, the member and the
 * home issue now, in whichever process serves the call, so a revoke, a disabled member or a
 * closed home issue holds on the next call, even while an access token is still valid. The
 * membership is read where it is kept, not only from the workspace's row, which follows it by
 * background jobs on hosted Podium (POD-9295). A membership that cannot be read now throws
 * (`MembershipUnavailable`): work that waits tries again, a request answers "try again".
 *
 * A REVOKE HAS TWO STEPS. The row's end refuses every later call. The platform's refresh
 * tokens for it are then deleted by the job the revoke schedules in its own transaction
 * (`ended-job.ts`). Connecting again makes a new row; the old id never works again.
 */

import {
  type AssistantConnectionId,
  type IssueId,
  isIssueClosed,
  newAssistantConnectionId,
  type RepoId,
  type UserId,
} from '@podium/model'
import {
  type ConnectionCommandPrincipal,
  connectionActor,
  userCommandPrincipal,
} from '../../command-principal'
import type { SessionStore } from '../../store'
import type { AssistantConnectionRecord } from '../../store/assistant-connections'
import { createIssueRow } from '../issues/service/creation'
import type { IssueWriter } from '../issues/service/types'
import { endConnection } from './ending'
import { scheduleReplyRecheck } from './recheck-refs'
import type { SignInState, SignInStatesOf } from './sign-ins'

export type { AssistantConnectionRecord } from '../../store/assistant-connections'

/** Why a connection may not act now. Each has its own words for the person. */
export type ConnectionRefusalReason =
  /** Revoked, unknown, or not the one the caller's token names. */
  | 'revoked'
  /** The member is disabled or no longer in the workspace. */
  | 'member-disabled'
  /** The home issue is closed: paused until it is reopened. */
  | 'home-issue-closed'
  /** The home issue is archived: unarchive and reopen it to resume. */
  | 'home-issue-archived'
  /** The home issue was deleted: restore it to resume. */
  | 'home-issue-missing'

export interface ConnectionRefusal {
  readonly ok: false
  readonly reason: ConnectionRefusalReason
  /** One sentence for the person, saying what to do. */
  readonly message: string
}

export type ResolvedConnection =
  | {
      readonly ok: true
      readonly principal: ConnectionCommandPrincipal
      /** The row the principal was made from. */
      readonly connection: AssistantConnectionRecord
    }
  | ConnectionRefusal

/** Why a member cannot connect an assistant now. */
export type ConnectRefusalReason =
  /** Not a member of this workspace who can act (or a support member, who changes nothing). */
  | 'not-a-member'
  /** The workspace has no repository, so there is nowhere to file the home issue. */
  | 'no-repository'

export type ConnectOutcome =
  | { readonly ok: true; readonly connection: AssistantConnectionRecord; readonly created: boolean }
  | { readonly ok: false; readonly reason: ConnectRefusalReason; readonly message: string }

/** A Settings call naming a connection the member does not have, or no longer has. */
export class AssistantConnectionNotFound extends Error {
  constructor(readonly id: string) {
    super(`unknown assistant connection ${id}`)
    this.name = 'AssistantConnectionNotFound'
  }
}

export interface AssistantConnectionDeps {
  readonly store: SessionStore
  /** Writes the home issue, as the issue service's own work for the member. */
  readonly writer: IssueWriter
  readonly now: () => number
  /** Until when each assistant's sign-in lasts, asked of the platform. Absent: nobody knows. */
  readonly signIns?: SignInStatesOf
}

/** "Last used" moves at most this often: an assistant polls, and each move is a write. */
export const LAST_USED_EVERY_MS = 60_000

/** The longest client name kept: it is an issue title, and the client chose it. */
const CLIENT_NAME_MAX = 100

export const REVOKED_REFUSAL: ConnectionRefusal = {
  ok: false,
  reason: 'revoked',
  message: 'This assistant’s connection to Podium was revoked. Connect it again to continue.',
}

const memberGone = (name: string): ConnectionRefusal => ({
  ok: false,
  reason: 'member-disabled',
  message: `The Podium account ${name} acts for can no longer use this workspace, so ${name} cannot act.`,
})

export function homeIssueDescription(clientName: string): string {
  return (
    `Tasks sent from ${clientName} are filed here as sub-issues. ` +
    `Close this issue to pause ${clientName}; reopen it to resume.`
  )
}

/** The client's name on one line, or its id when it gave none. */
function displayName(clientName: string, clientId: string): string {
  const name = clientName.replace(/\s+/g, ' ').trim() || clientId
  return name.slice(0, CLIENT_NAME_MAX)
}

export class AssistantConnectionService {
  constructor(private readonly deps: AssistantConnectionDeps) {}

  private get rows() {
    return this.deps.store.assistantConnections
  }

  private at(offsetMs = 0): string {
    return new Date(this.deps.now() + offsetMs).toISOString()
  }

  /**
   * The member allowed this client: their live connection of it, made with its home issue when
   * there is none.
   *
   * The read that decides, the home issue and the row are ONE write transaction of the
   * workspace, so two consents at once, in any two processes, end with one connection and one
   * home issue. The issue is made with the MEMBER'S own attribution: it is their issue, not an
   * agent's proposal.
   */
  async connect(
    member: UserId,
    client: { readonly clientId: string; readonly clientName: string },
  ): Promise<ConnectOutcome> {
    const { store } = this.deps
    return await store.transact(async (): Promise<ConnectOutcome> => {
      const account = await store.users.get(member)
      if (!account || account.role === 'support') {
        return {
          ok: false,
          reason: 'not-a-member',
          message: 'You are not a member of this workspace.',
        }
      }
      const live = await this.rows.liveOfClient(member, client.clientId)
      if (live) return { ok: true, connection: live, created: false }
      const home = (await store.repos.listRepos())[0]
      if (!home) {
        return {
          ok: false,
          reason: 'no-repository',
          message:
            'This workspace has no repository yet. Add one in Podium, then connect the assistant.',
        }
      }
      const name = displayName(client.clientName, client.clientId)
      const now = this.at()
      // Rows only: no machine is asked for the repository's branch inside the transaction. The
      // home issue is never worked on, and its tasks may live in any repository; this one only
      // gives it its number.
      const { row } = await createIssueRow({ store, now: () => now }, this.deps.writer, {
        repoPath: home.path,
        title: name,
        description: homeIssueDescription(name),
        startNow: false,
        origin: 'human',
        audience: 'human',
        ownerUserId: member,
        visibility: 'personal',
        createdByActor: member,
        createdByOnBehalfOf: member,
      })
      const connection: AssistantConnectionRecord = {
        id: newAssistantConnectionId(this.deps.now()),
        memberId: member,
        clientId: client.clientId,
        clientName: name,
        homeIssueId: row.id as IssueId,
        repos: null,
        agentProfileId: null,
        createdAt: now,
        lastUsedAt: null,
        revokedAt: null,
      }
      await this.rows.insert(connection)
      return { ok: true, connection, created: true }
    })
  }

  /** Is this connection live, and is it this member's connection of this client? Read now. */
  async isLive(input: {
    readonly id: AssistantConnectionId
    readonly member: UserId
    readonly clientId: string
  }): Promise<boolean> {
    const row = await this.rows.get(input.id)
    return (
      row !== undefined &&
      row.revokedAt === null &&
      row.memberId === input.member &&
      row.clientId === input.clientId
    )
  }

  /** The member's live connections, newest first. */
  async list(member: UserId): Promise<AssistantConnectionRecord[]> {
    return await this.rows.liveOfMember(member)
  }

  /** Whether each of these connections can still act without its person, asked now. */
  async signInsOf(
    ids: readonly AssistantConnectionId[],
  ): Promise<ReadonlyMap<AssistantConnectionId, SignInState>> {
    if (ids.length === 0 || !this.deps.signIns) return new Map()
    return await this.deps.signIns(ids, this.deps.now())
  }

  /** What each of these connections' assistants is called, ended connections included. */
  async namesOf(
    ids: readonly AssistantConnectionId[],
  ): Promise<ReadonlyMap<AssistantConnectionId, string>> {
    return await this.rows.namesAmong(ids)
  }

  /** Change the policy of the member's own live connection. An absent field is kept. */
  async updatePolicy(
    member: UserId,
    id: AssistantConnectionId,
    change: { readonly repos?: readonly RepoId[] | null; readonly agentProfileId?: string | null },
  ): Promise<AssistantConnectionRecord> {
    return await this.deps.store.transact(async () => {
      const row = await this.owned(member, id)
      const repos =
        change.repos === undefined
          ? row.repos
          : change.repos === null
            ? null
            : [...new Set(change.repos)]
      const agentProfileId =
        change.agentProfileId === undefined ? row.agentProfileId : change.agentProfileId
      if (!(await this.rows.setPolicy({ id, memberId: member, repos, agentProfileId }))) {
        throw new AssistantConnectionNotFound(id)
      }
      // A reply already with a machine may be to a repository just taken away (POD-9278).
      if (change.repos !== undefined) await scheduleReplyRecheck(this.deps.store, id)
      return { ...row, repos, agentProfileId }
    })
  }

  /** End the member's own live connection. Its home issue and tasks stay. */
  async revoke(member: UserId, id: AssistantConnectionId): Promise<AssistantConnectionRecord> {
    return await this.deps.store.transact(async () => {
      const row = await this.owned(member, id)
      const revokedAt = this.at()
      await endConnection(this.deps.store, row, revokedAt)
      return { ...row, revokedAt }
    })
  }

  /** Record a use for Settings' "last used", at most once in {@link LAST_USED_EVERY_MS}. */
  async noteUse(connection: Pick<AssistantConnectionRecord, 'id' | 'lastUsedAt'>): Promise<void> {
    const before = this.at(-LAST_USED_EVERY_MS)
    if (connection.lastUsedAt !== null && connection.lastUsedAt > before) return
    await this.rows.noteUse(connection.id, this.at(), before)
  }

  async get(id: AssistantConnectionId): Promise<AssistantConnectionRecord | undefined> {
    return await this.rows.get(id)
  }

  /**
   * THE PRINCIPAL AN ASSISTANT'S CALL RUNS AS, or why it may not act. Reads the connection, its
   * member, the membership and its home issue now. Call it for every request, and again when
   * stored work of the assistant runs; never keep what it returned.
   *
   * `caller`: whom a token names. A connection of another account or client is no connection.
   */
  async resolvePrincipal(
    id: AssistantConnectionId,
    caller?: { readonly accountId: string; readonly clientId: string },
  ): Promise<ResolvedConnection> {
    const { store } = this.deps
    const row = await this.rows.get(id)
    if (!row || row.revokedAt !== null) return REVOKED_REFUSAL
    if (caller && caller.clientId !== row.clientId) return REVOKED_REFUSAL
    const name = row.clientName
    const account = await store.users.get(row.memberId)
    if (!account || account.role === 'support') return memberGone(name)
    const activeAccount = await store.users.accountOfActiveMember(row.memberId)
    if (activeAccount === undefined) return memberGone(name)
    if (caller && caller.accountId !== activeAccount) return REVOKED_REFUSAL
    const home = await store.issues.getIssue(row.homeIssueId)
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
    if (isIssueClosed(home)) {
      return {
        ok: false,
        reason: 'home-issue-closed',
        message: `The "${name}" issue in Podium is closed, so ${name} is paused. Reopen it to resume.`,
      }
    }
    const { workspaceId } = store
    return {
      ok: true,
      connection: row,
      principal: {
        kind: 'connection',
        workspaceId,
        connectionId: row.id,
        onBehalfOf: row.memberId,
        capability: {
          workspaceId,
          role: 'worker',
          scope: { kind: 'subtree', rootId: row.homeIssueId },
          // The slot for an actor that is no agent session.
          actorUser: connectionActor(row.id),
          onBehalfOf: row.memberId,
        },
        memberCapability: userCommandPrincipal(workspaceId, row.memberId, account.role).capability,
        homeIssueId: row.homeIssueId,
        repos: row.repos,
        agentProfileId: row.agentProfileId,
      },
    }
  }

  /** The member's own live row. Someone else's, an ended one and an unknown id answer alike. */
  private async owned(
    member: UserId,
    id: AssistantConnectionId,
  ): Promise<AssistantConnectionRecord> {
    const row = await this.rows.get(id)
    if (!row || row.memberId !== member || row.revokedAt !== null) {
      throw new AssistantConnectionNotFound(id)
    }
    return row
  }
}
