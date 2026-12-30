/**
 * THE BEFORE ARM of `deck-scope.ts` (POD-7431): `readDeck` exactly as it was at
 * d994f65a2e, before the deck read only its mission. Benchmark-only; nothing
 * in the server imports it. Only the import paths and the name differ.
 */
import {
  coordinatorLive,
  countedWord,
  counterChildren,
  dedupeSessionsByResume,
  type IssueDeck,
  type IssueDeckNode,
  type IssueDeckProposal,
  type IssueDeckSession,
  type IssueId,
  leafTasks,
  messageWaiting,
  resumeKey,
  rollUpTaskStandings,
  type SeatStandings,
  type SessionId,
  type SessionMeta,
  seatStandings,
  type TaskStanding,
  tallyTaskWords,
  taskHidden,
  toIssueTreeSession,
  type UserId,
} from '@podium/model'
import type { IssueStore } from '../../apps/server/src/modules/issues/service/core'
import { IssueNotFound } from '../../apps/server/src/modules/issues/service/not-found'
import { presentOf } from '../../apps/server/src/modules/live-readings/session-now'
import { readSessionRefs } from '../../apps/server/src/modules/sessions/refs'
import type { IssueRow } from '../../apps/server/src/store'

/** Missing assembly inputs name the violated invariant instead of becoming
 * an undefined property read further down the deck derivation. */
function deckEntry<K, V>(values: ReadonlyMap<K, V>, key: K, kind: string): V {
  const value = values.get(key)
  if (value === undefined) throw new Error(`issue deck invariant: missing ${kind} ${String(key)}`)
  return value
}

/** The full, unfolded deck, independent of a device's fold/filter preferences.
 * Visibility is applied before topology, roll-up, counts and dependency joins. */
