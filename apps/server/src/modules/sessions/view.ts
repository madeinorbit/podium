import type {
  IssueId,
  RepoId,
  SessionId,
  SessionMeta,
  SessionUserOverlay,
  UserId,
} from '@podium/model'
import type { WriteScope } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import { userCommandPrincipal } from '../../command-principal'
import { harnessCapabilitiesFor } from '../../harness-manifest'
import type { SessionStore } from '../../store'
import type { OpenAsks } from '../../store/concertmaster'
import type { IssueRow } from '../../store/types'
import { isReturnWait } from '../cloud/return-refs'
import { branchStepOf } from '../issues/branch-transfer-ids'
import { readIssue, readIssues } from '../issues/issue-reader'
import { effectIdOfCommand } from '../machine-commands'
import { loginWaitOf } from '../machines/sandbox-login-refs'
import { DEPLOYMENT, perf } from '../perf/registry'
import { isCloneOfStart } from '../repos/clone-follow-ups'
import { isResident, type SessionRecordReads, type SessionSubject } from './records'
import type { Session, SessionDurableFields } from './session'
import { projectSessionMeta, type SessionIdentity, type SessionRecord } from './session-record'
import { sessionStatePrincipalFor } from './session-state/registry'
import type {
  SessionOwnerFacts,
  SessionStatePrincipal,
  SessionStateService,
} from './session-state/service'
import type { SessionUserState } from './session-user-state'

/** Immutable inputs for one projection. No live service is reachable by wireSession. */
export interface ProjectionPass {
  queuedMessageCounts: ReadonlyMap<SessionId, number>
  /** Each session's draft time, the listed time of its draft row (POD-8045):
   *  read from the table, never from a session object; absent = no draft. */
  draftTimes?: ReadonlyMap<SessionId, string>
  /** Each Concertmaster's open asks: when the oldest was opened (POD-7536) and
   *  how many (POD-7705); absent = none open. */
  concertmasterAsks?: ReadonlyMap<SessionId, OpenAsks>
  issues: Map<string, IssueRow | null>
  refRepoIds?: ReadonlyMap<string, RepoId | undefined>
  /** The candidates' owners and issues, for the visibility check (POD-6160). */
  sessions?: Map<SessionId, SessionOwnerFacts | null>
}

export interface SessionViewPorts {
  /** Resident sessions and durable records (POD-6160): every candidate set. */
  records: Pick<SessionRecordReads, 'all' | 'issueMembers' | 'resolve' | 'page'>
  store: SessionStore
  state: SessionStateService
  /** A person's read marks and snoozes, by row (POD-8157). */
  userState: Pick<SessionUserState, 'overlay'>
}

export type SessionListCaller = 'bootstrap' | 'rpc' | 'listAllTool'

/** The single live-model → reader-scoped SessionMeta projection. */
export class SessionView {
  constructor(private readonly ports: SessionViewPorts) {}

  async list(
    forPrincipal: SessionStatePrincipal | undefined,
    caller: SessionListCaller,
  ): Promise<SessionMeta[]> {
    const startedAt = performance.now()
    try {
      return await this.project(await this.ports.records.all(`list.${caller}`), forPrincipal)
    } finally {
      perf.record('phase', 'sessionView.list', performance.now() - startedAt, DEPLOYMENT)
      perf.record('phase', `sessionView.list.${caller}`, performance.now() - startedAt, DEPLOYMENT)
    }
  }

