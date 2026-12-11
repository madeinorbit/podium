/**
 * THE REQUEST SIDE'S SESSION WRITES, BY ROW (POD-8153; design POD-8105 2.5).
 *
 * A request that changes a session writes its row here, in the caller's transaction, with no
 * session object in memory: any api process can serve it. Each method is ONE change and ONE
 * statement (`UPDATE sessions SET <its columns> WHERE id = ? AND deleted_at IS NULL [AND its
 * condition] RETURNING …`, `SessionsRepository.updateColumns`), and writes only `request` and
 * `both` columns (`session-columns.ts`). The change reaches the change log through the
 * capture, inside the transaction of the caller's writer (`SessionWriter.commit`): the same
 * writer as before, the same record change. The machine process learns it through its
 * `SessionFollower`.
 *
 * Database only: no import from `live/`, no `Session`. A method answers what it saved, or
 * `absent` (no such session, or a tombstone), as a value.
 *
 * A NEW REQUEST WRITE is one method here, with its column owner checked in `session-columns.ts`.
 * POD-8186 wires these to the registrations; tasks 5 to 10 of the design add methods.
 */

import type {
  CredentialId,
  IssueId,
  MachineId,
  RepoId,
  SessionDesired,
  SessionId,
  UserId,
} from '@podium/model'
import type { WriteScope } from '@podium/sync'
import type { SessionRow, SessionStore } from '../../store'
import { type NudgeStore, nudgeMachine } from '../machine-nudges'
import {
  type ConversationMove,
  conversationMoveJson,
  parseConversationMove,
} from './conversation-move'

/** What a row write answers when the session is not there to write. */
export type Absent = 'absent'

/** The store half the row writes use. */
export type SessionRowsStore = Pick<SessionStore, 'sessions' | 'issues' | 'repos'> & NudgeStore

/**
 * THE NUDGE TOPIC OF A LIFECYCLE WISH (POD-8158): raised in the wish's transaction for the
 * session's machine. The process holding that machine's link runs the lifecycle controller's
 * pass over the machine's pending sessions (`live/lifecycle-controller.ts`).
 */
export const SESSION_LIFECYCLE_NUDGE = 'session-lifecycle'

/** Who asked for a wish: the person it is made for, and the agent session when an agent wrote it. */
export interface WishBy {
  readonly user: UserId | null
  readonly agent: SessionId | null
}

/** The birth a ref is allocated from: the letter of an issue, or the draft number of a repo. */
export type RefBirth = { readonly issueId: IssueId } | { readonly repoId: RepoId }

/** How often a switch reads and writes again when another switch changed the move between. */
const SWITCH_ATTEMPTS = 3

/** An allocated birth ref, as saved. */
export type AllocatedRef =
  | { readonly refIssueId: IssueId; readonly refLetter: string }
  | { readonly refDraft: number }

export class SessionRows {
  constructor(private readonly store: SessionRowsStore) {}

  /**
   * A person names the session: `name` (trimmed) with `name_source = 'user'`, or, empty, no
   * name and no source. No condition: a person's name replaces any.
   */
  async rename(
    scope: WriteScope,
    id: SessionId,
    input: { readonly name: string },
  ): Promise<{ readonly name: string; readonly nameSource: 'user' | null } | Absent> {
    const name = input.name.trim()
    const result = await this.store.sessions.updateColumns(scope, id, {
      name: name === '' ? null : name,
      nameSource: name === '' ? null : 'user',
    })
    if (result.kind !== 'updated') return 'absent'
    return {
      name: result.row.name ?? '',
      nameSource: result.row.nameSource === 'user' ? 'user' : null,
    }
  }

  /**
   * The agent names its own session (`podium session title`): `name` with
   * `name_source = 'agent'`, WHERE the name is not a person's. A person's name is sovereign:
   * the answer is `user-named` with that name, and nothing is written. `name` is the caller's
   * normalized name (`normalizeAgentName`).
   */
  async setAgentName(
    scope: WriteScope,
    id: SessionId,
    input: { readonly name: string },
  ): Promise<{ readonly name: string } | { readonly userNamed: string } | Absent> {
    const result = await this.store.sessions.updateColumns(
      scope,
      id,
      { name: input.name, nameSource: 'agent' },
      { nameSource: { not: 'user' } },
    )
    if (result.kind === 'updated') return { name: result.row.name ?? '' }
    if (result.kind === 'absent') return 'absent'
    const row = await this.store.sessions.getSession(id)
    return row && !row.deletedAt ? { userNamed: row.name ?? '' } : 'absent'
  }

