import {
  asMachineId,
  ISSUE_PANEL_KINDS,
  parseInteractionRowId,
  parseMachineAccessRowId,
  parseMessageRecordRowId,
  parseSessionUserStateRowId,
  parseShipLaneId,
  parseUserPreferencesRowId,
  RECORD_KINDS,
  recordOf,
  type SessionId,
  type SessionUserStateWire,
  sessionUserStateRowId,
  type UserId,
  userPreferencesRowId,
} from '@podium/model'
import type { MetadataEntityKind } from '@podium/protocol'
import {
  type BuiltRecord,
  pagesOf,
  RECORD_PAGE_SIZE,
  type RecordBuilder,
  type RecordBuilderGroup,
  RecordBuilderRegistry,
  type RecordPage,
} from '@podium/sync/record-builders'

import type { EffectExecutorRegistry } from '../modules/effects/registry'
import { openInteractionRecords } from '../modules/interactions/feed'
import { interactionWireOf } from '../modules/interactions/service'

import {
  issueRowToProjection,
  repoProjectionRows,
  slimIssueProjection,
  slimIssueProjectionOfRow,
} from '../modules/issues/projection'
import { storedMachineRecordFacts } from '../modules/machines/record-facts'
import { machineRecordSpecs } from '../modules/machines/records'
import {
  CONFIRMED_PER_SESSION,
  isOpenChat,
  messageRecords,
  messageWindow,
} from '../modules/message-feed/feed'
import { SessionRecords } from '../modules/sessions/records'
import { sessionProjectionPass, wireRecord } from '../modules/sessions/view'
import {
  laneDependencyIds,
  scheduledShippingProjection,
  shipOrderProjectionRows,
} from '../modules/shipping/projection'
import { shipLaneSchedule, withNativeStackEdges } from '../modules/shipping/queue'

import { workflowRunRecordOf } from '../modules/workflows/records'
import type { SessionStore } from '../store'

import type { IssueRow, MachineRecord, SessionRow } from '../store/types'
import { ROW_RECORDS } from './row-records'

/** What the builders read: the store's repositories (in process, or built over
 *  the sync worker's read-only connection), the effect kinds this server
 *  serves, and the clock a snooze expires against. */
export interface RecordReads {
  readonly store: Pick<
    SessionStore,
    | 'issues'
    | 'sessions'
    | 'users'
    | 'shipping'
    | 'automations'
    | 'layout'
    | 'events'
    | 'interactions'
    | 'messages'
    | 'effects'
    | 'agentProfiles'
    | 'workflows'
    | 'checkouts'
    | 'notices'
    | 'concertmaster'
    | 'personMemory'
    | 'settings'
    | 'machines'
    | 'quotaHistory'
    | 'grants'
    | 'conversations'
    // The session record's satellites and joins (POD-6764).
    | 'observationCheckpoints'
    | 'repos'
    | 'sync'
  >
  readonly effectExecutors: Pick<EffectExecutorRegistry, 'get'>
  readonly now: () => number
  /** Window sizes shared with a test's feed publishers. Production uses their defaults. */
  readonly confirmedPerSession?: number
}

type Builder = RecordBuilder<RecordReads>

/** Parse each id with `parse`; an id the kind never composed is no record. */
function parsed<T>(ids: readonly string[], parse: (id: string) => T | null | undefined): T[] {
  const out: T[] = []
  for (const id of ids) {
    try {
      const key = parse(id)
      if (key !== null && key !== undefined) out.push(key)
    } catch {
      // Not this kind's id.
    }
  }
  return out
}

const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)]

const conversation: Builder = {
  kind: 'conversation',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    return (await store.conversations.index.records(ids)).map((value) => ({ id: value.id, value }))
  },
  async *streamAll({ store }) {
    for await (const page of store.conversations.index.recordPages(RECORD_PAGE_SIZE))
      yield page.map((value) => ({ id: value.id, value }))
  },
}