  /**
   * {@link list} a page of sessions at a time (POD-6160 D2g): the boot's ledger
   * baseline, which needs every session's wire value but must not read the
   * whole table in one statement or make a parked session resident. In list
   * order (created first).
   */
  async listInPages(
    forPrincipal: SessionStatePrincipal | undefined,
    caller: SessionListCaller,
    pageSize = 500,
  ): Promise<SessionMeta[]> {
    const startedAt = performance.now()
    try {
      const out: SessionMeta[] = []
      let after = ''
      for (;;) {
        const { subjects, next } = await this.ports.records.page(after, pageSize)
        out.push(...(await this.project(subjects, forPrincipal)))
        if (next === undefined) break
        after = next
      }
      return out.sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || (a.sessionId < b.sessionId ? -1 : 1),
      )
    } finally {
      perf.record(
        'phase',
        `sessionView.listInPages.${caller}`,
        performance.now() - startedAt,
        DEPLOYMENT,
      )
    }
  }

  /**
   * The SESSIONS OF ONE ISSUE, without building the other 1100 [POD-1639].
   *
   * `sessionsForIssue(path, list(), id)` is the shape almost every issue mutation
   * wanted: a handful of member sessions. It got them by building the full
   * reader-scoped projection and discarding it — measured on the live corpus
   * (1582 issues / 1119 visible sessions), `cascadeArchiveSessions` found ZERO
   * members and still paid the whole pass, twice per archive.
   *
   * The narrowing is legitimate because membership is decided by two fields that
   * live on the session itself — `issueId` and `cwd` — and the projection copies
   * both through unchanged. So `isIssueMember`, asked of the resident sessions
   * and of the rows an indexed query finds (`SessionRecords.issueMembers`,
   * POD-6160), selects the same set the post-filter would, and only that set is
   * visibility-checked and wired. Visibility is NOT narrowed: the surviving members still go
   * through `canReadSession` for the same principal, so a caller sees exactly the
   * sessions it saw before.
   */
  async listForIssue(
    worktreePath: string | null,
    issueId: IssueId | undefined,
    forPrincipal?: SessionStatePrincipal,
  ): Promise<SessionMeta[]> {
    const startedAt = performance.now()
    try {
      const members = await this.ports.records.issueMembers(worktreePath, issueId, 'listForIssue')
      return await this.project(members, forPrincipal)
    } finally {
      perf.record('phase', 'sessionView.listForIssue', performance.now() - startedAt, DEPLOYMENT)
    }
  }

  /**
   * ONE SESSION BY ID, without building the other 1100 [POD-1646].
   *
   * `list().find((s) => s.sessionId === id)` was spelled at 36 sites, several of
   * them on the authorization path — so a by-id lookup paid a full reader-scoped
   * pass on essentially every request. The narrowing is sound for the same
   * reason `listForIssue`'s is: the deciding field is the session's OWN id, and
   * the resident object or the durable record of that id is exactly what
   * `list()` would have projected for it. Visibility is NOT narrowed — the one candidate still goes
   * through `canReadSession` for the same principal, so a caller sees `undefined`
   * in exactly the cases the post-filter left it empty.
   */
  async byId(
    sessionId: SessionId,
    forPrincipal?: SessionStatePrincipal,
  ): Promise<SessionMeta | undefined> {
    const startedAt = performance.now()
    try {
      const session = (await this.ports.records.resolve([sessionId], 'byId')).get(sessionId)
      if (!session) return undefined
      return (await this.project([session], forPrincipal))[0]
    } finally {
      perf.record('phase', 'sessionView.byId', performance.now() - startedAt, DEPLOYMENT)
    }
  }

  /**
   * A KNOWN SET of sessions by id, without wiring the rest [POD-2322].
   *
   * Candidates come in `list()`'s order (created first), exactly as
   * `list().filter(...)` would return them. Visibility and projection still
   * use the shared path; duplicate and absent ids add no work.
   */
  async byIds(
    sessionIds: Iterable<SessionId>,
    forPrincipal?: SessionStatePrincipal,
  ): Promise<SessionMeta[]> {
    const startedAt = performance.now()
    try {
      const wanted = new Set(sessionIds)
      if (wanted.size === 0) return []
      const candidates = [...(await this.ports.records.resolve(wanted, 'byIds')).values()]
      return await this.project(candidates, forPrincipal)
    } finally {
      perf.record('phase', 'sessionView.byIds', performance.now() - startedAt, DEPLOYMENT)
    }
  }

  async spawnedByOf(
    sessionId: SessionId,
    forPrincipal?: SessionStatePrincipal,
  ): Promise<string | undefined> {
    const startedAt = performance.now()
    try {
      const session = (await this.ports.records.resolve([sessionId], 'spawnedByOf')).get(sessionId)
      if (!session) return undefined
      if (forPrincipal) {
        if (!(await this.ports.state.canReadSession(forPrincipal, sessionId, {}))) return undefined
      } else if (!(await this.ports.state.resolvableSessions([sessionId])).has(sessionId)) {
        return undefined
      }
      return session.spawnedBy
    } finally {
      perf.record('phase', 'sessionView.spawnedByOf', performance.now() - startedAt, DEPLOYMENT)
    }
  }

  /** The reader-scoped projection over a candidate set — the body `list()`,
   *  `listForIssue()` and `byId()` share so the visibility rule and the memo
   *  lifetime have exactly one definition. */
  private async project(
    candidates: SessionSubject[],
    forPrincipal?: SessionStatePrincipal,
  ): Promise<SessionMeta[]> {
    // NO PRINCIPAL IS AN IN-PROCESS READ (POD-6283): authorization lookups,
    // delegation walks, lifecycle work. It reads every session whose owner
    // resolves, and depends on no person. It once also asked whether the
    // instance had an active admin, the stand-in it replaced, and answered
    // nothing without one: with the only admin disabled, every stop, health
    // check and cleanup then read each session as absent and did nothing
    // (POD-7597). A session without an owner is still left out.
    const pass = await this.buildProjectionPass(candidates)
    const ids = candidates.map((session) => session.sessionId)
    const visible = forPrincipal
      ? await this.ports.state.visibleSessions(forPrincipal, ids, pass)
      : await this.ports.state.resolvableSessions(ids, pass)
    const readable = candidates.filter((session) => visible.has(session.sessionId))
    if (readable.length === 0) return []
    return readable.map((session) =>
      isResident(session) ? this.wire(session, pass) : wireRecord(session, pass),
    )
  }

  /**
   * Build after any transaction writes; drafts supply the fields being committed.
   *
   * No grant is read: sessions are private (POD-6283), so a session's
   * visibility is its owner, which each candidate already carries.
   */
  async buildProjectionPass(
    sessions: readonly (SessionDurableFields & { sessionId: SessionId; ownerUserId?: UserId })[],
  ): Promise<ProjectionPass> {
    return await sessionProjectionPass(this.ports.store, sessions)
  }

  readonly wire = wireSession

  async principalForTrustedUser(userId: UserId): Promise<SessionStatePrincipal> {
    const role = await this.ports.store.users.roleOf(userId)
    if (!role)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `refused: no active account for session-state user ${userId}`,
      })
    return sessionStatePrincipalFor(
      userCommandPrincipal(this.ports.store.workspaceId, userId, role),
    )
  }

  /** `userId`'s personal state on one session. Sessions are private, so the
   *  only person with state worth reading is the owner (POD-6285). */
  async overlay(userId: UserId, sessionId: SessionId): Promise<SessionUserOverlay> {
    return await this.ports.userState.overlay(userId, sessionId)
  }

  /**
   * THE ALLOCATION IS PREPARED AGAINST A DRAFT [POD-3330], and the returned
   * write assigns into that same draft inside the transaction. It reads the
   * caller's `issueId` — which the caller has just set on the draft and nowhere
   * else — so passing the live session here would decide against the PREVIOUS
   * attachment and allocate the wrong ref, or none.
   *
   * The boot backfill reads only the ref-less rows this can say yes to (an
   * existing issue, or `ReposRepository.prefixedPlaces`, POD-6222): a new way
   * to get a ref here has to be added there too.
   *
   * ONE REF PER SESSION, ACROSS PROCESSES (POD-8153). For a session whose row
   * exists (`sessionId` given), the write first claims the row in the same
   * transaction (`SessionsRepository.claimRef`: a statement that matches only
   * while `ref_issue_id` and `ref_draft` are both NULL, and holds the row until
   * the commit). The letter or draft number is taken only after the claim
   * matched; a claim that did not match (another process allocated it) takes
   * nothing and assigns nothing. The draft's ref columns are then written with
   * the same condition by the session write that persists the draft. A new
   * session (no row yet) cannot race and takes its ref directly.
   */
  async prepareRefAllocation(
    session: SessionDurableFields,
    existing?: { readonly sessionId: SessionId },
  ): Promise<((scope: WriteScope) => Promise<void>) | undefined> {
    if (session.refIssueId || session.refDraft != null) return
    const claim = async (scope: WriteScope): Promise<boolean> =>
      existing === undefined ||
      (await this.ports.store.sessions.claimRef(scope, existing.sessionId))
    const birthIssueId = session.issueId ?? null
    if (birthIssueId) {
      const issue = await readIssue(this.ports.store.issues, birthIssueId)
      if (issue) {
        return async (scope) => {
          if (!(await claim(scope))) return
          session.refLetter = await this.ports.store.issues.allocateSessionLetter(birthIssueId)
          session.refIssueId = birthIssueId
        }
      }
    }
    const repoId = await this.ports.store.repos.resolveRepoIdForPath(session.cwd, session.machineId)
    if ((await this.ports.store.repos.prefixForRepoId(repoId)) === null) return
    return async (scope) => {
      if (!(await claim(scope))) return
      session.refDraft = await this.ports.store.repos.nextDraftSeq(repoId)
    }
  }
}