export async function readDeckBefore(
  store: IssueStore,
  ref: string,
  mayRead: (row: IssueRow) => boolean | Promise<boolean>,
  niceRef: (row: IssueRow) => Promise<string>,
  /** The reader the deck's seats are shown to: only their own sessions (POD-6285). */
  forUser?: UserId,
  /**
   * WHOSE TASKS THE DECK SHOWS (POD-6296). With `assignee`, a task stays when
   * it or a task below it has that assignee; the root always stays. Counters
   * and counts still describe the whole mission. `names` gives assignee names
   * on a shared instance, and an empty map on a one-member one.
   */
  assignees?: {
    assignee?: UserId
    names?: (ids: readonly string[]) => Promise<ReadonlyMap<string, string>>
  },
): Promise<IssueDeck> {
  const root = await store.rowOrThrow(await store.resolveRef(ref))
  if (root.deletedAt || !(await mayRead(root))) throw new IssueNotFound(ref)
  const rows = new Map<IssueId, IssueRow>()
  // Every live, unarchived issue from the database in repository order
  // (repository path, then sequence), the order the in-memory issue map held
  // them in after boot (POD-6158).
  const candidates = await store.deps.store.issues.listIssueRowsWhere({
    repo: false,
    live: true,
    unarchived: true,
    order: 'path-seq',
  })
  for (const row of candidates) {
    if (row.deletedAt || row.archived || row.draft || !(await mayRead(row))) continue
    rows.set(row.id, row)
  }
  rows.set(root.id, root)
  const deps = await store.deps.store.issues.listAllIssueDeps()
  const formal = new Map<IssueId, IssueId[]>()
  for (const row of rows.values()) {
    if (!row.parentId) continue
    const children = formal.get(row.parentId) ?? []
    children.push(row.id)
    formal.set(row.parentId, children)
  }
  const admitted = new Set<IssueId>()
  const children = new Map<IssueId, IssueId[]>()
  const addTree = (id: IssueId): void => {
    if (admitted.has(id)) return
    admitted.add(id)
    const kids = (formal.get(id) ?? []).filter((child) => !admitted.has(child))
    children.set(id, kids)
    for (const child of kids) addTree(child)
  }
  addTree(root.id)

  // Mission membership uses explicit issueId (including historical senders),
  // not cwd containment. Project only candidates; unreadable sessions can
  // neither appear in a seat nor supply a provenance graft.
  // Every session, parked ones read from the database (POD-6160: the map holds
  // only running sessions, so the resident facts would drop parked seats).
  const facts = await store.deps.readSessionFacts()
  const factsById = new Map(facts.map((s) => [s.sessionId, s]))
  const resumeTwins = new Map<string, SessionId[]>()
  for (const s of facts) {
    if (!s.resume) continue
    const key = resumeKey(s.resume.kind, s.resume.value)
    const twins = resumeTwins.get(key) ?? []
    twins.push(s.sessionId)
    resumeTwins.set(key, twins)
  }
  const projected = new Map<SessionId, SessionMeta>()
  const requested = new Set<SessionId>()
  // The pool breaks exact parked-resume ties by stable session id.
  const senders = () =>
    dedupeSessionsByResume(
      [...projected.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
    )
  const departed = new Set(
    deps.filter((dep) => dep.type === 'discovered-from').map((dep) => dep.fromId),
  )
  let grew = true
  while (grew) {
    const candidates = new Set(
      facts.filter((s) => s.issueId && admitted.has(s.issueId)).map((s) => s.sessionId),
    )
    for (const id of admitted) {
      const row = deckEntry(rows, id, 'issue')
      if (row.stage === 'proposed' && row.startedBySession) candidates.add(row.startedBySession)
    }
    // Resume collapse is global in the UI. Read only these candidates' twins,
    // including ones outside the deck, and let the projection apply visibility
    // before picking the winner. A private twin cannot hide a visible seat.
    for (const id of candidates) {
      const s = factsById.get(id)
      if (!s?.resume) continue
      for (const twin of resumeTwins.get(resumeKey(s.resume.kind, s.resume.value)) ?? [])
        candidates.add(twin)
    }
    const ids = [...candidates].filter((id) => !requested.has(id))
    for (const id of ids) requested.add(id)
    for (const session of await store.deps.sessionsById(ids, forUser))
      projected.set(session.sessionId, session)
    const authors = new Map(senders().map((s) => [s.sessionId, s]))
    grew = false
    for (const row of rows.values()) {
      if (admitted.has(row.id) || !row.startedBySession) continue
      if (departed.has(row.id) && row.stage !== 'proposed' && row.stage !== 'backlog') continue
      const author = authors.get(row.startedBySession)
      if (!author?.issueId || !admitted.has(author.issueId)) continue
      const siblings = children.get(author.issueId) ?? []
      siblings.push(row.id)
      children.set(author.issueId, siblings)
      addTree(row.id)
      grew = true
    }
  }
  for (const kids of children.values())
    kids.sort((left, right) => {
      const a = deckEntry(rows, left, 'issue'),
        b = deckEntry(rows, right, 'issue')
      return a.sortKey && b.sortKey && a.sortKey !== b.sortKey
        ? a.sortKey.localeCompare(b.sortKey)
        : a.seq - b.seq || left.localeCompare(right)
    })

  const ordered: IssueId[] = []
  const order = (id: IssueId): void => {
    ordered.push(id)
    for (const child of children.get(id) ?? []) order(child)
  }
  order(root.id)
  // All proposed work lives in the tail, including parents. Their subtrees
  // remain inspectable there and never enter accepted-work totals/roll-up.
  const proposalIds = new Set(
    ordered.filter((id) => id !== root.id && rows.get(id)?.stage === 'proposed'),
  )
  const workChildren = (id: IssueId) =>
    (children.get(id) ?? []).filter((child) => !proposalIds.has(child))
  const refs = new Map<IssueId, string>()
  const refOf = async (row: IssueRow): Promise<string> => {
    const known = refs.get(row.id)
    if (known) return known
    const value = await niceRef(row)
    refs.set(row.id, value)
    return value
  }
  for (const id of admitted) await refOf(deckEntry(rows, id, 'issue'))
  const blockers = new Map<IssueId, IssueDeckNode['blockers']>()
  // The blockers' rows by id in one read: a blocker may be archived, a draft or
  // outside the deck, and still blocks.
  const targets = await store.rowsByIds(
    deps.flatMap((dep) =>
      dep.type === 'blocked-by' && admitted.has(dep.fromId) ? [dep.toId] : [],
    ),
  )
  for (const dep of deps) {
    if (dep.type !== 'blocked-by' || !admitted.has(dep.fromId)) continue
    if (store.isClosed(deckEntry(rows, dep.fromId, 'issue'))) continue
    const target = targets.get(dep.toId)
    if (!target || target.deletedAt || store.isClosed(target) || !(await mayRead(target))) continue
    const list = blockers.get(dep.fromId) ?? []
    list.push({
      id: target.id,
      displayRef: await refOf(target),
      title: target.title,
      external: !admitted.has(target.id),
    })
    blockers.set(dep.fromId, list)
  }
  const pending = new Map<SessionId, number>()
  for (const ask of await store.deps.store.interactions.listOpen()) {
    if (projected.has(ask.sessionId))
      pending.set(ask.sessionId, (pending.get(ask.sessionId) ?? 0) + 1)
  }
  const sessionRefs = await readSessionRefs(
    store.deps.store,
    facts.filter((s) => projected.has(s.sessionId)),
  )
  const kept = new Map(senders().map((s) => [s.sessionId, { ...s, ...presentOf(s, undefined) }]))
  const seats = new Map<IssueId, IssueDeckSession[]>()
  const seatStandingsOf = new Map<SessionId, SeatStandings>()
  const connected = await store.deps.connectedMachines?.()
  for (const s of kept.values()) {
    if (!s.issueId || !admitted.has(s.issueId) || s.archived || s.agentKind === 'shell') continue
    const row = rows.get(s.issueId)
    if (!row) continue
    const coordinator = row.coordinatorSessionId === s.sessionId
    const machineOnline = s.machineId ? connected?.has(s.machineId) : undefined
    const words = seatStandings(
      {
        ...s,
        agentState: s.agentState,
        machineOnline,
        messageWaiting: messageWaiting(s),
      },
      { issueClosed: store.isClosed(row), pendingInteractions: pending.get(s.sessionId) ?? 0 },
      coordinator,
    )
    seatStandingsOf.set(s.sessionId, words)
    const session: IssueDeckSession = {
      ...toIssueTreeSession({
        ...s,
        machineOnline,
        model: s.observedModel ?? s.model,
        effort: s.observedEffort ?? s.effort,
        ...(sessionRefs.has(s.sessionId)
          ? { displayRef: deckEntry(sessionRefs, s.sessionId, 'session reference') }
          : {}),
        coordinator,
      }),
      seat: !coordinator
        ? 'helper'
        : row.id === root.id
          ? 'coordinator'
          : row.type === 'phase'
            ? 'phase-lead'
            : 'worker',
      word: words.own.word,
      ...(words.own.stale ? { stale: true, heardAt: s.activityAt } : {}),
    }
    const list = seats.get(row.id) ?? []
    list.push(session)
    seats.set(row.id, list)
  }
  for (const list of seats.values())
    list.sort(
      (a, b) =>
        Number(b.coordinator === true) - Number(a.coordinator === true) ||
        deckEntry(projected, a.sessionId, 'projected session').createdAt.localeCompare(
          deckEntry(projected, b.sessionId, 'projected session').createdAt,
        ) ||
        a.sessionId.localeCompare(b.sessionId),
    )
  const tree = {
    task: (id: IssueId) => {
      const row = rows.get(id)
      return row ? { ...row, blocked: (blockers.get(id)?.length ?? 0) > 0 } : undefined
    },
    children: workChildren,
    sessions: (id: IssueId) =>
      (seats.get(id) ?? []).map((s) => deckEntry(seatStandingsOf, s.sessionId, 'seat words')),
    // POD-2171: the coordinator may sit on an ancestor, so its liveness is read
    // from every session's facts, not this row's seats. Only a boolean leaves.
    coordinated: (id: IssueId) => {
      const coordinator = rows.get(id)?.coordinatorSessionId
      return coordinator != null && coordinatorLive(factsById.get(coordinator))
    },
  }
  const words = rollUpTaskStandings(root.id, tree)
  for (const id of proposalIds) {
    for (const [child, word] of rollUpTaskStandings(id, tree)) words.set(child, word)
  }
  const standingOf = (id: IssueId): TaskStanding =>
    words.get(id) ?? { word: 'not-started', stale: false }
  const wordOf = (id: IssueId) => countedWord(standingOf(id))
  const names =
    (await assignees?.names?.(
      [...admitted]
        .map((id) => deckEntry(rows, id, 'issue').ownerUserId)
        .filter((id): id is UserId => !!id),
    )) ?? new Map()
  const wanted = assignees?.assignee
  const shows = (id: IssueId): boolean =>
    deckEntry(rows, id, 'issue').ownerUserId === wanted || workChildren(id).some(shows)
  const build = (id: IssueId): IssueDeckNode => {
    const row = deckEntry(rows, id, 'issue')
    const tally = tallyTaskWords(counterChildren(id, tree), wordOf)
    const name = row.ownerUserId ? names.get(row.ownerUserId) : undefined
    return {
      id,
      displayRef: deckEntry(refs, id, 'reference'),
      title: row.title,
      type: row.type,
      stage: row.stage,
      ...(name ? { assignee: row.ownerUserId, assigneeName: name } : {}),
      word: standingOf(id).word,
      ...(standingOf(id).stale ? { stale: true } : {}),
      hidden: taskHidden(row),
      counter: { done: tally.done, total: tally.total },
      sessions: seats.get(id) ?? [],
      blockers: blockers.get(id) ?? [],
      children: workChildren(id)
        .filter((child) => wanted === undefined || shows(child))
        .map(build),
    }
  }
  const proposals: IssueDeckProposal[] = [...proposalIds]
    .filter((id) => wanted === undefined || shows(id))
    .map((id) => {
      const row = deckEntry(rows, id, 'issue'),
        author = row.startedBySession ? kept.get(row.startedBySession) : undefined
      return {
        ...build(id),
        proposedBy: author
          ? {
              sessionId: author.sessionId,
              ...(sessionRefs.has(author.sessionId)
                ? { displayRef: deckEntry(sessionRefs, author.sessionId, 'session reference') }
                : {}),
            }
          : null,
        placement: row.parentId && admitted.has(row.parentId) ? 'here' : 'own-issue',
      }
    })
  return {
    root: build(root.id),
    counts: tallyTaskWords(leafTasks(root.id, tree), wordOf),
    proposals,
  }
}
