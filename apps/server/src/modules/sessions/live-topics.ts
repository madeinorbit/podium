/**
 * A SESSION'S LIVE READINGS, AS TOPICS (POD-6764; ADR 7 Amendment 2 D26, D27).
 *
 * Two server-produced value topics carry what the session record used to mix
 * in from server memory:
 *
 * - `session.terminalState`: who controls the terminal, its size, and its exit.
 * - `session.condition`: busy, gated viewport requests, last input time and
 *   context use.
 *
 * None of them would be right when read from a saved copy tomorrow, so none is
 * a record field (ADR 12 D1). How many clients watch is the presence room's
 * occupancy, not a topic.
 *
 * WHERE A VALUE COMES FROM. A session that runs in this process answers from
 * its terminal. A session nothing here holds (stopped, parked, or not yet
 * restored) answers from its ROW: the stored size, the stored last input time
 * and the stored exit, with no controller and not busy. The size is a stored
 * column for exactly this: a client can show the cached terminal view at the
 * right size while the daemon is offline. Subscribing never makes a session
 * resident.
 *
 * WHEN A VALUE IS SENT. The terminal reports each move of a live reading
 * ({@link SessionLiveTopics.changed}), and every session broadcast rechecks the
 * held keys ({@link SessionLiveTopics.recheck}), which covers the moves that
 * are not the terminal's (an exit, a context reading, leaving the map). A key
 * nobody holds costs one map lookup; a value equal to the last one sent is not
 * sent again. This module keeps only what it last sent for HELD keys, and
 * forgets it when the last subscriber leaves.
 */

import type { Geometry, SessionId } from '@podium/model'
import type { SessionConditionPayload, SessionTerminalStatePayload } from '@podium/protocol'
import type { Session } from './session'
import { storedBusy } from './stored-activity'

export type SessionLiveKind = 'session.terminalState' | 'session.condition'

type PayloadOf<K extends SessionLiveKind> = K extends 'session.terminalState'
  ? SessionTerminalStatePayload
  : SessionConditionPayload

/** What a session's row says about its terminal when nothing runs it. */
export interface StoredSessionLive {
  readonly geometry: Geometry | null | undefined
  readonly lastInputAt: string | null | undefined
  /** The daemon's last activity report's busy (POD-7679); absent reads not busy. */
  readonly busy?: boolean
  readonly status: Session['status']
  readonly exitCode: number | null | undefined
}

export interface SessionLiveTopicsDeps {
  /** The session as this process runs it; undefined when it is not resident. */
  readonly session: (sessionId: SessionId) => Session | undefined
  /** The row's facts; undefined for an unknown or deleted session. */
  readonly stored: (sessionId: SessionId) => Promise<StoredSessionLive | undefined>
  /** Hand the newest value to the topic routing (dropped when nobody holds it). */
  readonly publish: (kind: SessionLiveKind, sessionId: SessionId, value: unknown) => void
  /**
   * The last context measurement in the session's transcript on disk
   * (POD-7657), asked only for a session that is not running and has no
   * measurement of its own. Undefined when its machine cannot say.
   */
  readonly transcriptContext?: (
    sessionId: SessionId,
  ) => Promise<SessionConditionPayload['context'] | undefined>
}

const DEFAULT_GEOMETRY: Geometry = { cols: 80, rows: 24 }

const exitOf = (
  status: Session['status'],
  exitCode: number | null | undefined,
): { exit: { code: number } } | Record<string, never> =>
  status === 'exited' && typeof exitCode === 'number' ? { exit: { code: exitCode } } : {}

/** A running session's terminal state, from its terminal. */
export function terminalStateOf(session: Session): SessionTerminalStatePayload {
  const terminal = session.terminal
  return {
    controller: terminal.controllerId,
    ...(terminal.controllerIdentity ? { controllerIdentity: terminal.controllerIdentity } : {}),
    geometry: { cols: terminal.geometry.cols, rows: terminal.geometry.rows },
    ...exitOf(session.status, session.exitCode),
  }
}

/**
 * A running session's condition: busy and the last input from the daemon's last activity report
 * as stored (POD-7679), the gated count from its terminal, its last context reading.
 */
