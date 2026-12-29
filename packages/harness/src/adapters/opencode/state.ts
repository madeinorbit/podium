/**
 * THE OPENCODE STATE SECTION (POD-4520): screen and hook-derived agent state
 * for this harness (spec §4.5).
 *
 * Opencode has no hook channel and no file to tail (SQLite store), so the
 * provider and its polling observer live here together: event translation
 * off the session rows plus boot classification. The event fold itself is
 * generic (`observer.ts`) and names no harness.
 */
import type { TranscriptItem } from '@podium/model'
import type { CausalEnvelope } from '@podium/protocol/daemon'
import {
  type AgentStateEvent,
  type AgentStateProvider,
  withStateChannel,
} from '../../agent-state/types.js'
import type { HarnessAccountScope, HarnessEnvironment } from '../../manifest.js'
import { withEventTime } from '../../observer.js'
import type { OpencodeMessagePartRow } from '../../transcript-types.js'
import { type StatTick, scheduleStatPoll } from '../../transcript-types.js'

/** An opencode row's `time_updated` (epoch ms) as ISO event-time, or undefined. */
function isoFromMs(ms: number | undefined): string | undefined {
  return typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString() : undefined
}

type OpencodeDbModule = typeof import('../../opencode/db.js')
type OpencodeTranscriptModule = typeof import('./transcript.js')
/**
 * Cursor-stamping port (POD-4520): the Store's host-only sqlite source owns
 * `stampOpencodeItems` — POD-4519 closes the search indexer through the same
 * point — so the adapter RECEIVES it instead of importing store/ (spec §5,
 * see the adapters-import-no-mechanism guard). Structural type only: naming
 * the module would name the mechanism. The loader runs lazily on first stamp
 * need, never at import — observing opencode state stays SQLite-optional.
 */
export interface OpencodeItemStamper {
  stampOpencodeItems(rows: OpencodeMessagePartRow[], sessionId: string): TranscriptItem[]
}
type OpencodeCoreRuntime = OpencodeDbModule & OpencodeTranscriptModule
type OpencodeRuntime = OpencodeCoreRuntime & OpencodeItemStamper
type OpencodeSessionRow = import('../../opencode/db.js').OpencodeSessionRow
type OpencodeDb = ReturnType<OpencodeDbModule['openOpencodeDb']>

const POLL_MS = 700
const FRESH_SESSION_MARGIN_MS = 5_000

let corePromise: Promise<OpencodeCoreRuntime> | undefined

async function loadOpencodeCore(): Promise<OpencodeCoreRuntime> {
  corePromise ??= Promise.all([import('../../opencode/db.js'), import('./transcript.js')]).then(
    ([db, transcript]) => ({ ...db, ...transcript }),
  )
  return corePromise
}

async function maybeLoadOpencodeCore(): Promise<OpencodeCoreRuntime | undefined> {
  try {
    return await loadOpencodeCore()
  } catch {
    corePromise = undefined
    return undefined
  }
}

export interface OpencodeStateObserver {
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  readonly sessionId: string | undefined
  stop(): void
}

// 2.6.7 paints a composer before it has loaded the agent and model. Enter
// then does nothing, or opens "Connect an integration". The metadata row
// immediately above the bottom border goes from empty to "No provider
// selected" to the actual model. Hold delivery on those first two screens.
// Unknown layouts (including older releases) keep the normal quiet gate.
function inputBlocked(lines: readonly string[]): boolean {
  if (lines.every((line) => !line.trim())) return true
  const bottom = lines.findLastIndex((line) => /^\s*╹▀+/u.test(line))
  if (bottom > 0) {
    const metadata = lines[bottom - 1]?.trim()
    if (
      metadata === '┃' ||
      (metadata?.startsWith('┃') && /No provider selected|Connect a provider/u.test(metadata))
    )
      return true
  }
  return lines.some((line) => /^\s*Connect an integration(?:\s+esc)?\s*$/u.test(line))
}

export const opencodeStateProvider: AgentStateProvider = {
  // The screen gates typing only. Native SQLite rows remain the sole source
  // of lifecycle events and delivery proof.
  screen: (lines) => ({ events: [], dialogOpen: inputBlocked(lines) }),
  instrumentation() {
    return { args: [] }
  },
  translate: async () => withStateChannel([], 'poll'),
  bootEvents: async (opts) => withStateChannel(await opencodeBootEvents(opts), 'poll'),
}

