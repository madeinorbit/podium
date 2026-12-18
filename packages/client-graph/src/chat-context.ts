import type { IssueViewModel, IssueWithBodies } from '@podium/client-core/replica'
import type { SessionView } from '@podium/client-core/session-values'
import { companion, lazy } from '@podium/mobx-helpers'
import type { IssueId, IssuePanelArtifact, MachineFacts } from '@podium/model'
import { dedupeSessionsByResume } from '@podium/model'
import { issueRefText, type PendingInteractionWire } from '@podium/protocol'
import {
  action,
  compareStructural,
  observable,
  observableRef,
  observe,
  runInAction,
  when,
} from 'mobx'
import { CHAT_CONTEXT_SUMMARIES } from './chat-context-schema'
import { headerEntities } from './header-entities'
import { headerView } from './header-views'
import { issueSearch } from './issue-search'
import { LOADING } from './loading'
import { omitGone } from './lookup'
import { machineFacts } from './machine-facts'
import type { MessageModel } from './message-models'
import type { SessionModel } from './models'
import { isAnswerSent } from './notice-card'
import type { MobxPool } from './pool'

import type { Loaded } from './worklist/rollup'

// Loaded by the screen attachment only. Web hooks import the reader's type.
export const loading = (row: unknown): row is symbol => typeof row === 'symbol'

// Cumulative diagnostics live on the pool's existing chat reader. They retain
// no rows and create no observable state or subscriptions.
type ChatReadCounts = {
  mentionBuilds: number
  mentionIssueReads: number
  referenceBuilds: number
  referenceSessionReads: number
}
function readerCounts(pool: MobxPool): ChatReadCounts | undefined {
  const reader = omitGone(pool.row('chatContextReader', 'reader'))
  return reader && !loading(reader) ? reader.counts : undefined
}
export function chatContextReadStats(pool: MobxPool): Readonly<ChatReadCounts> {
  return (
    readerCounts(pool) ?? {
      mentionBuilds: 0,
      mentionIssueReads: 0,
      referenceBuilds: 0,
      referenceSessionReads: 0,
    }
  )
}
export function chatIssue(pool: MobxPool, id: string): Loaded<IssueViewModel> {
  const row = omitGone(pool.row('issue', id)) as Loaded<IssueViewModel>
  if (!row || loading(row)) return row
  const repoId = pool.relations.one('issue', id, 'repo')
  const repo = repoId
    ? (omitGone(pool.row('repo', repoId)) as { prefix?: string } | undefined)
    : undefined
  return {
    id: row.id,
    seq: row.seq,
    title: row.title,
    linearIdentifier: row.linearIdentifier,
    archived: row.archived,
    deletedAt: row.deletedAt,
    updatedAt: row.updatedAt,
    repoId: row.repoId,
    prefix: repo?.prefix,
    displayRef: issueRefText(row.seq, repo?.prefix),
  } as IssueViewModel
}
export function chatMentionIssues(pool: MobxPool, counts = readerCounts(pool)) {
  if (counts) counts.mentionBuilds++
  const order = omitGone(pool.row('chatIssueOrder', 'order'))
  const issues: IssueViewModel[] = []
  let pending = loading(order) ? 1 : 0
  if (!order || loading(order)) return { issues, pending }
  const known = pool.queries.ids({ kind: 'mentionIssues' }),
    present = new Set(known)
  for (const id of new Set([...order.ids.filter((id) => present.has(id)), ...known])) {
    if (counts) counts.mentionIssueReads++
    const row = chatIssue(pool, id)
    if (loading(row)) pending++
    else if (row && !row.deletedAt) issues.push(row)
  }
  return { issues, pending }
}
/** Source-ranked identities cap summary demand before it reaches the chat. */
export function chatMentionMatches(
  pool: MobxPool,
  query: string,
  limit = 5,
  counts = readerCounts(pool),
) {
  if (counts) counts.mentionBuilds++
  const prefixes: Record<string, string | undefined> = {}
  for (const id of pool.tables.repo.keys()) {
    const repo = omitGone(pool.row('repo', id))
    if (repo && !loading(repo)) prefixes[id] = (repo as { prefix?: string }).prefix
  }
  const ids = pool.queries.ids({ kind: 'issueMentionMatches', query, limit, prefixes })
  const issues: IssueViewModel[] = []
  let pending = 0
  for (const id of ids) {
    if (counts) counts.mentionIssueReads++
    const issue = chatIssue(pool, id)
    if (loading(issue)) pending++
    else if (issue && !issue.deletedAt && !issue.archived) issues.push(issue)
  }
  return { issues, pending }
}
export function chatInteractions(pool: MobxPool, sessionId: string) {
  const membership = omitGone(pool.row('noticeSession', sessionId))
  let blocked = false
  let question: Extract<PendingInteractionWire, { kind: 'question' }> | undefined
  let pending = loading(membership) ? 1 : 0
  if (membership && !loading(membership))
    for (const id of membership.interactions) {
      const row = omitGone(pool.model('pendingInteraction', id))
      if (loading(row)) pending++
      else if (row?.sessionId === sessionId) {
        // Keep the bar mounted for the delivery receipt, without letting an
        // answer already on its way drive the transcript's question controls.
        if (row.status === 'asked' || isAnswerSent(row)) blocked = true
        if (row.status === 'asked' && row.kind === 'question') question ??= row
      }
    }
  return { blocked, question, pending }
}
export function chatRecords(pool: MobxPool, sessionId: string) {
  const membership = omitGone(pool.row('noticeSession', sessionId))
  const records: MessageModel[] = []
  let pending = loading(membership) ? 1 : 0
  if (membership && !loading(membership))
    for (const id of membership.messages) {
      const row = omitGone(pool.model('messageRecord', id))
      if (loading(row)) pending++
      else if (row) { row.row; records.push(row) }
    }
  return { records, pending }
}
/** The authoritative message for this transcript identity. Provider image
 * tags and text are not message identities. */
