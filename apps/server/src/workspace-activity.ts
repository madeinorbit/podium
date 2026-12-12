/**
 * WHAT A PROCESS DOES FOR EACH WORKSPACE (POD-8104; design POD-8084, task 5b, DESIGN 5).
 *
 * Per workspace and per entry point (a bound HTTP request, a socket frame, a job run): how many
 * settled and their summed wall time from start to settle; and how many statements the process
 * ran in the workspace's log context (`workspace-log-context.ts`) in the last minute. No CPU
 * figure: the synchronous slice before a handler's first `await` would be a misleading lower
 * bound. No memory figure (operator decision 4).
 *
 * Two readers, and only these: the operator route (`GET /operator/workspaces`, operator-routes.ts)
 * and one log line per workspace per interval. They are not in the perf feed, not on `/version`,
 * and no member of a workspace can read them.
 *
 * THE LINE NEEDS NO TIMER. A workspace's line for an interval is written by its first entry that
 * settles after the interval ran out, and when the workspace leaves the process (its data
 * composition dropped) or the process stops. So a workspace that did nothing writes nothing and
 * costs no timer; a line covers `windowMs`, which may be longer than the interval.
 *
 * This is process memory about this process, not a copy of any table: it is lost at a restart
 * and bounded ({@link MAX_TRACKED_WORKSPACES}).
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'

const log = createLogger('server:workspace-activity')

export type WorkspaceEntryPoint = 'request' | 'frame' | 'job'

const ENTRY_POINTS: readonly WorkspaceEntryPoint[] = ['request', 'frame', 'job']

/** The default interval of the per-workspace line. */
export const DEFAULT_ACTIVITY_INTERVAL_MS = 60_000

/** Workspaces tracked at once; past it the least recently active one is reported and forgotten. */
export const MAX_TRACKED_WORKSPACES = 4096

const STATEMENT_SECONDS = 60

export interface EntryFigures {
  /** Entries that settled. */
  readonly count: number
  /** Their summed wall time from start to settle, in ms. */
  readonly wallMs: number
}

export interface WorkspaceActivityFigures {
  /** Since the workspace was first active in this process (or since it was last dropped here). */
  readonly entries: Readonly<Record<WorkspaceEntryPoint, EntryFigures>>
  /** Statements run in the workspace's log context in the last 60 seconds. */
  readonly statementsLastMinute: number
  /** Calls refused at this process's machine query listener since tracking began. */
  readonly pipeBusy: number
}

/** The process's event-loop delay, ms, when this process measures it. */
export interface LoopDelay {
  readonly p50: number
  readonly p99: number
  readonly max: number
}

interface Counter {
  count: number
  wallMs: number
}

interface Tracked {
  readonly totals: Record<WorkspaceEntryPoint, Counter>
  window: Record<WorkspaceEntryPoint, Counter>
  windowStart: number
  windowStatements: number
  pipeBusy: number
  /** Statements per second over the last minute: `seconds[i]` is the second `counts[i]` counts. */
  readonly seconds: Float64Array
  readonly counts: Float64Array
}

const counters = (): Record<WorkspaceEntryPoint, Counter> => ({
  request: { count: 0, wallMs: 0 },
  frame: { count: 0, wallMs: 0 },
  job: { count: 0, wallMs: 0 },
})

interface Settings {
  intervalMs: number
  now: () => number
  loopDelay: () => LoopDelay | undefined
}

const defaults = (): Settings => ({
  intervalMs: DEFAULT_ACTIVITY_INTERVAL_MS,
  now: Date.now,
  loopDelay: () => undefined,
})

let settings: Settings = defaults()
/** Insertion order is activity order: a touched workspace is moved to the end. */
const tracked = new Map<WorkspaceId, Tracked>()

/**
 * Set the interval, the clock and the event-loop delay source (the process's loop accounting,
 * when it runs). Called once by the server at start; a test passes its own.
 */
export function configureWorkspaceActivity(options: Partial<Settings>): void {
  settings = { ...settings, ...options }
}

/** Forget everything and restore the defaults (tests). */
export function resetWorkspaceActivity(): void {
  tracked.clear()
  settings = defaults()
}

