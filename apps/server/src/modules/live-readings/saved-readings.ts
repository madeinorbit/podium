/**
 * SAVED READINGS (POD-8050; design "Records and realtime", POD-7368).
 *
 * A live reading declared `saved` (`@podium/model`, `SAVED_LIVE_PARTS`) keeps its last-known
 * value in a table of its own, outside the change log. This module is the only server code that
 * reaches those tables (a lint-style test holds it to that, with the repository in
 * `store/saved-readings.ts`):
 *
 * - {@link SavedReadings.saveReading}: one upsert in the caller's transaction (a machine report
 *   batch), true when the row changed. A value of the same machine is saved only when it is newer
 *   by the machine's own `observedAt`; another machine's value always replaces it.
 * - {@link SavedReadings.readSavedReading} and {@link SavedReadings.readSavedReadings} (one
 *   statement for many): `undefined` (never observed, or the record is gone or tombstoned), or
 *   `{ state, value, observedAt }`. LIVE means the record's session runs (`starting` or `live`)
 *   on the machine that reported the value and that machine is linked now; anything else is
 *   LAST KNOWN, with the reporting machine's time of the value. LINKED is read in the same
 *   statement: the machine's `machine_links` row (POD-8030) names a holder. This process's own
 *   daemon links overrule its own rows, whose writes trail the link by a moment.
 * - {@link SavedReadings.producer}: the one topic producer of every saved topic. The subscribes
 *   that arrive together are answered with ONE read per topic.
 * - {@link SavedReadings.changed}: after a commit that saved a value, name it on the
 *   workspace wake-up (`saved-reading`, `store/workspace-wake-up.ts`). Every process that holds
 *   the key, the writer's own included, reads it again ({@link SavedReadings.signalled}) and
 *   sends it to its watchers when it differs from what they were last sent. A lost signal is
 *   healed by the reconnect (every held key is read again) or the key's next change.
 * - {@link SavedReadings.machineLinkChanged}: a machine's link went down or came back, here
 *   (`machine.conditionChanged`) or in another process (the `machine-link` wake-up its link
 *   rows announce): every held key of that machine is read again, one statement per topic, and
 *   sent when its state changed. No write.
 *
 * WHAT THIS PROCESS KEEPS: for each HELD key, what it last sent (the value, its state and time,
 * and whose machine reported it), so a repeat is not sent twice and a link change finds its keys.
 * It is forgotten when the last subscriber leaves. No table is copied. The process listens for
 * the `saved-reading` and `machine-link` signals only while it holds a key.
 */
import { createLogger } from '@podium/logger'
import {
  type AgentState,
  agentStateOfSaved,
  type MachineId,
  restingAgentState,
  SAVED_LIVE_PARTS,
  type SavedLiveTopic,
  SessionAgentStateLive,
  type SessionAgentStateSaved,
  type SessionContextUseSaved,
  type SessionId,
  type SessionStatus,
  type UserId,
  unknownAgentState,
} from '@podium/model'
import type { TopicValueState } from '@podium/protocol'
import { type TopicProducer, TopicReading } from '../../gateway/topic-routing'
import { parseSavedReadingName, savedReadingName } from '../../saved-reading-name'
import type {
  SavedReadingsRepository,
  SavedSessionActivity,
  SavedSessionActivityRow,
  SessionPresentRow,
} from '../../store/saved-readings'
import type { SavedReadingWakeUpListener } from '../../store/workspace-wake-up'

const log = createLogger('server:saved-readings')

/** A saved reading as server code reads it. */
export interface SavedReading<Value = unknown> {
  readonly state: TopicValueState
  readonly value: Value
  /** The reporting machine's time of the value (its own clock), ISO. */
  readonly observedAt: string
}

/** The saved value of each saved topic, as its declaration's saved schema reads. */
export interface SavedValues {
  readonly 'session.activity': SavedSessionActivity
  readonly 'session.contextUse': SessionContextUseSaved
  readonly 'session.agentState': SessionAgentStateSaved
}

