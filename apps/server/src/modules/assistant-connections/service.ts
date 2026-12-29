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
 * sees and steers their tasks and they allowed it, or when they said so in Settings. Otherwise the connection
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
 * ITS NAME is the member's to choose (POD-9320): a client may register as something its person
 * does not recognise. The registered name stays beside it, since it says who really connected.
 *
 * WHAT IT REMEMBERS (`defaults`, POD-9405): the machine, agent, model and effort its person told it
 * to use for every task. Not the agent profile, which they pick in Settings: a remembered choice
 * goes before it. Kept as they were chosen; each start checks them (start-options.ts).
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
import {
  type AssistantConnectionRecord,
  connectionName,
  NOTHING_REMEMBERED,
  type RememberedChoices,
} from '../../store/assistant-connections'
import { endConnection } from './ending'
import { legacyHomePauses } from './legacy-home'
import { scheduleReplyRecheck } from './recheck-refs'
import type { SignInState, SignInStatesOf } from './sign-ins'

export {
  type AssistantConnectionRecord,
  connectionName,
  NOTHING_REMEMBERED,
  type RememberedChoices,
} from '../../store/assistant-connections'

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

/** The longest name kept, the client's and the member's: tasks and Settings show it. */
const NAME_MAX = 100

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

const nameLine = (name: string): string =>
  name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim()

/** The client's name on one line, or its id when it gave none. */
const displayName = (clientName: string, clientId: string): string =>
  nameLine(clientName) || nameLine(clientId)

/** The member's own name for it; `null` when it is blank or only repeats the registered one. */
function ownName(name: string | null, clientName: string): string | null {
  const line = nameLine(name ?? '')
  return line === '' || line === clientName ? null : line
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
   * consents at once, in any two processes, end with one connection. A connection that is live
   * already keeps its reach and its name, unless this consent gives them; a paused one stays
   * paused.
   */
  async connect(
    member: UserId,
    client: {
      readonly clientId: string
      readonly clientName: string
      /** What the person called it on the consent page. Absent: they changed nothing there. */
      readonly name?: string
      /**
       * What the person chose on the consent page: all their tasks, or only those it starts.
       * Absent, nobody was asked: a new connection gets only those, a live one keeps what it has.
       */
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
      if (live) {
        const { name, allTasks } = client
        const connection =
          name === undefined && allTasks === undefined
            ? live
            : await this.updatePolicy(member, live.id, {
                ...(name === undefined ? {} : { name }),
                ...(allTasks === undefined ? {} : { allTasks }),
              })
        return { ok: true, connection, created: false }
      }
      const clientName = displayName(client.clientName, client.clientId)
      const connection: AssistantConnectionRecord = {
        id: newAssistantConnectionId(this.deps.now()),
        memberId: member,
        clientId: client.clientId,
        clientName,
        nickname: ownName(client.name ?? null, clientName),
        repos: null,
        agentProfileId: null,
        defaults: NOTHING_REMEMBERED,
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

  /** The member's live connection of this client. Read now; it writes nothing. */
  async liveOf(member: UserId, clientId: string): Promise<AssistantConnectionRecord | undefined> {
    return await this.rows.liveOfClient(member, clientId)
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

  /** Change the name or policy of the member's own live connection. An absent field is kept. */
  async updatePolicy(
    member: UserId,
    id: AssistantConnectionId,
    change: {
      /** What the member calls it; `null` or blank: the name it registered with. */
      readonly name?: string | null
      readonly repos?: readonly RepoId[] | null
      readonly agentProfileId?: string | null
      /** Each choice by itself: `null` forgets it, an absent one is kept. */
      readonly defaults?: Partial<RememberedChoices>
      readonly allTasks?: boolean
      readonly paused?: boolean
    },
  ): Promise<AssistantConnectionRecord> {
    return await this.deps.store.transact(async () => {
      const row = await this.owned(member, id)
      const nickname =
        change.name === undefined ? row.nickname : ownName(change.name, row.clientName)
      const repos =
        change.repos === undefined
          ? row.repos
          : change.repos === null
            ? null
            : [...new Set(change.repos)]
      const agentProfileId =
        change.agentProfileId === undefined ? row.agentProfileId : change.agentProfileId
      const defaults = { ...row.defaults, ...change.defaults }
      const allTasks = change.allTasks ?? row.allTasks
      const pausedAt =
        change.paused === undefined
          ? row.pausedAt
          : change.paused
            ? (row.pausedAt ?? this.at())
            : null
      const changed = { nickname, repos, agentProfileId, defaults, allTasks, pausedAt }
      if (!(await this.rows.setPolicy({ id, memberId: member, ...changed })))
        throw new AssistantConnectionNotFound(id)
      // A machine may already hold a reply the assistant may no longer send (POD-9278).
      if (change.repos !== undefined || change.allTasks === false || change.paused === true)
        await scheduleReplyRecheck(this.deps.store, id)
      return { ...row, ...changed }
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
    const name = connectionName(row)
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