/** The workspace's record, made on first sight; `recent` moves it to the most recently active. */
function touch(workspaceId: WorkspaceId, now: number, recent: boolean): Tracked {
  let entry = tracked.get(workspaceId)
  if (entry !== undefined && !recent) return entry
  if (entry === undefined) {
    if (tracked.size >= MAX_TRACKED_WORKSPACES) {
      const oldest = tracked.keys().next().value
      if (oldest !== undefined) endWorkspaceActivity(oldest)
    }
    entry = {
      totals: counters(),
      window: counters(),
      windowStart: now,
      windowStatements: 0,
      pipeBusy: 0,
      seconds: new Float64Array(STATEMENT_SECONDS).fill(-1),
      counts: new Float64Array(STATEMENT_SECONDS),
    }
  } else tracked.delete(workspaceId)
  tracked.set(workspaceId, entry)
  return entry
}

/** One entry of `workspaceId` settled after `wallMs`: counted, and the interval's line if due. */
export function recordWorkspaceEntry(
  workspaceId: WorkspaceId | string,
  entry: WorkspaceEntryPoint,
  wallMs: number,
): void {
  const id = workspaceId as WorkspaceId
  const now = settings.now()
  const record = touch(id, now, true)
  for (const counter of [record.totals[entry], record.window[entry]]) {
    counter.count += 1
    counter.wallMs += wallMs
  }
  if (now - record.windowStart >= settings.intervalMs) report(id, record, now)
}

/** Include a workspace with only pipe activity, even while the first call is still arriving. */
export function recordPipeCall(workspaceId: string, outcome: 'admitted' | 'busy'): void {
  const record = touch(workspaceId as WorkspaceId, settings.now(), true)
  if (outcome === 'busy') record.pipeBusy++
}

/** One statement ran in `workspaceId`'s log context. */
export function countWorkspaceStatement(workspaceId: WorkspaceId): void {
  const now = settings.now()
  // Not moved per statement: the order is by settled entries, which is cheap enough to keep.
  const record = touch(workspaceId, now, false)
  record.windowStatements += 1
  const second = Math.floor(now / 1000)
  const slot = second % STATEMENT_SECONDS
  if (record.seconds[slot] !== second) {
    record.seconds[slot] = second
    record.counts[slot] = 0
  }
  record.counts[slot] = (record.counts[slot] ?? 0) + 1
}

function statementsLastMinute(record: Tracked, now: number): number {
  const second = Math.floor(now / 1000)
  let sum = 0
  for (let slot = 0; slot < STATEMENT_SECONDS; slot++) {
    const at = record.seconds[slot] ?? -1
    if (at > second - STATEMENT_SECONDS && at <= second) sum += record.counts[slot] ?? 0
  }
  return sum
}

/** The figures of one workspace, or undefined when it did nothing here since it was loaded. */
export function workspaceActivityFigures(
  workspaceId: WorkspaceId,
): WorkspaceActivityFigures | undefined {
  const record = tracked.get(workspaceId)
  if (record === undefined) return undefined
  const entries = {} as Record<WorkspaceEntryPoint, EntryFigures>
  for (const entry of ENTRY_POINTS) entries[entry] = { ...record.totals[entry] }
  return {
    entries,
    statementsLastMinute: statementsLastMinute(record, settings.now()),
    pipeBusy: record.pipeBusy,
  }
}

/** The ids with figures, least recently active first. */
export function workspacesWithActivity(): readonly WorkspaceId[] {
  return [...tracked.keys()]
}

/** The process's event-loop delay, when it measures one. */
export function processLoopDelay(): LoopDelay | undefined {
  return settings.loopDelay()
}

/** The workspace left this process: its last line, if it did something, and its figures go. */
export function endWorkspaceActivity(workspaceId: WorkspaceId): void {
  const record = tracked.get(workspaceId)
  if (record === undefined) return
  report(workspaceId, record, settings.now())
  tracked.delete(workspaceId)
}

/** The process stops: every workspace's last line. */
export function closeWorkspaceActivity(): void {
  for (const id of [...tracked.keys()]) endWorkspaceActivity(id)
}

function report(workspaceId: WorkspaceId, record: Tracked, now: number): void {
  const { window } = record
  const active =
    record.windowStatements > 0 || ENTRY_POINTS.some((entry) => window[entry].count > 0)
  if (active) {
    const delay = settings.loopDelay()
    log.info('workspace activity', {
      workspaceId,
      windowMs: now - record.windowStart,
      requests: window.request.count,
      requestWallMs: Math.round(window.request.wallMs),
      frames: window.frame.count,
      frameWallMs: Math.round(window.frame.wallMs),
      jobs: window.job.count,
      jobWallMs: Math.round(window.job.wallMs),
      statements: record.windowStatements,
      ...(delay === undefined ? {} : { loopDelayMs: delay }),
    })
  }
  record.window = counters()
  record.windowStart = now
  record.windowStatements = 0
}
