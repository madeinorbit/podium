/**
 * THE FLEET'S WORKING-AGENT COUNT AND ITS HISTORY.
 *
 * WHERE THE COUNT IS TAKEN (POD-8049, design "Records and realtime" 7.2): only in the machine
 * process, on its bus events `session.agentStateSaved` and `session.exited`, from the sessions it
 * holds in memory and what each agent does by its saved reading. One machine-role process holds a workspace's live machine traffic, so its
 * count is the workspace's. Work follows the current standing and the machine link.
 *
 * THE HISTORY READ (`sessions.concurrencyHistory`) NEVER TAKES A SAMPLE. It is served by an api
 * process, which holds no session and no machine link: a sample there would count zero and save
 * a wrong row. The read only reads the saved `fleet.agent_concurrency` events.
 */
import {
  countsAsWorking,
  messageWaiting,
  type SeatSessionFacts,
  sessionStanding,
} from '@podium/model'
import type { EventsRepository, PodiumEventRecord } from '../../store/events'
import type { EventBus } from '../bus'
import type { SavedReadings } from '../live-readings'
import { stateOfSession } from '../live-readings/session-now'
import { ObservationDedupe } from './observation-dedupe'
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

export type CountedSession = Pick<Session, 'sessionId' | 'machineId' | 'status'> & SeatSessionFacts

/** The resident sessions, each with what its agent does now, read in one statement. */
export async function countedSessions(
  readings: Pick<SavedReadings, 'sessionNow'>,
  resident: Iterable<Session>,
): Promise<CountedSession[]> {
  const sessions = [...resident]
  const now = await readings.sessionNow(sessions.map((session) => session.sessionId))
  return sessions.map((session) => ({
    sessionId: session.sessionId,
    machineId: session.machineId,
    status: session.status,
    archived: session.archived,
    agentKind: session.agentKind,
    offer: session.offer,
    startsWithPrompt: session.startsWithPrompt,
    agentState: stateOfSession(session, now.get(session.sessionId)?.state),
  }))
}

/** Like the header, count only agents whose Working standing is current. */
export function workingAgentCount(
  sessions: Iterable<CountedSession>,
  machineConnected?: (machineId: Session['machineId']) => boolean,
): number {
  let count = 0
  for (const session of sessions) {
    if (session.agentKind === 'shell') continue
    const standing = sessionStanding({
      status: session.status,
      archived: session.archived,
      agentKind: session.agentKind,
      agentState: session.agentState,
      offer: session.offer,
      concertmasterAskedAt: session.concertmasterAskedAt,
      startWait: session.startWait,
      machineOnline: machineConnected?.(session.machineId),
      messageWaiting: messageWaiting(session),
    })
    if (countsAsWorking(standing)) count++
  }
  return count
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

/**
 * THE HISTORY READ (`sessions.concurrencyHistory`), from the saved events only, in any process
 * (POD-8408). One index search on (kind, subject, ts) for the window and the row carried into it
 * (POD-4644: never the whole log, no scan, no sort in SQL).
 */
export async function readAgentConcurrencyHistory(
  events: Pick<EventsRepository, 'listKindSubjectSinceWithPrior'>,
  nowMs: number,
): Promise<AgentConcurrencyHistoryResult> {
  const since = new Date(nowMs - AGENT_CONCURRENCY_WINDOW_MS).toISOString()
  const rows = await events.listKindSubjectSinceWithPrior(
    AGENT_CONCURRENCY_EVENT,
    AGENT_CONCURRENCY_SUBJECT,
    since,
  )
  return buildAgentConcurrencyHistory(trimToWindow(rows, since), nowMs)
}

/** The durable recorder of the shell's fleet-concurrency skyline, in the machine process. */
export class AgentConcurrencyHistory {
  private readonly lastRecordedCount = new ObservationDedupe<number>(
    'fleet concurrency observation',
  )
  private recording: { count: number } | undefined
  private readonly unsubscribe: () => void

  constructor(
    private readonly deps: {
      /** The resident sessions, each with what its agent does now. */
      sessions: () => Promise<Iterable<CountedSession>>
      /** Whether the machine's daemon is connected now (POD-7684). Absent: unknown. */
      machineConnected?: (machineId: Session['machineId']) => boolean
      events: Pick<EventsRepository, 'appendEventGrouped'>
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
    const offState = deps.bus.on('session.agentStateSaved', async () => await this.capture())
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
    const count = workingAgentCount(await this.deps.sessions(), this.deps.machineConnected)
    if (count === (this.recording?.count ?? this.lastRecordedCount.read())) return count
    const recording = { count }
    this.recording = recording
    try {
      // A state report awaits this in its transaction. Exit samples still group.
      await this.deps.events.appendEventGrouped({
        ts: new Date(this.deps.now()).toISOString(),
        kind: AGENT_CONCURRENCY_EVENT,
        subject: AGENT_CONCURRENCY_SUBJECT,
        payload: { count },
      })
      this.lastRecordedCount.record(count)
    } catch {
      // The status strip is observational. A full/read-only event store must
      // never interfere with the agent-state transition it is observing.
    } finally {
      if (this.recording === recording) this.recording = undefined
    }
    return count
  }
}
