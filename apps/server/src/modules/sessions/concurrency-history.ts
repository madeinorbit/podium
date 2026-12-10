/**
 * THE FLEET'S WORKING-AGENT COUNT AND ITS HISTORY.
 *
 * WHERE THE COUNT IS TAKEN (POD-8049, design "Records and realtime" 7.2): only in the machine
 * process, on its bus events `session.stateChanged` and `session.exited`, from the sessions it
 * holds in memory. One machine-role process holds a workspace's live machine traffic, so its
 * count is the workspace's. Each sample reads the saved activity of the sessions it may count
 * (`live`, phase `working` or `compacting`) in ONE statement, so an agent that works silently,
 * its record time standing still, stays counted through its reading.
 *
 * THE HISTORY READ (`sessions.concurrencyHistory`) NEVER TAKES A SAMPLE. It is served by an api
 * process, which holds no session and no machine link: a sample there would count zero and save
 * a wrong row. The read only reads the saved `fleet.agent_concurrency` events.
 */
import { isAgentConfirmedComputing } from '@podium/model'
import type { EventsRepository, PodiumEventRecord } from '../../store/events'
import type { EventBus } from '../bus'
import type { Session } from './session'

export const AGENT_CONCURRENCY_EVENT = 'fleet.agent_concurrency'
/** The one subject every concurrency row is written under. */
export const AGENT_CONCURRENCY_SUBJECT = 'fleet'
export const AGENT_CONCURRENCY_BUCKET_MS = 30 * 60 * 1_000
export const AGENT_CONCURRENCY_BUCKETS = 24
export const AGENT_CONCURRENCY_WINDOW_MS = AGENT_CONCURRENCY_BUCKET_MS * AGENT_CONCURRENCY_BUCKETS

export interface AgentConcurrencyBucket {
  start: string
  count: number
}

export interface AgentConcurrencyHistoryResult {
  sampledAt: string
  bucketMs: number
  peak: number
  buckets: AgentConcurrencyBucket[]
}

interface ConcurrencyChange {
  at: number
  count: number
}

/**
 * The registry holds every session it has ever seen, including the exited and
 * the parked, and their last observed phase is deliberately preserved. So the
 * count must ask confirmed liveness too. Without it the skyline
 * had a floor that only ratcheted upward: every agent that ever died mid-turn
 * kept counting, and the strip read "13 agents working" for hours (POD-730).
 * A session whose machine has no daemon connected is excluded as well (passed as
 * the predicate's `reconnecting`; POD-7684 replaced the server's own per-session
 * mark with the machine's connection): the preserved phase is useful for
 * recovery, but it is no longer evidence of work happening now.
 */
export function workingAgentCount(
  sessions: Iterable<CountedSession>,
  nowMs: number,
  machineConnected: (machineId: Session['machineId']) => boolean = () => true,
  readingActivityAt: (sessionId: Session['sessionId']) => string | null | undefined = () =>
    undefined,
): number {
  let count = 0
  for (const session of sessions) {
    const reconnecting = !machineConnected(session.machineId)
    if (
      isAgentConfirmedComputing(
        { ...pickComputing(session), reconnecting },
        nowMs,
        readingActivityAt(session.sessionId),
      )
    )
      count += 1
  }
  return count
}

/** What the count reads of a session. */
export type CountedSession = Pick<
  Session,
  'sessionId' | 'agentState' | 'status' | 'archived' | 'lastActiveAt' | 'machineId'
>

/** The sessions whose saved activity a sample reads: those the count could confirm. */
function mayCount(session: CountedSession): boolean {
  const phase = session.agentState?.phase
  return session.status === 'live' && (phase === 'working' || phase === 'compacting')
}

function pickComputing(s: Pick<Session, 'agentState' | 'status' | 'archived' | 'lastActiveAt'>) {
  return {
    agentState: s.agentState,
    status: s.status,
    archived: s.archived,
    lastActiveAt: s.lastActiveAt,
  }
}

