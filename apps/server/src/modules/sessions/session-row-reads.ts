/**
 * THE SESSION READS OF REQUEST CODE, FROM ROWS ONLY (POD-8162; design "API without session
 * objects", POD-8105, sections 3.1 and 8.1 task 8).
 *
 * An api process holds no session object, and a request in the machine process reads what an
 * api process reads: the session row, its satellite rows (`SessionRecords`, built with no
 * resident session) and the saved readings (POD-8050). So the answer of a session list, a deck
 * or an issue read does not depend on which process answers it.
 *
 * Two kinds of read:
 * - the WIRED reads (`list`, `byId`, `byIds`, `listForIssue`, `spawnedByOf`): the reader-scoped
 *   `SessionMeta` a client app sees, projected by `wireRecord` with one projection pass per
 *   call. Visibility is the session's owner, which every record carries (sessions are private,
 *   POD-6283), so no second read decides it.
 * - the FACTS (`facts*`, `seatFacts`, `issueIdOf`): trusted server-internal values
 *   (`SessionFacts`), never sent to a client.
 *
 * What a running session holds only in the machine process's memory is not here: a client app
 * reads it from the session's live topics (the terminal, the activity, the context use while
 * it changes), and the machine process saves what a request shows (`session.contextUse`,
 * `session.activity`). The fields that differ between a resident session's wire value and this
 * one are listed, with their home, in `session-row-reads.parity.test.ts`.
 */
import type { IssueId, SessionId, SessionMeta } from '@podium/model'
import { mayReachPrivate } from '../../issue-authz'
import type { SavedReadings } from '../live-readings'
import { DEPLOYMENT, perf } from '../perf/registry'
import { type SessionFacts, SessionFactsReader, type SessionSeatFacts } from './facts'
import type { SeatFactsQuery, SessionOwnership, SessionRecords } from './records'
import type { SessionRecord } from './session-record'
import type { SessionStatePrincipal } from './session-state/service'
import {
  type SessionListCaller,
  type SessionProjectionStore,
  sessionProjectionPass,
  wireRecord,
} from './view'

export interface SessionRowReadsDeps {
  /** The durable records, built with no resident session. */
  readonly records: SessionRecords
  readonly store: SessionProjectionStore
  /** The saved context use of each session (POD-8050), read with its facts. */
  readonly readings: Pick<SavedReadings, 'readSavedReadings'>
}

/** The running statuses: a session whose process runs or is expected back. */
const RUNNING: readonly SessionFacts['status'][] = ['live', 'starting']

export class SessionRowReads {
  private readonly factsReader: SessionFactsReader

  constructor(private readonly deps: SessionRowReadsDeps) {
    this.factsReader = new SessionFactsReader(new Map(), deps.records, deps.readings)
  }

  // ---- WIRED READS: what a client app sees ----

  /** Every session the principal may read (no principal: every session whose owner resolves). */
  async list(
    principal: SessionStatePrincipal | undefined,
    caller: SessionListCaller,
  ): Promise<SessionMeta[]> {
    return await this.timed(`list.${caller}`, async () =>
      this.project((await this.records().all(`rows.list.${caller}`)) as SessionRecord[], principal),
    )
  }

  /** The member sessions of one issue: an explicit `issueId` wins, else cwd containment. */
  async listForIssue(
    worktreePath: string | null,
    issueId: IssueId | undefined,
    principal?: SessionStatePrincipal,
  ): Promise<SessionMeta[]> {
    return await this.timed('listForIssue', async () =>
      this.project(
        (await this.records().issueMembers(
          worktreePath,
          issueId,
          'rows.listForIssue',
        )) as SessionRecord[],
        principal,
      ),
    )
  }

  /** One session by id; undefined when it is absent, deleted or not the principal's. */
  async byId(
    sessionId: SessionId,
    principal?: SessionStatePrincipal,
  ): Promise<SessionMeta | undefined> {
    return (await this.byIds([sessionId], principal))[0]
  }

  /** A known set of sessions, in list order (created first). */
  async byIds(
    sessionIds: Iterable<SessionId>,
    principal?: SessionStatePrincipal,
  ): Promise<SessionMeta[]> {
    const wanted = new Set(sessionIds)
    if (wanted.size === 0) return []
    return await this.timed('byIds', async () =>
      this.project(
        [...(await this.records().resolve(wanted, 'rows.byIds')).values()] as SessionRecord[],
        principal,
      ),
    )
  }

  /** One session's `spawnedBy`, without projecting it. */
  async spawnedByOf(
    sessionId: SessionId,
    principal?: SessionStatePrincipal,
  ): Promise<string | undefined> {
    const record = (await this.records().read([sessionId])).get(sessionId)
    return record && visible(record, principal) ? record.spawnedBy : undefined
  }

