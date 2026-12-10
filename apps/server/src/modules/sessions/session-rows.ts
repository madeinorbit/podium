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

import type { IssueId, RepoId, SessionId } from '@podium/model'
import type { WriteScope } from '@podium/sync'
import type { SessionRow, SessionStore } from '../../store'

/** What a row write answers when the session is not there to write. */
export type Absent = 'absent'

/** The store half the row writes use. */
export type SessionRowsStore = Pick<SessionStore, 'sessions' | 'issues' | 'repos'>

/** The birth a ref is allocated from: the letter of an issue, or the draft number of a repo. */
export type RefBirth = { readonly issueId: IssueId } | { readonly repoId: RepoId }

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

  /** A new session's row, whole: the one write of its `creation` columns. */
  async insert(scope: WriteScope, row: SessionRow): Promise<void> {
    await this.store.sessions.insertSession(scope, row)
  }
}