function concurrencyChange(event: PodiumEventRecord): ConcurrencyChange | null {
  if (!event.payload || typeof event.payload !== 'object') return null
  const count = (event.payload as { count?: unknown }).count
  const at = Date.parse(event.ts)
  if (!Number.isInteger(count) || Number(count) < 0 || !Number.isFinite(at)) return null
  return { at, count: Number(count) }
}

/**
 * Reduce the durable count step-function into 30-minute peaks. A point sample
 * would erase a ten-minute burst if it ended before the boundary; the peak
 * preserves the fleet shape the history graph exists to show. The sentence
 * beside the graph remains the exact current count.
 */
export function buildAgentConcurrencyHistory(
  events: readonly PodiumEventRecord[],
  nowMs: number,
): AgentConcurrencyHistoryResult {
  const windowStart = nowMs - AGENT_CONCURRENCY_WINDOW_MS
  const changes = events
    .map(concurrencyChange)
    .filter((change): change is ConcurrencyChange => change !== null && change.at <= nowMs)
    .sort((a, b) => a.at - b.at)
  let cursor = 0
  let count = 0
  let change = changes[cursor]
  while (change && change.at < windowStart) {
    count = change.count
    cursor += 1
    change = changes[cursor]
  }

  const buckets: AgentConcurrencyBucket[] = []
  for (let index = 0; index < AGENT_CONCURRENCY_BUCKETS; index += 1) {
    const start = windowStart + index * AGENT_CONCURRENCY_BUCKET_MS
    const sampleAt =
      index === AGENT_CONCURRENCY_BUCKETS - 1 ? nowMs : start + AGENT_CONCURRENCY_BUCKET_MS
    let bucketPeak = count
    change = changes[cursor]
    while (change && change.at <= sampleAt) {
      count = change.count
      bucketPeak = Math.max(bucketPeak, count)
      cursor += 1
      change = changes[cursor]
    }
    buckets.push({ start: new Date(start).toISOString(), count: bucketPeak })
  }

  return {
    sampledAt: new Date(nowMs).toISOString(),
    bucketMs: AGENT_CONCURRENCY_BUCKET_MS,
    peak: Math.max(0, ...buckets.map((bucket) => bucket.count)),
    buckets,
  }
}

/** Rows fetched per page when catching up past the watermark. */
const CATCH_UP_PAGE = 500

/**
 * The window's rows plus the one carried in from before it — exactly what
 * `listKindSubjectSinceWithPrior` would return for `since` — sorted by (ts, id).
 */
function trimToWindow(rows: readonly PodiumEventRecord[], since: string): PodiumEventRecord[] {
  const sorted = [...rows].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id - b.id))
  const firstInWindow = sorted.findIndex((row) => row.ts >= since)
  if (firstInWindow === -1) return sorted.slice(-1)
  return sorted.slice(Math.max(0, firstInWindow - 1))
}

/** Durable recorder + read model for the shell's fleet-concurrency skyline. */
export class AgentConcurrencyHistory {
  /**
   * The rows the last read answered from, and the highest id it has seen
   * (POD-4644). Every open shell polls this graph every five minutes, and the
   * window moves by five minutes per poll, so a poll reads only the rows
   * appended since the last one (`id > throughId`, a search on the subject
   * index) instead of the whole window again. Ids only grow, and this recorder
   * is the only writer of its kind, so nothing can land behind the watermark.
   */
  private held: { rows: PodiumEventRecord[]; throughId: number } | undefined
  private lastRecordedCount: number | undefined
  private recording: { count: number } | undefined
  private readonly unsubscribe: () => void