/** What a projection pass reads: issues, the repo registry and the message queue. */
export type SessionProjectionStore = Pick<
  SessionStore,
  'issues' | 'repos' | 'sync' | 'concertmaster' | 'sessions'
>

/**
 * THE PROJECTION PASS, FROM THE DATABASE ALONE (POD-6764): the per-session
 * joins `wireProjected` needs, read once for a whole set. A function of the
 * store only, so the session record builder (`sync/record-builders.ts`) builds
 * the same record on any connection, with no service in reach.
 */
export async function sessionProjectionPass(
  store: SessionProjectionStore,
  sessions: readonly (SessionDurableFields & { sessionId: SessionId; ownerUserId?: UserId })[],
): Promise<ProjectionPass> {
  const ids = sessions.map((s) => s.sessionId)
  const issueIds = [
    ...new Set(
      sessions.flatMap((s) => [s.issueId, s.refIssueId].filter((id): id is IssueId => !!id)),
    ),
  ]
  const found = issueIds.length
    ? await readIssues(store.issues, issueIds)
    : new Map<string, IssueRow>()
  const issues = new Map(issueIds.map((id) => [id, found.get(id) ?? null]))
  const paths = new Set(
    sessions.flatMap((s) => {
      const issue = s.refIssueId && s.refLetter ? issues.get(s.refIssueId) : undefined
      return issue ? [issue.repoPath] : s.refDraft != null ? [s.cwd] : []
    }),
  )
  const refRepoIds = new Map<string, RepoId | undefined>()
  if (paths.size) {
    const repoIdForPath = await store.repos.repoIdResolver()
    for (const path of paths) refRepoIds.set(path, repoIdForPath(path) ?? undefined)
  }
  const queuedMessageCounts = await store.sync.queuedMessageCounts(ids)
  const draftTimes = await store.sessions.draftTimesOf(ids)
  // Only a marked session has asks worth reading (POD-7536).
  const marked = sessions.filter((s) => s.concertmaster).map((s) => s.sessionId)
  const concertmasterAsks = marked.length
    ? await store.concertmaster.openAsks(marked)
    : new Map<SessionId, OpenAsks>()
  // The owner each candidate already carries (a record, a resident session):
  // the visibility check reads it here rather than the row again.
  const owners = new Map<SessionId, SessionOwnerFacts | null>()
  for (const s of sessions) {
    if (s.ownerUserId !== undefined)
      owners.set(s.sessionId, { ownerUserId: s.ownerUserId, issueId: s.issueId ?? null })
  }
  return {
    issues,
    refRepoIds,
    queuedMessageCounts,
    draftTimes,
    concertmasterAsks,
    sessions: owners,
  }
}