const issueGitState: Builder = {
  kind: 'issueGitState',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    return [...(await store.issues.gitStates.getMany(ids)).values()].map((value) => ({
      id: value.id,
      value,
    }))
  },
  async *streamAll({ store }) {
    for await (const page of store.issues.gitStates.pages(RECORD_PAGE_SIZE))
      yield page.map((value) => ({ id: value.id, value }))
  },
}

const machine: Builder = {
  kind: 'machine',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    return (
      await storedMachineRecordFacts(store, parsed(ids, asMachineId), { models: new Map() })
    ).map(({ machine: value }) => ({ id: value.id, value }))
  },
  async *streamAll(reads) {
    for await (const page of reads.store.machines.recordPages(RECORD_PAGE_SIZE))
      yield (
        await storedMachineRecordFacts(reads.store, undefined, { records: page, models: new Map() })
      ).map(({ machine: value }) => ({ id: value.id, value }))
  },
}

async function storedAccessRows(
  { store }: RecordReads,
  ids: readonly string[],
  records?: readonly MachineRecord[],
  memberIds?: ReadonlySet<string>,
): Promise<BuiltRecord[]> {
  if (ids.length === 0) return []
  const machineIds = ids.map(asMachineId)
  const edges = await store.grants.loadForResources('machine', machineIds)
  const facts = await storedMachineRecordFacts(store, machineIds, {
    grants: edges,
    records,
    quota: true,
  })
  const specs = await machineRecordSpecs({
    workspaceId: store.sync.workspaceId,
    facts: async () => facts,
    grants: async () => edges,
    members: async () =>
      (await store.users.recordMembers()).filter(
        (member) => memberIds === undefined || memberIds.has(member.id),
      ),
  })
  return specs.flatMap((spec) =>
    spec.entity === 'machineAccess' && spec.op === 'upsert'
      ? [{ id: spec.id, value: spec.value }]
      : [],
  )
}

const machineAccess: Builder = {
  kind: 'machineAccess',
  shape: 'row-and-reads',
  async build(reads, ids) {
    const asked = new Set(ids)
    const keys = parsed(ids, parseMachineAccessRowId)
    return (
      await storedAccessRows(
        reads,
        unique(keys.map(({ machineId }) => machineId)),
        undefined,
        new Set(keys.map(({ userId }) => userId)),
      )
    ).filter(({ id }) => asked.has(id))
  },
  async *streamAll(reads) {
    for await (const page of reads.store.machines.recordPages(RECORD_PAGE_SIZE))
      yield* pagesOf(
        await storedAccessRows(
          reads,
          page.map(({ id }) => id),
          page,
        ),
      )
  },
}

// ---------------------------------------------------------------------------
// Repos
// ---------------------------------------------------------------------------

/**
 * The LOGICAL repo: several machine checkouts fold into one record (its
 * prefix, base branch, chosen path and name), by the fold its publisher uses,
 * `repoProjectionRows`. The registry is a handful of rows, so "these ids"
 * reads it whole and filters.
 */
const repo: Builder = {
  kind: 'repo',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    const asked = new Set(ids)
    return repoProjectionRows(await store.repos.listRepos()).filter((row) => asked.has(row.id))
  },
  streamAll: ({ store }) => pagesOf(store.repos.listRepos().then(repoProjectionRows)),
}

// ---------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------

/** One issue row and its labels, as `IssueService` publishes it: the slim
 *  record, without its bodies (POD-6767). A row that cannot be projected
 *  (incomplete attribution) is no record. */
function projectIssues(
  rows: readonly IssueRow[],
  labels: ReadonlyMap<string, string[]>,
): BuiltRecord[] {
  return rows.flatMap((row) => {
    try {
      return [{ id: row.id, value: slimIssueProjectionOfRow(row, labels.get(row.id) ?? []) }]
    } catch {
      return []
    }
  })
}

const issueProjection: Builder = {
  kind: 'issueProjection',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    const rows = [...(await store.issues.getIssues(ids)).values()]
    return projectIssues(rows, await store.issues.labelsOfIssues(rows.map((row) => row.id)))
  },
  async *streamAll({ store }) {
    for await (const page of store.issues.issueRowPages(RECORD_PAGE_SIZE)) {
      yield projectIssues(page, await store.issues.labelsOfIssues(page.map((row) => row.id)))
    }
  },
}

