/**
 * ASSISTANT CONNECTIONS (POD-9275): the record and the identity of an outside assistant
 * (ChatGPT, Claude, Grok, any OAuth client a member connected to this workspace).
 *
 * One live connection per (workspace, member, client). It is ADR 9's delegation record: it acts
 * as `connection:<id>`, on behalf of its member, on that member's tasks in the projects allowed
 * on the connection (`guard.ts`). It is another way to use Podium and nothing more (POD-9313): a
 * task it starts is an ordinary top-level task in its own project, owned by its member.
 * Connecting files no issue and needs no repository.
 *
 * `allTasks` IS WHAT THE PERSON WAS ASKED. True only when the consent said that the assistant
 * sees and steers their tasks, or when they said so in Settings. Otherwise the connection
 * reaches the tasks it started.
 *
 * A PAUSE is the member's switch in Settings (`pausedAt`). Paused,
 * {@link AssistantConnectionService.resolvePrincipal} refuses and what a machine still holds from
 * it is taken back; the tokens stay good, and resuming goes on where it was.
 *
 * NOTHING IS REMEMBERED BETWEEN CALLS. Every answer reads the connection and the member now, in
 * whichever process serves the call, so a revoke, a pause or a disabled member holds on the next
 * call, even while an access token is still valid. The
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
import { endConnection } from './ending'
import { legacyHomePauses } from './legacy-home'
import { scheduleReplyRecheck } from './recheck-refs'
import type { SignInState, SignInStatesOf } from './sign-ins'

export type { AssistantConnectionRecord } from '../../store/assistant-connections'

/** Why a connection may not act now. Each has its own words for the person. */
export type ConnectionRefusalReason =
  /** Revoked, unknown, or not the one the caller's token names. */
  | 'revoked'
  /** The member is disabled or no longer in the workspace. */
  | 'member-disabled'
  /** Its member paused it in Settings. */
  | 'paused'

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
  'not-a-member'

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
  readonly now: () => number
  /** Until when each assistant's sign-in lasts, asked of the platform. Absent: nobody knows. */
  readonly signIns?: SignInStatesOf
}

/** "Last used" moves at most this often: an assistant polls, and each move is a write. */
export const LAST_USED_EVERY_MS = 60_000

/** The longest client name kept: tasks and Settings show it, and the client chose it. */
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

const paused = (name: string): ConnectionRefusal => ({
  ok: false,
  reason: 'paused',
  message: `${name} is paused in Podium. Resume it in Podium Settings › Connections to let it work again.`,
})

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
   * The member allowed this client: their live connection of it, made when there is none.
   *
   * The read that decides and the row are ONE write transaction of the workspace, so two
   * consents at once, in any two processes, end with one connection. A paused connection stays
   * paused and keeps its reach: signing in again changes neither.
   */
  async connect(
    member: UserId,
    client: {
      readonly clientId: string
      readonly clientName: string
      /** The consent said it sees and steers the member's tasks. Absent: only those it starts. */
      readonly allTasks?: boolean
    },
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
      const connection: AssistantConnectionRecord = {
        id: newAssistantConnectionId(this.deps.now()),
        memberId: member,
        clientId: client.clientId,
        clientName: displayName(client.clientName, client.clientId),
        repos: null,
        agentProfileId: null,
        createdAt: this.at(),
        lastUsedAt: null,
        revokedAt: null,
        allTasks: client.allTasks === true,
        pausedAt: null,
        legacyHome: null,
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
    change: {
      readonly repos?: readonly RepoId[] | null
      readonly agentProfileId?: string | null
      readonly allTasks?: boolean
      readonly paused?: boolean
    },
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
      const allTasks = change.allTasks ?? row.allTasks
      const pausedAt =
        change.paused === undefined
          ? row.pausedAt
          : change.paused
            ? (row.pausedAt ?? this.at())
            : null
      const policy = { id, memberId: member, repos, agentProfileId, allTasks, pausedAt }
      if (!(await this.rows.setPolicy(policy))) throw new AssistantConnectionNotFound(id)
      // A machine may already hold a reply the assistant may no longer send (POD-9278).
      if (change.repos !== undefined || change.allTasks === false || change.paused === true)
        await scheduleReplyRecheck(this.deps.store, id)
      return { ...row, repos, agentProfileId, allTasks, pausedAt }
    })
  }

  /** End the member's own live connection. Its tasks stay. */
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
   * member and the membership now. Call it for every request, and again when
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
    if (row.pausedAt !== null || (await legacyHomePauses(store, row))) return paused(name)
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
          // Nothing by itself: the guard decides every task.
          scope: { kind: 'none' },
          // The slot for an actor that is no agent session.
          actorUser: connectionActor(row.id),
          onBehalfOf: row.memberId,
        },
        memberCapability: userCommandPrincipal(workspaceId, row.memberId, account.role).capability,
        allTasks: row.allTasks,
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