/** What a start waits on, by the kind of the command its row names. */
function startWaitOf(commandId: string): SessionMeta['startWait'] {
  if (isCloneOfStart(commandId)) return 'cloning'
  if (commandId.startsWith('project-setup:')) return 'setup'
  // The run of the task's first start, which makes the worktree this session joins (POD-9344).
  if (commandId.startsWith('session-run:')) return 'worktree'
  const login = loginWaitOf(commandId)
  if (login) return login === 'copy' ? 'signing-in' : 'sign-in'
  if (isReturnWait(commandId)) return 'sandbox'
  const leg = branchStepOf(commandId)
  return leg ? (`branch-${leg}` as const) : undefined
}

/** Pure projection: only the session, its optional durable draft, and captured facts. */
export function wireSession(
  session: Session,
  pass: ProjectionPass,
  d: SessionDurableFields = session,
): SessionMeta {
  return wireProjected(session, session.toMeta(d), d, pass)
}

/** {@link wireSession} for a durable record read from the database (POD-6160). */
export function wireRecord(record: SessionRecord, pass: ProjectionPass): SessionMeta {
  const projected = wireProjected(record, projectSessionMeta(record, record), record, pass)
  // A start that waits for its repository's clone (POD-8115) or a leg of its branch's transfer
  // (POD-8071): what it waits on, by its kind.
  const startWait = record.startWaitsOn ? startWaitOf(record.startWaitsOn) : undefined
  const startCloneId =
    startWait === 'cloning' && record.startWaitsOn
      ? effectIdOfCommand(record.startWaitsOn)
      : undefined
  const meta = startWait
    ? { ...projected, startWait, ...(startCloneId ? { startCloneId } : {}) }
    : projected
  if (!record.stopping) return meta
  // Being stopped for access (POD-7880): what a client app shows, not which command or for whom.
  const { when, by } = record.stopping
  return {
    ...meta,
    stopping: {
      when,
      ...(by ? { by } : {}),
      for: 'member' in record.stopping.for ? 'member' : 'credential',
    },
  }
}