export function conditionOf(session: Session): SessionConditionPayload {
  const terminal = session.terminal
  return {
    busy: storedBusy(session),
    requestsGated: terminal.requestsGated,
    ...(session.contextObservation ? { context: session.contextObservation.context } : {}),
    ...(session.activity.lastInputAt ? { lastInputAt: session.activity.lastInputAt } : {}),
    ...(session.contextUsagePercent !== undefined
      ? { contextUsagePercent: session.contextUsagePercent }
      : {}),
  }
}

/** The terminal state of a session nothing runs: the stored size, nobody in control. */
export function storedTerminalState(row: StoredSessionLive): SessionTerminalStatePayload {
  return {
    controller: null,
    geometry: { ...(row.geometry ?? DEFAULT_GEOMETRY) },
    ...exitOf(row.status, row.exitCode),
  }
}

/**
 * The condition of a session this process does not hold: its stored last input time, and busy
 * as the daemon last reported it only while the row says it runs (POD-7679).
 */
export function storedCondition(row: StoredSessionLive): SessionConditionPayload {
  return {
    busy: row.busy === true && (row.status === 'starting' || row.status === 'live'),
    requestsGated: 0,
    ...(row.lastInputAt ? { lastInputAt: row.lastInputAt } : {}),
  }
}

/** What a session that left this process reads as, from the last value it sent. */
function atRest<K extends SessionLiveKind>(kind: K, last: PayloadOf<K>): PayloadOf<K> {
  if (kind === 'session.terminalState') {
    const { geometry, exit } = last as SessionTerminalStatePayload
    return { controller: null, geometry, ...(exit ? { exit } : {}) } as PayloadOf<K>
  }
  const { lastInputAt, context, contextUsagePercent } = last as SessionConditionPayload
  const resting = context && restingContext(context)
  return {
    busy: false,
    requestsGated: 0,
    ...(lastInputAt ? { lastInputAt } : {}),
    ...(resting ? { context: resting } : {}),
    ...(resting && contextUsagePercent !== undefined ? { contextUsagePercent } : {}),
  } as PayloadOf<K>
}

/**
 * THE LAST MEASUREMENT OUTLIVES THE PROCESS, AS STALE (POD-7657). A session
 * that stops or is parked keeps showing how full its context was, marked as an
 * old reading. Only a measurement is kept: a pending, unavailable or
 * unsupported answer described the process that is gone.
 */
export function restingContext(
  context: NonNullable<SessionConditionPayload['context']>,
): SessionConditionPayload['context'] | undefined {
  if (context.status === 'stale') return context
  if (context.status !== 'available') return undefined
  return {
    ...context,
    status: 'stale',
    reason: { code: 'not-running', message: 'Last measurement; the session is not running' },
  }
}

interface Sent {
  /** The last value handed to a subscriber, and its JSON for the equality check. */
  value?: unknown
  json?: string
  /** The transcript was asked for this subscription's context (asked once). */
  transcriptAsked?: boolean
  /** Its answer, laid under the session's own readings while it is not running. */
  transcriptContext?: SessionConditionPayload['context']
}

const measured = (context: SessionConditionPayload['context'] | undefined): boolean =>
  context?.status === 'available' || context?.status === 'stale'

const running = (status: Session['status'] | undefined): boolean =>
  status === 'live' || status === 'starting'

const KINDS: readonly SessionLiveKind[] = ['session.terminalState', 'session.condition']

export class SessionLiveTopics {
  /** Per HELD key: what was last sent. Emptied by {@link stop}. */
  private readonly held: Record<SessionLiveKind, Map<SessionId, Sent>> = {
    'session.terminalState': new Map(),
    'session.condition': new Map(),
  }
  private recheckQueued = false

  constructor(private readonly deps: SessionLiveTopicsDeps) {}

  /** The key's first subscriber arrived. Nothing is loaded for it. */
  start(kind: SessionLiveKind, sessionId: SessionId): void {
    if (!this.held[kind].has(sessionId)) this.held[kind].set(sessionId, {})
  }

  /** The key's last subscriber left. */
  stop(kind: SessionLiveKind, sessionId: SessionId): void {
    this.held[kind].delete(sessionId)
  }