/** The kinds built from one issue row, in their registry order. */
const ISSUE_ROW_KINDS = ['issueProjection', 'issueBrief', 'issueDescription'] as const

/** Share one issue read across its slim record and generated body records. */
async function issueRecordPages(
  reads: RecordReads,
  rows: readonly IssueRow[],
  asked?: ReadonlyMap<MetadataEntityKind, ReadonlySet<string>>,
): Promise<readonly RecordPage[]> {
  const wants = (kind: MetadataEntityKind, id: string) =>
    !asked || asked.get(kind)?.has(id) === true
  const projectionRows = rows.filter(({ id }) => wants('issueProjection', id))
  const labels = await reads.store.issues.labelsOfIssues(projectionRows.map(({ id }) => id))
  const projections: BuiltRecord[] = []
  const briefs: BuiltRecord[] = []
  const descriptions: BuiltRecord[] = []
  for (const row of rows) {
    try {
      const { id } = row
      const projection = issueRowToProjection(row, labels.get(id) ?? [])
      if (wants('issueProjection', id)) {
        projections.push({ id, value: slimIssueProjection(projection) })
      }
      const brief = wants('issueBrief', id) ? ROW_RECORDS.issueBrief.record(row, reads) : undefined
      if (brief) briefs.push(brief)
      const description = wants('issueDescription', id)
        ? ROW_RECORDS.issueDescription.record(row, reads)
        : undefined
      if (description) descriptions.push(description)
    } catch {
      // A row that cannot be projected has no records.
    }
  }
  return [
    { entity: 'issueProjection', records: projections },
    { entity: 'issueBrief', records: briefs },
    { entity: 'issueDescription', records: descriptions },
  ]
}

const issueRecordGroup: RecordBuilderGroup<RecordReads> = {
  kinds: ISSUE_ROW_KINDS,
  async build(reads, idsByKind) {
    const asked = new Map(
      ISSUE_ROW_KINDS.map((kind) => [kind as MetadataEntityKind, new Set(idsByKind.get(kind))]),
    )
    const rows = await reads.store.issues.getIssues([...asked.values()].flatMap((ids) => [...ids]))
    const pages = await issueRecordPages(reads, [...rows.values()], asked)
    return new Map(pages.map(({ entity, records }) => [entity, records]))
  },
  async *streamAll(reads) {
    for await (const rows of reads.store.issues.issueRowPages(RECORD_PAGE_SIZE)) {
      yield* await issueRecordPages(reads, rows)
    }
  },
}

// ---------------------------------------------------------------------------
// Issue events, interactions, messages: the windowed kinds
// ---------------------------------------------------------------------------

const pendingInteraction: Builder = {
  kind: 'pendingInteraction',
  shape: 'windowed',
  async build({ store }, ids) {
    const interactionIds = parsed(ids, parseInteractionRowId).map((key) => key.interactionId)
    if (interactionIds.length === 0) return []
    return openInteractionRecords(
      await store.interactions.openOfIds(unique(interactionIds)),
      interactionWireOf,
    )
  },
  streamAll: ({ store }) =>
    pagesOf(
      store.interactions.listOpen().then((rows) => openInteractionRecords(rows, interactionWireOf)),
    ),
}

const message: Builder = {
  kind: 'message',
  shape: 'windowed',
  async build({ store, confirmedPerSession = CONFIRMED_PER_SESSION }, ids) {
    const keys = parsed(ids, parseMessageRecordRowId)
    if (keys.length === 0) return []
    const open = (
      await store.messages.getMessages(unique(keys.map((key) => key.messageId)))
    ).filter(isOpenChat)
    const confirmed = await store.messages.confirmedChatTail(
      confirmedPerSession,
      unique(keys.map((key) => key.sessionId)),
      'live',
    )
    return [...messageRecords([...open, ...confirmed])].map(([id, value]) => ({ id, value }))
  },
  async *streamAll({ store, confirmedPerSession }) {
    const window = await messageWindow(store.messages, confirmedPerSession)
    yield* pagesOf([...window].map(([id, value]) => ({ id, value })))
  },
}