export function observeOpencodeState(opts: {
  cwd: string
  /** Stable Podium row identity; used to select a session-owned store. */
  podiumSessionId?: string
  resumeValue?: string
  /** Separately attested identity from the current invocation's owned native
   * launch/stream binding. A persisted resume hint or host generation cannot
   * supply this proof. Missing proof keeps Store context publication closed. */
  contextOwnedSessionId?: string
  homeDir: string
  env?: HarnessEnvironment
  /** Explicit store path for tests/embedders that already selected one. */
  databasePath?: string
  startedAtMs?: number
  pollMs?: number
  statTick?: StatTick
  /**
   * Cursor-stamping loader (see {@link OpencodeItemStamper}): the composition
   * root supplies the Store's host-only source without the adapter naming
   * store/. Absent (tests driving state-only paths) the observer stays inert,
   * the same answer a failed module load already gave. Runs lazily on first
   * stamp need, never at import.
   */
  loadSource?: () => Promise<OpencodeItemStamper>
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  onSession?: (sessionId: string) => void
  onModel?: (model: string, effort?: string) => void
  /** Current host binding identity. Native source time/cursor are stamped
   * below; missing host identity must not be replaced with invented defaults. */
  contextIdentity?: () => Pick<CausalEnvelope, 'observerGeneration' | 'turnEpoch'> | undefined
  onContextPayload?: (payload: unknown, causal: CausalEnvelope) => void
  onEvents: (events: AgentStateEvent[]) => void
  onTranscriptItems?: (items: TranscriptItem[], reset: boolean) => void
}): OpencodeStateObserver {
  const pollMs = opts.pollMs ?? POLL_MS
  // STATE-PLANE recency: rows older than the observation's start drive the
  // transcript plane only, never state (see pollOnce). Defaults to now so a
  // late row cannot resurrect a turn that ended before this observer existed.
  const startedAtMs = opts.startedAtMs ?? Date.now()
  // DISCOVERY floor: omitted startedAtMs is the adopt contract (the manifest
  // documents it as "no floor"). Defaulting it to now would reintroduce a
  // spawn-time freshness window that an adopted idle survivor — created long
  // before the restart — can never match, leaving the observer permanently
  // detached with no observations and no echo (POD-4794).
  const discoverSinceMs =
    opts.startedAtMs !== undefined ? opts.startedAtMs - FRESH_SESSION_MARGIN_MS : undefined
  let stopped = false
  let attached: OpencodeSessionRow | undefined
  let contextSessionId: string | undefined
  let lastPartTime = 0
  let lastPartId: string | undefined
  let lastCompacting: number | null | undefined
  let lastObservedModel: string | undefined
  let lastObservedEffort: string | undefined
  let firstTranscript = true
  let identityFailureReported = false
  const completedAbortedMessageIds = new Set<string>()
  const emittedInterruptMarkerIds = new Set<string>()
  let turnAwaitingTerminal = false
  let contextSegment: string | undefined
  let contextPublished = false
  let pendingContext:
    | {
        payload: { session: OpencodeSessionRow; rows: OpencodeMessagePartRow[] }
        causal: Omit<CausalEnvelope, 'observerGeneration' | 'turnEpoch'>
      }
    | undefined
  const emitContext = (): void => {
    if (!pendingContext || pendingContext.payload.session.id !== contextSessionId) return
    const identity = opts.contextIdentity?.()
    if (!identity || !opts.onContextPayload) return
    opts.onContextPayload(pendingContext.payload, { ...pendingContext.causal, ...identity })
    pendingContext = undefined
    contextPublished = true
  }

  // A single opencode DB handle reused across every ~700ms poll tick (was opened
  // and closed per tick, per call). A `readOnly` SQLite handle re-reads the latest
  // committed snapshot on each query, so reuse stays correct under live writes. Any
  // query error drops the handle (via `dropDb`) so the next call reopens — a broken
  // handle is never reused. Closed once in `stop()`.
  let db: OpencodeDb | undefined
  // Per-observer runtime bundle: the core modules (memoized across observers)
  // plus this observer's injected stamper. Memoized per observer so tests can
  // supply distinct stampers; the dynamic imports underneath are
  // module-cached, so production pays no repeated load.
  let bundle: Promise<OpencodeRuntime> | undefined
  async function maybeLoadBundle(): Promise<OpencodeRuntime | undefined> {
    const loadSource = opts.loadSource
    if (!loadSource) return undefined
    try {
      bundle ??= (async () => ({
        ...(await loadOpencodeCore()),
        ...(await loadSource()),
      }))()
      return await bundle
    } catch {
      bundle = undefined
      return undefined
    }
  }
  // Only an explicitly selected or session-owned database permits discovery by cwd.
  const sessionDatabasePathFor = (rt: OpencodeCoreRuntime): string | undefined =>
    opts.databasePath ??
    rt.opencodeDbPathForSession({
      homeDir: opts.homeDir,
      podiumSessionId: opts.podiumSessionId,
      resumeValue: opts.resumeValue,
    })
  const databasePathFor = (rt: OpencodeCoreRuntime): string =>
    sessionDatabasePathFor(rt) ?? rt.opencodeDbPath(opts.homeDir, opts.env)
  const getDb = (rt: OpencodeCoreRuntime): OpencodeDb => {
    db ??= rt.openOpencodeDb(opts.homeDir, databasePathFor(rt))
    return db
  }
  const dropDb = (): void => {
    try {
      db?.close()
    } catch {
      // already closed / errored — discard the reference either way
    }
    db = undefined
  }

  // Last DB mtime the hot poll path observed. The opencode DB is WAL-mode, so
  // `opencodeDbMtimeMs` watches the `.db` + its `-wal`/`-shm` sidecars: when none
  // advanced since the last tick the per-tick queries are skipped (the cached state
  // is unchanged). `undefined` (a stat failure) is treated as "unknown" — we never
  // skip on uncertainty, so a fresh read always runs.
  let lastPollMtimeMs: number | undefined

  const attach = (session: OpencodeSessionRow, exactRequestedSession: boolean): void => {
    if (attached?.id === session.id) return
    attached = session
    // A store path, cwd/time match or later host generation does not prove
    // the candidate is this invocation's primary native session. Only the
    // requested native ID's exact lookup, paired with independent invocation
    // ownership, can admit this Store context source.
    contextSessionId =
      exactRequestedSession && session.id === opts.contextOwnedSessionId ? session.id : undefined
    lastPartTime = 0
    lastPartId = undefined
    lastCompacting = session.timeCompacting
    lastObservedModel = undefined
    lastObservedEffort = undefined
    firstTranscript = true
    completedAbortedMessageIds.clear()
    emittedInterruptMarkerIds.clear()
    turnAwaitingTerminal = false
    contextSegment = undefined
    contextPublished = false
    pendingContext = undefined
    // Force the next poll tick to read regardless of the mtime gate, so a freshly
    // attached session isn't skipped on a coincidentally-equal mtime.
    lastPollMtimeMs = undefined
    opts.onSession?.(session.id)
    const observed = parseOpencodeModel(session.model)
    if (observed.model) {
      lastObservedModel = observed.model
      lastObservedEffort = observed.effort
      opts.onModel?.(observed.model, observed.effort)
    }
  }

  const discover = async (): Promise<void> => {
    if (stopped || attached) return
    const rt = await maybeLoadBundle()
    if (!rt || stopped || attached) return
    const handle = getDb(rt)
    if (!handle) return
    try {
      const candidates = rt.findOpencodeSessions(handle, opts.cwd, discoverSinceMs)
      if (candidates.length === 0) return
      if (!sessionDatabasePathFor(rt)) {
        if (!identityFailureReported) {
          identityFailureReported = true
          opts.onEvents([
            {
              kind: 'turn_failed',
              errorClass: 'transcript_identity_unavailable',
              retryable: false,
              detail:
                'OpenCode transcript withheld: no session-specific store was selected; refusing cwd-based discovery.',
            },
          ])
        }
        return
      }
      const session = candidates[0]
      if (session && !stopped) attach(session, false)
    } catch {
      dropDb()
    }
  }

  const tick = async (): Promise<void> => {
    if (stopped || !attached) return
    const rt = await maybeLoadBundle()
    if (!rt || stopped || !attached) return
    const handle = getDb(rt)
    if (!handle) return
    try {
      const session = rt.getOpencodeSession(handle, attached.id)
      if (!session) return
      const observed = parseOpencodeModel(session.model)
      if (
        observed.model &&
        (observed.model !== lastObservedModel || observed.effort !== lastObservedEffort)
      ) {
        lastObservedModel = observed.model
        lastObservedEffort = observed.effort
        opts.onModel?.(observed.model, observed.effort)
      }
      const events: AgentStateEvent[] = []
      if (session.timeCompacting && session.timeCompacting !== lastCompacting) {
        events.push(
          ...withEventTime(
            [{ kind: 'compaction', phase: 'start' }],
            isoFromMs(session.timeCompacting),
          ),
        )
      } else if (!session.timeCompacting && lastCompacting) {
        events.push({ kind: 'compaction', phase: 'end' })
      }
      lastCompacting = session.timeCompacting

      const rows = firstTranscript
        ? rt.loadOpencodeTranscriptTail(handle, attached.id)
        : rt.loadOpencodeMessageParts(handle, attached.id, lastPartTime, lastPartId)
      const contextBootstrap = firstTranscript
      if (rows.length > 0) {
        let resetForAbortedMessage = false
        const last = rows.at(-1)
        if (last) {
          lastPartTime = last.timeUpdated
          lastPartId = last.partId
        }
        for (const row of rows) {
          if (row.timeUpdated < startedAtMs) continue
          const messageInfo = parseJson(row.messageData)
          const part = parseJson(row.partData)
          const role = messageInfo ? stringField(messageInfo, 'role') : undefined
          const partType = part ? stringField(part, 'type') : undefined
          // The row's time_updated is the event-time. opencode replays the whole
          // history on attach (lastPartTime starts at 0), so stamping keeps that
          // replay from restamping recency to "now".
          const at = isoFromMs(row.timeUpdated)
          const rowEvents: AgentStateEvent[] = []
          const aborted = messageInfo ? rt.isOpencodeMessageAborted(messageInfo) : false
          if (aborted) {
            // The synthetic row confirms the verdict. Every ordinary row still repeats
            // the aborted envelope and must remain silent even when it arrives later.
            if (partType === 'interrupt' && !completedAbortedMessageIds.has(row.messageId)) {
              completedAbortedMessageIds.add(row.messageId)
              resetForAbortedMessage = true
              turnAwaitingTerminal = false
              rowEvents.push({ kind: 'turn_completed', verdict: { kind: 'interrupted' } })
            }
          } else if (role === 'user' && partType === 'text') {
            turnAwaitingTerminal = true
            rowEvents.push({ kind: 'prompt_submitted' })
          } else if (partType === 'text' || partType === 'tool')
            rowEvents.push({ kind: 'activity' })
          else if (partType === 'idle' || partType === 'step-finish') {
            turnAwaitingTerminal = false
            if (messageInfo?.outcome === 'failed') {
              rowEvents.push({ kind: 'turn_failed', errorClass: 'opencode', retryable: false })
            } else if (messageInfo?.outcome === 'interrupted') {
              rowEvents.push({ kind: 'turn_completed', verdict: { kind: 'interrupted' } })
            } else
              rowEvents.push({
                kind: 'turn_completed',
                verdict: rt.classifyOpencodeIdleText(
                  lastAssistantText(rt, handle, attached.id)?.text,
                ),
              })
          }
          events.push(...withEventTime(rowEvents, at))
        }
        if (opts.onTranscriptItems) {
          // An abort changes the meaning of every row in its assistant message.
          // Rebuild from the durable tail once so text already rendered before
          // the error envelope arrived is removed, while the stable provider
          // marker remains the sole visible interruption record.
          const transcriptRows = resetForAbortedMessage
            ? rt.loadOpencodeTranscriptTail(handle, attached.id)
            : rows
          const transcriptReset = resetForAbortedMessage || firstTranscript
          const items = rt
            .stampOpencodeItems(transcriptRows, attached.id)
            .filter(
              (item) =>
                transcriptReset ||
                item.event !== 'interrupt' ||
                !emittedInterruptMarkerIds.has(item.id),
            )
          for (const item of items) {
            if (item.event === 'interrupt') emittedInterruptMarkerIds.add(item.id)
          }
          if (items.length > 0 || transcriptReset) opts.onTranscriptItems(items, transcriptReset)
        }
        firstTranscript = false
      }
      if (events.length > 0) opts.onEvents(events)
      if (contextSessionId === session.id && opts.contextIdentity && opts.onContextPayload) {
        const at = rows.reduce(
          (latest, row) => Math.max(latest, row.timeUpdated),
          session.timeUpdated,
        )
        const segmentId = `opencode:${session.id}:${lastPartId ?? 'session'}`
        pendingContext = {
          payload: {
            session,
            rows: pendingContext ? [...pendingContext.payload.rows, ...rows].slice(-8000) : rows,
          },
          causal: {
            at: new Date(at).toISOString(),
            provenance: contextBootstrap || !contextPublished ? 'bootstrap' : 'live',
            cursor: {
              segmentId,
              ...(contextSegment && contextSegment !== segmentId
                ? { predecessorSegmentId: contextSegment }
                : {}),
              components: { session: session.timeUpdated, part: lastPartTime },
            },
          },
        }
        contextSegment = segmentId
        emitContext()
      }
    } catch {
      dropDb()
    }
  }

  // The hot path: run the per-tick read only when the DB (or its WAL sidecars)
  // changed since the last tick. An unknown mtime (stat failed) reads anyway.
  //
  // ONE READER PER CURSOR (POD-2801). The first tick reads one bounded tail;
  // later ticks read cursor deltas. Rows older than this observation are sent
  // only to the transcript plane, while rows at or after startedAtMs drive both
  // transcript and state. A freshly minted resume id therefore cannot make an
  // initial-tail reader consume the first live turn before the state reader.
  //
  // An open turn overrides the mtime gate. OpenCode can commit step-finish less
  // than one filesystem timestamp tick after its text row. Equality then is not
  // proof that the provider store is unchanged: skipping forever strands the
  // causal turn at activity. A durable user row opens this confirmation loop;
  // the provider step-finish or abort row closes it. Idle sessions keep the gate.
  const pollOnce = async (): Promise<void> => {
    if (stopped || !attached) return
    // Binding can arrive after the first Store read while the DB is idle.
    // Deliver that bounded pending payload on the existing cadence, retaining
    // its native time/cursor, without another query or a synthetic measurement.
    emitContext()
    const rt = await maybeLoadBundle()
    if (!rt || stopped || !attached) return
    const mtimeMs = rt.opencodeDbMtimeMs(opts.homeDir, databasePathFor(rt))
    if (mtimeMs !== undefined && mtimeMs === lastPollMtimeMs && !turnAwaitingTerminal) return
    lastPollMtimeMs = mtimeMs
    await tick()
  }

  // A recorded resume that resolves nowhere must not pin the observer to a
  // store row that will never appear (POD-4794): fall back to discovery
  // rather than dying silent with no observations and no echo. Discovery
  // retries on the stat cadence, so a store that appears late still binds.
  let stopDiscovery: (() => void) | undefined
  const startDiscovery = (): void => {
    if (stopDiscovery || stopped) return
    stopDiscovery = scheduleStatPoll(() => void discover(), {
      statTick: opts.statTick,
      pollMs,
    })
    void discover()
  }
  if (opts.resumeValue) {
    void (async () => {
      const rt = await maybeLoadBundle()
      if (!rt || stopped) return
      const handle = getDb(rt)
      if (!handle) return
      try {
        const session = rt.getOpencodeSession(handle, opts.resumeValue ?? '')
        if (session && session.id === opts.resumeValue && !stopped) {
          attach(session, true)
          return
        }
      } catch {
        dropDb()
        return
      }
      startDiscovery()
    })()
  } else {
    startDiscovery()
  }

  const stopPolling = scheduleStatPoll(() => void pollOnce(), {
    statTick: opts.statTick,
    pollMs,
  })

  return {
    get sessionId() {
      return attached?.id
    },
    stop() {
      stopped = true
      pendingContext = undefined
      stopDiscovery?.()
      stopPolling()
      dropDb()
    },
  }
}