/**
 * Which machines hold a live link now. The truth is the database: the machine's `machine_links`
 * row (POD-8030), read with the saved row. This process's own links are known here at once, so
 * a row naming this process as holder is judged by them instead: its write and delete trail the
 * link by a moment.
 */
export interface MachineLinks {
  /** This process holds a live link to the machine now. */
  linkedHere(machineId: MachineId): boolean
  /** This process's holder id in `machine_links`; undefined when it writes no rows. */
  readonly holder: string | undefined
}

/** One saved row with the record it belongs to, the shape every table's read answers in. */
interface SavedRow {
  readonly value: unknown
  readonly observedAt: string
  readonly machineId: MachineId
  /** The record's session: undefined when it no longer exists. */
  readonly session:
    | { readonly status: SessionStatus; readonly machineId: MachineId; readonly deleted: boolean }
    | undefined
  /** The holder of the reporting machine's `machine_links` row; undefined without one. */
  readonly linkHolder: string | undefined
}

/** One saved topic's table: its statements, and what a session that does not run reads as. */
interface SavedTable {
  save(
    repository: SavedReadingsPort,
    recordId: string,
    value: unknown,
    observedAt: string,
    machineId: MachineId,
  ): Promise<boolean>
  read(repository: SavedReadingsPort, recordIds: readonly string[]): Promise<Map<string, SavedRow>>
  /** The value of a record whose session does not run. */
  resting(value: unknown): unknown
  /** The value while the session runs on another machine than the one that reported it. */
  moved?(value: unknown): unknown
}

export type SavedReadingsPort = Pick<
  SavedReadingsRepository,
  | 'saveSessionActivity'
  | 'sessionActivities'
  | 'saveSessionContextUse'
  | 'sessionContextUses'
  | 'runningSessionActivities'
  | 'saveSessionAgentState'
  | 'sessionAgentStates'
  | 'sessionsPresent'
>

/** What a session does now, as server code reads it (POD-9448). */
export interface SessionNow {
  readonly state: AgentState
  /** As {@link SavedReading.state}: false is last known, or nothing reported yet. */
  readonly live: boolean
  readonly activityAt: string | null
  /** Whose the session is, from the same row. */
  readonly ownerUserId: UserId | null
  /** The saved reading `session.contextUse`, from the same statement; absent before a measurement. */
  readonly contextUse?: SavedReading<SessionContextUseSaved>
}

/** The state a session's present row says: {@link SessionNow.state}. */
export function stateNowOf(
  row: Pick<SessionPresentRow, 'status' | 'machineId' | 'createdAt' | 'saved'>,
): AgentState {
  const { saved, machineId, createdAt } = row
  const runs = running(row.status)
  if (!saved) return { state: runs ? 'unknown' : 'idle', since: createdAt }
  const here = saved.machineId === machineId
  return agentStateOfSaved(
    readsAs(TABLES['session.agentState'], saved.value, runs, here) as SessionAgentStateSaved,
  )
}

/**
 * One running session's activity as the activity feed sends it (POD-8049, POD-9449).
 * A linked machine with either reading of its own makes the entry live.
 */
export interface RunningActivity {
  readonly sessionId: SessionId
  /** The machine the session runs on. */
  readonly machineId: MachineId
  readonly activityAt: string | null
  readonly busy: boolean
  readonly agent: SessionAgentStateLive | null
  readonly live: boolean
  /** Latest database write of either reading (epoch ms), undefined before the first. */
  readonly savedAt: number | undefined
}