  /**
   * The current value. Synchronous for a session this process runs; a row read
   * otherwise. Undefined (the snapshot `unknown`) for a session that is gone.
   */
  snapshot<K extends SessionLiveKind>(
    kind: K,
    sessionId: SessionId,
  ): PayloadOf<K> | undefined | Promise<PayloadOf<K> | undefined> {
    const session = this.deps.session(sessionId)
    if (session) {
      const value = this.remember(kind, sessionId, this.live(kind, session))
      if (kind === 'session.condition') this.askTranscript(sessionId, session.status)
      return value
    }
    return this.deps.stored(sessionId).then((row) => {
      // It may have become resident while the row was read: the terminal wins.
      const now = this.deps.session(sessionId)
      if (now) return this.remember(kind, sessionId, this.live(kind, now))
      if (!row) return undefined
      const value = (
        kind === 'session.terminalState' ? storedTerminalState(row) : storedCondition(row)
      ) as PayloadOf<K>
      if (kind === 'session.condition') this.askTranscript(sessionId, row.status)
      return this.remember(kind, sessionId, value)
    })
  }

  /**
   * A watched session that is not running and has no measurement of its own:
   * ask its transcript once per subscription, and send the answer when it
   * comes (POD-7657). A session that runs again, or measures, wins.
   */
  private askTranscript(sessionId: SessionId, status: Session['status']): void {
    const sent = this.held['session.condition'].get(sessionId)
    const ask = this.deps.transcriptContext
    if (!sent || !ask || sent.transcriptAsked || running(status)) return
    const current = (sent.value as SessionConditionPayload | undefined)?.context
    const session = this.deps.session(sessionId)
    if (measured(current) || measured(session?.contextObservation?.context)) return
    sent.transcriptAsked = true
    void ask(sessionId)
      .then((context) => {
        const now = this.held['session.condition'].get(sessionId)
        if (now !== sent || !context || !measured(context)) return
        sent.transcriptContext = context
        this.send('session.condition', sessionId)
      })
      .catch(() => {
        // A machine that cannot answer leaves the reading unknown.
      })
  }

  /** A live reading of this session moved (its terminal's listener). */
  changed(sessionId: SessionId): void {
    for (const kind of KINDS) if (this.held[kind].has(sessionId)) this.send(kind, sessionId)
  }

  /**
   * Something about some session changed (the session broadcast): look at every
   * held key once, on the next microtask, however many broadcasts asked.
   */
  recheck(): void {
    if (this.recheckQueued) return
    if (KINDS.every((kind) => this.held[kind].size === 0)) return
    this.recheckQueued = true
    queueMicrotask(() => this.recheckNow())
  }

  /** Deterministic test seam for {@link recheck}. */
  recheckNow(): void {
    this.recheckQueued = false
    for (const kind of KINDS)
      for (const sessionId of [...this.held[kind].keys()]) this.send(kind, sessionId)
  }

  private live<K extends SessionLiveKind>(kind: K, session: Session): PayloadOf<K> {
    if (kind === 'session.terminalState') return terminalStateOf(session) as PayloadOf<K>
    return this.withTranscript(
      session.sessionId,
      conditionOf(session),
      running(session.status),
    ) as PayloadOf<K>
  }

  /** The transcript's reading fills in only for a session that is not running
   *  and has no measurement of its own. */
  private withTranscript(
    sessionId: SessionId,
    value: SessionConditionPayload,
    isRunning: boolean,
  ): SessionConditionPayload {
    const context = this.held['session.condition'].get(sessionId)?.transcriptContext
    if (!context || isRunning || measured(value.context)) return value
    return { ...value, context }
  }

  private remember<K extends SessionLiveKind>(
    kind: K,
    sessionId: SessionId,
    value: PayloadOf<K>,
  ): PayloadOf<K> {
    const sent = this.held[kind].get(sessionId)
    if (sent) {
      sent.value = value
      sent.json = JSON.stringify(value)
    }
    return value
  }

  private send(kind: SessionLiveKind, sessionId: SessionId): void {
    const sent = this.held[kind].get(sessionId)
    if (!sent) return
    const session = this.deps.session(sessionId)
    // A session that left the map keeps its stored facts; only what needed the
    // process (control, busy, the gated count) goes. Before any value was sent
    // there is nothing to derive from, and the snapshot's row read answers.
    const value = session
      ? this.live(kind, session)
      : sent.value !== undefined
        ? kind === 'session.condition'
          ? this.withTranscript(
              sessionId,
              atRest(kind, sent.value as SessionConditionPayload) as SessionConditionPayload,
              false,
            )
          : atRest(kind, sent.value as PayloadOf<typeof kind>)
        : undefined
    if (value === undefined) return
    const json = JSON.stringify(value)
    if (json === sent.json) return
    sent.value = value
    sent.json = json
    this.deps.publish(kind, sessionId, value)
  }
}