async function opencodeBootEvents(opts: {
  cwd: string
  podiumSessionId?: string
  resumeValue?: string
  account: HarnessAccountScope
  databasePath?: string
}): Promise<AgentStateEvent[]> {
  const rt = await maybeLoadOpencodeCore()
  if (!rt) return [{ kind: 'session_started' }]
  const databasePath =
    opts.databasePath ??
    rt.opencodeDbPathForSession({
      homeDir: opts.account.home,
      podiumSessionId: opts.podiumSessionId,
      resumeValue: opts.resumeValue,
    }) ??
    rt.opencodeDbPath(opts.account.home, opts.account.env)
  const db = rt.openOpencodeDb(opts.account.home, databasePath)
  if (!db) return [{ kind: 'session_started' }]
  try {
    const sessionId = opts.resumeValue
    if (!sessionId) return [{ kind: 'session_started' }]
    const last = lastAssistantCompletion(rt, db, sessionId)
    if (last) {
      // Stamp the assistant row's time_updated so re-seeding this idle session on
      // reattach restores its real last-active time, not the reattach moment.
      const at = isoFromMs(last.timeUpdated)
      return [
        {
          kind: 'turn_completed',
          verdict: last.interrupted
            ? { kind: 'interrupted' }
            : rt.classifyOpencodeIdleText(last.text),
          ...(at ? { at } : {}),
        },
      ]
    }
    return [{ kind: 'session_started' }]
  } finally {
    db.close()
  }
}