class ChatItemMessageIndex {
  private readonly ids = observable.map<string, string>(undefined, { deep: false })
  private readonly stop: () => void
  constructor(private readonly pool: MobxPool) {
    runInAction(() => {
      for (const [id, row] of pool.tables.messageRecord) this.update(id, undefined, row)
    })
    this.stop = observe(pool.tables.messageRecord, (change) =>
      this.update(
        change.name,
        change.type === 'add' ? undefined : change.oldValue,
        change.type === 'delete' ? undefined : change.newValue,
      ),
    )
  }
  private key(value: unknown): string | undefined {
    const row = value as { sessionId?: string; transcriptItem?: { id: string } } | undefined
    return row?.sessionId && row.transcriptItem?.id
      ? JSON.stringify([row.sessionId, row.transcriptItem.id])
      : undefined
  }
  @action private update(id: string, previous: unknown, next: unknown): void {
    const before = this.key(previous),
      after = this.key(next)
    if (before === after) return
    if (before && this.ids.get(before) === id) this.ids.delete(before)
    if (after) this.ids.set(after, id)
  }
  message(sessionId: string, itemId: string): MessageModel | undefined {
    const id = this.ids.get(JSON.stringify([sessionId, itemId]))
    if (!id) return undefined
    const record = this.pool.model('messageRecord', id)
    // `kind` is a stored message field. Test model identity without reading it.
    return !loading(record) && 'entity' in record ? record : undefined
  }
  dispose(): void {
    this.stop()
    this.ids.clear()
  }
}

export function chatItemMessage(
  pool: MobxPool,
  sessionId: string,
  itemId: string,
): MessageModel | undefined {
  // Observe the shared table, including requested history rows which are not
  // on the live feed's index. The pool owns and disposes this index.
  pool.row('noticeSession', sessionId)
  return pool.sources
    .view('chatItemMessages', () => new ChatItemMessageIndex(pool))
    .message(sessionId, itemId)
}
export function chatItemAttachments(pool: MobxPool, sessionId: string, itemId: string) {
  return chatItemMessage(pool, sessionId, itemId)?.attachments
}
/** The session's issue as its model, which answers the panel from its
 *  records (POD-6778): the row carries none. */