  // ---- FACTS: trusted server-internal values ----

  /** Every live (not deleted) session's facts. */
  async facts(): Promise<SessionFacts[]> {
    return await this.factsReader.readAll()
  }

  /** These sessions' facts; unknown and deleted ids are absent. */
  async factsByIds(sessionIds: Iterable<SessionId>): Promise<SessionFacts[]> {
    return await this.factsReader.readByIds(sessionIds)
  }

  async factsById(sessionId: SessionId): Promise<SessionFacts | undefined> {
    return (await this.factsReader.readByIds([sessionId]))[0]
  }

  /** The member sessions of one issue. */
  async factsByIssue(
    worktreePath: string | null,
    issueId: IssueId | undefined,
  ): Promise<SessionFacts[]> {
    return await this.factsReader.readByIssue(worktreePath, issueId)
  }

  /** {@link factsByIssue} for a set of issues, read together. */
  async factsByIssues(
    issues: readonly { worktreePath: string | null; issueId: IssueId }[],
  ): Promise<Map<IssueId, SessionFacts[]>> {
    return await this.factsReader.readByIssues(issues)
  }

  /** Every session at or below a path, whatever issue it is on. */
  async factsByWorktree(worktreePath: string | null): Promise<SessionFacts[]> {
    return await this.factsReader.readByWorktree(worktreePath)
  }

  /** The running sessions (`live` or `starting`), from their rows. */
  async factsOfRunning(): Promise<SessionFacts[]> {
    return await this.factsReader.readWithStatuses(RUNNING)
  }

  /** Sessions in one of these statuses. */
  async factsWithStatuses(statuses: readonly SessionFacts['status'][]): Promise<SessionFacts[]> {
    return await this.factsReader.readWithStatuses(statuses)
  }

  /** Sessions whose id starts with a short id (POD-4536). */
  async factsByIdPrefix(prefix: string): Promise<SessionFacts[]> {
    return await this.factsReader.readByIdPrefix(prefix)
  }

  /** The candidates a birth ref can name. */
  async factsByBirthRef(
    ref: { seq: number; letter: string } | { draft: number },
  ): Promise<SessionFacts[]> {
    return await this.factsReader.readBirthRefCandidates(ref)
  }

  /** The sessions spawned by any of these sessions. */
  async factsSpawnedBy(parentIds: readonly SessionId[]): Promise<SessionFacts[]> {
    return await this.factsReader.readChildren(parentIds)
  }

  /** A flight deck's seat candidates (POD-7431), without satellites. */
  async seatFacts(query: SeatFactsQuery): Promise<SessionSeatFacts[]> {
    return await this.factsReader.readSeatFacts(query)
  }

  /** A session's explicit issue; null when it has none or is absent. */
  async issueIdOf(sessionId: SessionId): Promise<IssueId | null> {
    return (await this.records().ownershipOf(sessionId, 'rows.issueId'))?.issueId ?? null
  }

  /** Who a session acts for, its cwd and issue: one row read. */
  async ownershipOf(sessionId: SessionId, reader?: string): Promise<SessionOwnership | undefined> {
    return await this.records().ownershipOf(sessionId, reader)
  }

  /** The records underneath, for a reader that needs a selection this class does not name. */
  records(): SessionRecords {
    return this.deps.records
  }

  /** The reader-scoped projection of a set of records: one pass for the whole set. */
  private async project(
    candidates: readonly SessionRecord[],
    principal: SessionStatePrincipal | undefined,
  ): Promise<SessionMeta[]> {
    const readable = candidates.filter((record) => visible(record, principal))
    if (readable.length === 0) return []
    const pass = await sessionProjectionPass(this.deps.store, readable)
    return readable.map((record) => wireRecord(record, pass))
  }

  private async timed<T>(phase: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = performance.now()
    try {
      return await fn()
    } finally {
      perf.record('phase', `sessionRows.${phase}`, performance.now() - startedAt, DEPLOYMENT)
    }
  }
}

/**
 * THE VISIBILITY RULE, ON A RECORD (design §2.3, POD-6283): a session is private, so the
 * principal reads it when its human owns it. With no principal (an in-process read) every
 * session whose owner resolves is read; one without an owner is left out.
 */
function visible(record: SessionRecord, principal: SessionStatePrincipal | undefined): boolean {
  if (!record.ownerUserId) return false
  if (principal === undefined) return true
  return mayReachPrivate(principal.userId, { id: record.sessionId, owner: record.ownerUserId })
}