const TABLES: { readonly [K in SavedLiveTopic]: SavedTable } = {
  'session.agentState': {
    save: (repository, id, value, observedAt, machineId) =>
      repository.saveSessionAgentState(
        id as SessionId,
        value as SessionAgentStateSaved,
        observedAt,
        machineId,
      ),
    read: (repository, ids) => repository.sessionAgentStates(ids as SessionId[]),
    resting: (value) => restingAgentState(value as SessionAgentStateSaved),
    moved: (value) => unknownAgentState(value as SessionAgentStateSaved),
  },
  'session.contextUse': {
    save: (repository, id, value, observedAt, machineId) =>
      repository.saveSessionContextUse(
        id as SessionId,
        value as SessionContextUseSaved,
        observedAt,
        machineId,
      ),
    read: (repository, ids) => repository.sessionContextUses(ids as SessionId[]),
    resting: (value) => value,
  },
  'session.activity': {
    save: (repository, recordId, value, observedAt, machineId) =>
      repository.saveSessionActivity(
        recordId as SessionId,
        value as SavedSessionActivity,
        observedAt,
        machineId,
      ),
    read: async (repository, recordIds) =>
      (await repository.sessionActivities(recordIds as SessionId[])) as Map<
        string,
        SavedSessionActivityRow
      >,
    // Today's rule (POD-7679): a session that does not run is neither busy nor active.
    resting: (value) => ({ ...(value as SavedSessionActivity), busy: false, active: false }),
  },
}

const tableOf = (topic: string): SavedTable => {
  const table = (TABLES as Record<string, SavedTable | undefined>)[topic]
  if (!table) throw new Error(`no saved table for the topic '${topic}'`)
  return table
}

const running = (status: SessionStatus): boolean => status === 'starting' || status === 'live'

/** The saved value as it reads for a session that runs or not, on the reporting machine or not. */
const readsAs = (table: SavedTable, value: unknown, runs: boolean, here: boolean): unknown => {
  if (!runs) return table.resting(value)
  return here || !table.moved ? value : table.moved(value)
}

/** What a held key last sent, enough to judge it again when its machine's link changes. */
interface Held {
  /** The last answer: undefined when nothing is saved. */
  answer?: SavedReading
  /** The machine whose value it is: a change of its link reads the key again. */
  savedBy?: MachineId
}

export interface SavedReadingsDeps {
  readonly repository: SavedReadingsPort
  readonly links: MachineLinks
  /** Hand a value to the topic routing (dropped when nobody holds the key). */
  readonly publish: (
    topic: SavedLiveTopic,
    recordId: string,
    value: TopicReading | undefined,
  ) => void
  /** Run `fn` once the current I/O turn is done, so subscribes that arrive together batch. */
  readonly defer?: (fn: () => void) => void
  /**
   * The workspace's `saved-reading` signal, to every process. Without it (a test of one
   * process) {@link SavedReadings.changed} reads and sends at once.
   */
  readonly signal?: {
    announce(names: readonly string[]): void
    listen(listener: SavedReadingWakeUpListener): () => void
    /**
     * The workspace's `machine-link` signal: a machine's `machine_links` row was written or
     * deleted in some process. Undefined ids (the transport reconnected) need nothing here:
     * the `saved-reading` reconnect on the same transport reads every held key again.
     */
    listenLinks(listener: (machineIds: readonly MachineId[] | undefined) => void): () => void
  }
}

interface Waiter {
  resolve(judged: Held): void
  reject(err: unknown): void
}

export class SavedReadings {
  private readonly held = new Map<SavedLiveTopic, Map<string, Held>>()
  /** Snapshot reads asked and not yet started, per topic. */
  private readonly asked = new Map<SavedLiveTopic, Map<string, Waiter[]>>()
  /** A batch read in flight per topic: the next waits for it. */
  private readonly reading = new Map<SavedLiveTopic, Promise<void>>()
  private readonly scheduled = new Set<SavedLiveTopic>()
  private readonly defer: (fn: () => void) => void
  /** The signals' unsubscribes while this process holds a key. */
  private unlisten: (() => void) | undefined

  constructor(private readonly deps: SavedReadingsDeps) {
    this.defer = deps.defer ?? ((fn) => setImmediate(fn))
  }

  /**
   * Save a value as `machineId` observed it at `observedAt`, in the caller's transaction. True
   * when the row changed: a new row, a newer value, or another machine's.
   */
  async saveReading<T extends SavedLiveTopic>(
    topic: T,
    recordId: string,
    value: SavedValues[T],
    observedAt: string,
    machineId: MachineId,
  ): Promise<boolean> {
    return await tableOf(topic).save(this.deps.repository, recordId, value, observedAt, machineId)
  }