  /**
   * THE BIRTH REF, ONCE (design 2.5 C). The row is claimed first, in this transaction, by a
   * statement that matches only while it has neither an issue ref nor a draft ref
   * (`SessionsRepository.claimRef`); the letter or draft number is taken only after that
   * matched, and written WHERE the row still has neither. Two allocations at the same moment,
   * from any processes, give one ref and take one letter or number. `taken`: the row already
   * has a ref, which is kept.
   */
  async allocateRef(
    scope: WriteScope,
    id: SessionId,
    birth: RefBirth,
  ): Promise<AllocatedRef | 'taken' | Absent> {
    if (!(await this.store.sessions.claimRef(scope, id))) {
      const row = await this.store.sessions.getSession(id)
      return row && !row.deletedAt ? 'taken' : 'absent'
    }
    const ref: AllocatedRef =
      'issueId' in birth
        ? {
            refIssueId: birth.issueId,
            refLetter: await this.store.issues.allocateSessionLetter(birth.issueId),
          }
        : { refDraft: await this.store.repos.nextDraftSeq(birth.repoId) }
    const result = await this.store.sessions.updateColumns(scope, id, ref, {
      refIssueId: null,
      refDraft: null,
    })
    if (result.kind === 'updated') return ref
    // The claim holds the row until the commit: another writer cannot have taken it since.
    throw new Error(`allocateRef: the claimed row of ${id} answered ${result.kind}`)
  }

  /**
   * A LOGIN SWITCH (POD-8118): the credential the next start runs on (a request writes it with
   * no condition) and the conversation's move (`pending_conversation_move_json`), in ONE
   * statement. `plan` decides the move from the one the row holds (undefined: none): a second
   * switch before a start keeps the first `fromAccount`, the conversation is still there; null
   * clears it (a switch back to where the conversation is). The statement runs WHERE the move is
   * still the one `plan` read, so a switch that another process saved in between is read again,
   * never written over.
   */
  async switchCredential(
    scope: WriteScope,
    id: SessionId,
    input: {
      readonly credentialId: CredentialId | null
      readonly plan: (stored: ConversationMove | undefined) => Promise<ConversationMove | null>
    },
  ): Promise<{ readonly move: ConversationMove | null } | Absent> {
    for (let attempt = 0; attempt < SWITCH_ATTEMPTS; attempt++) {
      const row = await this.store.sessions.getSession(id)
      if (!row || row.deletedAt) return 'absent'
      const storedJson = row.pendingConversationMoveJson ?? null
      const move = await input.plan(parseConversationMove(storedJson))
      const result = await this.store.sessions.updateColumns(
        scope,
        id,
        {
          credentialId: input.credentialId,
          pendingConversationMoveJson: move === null ? null : conversationMoveJson(move),
        },
        { pendingConversationMoveJson: storedJson },
      )
      if (result.kind === 'updated') return { move }
      if (result.kind === 'absent') return 'absent'
    }
    throw new Error(`switchCredential: the move of ${id} kept changing under the switch`)
  }

  /**
   * WHAT THE SESSION SHOULD BE (ADR 12 D5 E1; POD-8158): `desired` one spec revision further
   * (`revision = revision + 1`), its `force` (a stop's only; any other wish clears it) and who
   * asked, in ONE statement in the caller's transaction, and in the same transaction a
   * `session-lifecycle` nudge for the session's machine: the process that holds the machine's
   * link acts on it. Nothing acts here, in any process. The answer is the revision written and
   * the machine, or `absent`.
   */
  async wish(
    scope: WriteScope,
    id: SessionId,
    desired: SessionDesired,
    by: WishBy,
    options: { readonly force?: boolean } = {},
  ): Promise<{ readonly revision: number; readonly machineId: MachineId } | Absent> {
    const saved = await this.store.sessions.wish(scope, id, {
      desired,
      force: options.force === true,
      byUser: by.user,
      byAgent: by.agent,
    })
    if (saved === undefined) return 'absent'
    await nudgeMachine(this.store, saved.machineId, SESSION_LIFECYCLE_NUDGE)
    return saved
  }

  /** A new session's row, whole: the one write of its `creation` columns. */
  async insert(scope: WriteScope, row: SessionRow): Promise<void> {
    await this.store.sessions.insertSession(scope, row)
  }
}