export function chatArtifactIssue(
  pool: MobxPool,
  session: Pick<SessionView, 'issueId' | 'sessionId'>,
): Loaded<IssueWithBodies> {
  const model = (id: string) => pool.issueObject(id) as unknown as IssueWithBodies
  if (session.issueId) {
    const direct = omitGone(pool.row('issue', session.issueId))
    if (loading(direct)) return direct
    if (direct && !(direct as IssueViewModel).deletedAt) return model(session.issueId)
  }
  // Normalized membership is the declared raw non-shell attachment relation.
  const owner = pool.relations.one('session', session.sessionId, 'pageIssue')
  const issue = owner ? (omitGone(pool.row('issue', owner)) as Loaded<IssueViewModel>) : undefined
  if (!issue || loading(issue)) return issue
  return issue.deletedAt ? undefined : model(issue.id)
}
/** The stored copy of a file attached in this session's chat (POD-2148), by
 * the attachment id it was staged under, from the session's issue. Undefined
 * for a session with no issue, and for an attachment no copy was taken of.
 * LOADING until the issue's stored uploads are on the device. */
export function chatUploadArtifact(
  pool: MobxPool,
  sessionId: string,
  attachmentId: string,
): { issueId: IssueId; artifact: IssuePanelArtifact } | undefined | typeof LOADING {
  const session = omitGone(pool.row('session', sessionId)) as Loaded<SessionView>
  if (!session || loading(session)) return session
  const issue = chatArtifactIssue(pool, { sessionId: session.sessionId, issueId: session.issueId })
  if (!issue || loading(issue)) return issue
  const model = omitGone(pool.model('issue', issue.id))
  if (!model || loading(model)) return model
  const uploads = model.chatUploads
  if (uploads === LOADING) return LOADING
  const artifact = uploads.get(attachmentId)
  return artifact ? { issueId: issue.id, artifact } : undefined
}
/** A refused artifact body cannot finish loading the chat's stored uploads. */
export function chatUploadUnavailable(pool: MobxPool, sessionId: string): boolean {
  const session = omitGone(pool.row('session', sessionId)) as Loaded<SessionView>
  if (!session || loading(session)) return false
  const issue = chatArtifactIssue(pool, { sessionId: session.sessionId, issueId: session.issueId })
  if (!issue || loading(issue)) return false
  return pool.issueObject(issue.id).panelArtifactRecords.unavailable
}
export function chatReferenceSessions(pool: MobxPool, counts = readerCounts(pool)) {
  return pool.sources
    .view('chat-reference-sessions', () =>
      createReferenceSessionProjection(pool, CHAT_CONTEXT_SUMMARIES.session, counts),
    )
    .sessions()
}

/** The shared list and per-session companions are observed only while needed.
 * A payload replacement compares its declared reference fields before the list
 * can be invalidated. Imperative reads and reopening always see current data. */
export function createReferenceSessionProjection(
  pool: MobxPool,
  fields?: readonly (keyof SessionView)[],
  counts = readerCounts(pool),
) {
  return new ReferenceSessionProjection(pool, fields, counts)
}

class ReferenceSessionProjection {
  private readonly session = companion(
    (model: SessionModel) =>
      new ReferenceSessionSummary(this.pool, model, this.fields, this.counts),
  )
  constructor(
    private readonly pool: MobxPool,
    private readonly fields: readonly (keyof SessionView)[] | undefined,
    private readonly counts: ChatReadCounts | undefined,
  ) {}
  sessions() {
    return this.result
  }
  @lazy private get result() {
    if (this.counts) this.counts.referenceBuilds++
    const order = omitGone(this.pool.row('chatSessionOrder', 'order'))
    const sessions: SessionView[] = []
    let pending = loading(order) ? 1 : 0
    if (!order || loading(order)) return { sessions, pending }
    const known = this.pool.queries.ids({ kind: 'referenceSessions' }),
      present = new Set(known)
    for (const id of new Set([...order.ids.filter((id) => present.has(id)), ...known])) {
      const row = this.session(this.pool.sessionObject(id)).presentation
      if (loading(row)) pending++
      else if (row) sessions.push(row)
    }
    return { sessions: dedupeSessionsByResume(sessions), pending }
  }
}

/** Compatibility presentation for the existing SessionView reader contract.
 * The companion borrows the pool's shared model; only its small declared field
 * projection is compared, never the complete reference list. */