  /** One record's saved reading; undefined when never observed or the record is gone. */
  async readSavedReading<T extends SavedLiveTopic>(
    topic: T,
    recordId: string,
  ): Promise<SavedReading<SavedValues[T]> | undefined> {
    return (await this.readSavedReadings(topic, [recordId])).get(recordId)
  }

  /** The saved readings of these records, in one statement (plus the link read). */
  async readSavedReadings<T extends SavedLiveTopic>(
    topic: T,
    recordIds: readonly string[],
  ): Promise<Map<string, SavedReading<SavedValues[T]>>> {
    const judged = await this.judge(topic, recordIds)
    const out = new Map<string, SavedReading<SavedValues[T]>>()
    for (const [id, { answer }] of judged) {
      if (answer) out.set(id, answer as SavedReading<SavedValues[T]>)
    }
    return out
  }

  /**
   * Read the running sessions with both saved readings in one statement. A move can leave
   * either reading on the previous machine, so judge them independently.
   */
  async readRunningActivity(sessionIds?: readonly string[]): Promise<RunningActivity[]> {
    if (sessionIds !== undefined && sessionIds.length === 0) return []
    const rows = await this.deps.repository.runningSessionActivities(
      sessionIds as readonly SessionId[] | undefined,
    )
    return rows.map(({ sessionId, machineId, linkHolder, activity, agent }) => {
      const activityHere = activity?.machineId === machineId
      const agentHere = agent?.machineId === machineId
      const value =
        activity &&
        (readsAs(
          TABLES['session.activity'],
          activity.value,
          true,
          activityHere,
        ) as typeof activity.value)
      return {
        sessionId,
        machineId,
        activityAt: value?.activityAt ?? null,
        busy: value?.busy ?? false,
        agent: agent
          ? SessionAgentStateLive.parse(
              readsAs(TABLES['session.agentState'], agent.value, true, agentHere),
            )
          : null,
        live: (activityHere || agentHere) && this.linked(machineId, linkHolder),
        savedAt:
          activity && agent
            ? Math.max(activity.savedAt, agent.savedAt)
            : (activity?.savedAt ?? agent?.savedAt),
      }
    })
  }

  /**
   * What each of these sessions does now, in one statement: the one read of a session's present
   * for server code. A session that is gone or a tombstone is absent. One that runs and whose
   * machine reported nothing yet reads `unknown`; one that does not run reads what it still asks
   * for or failed with, else `idle`. A shell has no agent state and reads `unknown` or `idle` too.
   */
  async sessionNow(ids: readonly SessionId[]): Promise<Map<SessionId, SessionNow>> {
    const out = new Map<SessionId, SessionNow>()
    if (ids.length === 0) return out
    for (const row of await this.deps.repository.sessionsPresent(ids)) {
      const { saved, contextUse, machineId } = row
      const live = (by: MachineId | undefined): boolean =>
        running(row.status) && by === machineId && this.linked(machineId, row.linkHolder)
      out.set(row.sessionId, {
        state: stateNowOf(row),
        live: live(saved?.machineId),
        activityAt: row.activityAt,
        ownerUserId: row.ownerUserId,
        ...(contextUse && {
          contextUse: {
            state: live(contextUse.machineId) ? ('live' as const) : ('lastKnown' as const),
            value: contextUse.value,
            observedAt: contextUse.observedAt,
          },
        }),
      })
    }
    return out
  }

  /** The topic producer of a saved topic. */
  producer(
    topic: SavedLiveTopic,
  ): TopicProducer & Required<Pick<TopicProducer, 'start' | 'stop' | 'snapshot'>> {
    return {
      start: (id) => {
        this.heldOf(topic).set(id, {})
        this.listen()
      },
      stop: (id) => {
        this.held.get(topic)?.delete(id)
        if ([...this.held.values()].every((keys) => keys.size === 0)) this.stopListening()
      },
      snapshot: (id) => this.askSnapshot(topic, id),
    }
  }