// ---------------------------------------------------------------------------
// Per-user records
// ---------------------------------------------------------------------------

/** Group parsed keys by their person. */
function byUser<K extends { userId: UserId }>(keys: readonly K[]): Map<UserId, K[]> {
  const out = new Map<UserId, K[]>()
  for (const key of keys) {
    const list = out.get(key.userId) ?? []
    list.push(key)
    out.set(key.userId, list)
  }
  return out
}

/**
 * One person's preferences, folded: their own leaves over nothing else (the
 * instance's defaults are the `instancePreferences` record). Built with the
 * read the publisher uses, `preferenceRecordFor`, which answers a record for
 * any person, so a write that clears a person's last leaf publishes the empty
 * record as it does today. `streamAll` lists the people who hold a leaf.
 */
const userPreferences: Builder = {
  kind: 'userPreferences',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    const users = unique(parsed(ids, (id) => parseUserPreferencesRowId(id).userId))
    return await Promise.all(
      users.map(async (userId) => ({
        id: userPreferencesRowId(userId),
        value: await store.settings.preferenceRecordFor(userId),
      })),
    )
  },
  streamAll: ({ store }) =>
    pagesOf(
      store.settings
        .allPreferenceRecordsForBootReconcile()
        .then((rows) => rows.map((value) => ({ id: userPreferencesRowId(value.userId), value }))),
    ),
}

/** The people whose markers the feed carries: not disabled. */
async function activeUsers({ store }: RecordReads): Promise<Set<UserId>> {
  return new Set(
    (await store.users.list()).filter((user) => !user.disabledAt).map((user) => user.id as UserId),
  )
}

/** The sessions that still exist (not deleted), of these ids. */
async function existingSessions(
  { store }: RecordReads,
  ids: readonly string[],
): Promise<Set<string>> {
  const rows = await store.sessions.getSessions(unique(ids))
  return new Set([...rows.values()].filter((row) => !row.deletedAt).map((row) => row.id))
}

const sessionUserState: Builder = {
  kind: 'sessionUserState',
  shape: 'row-and-reads',
  async build(reads, ids) {
    const keys = parsed(ids, parseSessionUserStateRowId)
    if (keys.length === 0) return []
    const active = await activeUsers(reads)
    const live = await existingSessions(
      reads,
      keys.map((key) => key.sessionId),
    )
    const out: BuiltRecord[] = []
    for (const [userId, userKeys] of byUser(keys)) {
      if (!active.has(userId)) continue
      const sessionIds = userKeys.map((key) => key.sessionId).filter((id) => live.has(id))
      const states = await reads.store.sessions.userStateOf(userId, sessionIds, reads.now())
      for (const sessionId of sessionIds) {
        const state = states.get(sessionId)
        // No row at all is the explicit cleared marker the publisher keeps.
        const value: SessionUserStateWire = {
          userId,
          sessionId,
          readAt: state?.readAt ?? null,
          ...(state?.snoozedUntil !== undefined ? { snoozedUntil: state.snoozedUntil } : {}),
        }
        out.push({ id: sessionUserStateRowId(userId, sessionId), value })
      }
    }
    return out
  },
  async *streamAll(reads) {
    const rows = await reads.store.sessions.listSessionUserStateRows(undefined, reads.now())
    const active = await activeUsers(reads)
    const live = await existingSessions(
      reads,
      rows.map((row) => row.sessionId),
    )
    yield* pagesOf(
      rows
        .filter((row) => live.has(row.sessionId) && active.has(row.userId))
        .map((value) => ({ id: sessionUserStateRowId(value.userId, value.sessionId), value })),
    )
  },
}

// ---------------------------------------------------------------------------
// Shipping, automations, effects, checkouts
// ---------------------------------------------------------------------------