function lastAssistantCompletion(
  rt: OpencodeCoreRuntime,
  db: OpencodeDb,
  sessionId: string,
): { text?: string; timeUpdated: number; interrupted: boolean } | undefined {
  if (!db) return undefined
  const rows = rt.loadOpencodeTranscriptTail(db, sessionId, 200)
  let latestMessageId: string | undefined
  let latestTimeUpdated = 0
  let latestInterrupted = false
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (!row) continue
    const messageInfo = parseJson(row.messageData)
    if (stringField(messageInfo ?? {}, 'role') !== 'assistant') continue
    latestMessageId ??= row.messageId
    if (row.messageId !== latestMessageId) break
    latestTimeUpdated = Math.max(latestTimeUpdated, row.timeUpdated)
    latestInterrupted ||= messageInfo ? rt.isOpencodeMessageAborted(messageInfo) : false
    const part = parseJson(row.partData)
    if (stringField(part ?? {}, 'type') !== 'text') continue
    const text = stringField(part ?? {}, 'text')
    if (text) return { text, timeUpdated: latestTimeUpdated, interrupted: latestInterrupted }
  }
  return latestMessageId
    ? { timeUpdated: latestTimeUpdated, interrupted: latestInterrupted }
    : undefined
}

function lastAssistantText(
  rt: OpencodeCoreRuntime,
  db: OpencodeDb,
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  sessionId: string,
): { text: string; timeUpdated: number } | undefined {
  if (!db) return undefined
  const rows = rt.loadOpencodeTranscriptTail(db, sessionId, 200)
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (!row) continue
    const messageInfo = parseJson(row.messageData)
    const part = parseJson(row.partData)
    if (stringField(messageInfo ?? {}, 'role') !== 'assistant') continue
    if (stringField(part ?? {}, 'type') !== 'text') continue
    const text = stringField(part ?? {}, 'text')
    if (text) return { text, timeUpdated: row.timeUpdated }
  }
  return undefined
}

function parseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function stringField(v: Record<string, unknown>, key: string): string | undefined {
  const field = v[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

function parseOpencodeModel(raw: string | null | undefined): {
  model?: string
  effort?: string
} {
  if (!raw) return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const record = value as Record<string, unknown>
  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : undefined
  const provider =
    typeof record.providerID === 'string' && record.providerID.trim()
      ? record.providerID.trim()
      : undefined
  const model = id ? (id.includes('/') || !provider ? id : provider + '/' + id) : undefined
  const effort =
    typeof record.variant === 'string' && record.variant.trim() ? record.variant.trim() : undefined
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}