  /**
   * After the commit that saved a value of this record: name it to every process, whose
   * watchers of the key read it again. Without a signal (one process), read and send here.
   */
  async changed(topic: SavedLiveTopic, recordId: string): Promise<void> {
    if (this.deps.signal) {
      this.deps.signal.announce([savedReadingName(topic, recordId)])
      return
    }
    await this.refresh(topic, [recordId])
  }

  /**
   * The `saved-reading` signal arrived: these values changed, in some process; or, with no
   * names, the signal's transport reconnected and any held value may have. Each held key is
   * read again, one statement per topic, and sent when it differs from what was last sent.
   */
  async signalled(names: readonly string[] | undefined): Promise<void> {
    const byTopic = new Map<SavedLiveTopic, string[]>()
    if (names === undefined) {
      for (const [topic, keys] of this.held) byTopic.set(topic, [...keys.keys()])
    } else {
      for (const name of names) {
        const parsed = parseSavedReadingName(name)
        if (!parsed) continue
        const topic = parsed.topic as SavedLiveTopic
        if (!this.held.get(topic)?.has(parsed.recordId)) continue
        const ids = byTopic.get(topic) ?? []
        ids.push(parsed.recordId)
        byTopic.set(topic, ids)
      }
    }
    for (const [topic, ids] of byTopic) await this.refresh(topic, ids)
  }

  /** Stop listening for the signal (the process is shutting down). */
  dispose(): void {
    this.stopListening()
  }

  /**
   * These machines' links went down or came back, in this process or another. Every held key
   * whose value one of them reported is read again (one statement per topic, which reads the
   * links too) and sent when its state or value changed. No write.
   */
  async machineLinkChanged(machineIds: readonly MachineId[]): Promise<void> {
    const machines = new Set(machineIds)
    for (const [topic, keys] of this.held) {
      const ids = [...keys]
        .filter(([, held]) => held.savedBy !== undefined && machines.has(held.savedBy))
        .map(([id]) => id)
      if (ids.length > 0) await this.refresh(topic, ids)
    }
  }

  // -------------------------------------------------------------------------

  /** Read these held keys again and send each that changed. A key nobody holds is skipped. */
  private async refresh(topic: SavedLiveTopic, recordIds: readonly string[]): Promise<void> {
    const held = recordIds.filter((id) => this.held.get(topic)?.has(id))
    if (held.length === 0) return
    try {
      const judged = await this.judge(topic, held)
      for (const id of held) this.send(topic, id, judged.get(id) ?? {})
    } catch (err) {
      log.warn('a saved reading could not be sent', { topic, count: held.length, err })
    }
  }

  private listen(): void {
    if (this.unlisten || !this.deps.signal) return
    const signal = this.deps.signal
    const offValues = signal.listen((names) => {
      void this.signalled(names)
    })
    const offLinks = signal.listenLinks((machineIds) => {
      if (machineIds !== undefined) void this.machineLinkChanged(machineIds)
    })
    this.unlisten = () => {
      offValues()
      offLinks()
    }
  }

  private stopListening(): void {
    this.unlisten?.()
    this.unlisten = undefined
  }

  private heldOf(topic: SavedLiveTopic): Map<string, Held> {
    let keys = this.held.get(topic)
    if (!keys) {
      keys = new Map()
      this.held.set(topic, keys)
    }
    return keys
  }

  /** Read and judge these records' saved rows. */
  private async judge(
    topic: SavedLiveTopic,
    recordIds: readonly string[],
  ): Promise<Map<string, Held>> {
    const out = new Map<string, Held>()
    if (recordIds.length === 0) return out
    const table = tableOf(topic)
    const rows = await table.read(this.deps.repository, recordIds)
    const linked = (row: SavedRow): boolean => this.linked(row.machineId, row.linkHolder)
    for (const [id, row] of rows) {
      const session = row.session
      if (!session || session.deleted) {
        out.set(id, {})
        continue
      }
      const runs = running(session.status)
      const here = session.machineId === row.machineId
      out.set(id, {
        answer: {
          state: runs && here && linked(row) ? 'live' : 'lastKnown',
          value: readsAs(table, row.value, runs, here),
          observedAt: row.observedAt,
        },
        savedBy: row.machineId,
      })
    }
    return out
  }