const shipOrder: Builder = {
  kind: 'shipOrder',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    const orders = await store.shipping.ordersByIds(ids)
    const orderIds = orders.map((order) => order.id)
    const holds = await store.shipping.openHoldsForOrders(orderIds)
    const receipts = await store.shipping.receiptsForOrders(orderIds)
    return shipOrderProjectionRows(orders, holds.values(), receipts.values())
  },
  async *streamAll({ store }) {
    const orders = await store.shipping.listOrders()
    const holds = await store.shipping.listHolds()
    const receipts = await store.shipping.listReceipts()
    yield* pagesOf(shipOrderProjectionRows(orders, holds, receipts))
  },
}

/**
 * A ship lane: the queue of one repo and destination, as its scheduler sees
 * it. A lane is no row of its own: its record is the per-lane plan
 * (`shipLaneSchedule`) over the lane's queued orders, their recorded
 * native-stack edges, and the orders they depend on outside the lane, the same
 * inputs the tick schedules with. A lane with no queued order has no record.
 * A few reads per lane; a write names the one or two lanes it moves.
 */
const shipLane: Builder = {
  kind: 'shipLane',
  shape: 'row-and-reads',
  async build({ store }, ids) {
    const out: BuiltRecord[] = []
    for (const lane of parsed(ids, parseShipLaneId)) {
      const queued = await store.shipping.queuedLaneOrders(lane.repoId, lane.destination)
      if (queued.length === 0) continue
      const edges = await store.shipping.nativeStackEdgesFrom(queued.map((order) => order.id))
      const merged = withNativeStackEdges(queued, edges)
      const dependencies = await store.shipping.ordersByIds(laneDependencyIds(merged))
      const scheduled = shipLaneSchedule({ ...lane, queued: merged, dependencies })
      out.push({ id: scheduled.lane.id, value: scheduled.lane })
    }
    return out
  },
  async *streamAll({ store }) {
    yield* pagesOf(
      scheduledShippingProjection(
        await store.shipping.listOrders(),
        await store.shipping.listHolds(),
        await store.shipping.listReceipts(),
        await store.shipping.listNativeStackEdges(),
      ).lanes,
    )
  },
}

// ---------------------------------------------------------------------------
// Library records: agent profiles, workflows, instance preferences
// ---------------------------------------------------------------------------

const workflow: Builder = {
  kind: 'workflow',
  shape: 'row-and-reads',
  build: async ({ store }, ids) =>
    (await store.workflows.workflowsByIds(ids)).map((value) => ({ id: value.id, value })),
  streamAll: ({ store }) =>
    pagesOf(
      store.workflows
        .allWorkflowsForBootReconcile()
        .then((rows) => rows.map((value) => ({ id: value.id, value }))),
    ),
}

const workflowRun: Builder = {
  kind: 'workflowRun',
  shape: 'row-and-reads',
  build: async ({ store }, ids) =>
    (await store.workflows.runsByIds(ids)).map(({ run, workflowId, steps }) => ({
      id: run.id,
      value: workflowRunRecordOf(run, workflowId, steps),
    })),
  streamAll: ({ store }) =>
    pagesOf(
      store.workflows.allRunsForBootReconcile().then((runs) =>
        runs.map(({ run, workflowId, steps }) => ({
          id: run.id,
          value: workflowRunRecordOf(run, workflowId, steps),
        })),
      ),
    ),
}

// ---------------------------------------------------------------------------

/**
 * `session` (POD-6764): the row, the satellites a restart restores it with (its
 * offer, draft time, observation checkpoint, runtime transcript and turn state,
 * Podium conversation id) and the projection's joins (birth issue, repo, queued
 * messages). Built exactly as a session that does not run is read today
 * (`SessionRecords.fromRows` then `wireRecord`), with no resident session in
 * reach: the projection reads only stored state, so a running session's record
 * is the same value once its writes have settled.
 */
const NO_RESIDENT_SESSIONS = new Map<SessionId, never>()