function wireProjected(
  session: Pick<SessionIdentity, 'sessionId' | 'agentKind'>,
  meta: SessionMeta,
  d: SessionDurableFields,
  pass: ProjectionPass,
): SessionMeta {
  const queuedMessageCount = pass.queuedMessageCounts.get(session.sessionId) ?? 0
  const draftUpdatedAt = pass.draftTimes?.get(session.sessionId)
  // An open ask of a Concertmaster: the session waits for its person (POD-7536).
  const asks = d.concertmaster ? pass.concertmasterAsks?.get(session.sessionId) : undefined
  const harnessCapabilities = harnessCapabilitiesFor(session.agentKind)
  let refRepoId: RepoId | undefined
  let refSeq: number | undefined
  if (d.refIssueId && d.refLetter) {
    const issue = pass.issues.get(d.refIssueId)
    refRepoId = issue?.repoId ?? (issue ? pass.refRepoIds?.get(issue.repoPath) : undefined)
    refSeq = issue?.seq
  } else if (d.refDraft != null) {
    refRepoId = pass.refRepoIds?.get(d.cwd)
  }
  return {
    ...meta,
    ...(queuedMessageCount > 0 ? { queuedMessageCount } : {}),
    ...(draftUpdatedAt !== undefined ? { draftUpdatedAt } : {}),
    ...(asks ? { concertmasterAskedAt: asks.since, concertmasterAskCount: asks.count } : {}),
    ...(harnessCapabilities
      ? {
          harnessHandoff: harnessCapabilities.handoff,
          harnessPromptModeHints: harnessCapabilities.promptModeHints,
        }
      : {}),
    ...(d.refIssueId ? { refIssueId: d.refIssueId } : {}),
    ...(d.refLetter ? { refLetter: d.refLetter } : {}),
    ...(d.refDraft != null ? { refDraft: d.refDraft } : {}),
    ...(refRepoId ? { refRepoId } : {}),
    ...(refSeq !== undefined ? { refSeq } : {}),
  }
}