  /**
   * The reporting machine is linked now: this process holds its daemon link, or its
   * `machine_links` row names another holder (a row naming this process trails this process's
   * own link by a moment, so its own links decide).
   */
  private linked(machineId: MachineId, linkHolder: string | undefined): boolean {
    const links = this.deps.links
    return links.linkedHere(machineId) || (linkHolder !== undefined && linkHolder !== links.holder)
  }

  /** Remember what a held key reads and publish it, unless its watchers were sent the same. */
  private send(topic: SavedLiveTopic, id: string, judged: Held): void {
    const keys = this.held.get(topic)
    if (!keys?.has(id)) return
    const before = keys.get(id)
    // One machine's saved time only rises: a read that resolved after a later one is not sent.
    // (Another machine's value replaces it whatever its time.)
    if (
      before?.answer &&
      judged.answer &&
      before.savedBy === judged.savedBy &&
      judged.answer.observedAt < before.answer.observedAt
    )
      return
    keys.set(id, judged)
    if (before && sameAnswer(before.answer, judged.answer)) return
    this.deps.publish(topic, id, this.frameValue(topic, judged))
  }

  private frameValue(topic: SavedLiveTopic, judged: Held): TopicReading | undefined {
    const answer = judged.answer
    if (!answer) return undefined
    const part = SAVED_LIVE_PARTS.get(topic)
    // The topic carries the declared live schema: the saved-only fields stay on the server.
    const payload = part ? part.schema.parse(answer.value) : answer.value
    return new TopicReading(payload, answer.state, answer.observedAt)
  }

  /**
   * A snapshot asked by a subscribe. Every key asked before the next turn of the event loop is
   * read in one statement; while a read of the topic runs, the next batch waits for it.
   */
  private askSnapshot(topic: SavedLiveTopic, id: string): Promise<TopicReading | undefined> {
    const judged = new Promise<Held>((resolve, reject) => {
      let asked = this.asked.get(topic)
      if (!asked) {
        asked = new Map()
        this.asked.set(topic, asked)
      }
      const waiters = asked.get(id) ?? []
      waiters.push({ resolve, reject })
      asked.set(id, waiters)
    })
    this.schedule(topic)
    return judged.then((held) => this.frameValue(topic, held))
  }

  private schedule(topic: SavedLiveTopic): void {
    if (this.scheduled.has(topic)) return
    this.scheduled.add(topic)
    this.defer(() => {
      const before = this.reading.get(topic) ?? Promise.resolve()
      const next = before.then(() => this.readAsked(topic))
      this.reading.set(topic, next)
      void next.finally(() => {
        if (this.reading.get(topic) === next) this.reading.delete(topic)
      })
    })
  }

  private async readAsked(topic: SavedLiveTopic): Promise<void> {
    this.scheduled.delete(topic)
    const asked = this.asked.get(topic)
    this.asked.delete(topic)
    if (!asked || asked.size === 0) return
    let judged: Map<string, Held>
    try {
      judged = await this.judge(topic, [...asked.keys()])
    } catch (err) {
      for (const waiters of asked.values()) for (const waiter of waiters) waiter.reject(err)
      return
    }
    const keys = this.held.get(topic)
    for (const [id, waiters] of asked) {
      const held = judged.get(id) ?? {}
      if (keys?.has(id)) keys.set(id, held)
      for (const waiter of waiters) waiter.resolve(held)
    }
  }
}

/** Whether two answers send the same frame: state, time and value. */
function sameAnswer(a: SavedReading | undefined, b: SavedReading | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.state === b.state &&
    a.observedAt === b.observedAt &&
    JSON.stringify(a.value) === JSON.stringify(b.value)
  )
}