async function sessionRecordsOf(
  { store }: RecordReads,
  rows: readonly SessionRow[],
): Promise<BuiltRecord[]> {
  const records = await new SessionRecords({ store, sessions: NO_RESIDENT_SESSIONS }).fromRows(
    rows.filter((row) => !row.deletedAt),
  )
  const pass = await sessionProjectionPass(store, records)
  // The record carries the stored last-active time itself (POD-7678): the daemon reports it at
  // most once a gap, so there is no second, published copy.
  return records.map((record) => ({ id: record.sessionId, value: wireRecord(record, pass) }))
}

const session: Builder = {
  kind: 'session',
  shape: 'row-and-reads',
  build: async (reads, ids) =>
    await sessionRecordsOf(reads, [
      ...(await reads.store.sessions.getSessions(unique(ids) as SessionId[])).values(),
    ]),
  streamAll: async function* (reads) {
    let after = ''
    for (;;) {
      const rows = await reads.store.sessions.sessionsPage(after, RECORD_PAGE_SIZE)
      if (rows.length > 0) yield await sessionRecordsOf(reads, rows)
      if (rows.length < RECORD_PAGE_SIZE) return
      after = rows.at(-1)?.id ?? after
    }
  },
}

/** The kinds built from the database: the stored-row kinds (POD-6765), `repo`, the audit's 24 in its order with the joined `shipLane` and `userPreferences` (POD-6769), then `session` (POD-6764), and the issue's brief and description split out of the issue record (POD-6921). */
export const DATABASE_ONLY_BUILDERS: readonly Builder[] = [
  conversation,
  issueGitState,
  machine,
  machineAccess,
  repo,
  issueProjection,
  ROW_RECORDS.issueBrief.builder,
  ROW_RECORDS.issueDescription.builder,
  ...ISSUE_PANEL_KINDS.map(
    (kind): Builder => ({
      kind,
      shape: 'row-and-reads',
      build: async ({ store }, ids) =>
        (await store.issues.panel.getMany(kind, ids)).map((value) => ({ id: value.id, value })),
      async *streamAll({ store }) {
        for await (const page of store.issues.panel.pages(kind, RECORD_PAGE_SIZE))
          yield page.map((value) => ({ id: value.id, value }))
      },
    }),
  ),
  ROW_RECORDS.issueDep.builder,
  ROW_RECORDS.issueUserState.builder,
  ROW_RECORDS.subscription.builder,
  shipOrder,
  shipLane,
  ROW_RECORDS.automation.builder,
  ROW_RECORDS.automationRun.builder,
  ROW_RECORDS.userLayout.builder,
  ROW_RECORDS.pin.builder,
  ROW_RECORDS.tabOrder.builder,
  userPreferences,
  sessionUserState,
  ROW_RECORDS.agentProfile.builder,
  workflow,
  ROW_RECORDS.workflowRevision.builder,
  ROW_RECORDS.workflowBinding.builder,
  workflowRun,
  ROW_RECORDS.instancePreferences.builder,
  ROW_RECORDS.effect.builder,
  ROW_RECORDS.checkout.builder,
  ROW_RECORDS.inboxNotice.builder,
  ROW_RECORDS.concertmasterEntry.builder,
  ROW_RECORDS.memoryFact.builder,
  pendingInteraction,
  message,
  session,
]

/** The server's builders, registered against the record declarations (POD-7084):
 *  one builder per declared kind, no more. */
export function serverRecordBuilders(): RecordBuilderRegistry<RecordReads> {
  for (const builder of DATABASE_ONLY_BUILDERS) {
    const declaration = recordOf(builder.kind)
    if (builder.shape !== declaration.builderShape)
      throw new Error(`${builder.kind}: builder shape disagrees with the declaration`)
    if (
      builder.shape === 'row' &&
      !Object.values(ROW_RECORDS).some((row) => row.builder === builder)
    )
      throw new Error(`${builder.kind}: row declarations require a generated builder`)
  }
  return new RecordBuilderRegistry(DATABASE_ONLY_BUILDERS, [issueRecordGroup], RECORD_KINDS)
}