  constructor(
    private readonly deps: {
      sessions: () => Iterable<CountedSession>
      /** Whether the machine's daemon is connected now (POD-7684). Absent: always. */
      machineConnected?: (machineId: Session['machineId']) => boolean
      /**
       * The saved fine activity time of these sessions (POD-8049), in one statement; a session
       * with none is absent. Absent: the record's times alone.
       */
      readActivityAt?: (
        sessionIds: readonly Session['sessionId'][],
      ) => Promise<ReadonlyMap<string, string | null>>
      events: Pick<
        EventsRepository,
        'appendEventGrouped' | 'listKindSubjectSinceWithPrior' | 'listEventsSince'
      >
      bus: EventBus
      now: () => number
    },
  ) {
    // Phase and liveness are both inputs (see workingAgentCount), so a death is
    // as much a change to the count as a phase flip — a process that dies
    // mid-turn never emits a closing state event. Parking (hibernate/archive)
    // has no bus event of its own; it lands on the next capture. Same-value
    // refreshes are common; capture() deduplicates them before they touch the
    // durable event log.
    const offState = deps.bus.on('session.stateChanged', async () => await this.capture())
    const offExit = deps.bus.on('session.exited', async () => await this.capture())
    this.unsubscribe = () => {
      offState()
      offExit()
    }
  }

  dispose(): void {
    this.unsubscribe()
  }

  async capture(): Promise<number> {
    const sessions = [...this.deps.sessions()]
    const counted = sessions.filter(mayCount).map((session) => session.sessionId)
    let readings: ReadonlyMap<string, string | null> = new Map()
    if (counted.length > 0 && this.deps.readActivityAt) {
      try {
        readings = await this.deps.readActivityAt(counted)
      } catch {
        // Unread, the count judges from the record times, as before the readings existed.
      }
    }
    const count = workingAgentCount(
      sessions,
      this.deps.now(),
      this.deps.machineConnected,
      (sessionId) => readings.get(sessionId),
    )
    if (count === (this.recording?.count ?? this.lastRecordedCount)) return count
    const recording = { count }
    this.recording = recording
    try {
      // Grouped with the phase rows the same emit appends (POD-6233).
      await this.deps.events.appendEventGrouped({
        ts: new Date(this.deps.now()).toISOString(),
        kind: AGENT_CONCURRENCY_EVENT,
        subject: AGENT_CONCURRENCY_SUBJECT,
        payload: { count },
      })
      this.lastRecordedCount = count
    } catch {
      // The status strip is observational. A full/read-only event store must
      // never interfere with the agent-state transition it is observing.
    } finally {
      if (this.recording === recording) this.recording = undefined
    }
    return count
  }

  async history(): Promise<AgentConcurrencyHistoryResult> {
    const nowMs = this.deps.now()
    const since = new Date(nowMs - AGENT_CONCURRENCY_WINDOW_MS).toISOString()
    return buildAgentConcurrencyHistory(await this.windowRows(since), nowMs)
  }

  private async windowRows(since: string): Promise<PodiumEventRecord[]> {
    const held = this.held
    const fetched = held
      ? await this.rowsAfter(held.throughId)
      : await this.deps.events.listKindSubjectSinceWithPrior(
          AGENT_CONCURRENCY_EVENT,
          AGENT_CONCURRENCY_SUBJECT,
          since,
        )
    const rows = trimToWindow([...(held?.rows ?? []), ...fetched], since)
    const throughId = fetched.reduce((max, row) => Math.max(max, row.id), held?.throughId ?? 0)
    this.held = { rows, throughId }
    return rows
  }

  private async rowsAfter(afterId: number): Promise<PodiumEventRecord[]> {
    const rows: PodiumEventRecord[] = []
    for (let cursor = afterId; ; ) {
      const page = await this.deps.events.listEventsSince(cursor, {
        kinds: [AGENT_CONCURRENCY_EVENT],
        subject: AGENT_CONCURRENCY_SUBJECT,
        limit: CATCH_UP_PAGE,
      })
      rows.push(...page)
      const last = page.at(-1)
      if (!last || page.length < CATCH_UP_PAGE) return rows
      cursor = last.id
    }
  }
}