class ReferenceSessionSummary {
  constructor(
    private readonly pool: MobxPool,
    private readonly model: SessionModel,
    private readonly fields: readonly (keyof SessionView)[] | undefined,
    private readonly counts: ChatReadCounts | undefined,
  ) {}
  @lazy({ equals: compareStructural }) get presentation(): Loaded<SessionView> {
    if (this.counts) this.counts.referenceSessionReads++
    const row = omitGone(this.pool.row('session', this.model.id)) as Loaded<SessionView>
    if (!row || loading(row)) return row
    // Reference cards name their fields; the phone roster preserves the
    // richer declared summary and resident metadata it already consumed.
    const projected = Object.fromEntries(
      (this.fields ?? CHAT_CONTEXT_SUMMARIES.session).map((key) => [
        key,
        this.model.storedField(key),
      ]),
    ) as unknown as SessionView
    if (projected.resume)
      projected.resume = { kind: projected.resume.kind, value: projected.resume.value }
    return projected
  }
}
/** My fleet's machine models: online is the LiveStore's (POD-6644). */
/** My machines as plain facts for the composer (POD-6644): a new value when
 *  one of them moves, so React readers see the change. */
export function chatReferenceMachines(pool: MobxPool): MachineFacts[] {
  return headerView(pool).machines().map(machineFacts)
}
export function chatRepositoryKey(pool: MobxPool): string {
  // This opaque key only drives a path-change effect. The header owner
  // maintains the revision from changed path contributions at ingestion.
  const revision = headerEntities(pool).repositoryPathsRevision()
  return revision === 0 ? '' : String(revision)
}

export function createChatContextReader(pool: MobxPool) {
  const counts: ChatReadCounts = {
    mentionBuilds: 0,
    mentionIssueReads: 0,
    referenceBuilds: 0,
    referenceSessionReads: 0,
  }
  return {
    counts,
    issue: (id: string) => chatIssue(pool, id),
    mentions: (query?: string, limit = 5) =>
      query === undefined
        ? chatMentionIssues(pool, counts)
        : chatMentionMatches(pool, query, limit, counts),
    interactions: (id: string) => chatInteractions(pool, id),
    records: (id: string) => chatRecords(pool, id),
    artifactIssue: (session: Pick<SessionView, 'sessionId' | 'issueId'>) =>
      chatArtifactIssue(pool, session),
    chatUpload: (sessionId: string, attachmentId: string) =>
      chatUploadArtifact(pool, sessionId, attachmentId),
    itemAttachments: (sessionId: string, itemId: string) =>
      chatItemAttachments(pool, sessionId, itemId),
    itemMessage: (sessionId: string, itemId: string) => chatItemMessage(pool, sessionId, itemId),
    referencePicker: () => createReferencePicker(pool),
    sessions: () => chatReferenceSessions(pool, counts),
    machines: () => chatReferenceMachines(pool),
    repositoryKey: () => chatRepositoryKey(pool),
  }
}

/** The open mention menu. A search asks the source for a bounded window of
 * identities; each shown entry reads its own row by id. */
export class ReferencePicker {
  @observableRef private accessor localIds: string[] = []
  @observable private accessor query: string | null = null
  @observable private accessor limit = 5
  private stopLoading: (() => void) | undefined
  constructor(private readonly pool: MobxPool) {}
  @lazy get results() {
    return this.query === null ? undefined : issueSearch(this.pool).read(this.query, this.localIds)
  }
  @lazy get issueIds(): string[] {
    const ids: string[] = []
    for (const id of this.results?.ids ?? []) {
      if (ids.length >= this.limit) break
      const issue = this.issue(id)
      if (issue && !loading(issue) && !issue.deletedAt && !issue.archived) ids.push(id)
    }
    return ids
  }
  @lazy get pending(): number {
    return Number(this.results?.pending ?? false)
  }
  @action close() {
    this.stopLoading?.()
    this.stopLoading = undefined
    this.query = null
  }
  @action search(query: string, limit = 5) {
    this.close()
    this.query = query
    this.limit = limit
    const result = chatMentionMatches(this.pool, query, limit)
    this.localIds = result.issues.map((issue) => issue.id)
    if (result.pending)
      this.stopLoading = when(
        () => chatMentionMatches(this.pool, query, limit).pending === 0,
        () => this.search(query, limit),
      )
  }
  issue(id: string) {
    return chatIssue(this.pool, id)
  }
}
export const createReferencePicker = (pool: MobxPool) => new ReferencePicker(pool)
