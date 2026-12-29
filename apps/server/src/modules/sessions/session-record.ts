import {
  type AccountId,
  AgentKind,
  type AgentRuntimeState,
  type Attribution,
  type HarnessAgent,
  type SessionDelegation,
  type SessionDesired,
  type SessionId,
  type SessionLifecycleFailure,
  type SessionMeta,
  type SessionOrigin,
  type UserId,
  type WorkState,
  WorkState as WorkStateSchema,
} from '@podium/model'
import { driverFamilyForId } from '../../harness-manifest'
import type { SessionLifecycleRow, SessionRow } from '../../store'
import { NO_LIFECYCLE, type SessionStopping } from '../../store/types'
import type { SessionDurableFields, SessionDurableState, SessionInit } from './session'

/**
 * THE TWO HALVES OF A SESSION, AS PLAIN VALUES (POD-6160, design §6).
 *
 * A session's DURABLE RECORD is its identity (fixed at birth) and its durable
 * state: what its row and satellites say, and what a restart restores. Its LIVE
 * PLANE is the terminal and the bound driver, which exist only while it runs.
 * A running session is a `Session` object holding both; a session that does not
 * run is only its record, read from the database (`records.ts`) and never built
 * into a `Session`.
 *
 * The functions here are the ONE definition of how a row becomes durable state
 * and how a session projects onto the wire. `Session`'s constructor and
 * `toMeta` call them, and so does a record, which is why a record and a session
 * restored at boot agree by construction (records.parity.test.ts proves it on
 * the benchmark corpus).
 */

/** The statuses of a session whose process runs or is expected back. */
export function isRunningStatus(status: SessionDurableFields['status']): boolean {
  return status === 'live' || status === 'starting'
}

/** Fixed for the life of the row: who, what and how it was born. */
export interface SessionIdentity {
  readonly sessionId: SessionId
  readonly ownerUserId: UserId
  readonly agentKind: AgentKind
  readonly origin: SessionOrigin
  readonly createdAt: string
  readonly durableLabel: string
  readonly spawnedBy: string | undefined
  readonly delegation: SessionDelegation | undefined
  readonly createdBy: Attribution | undefined
  readonly model: string | undefined
  readonly effort: string | undefined
  readonly accountId: AccountId | undefined
  readonly loginHarness: HarnessAgent | undefined
  readonly workflowRunId: string | undefined
  readonly workflowStepId: string | undefined
  readonly agentProfileId: string | undefined
}

/**
 * A SESSION THAT DOES NOT RUN: its identity and durable state, read from the
 * database, exactly as a freshly restored `Session` reports it. Its terminal
 * activity is the saved reading `session.activity`, not part of it (POD-8050).
 */
export interface SessionRecord extends SessionIdentity, SessionDurableState {
  /** The row's open access stop (POD-7880): on the record only, never on a resident session. */
  stopping?: SessionStopping
  /** The command the row's start waits on (POD-8115): on the record only; such a session is
   *  not resident before its run is handed over. */
  startWaitsOn?: string
}

export function identityFromInit(init: StoredSessionInit): SessionIdentity {
  return {
    sessionId: init.sessionId,
    ownerUserId: init.ownerUserId,
    agentKind: init.agentKind,
    origin: init.origin,
    createdAt: init.createdAt,
    durableLabel: init.durableLabel,
    spawnedBy: init.spawnedBy,
    delegation: init.delegation,
    createdBy: init.createdBy,
    model: init.model,
    effort: init.effort,
    accountId: init.accountId,
    loginHarness: init.loginHarness,
    workflowRunId: init.workflowRunId,
    workflowStepId: init.workflowStepId,
    agentProfileId: init.agentProfileId,
  }
}

/**
 * How close a kernel OOM kill has to be to a process death to be called its
 * cause (POD-2413).
 *
 * Wide enough for the supervisor's sampling lag in one direction and a slow
 * death in the other; narrow enough that a build OOM-killed inside a session
 * that keeps working for another few minutes never renames that session's
 * eventual, unrelated exit.
 */
export const OOM_ATTRIBUTION_WINDOW_MS = 60_000

/** Was a kernel OOM kill observed close enough to `exitedAtMs` to be its cause? */
export function oomExplainsExit(
  exitedAtMs: number,
  d: Pick<SessionDurableFields, 'oomKilledAt'>,
): boolean {
  if (!d.oomKilledAt) return false
  const killed = Date.parse(d.oomKilledAt)
  if (!Number.isFinite(killed) || !Number.isFinite(exitedAtMs)) return false
  return Math.abs(exitedAtMs - killed) <= OOM_ATTRIBUTION_WINDOW_MS
}

/**
 * The durable state a session is born or restored with.
 *
 * A stated resume ref is itself the proof of a conversation, so it promotes a
 * stored `conversationBinding`; a row read back as `exited` with a kernel OOM
 * kill beside it is an OOM death, by the same window the live path applies.
 */
export function durableStateFromInit(init: StoredSessionInit): SessionDurableState {
  const status = init.status ?? 'starting'
  const stoppedAt = init.stoppedAt ?? undefined
  let stopReason = init.stopReason ?? undefined
  let oomKilledAt = init.oomKilledAt ?? undefined
  if (oomKilledAt) {
    oomKilledAt = Number.isFinite(Date.parse(oomKilledAt)) ? oomKilledAt : new Date().toISOString()
    if (
      status === 'exited' &&
      stopReason === 'exited' &&
      oomExplainsExit(Date.parse(stoppedAt ?? ''), { oomKilledAt })
    ) {
      stopReason = 'oom'
    }
  }
  return {
    selectedDriverId: init.selectedDriverId,
    requestedDriverId: init.requestedDriverId,
    boundDriverId: init.boundDriverId,
    boundDriverCapabilities: init.boundDriverCapabilities,
    cwd: init.cwd,
    issueId: init.issueId,
    refIssueId: init.refIssueId ?? null,
    refLetter: init.refLetter ?? null,
    refDraft: init.refDraft ?? null,
    machineId: init.machineId,
    resume: init.resume,
    conversationBinding: init.resume ? 'bound' : init.conversationBinding,
    lastActiveAt: init.lastActiveAt ?? init.createdAt,
    finalActivityAt: init.finalActivityAt ?? init.createdAt,
    finalTurnFinishedAt: init.finalTurnFinishedAt,
    finalState: init.finalState,
    startsWithPrompt: init.startsWithPrompt === true,
    title: init.title,
    titleLocked: init.titleLocked === true,
    name: init.name || '',
    nameSource: init.nameSource || undefined,
    archived: init.archived === true,
    concertmaster: init.concertmaster === true,
    historyState: init.historyState,
    historyProblem: init.historyProblem,
    stoppedAt,
    stopReason,
    oomKilledAt,
    workState: init.workState || undefined,
    lifecycle: init.lifecycle ?? NO_LIFECYCLE,
    cmd: '',
    status,
    exitCode: init.exitCode,
    spawnFailure: init.spawnFailure,
    // The daemon's last report survives a restart (POD-7682), with whether it was live.
    agentState: init.agentState ? structuredClone(init.agentState) : undefined,
    agentStateLive: init.agentStateLive === true,
    workingMsTotal: init.workingMsTotal,
    // Stored since POD-6764: a restart keeps what the transcript tail last
    // showed, and a move in flight keeps its target.
    agentColor: init.agentColor,
    observedModel: init.observedModel,
    observedEffort: init.observedEffort,
    observedMode: init.observedMode,
    launchPosture: init.launchPosture,
    requestedModel: init.requestedModel,
    requestedEffort: init.requestedEffort,
    effectiveAuth: init.effectiveAuth,
    credentialMismatch: init.credentialMismatch,
    credentialId: init.credentialId,
    handoffTargetMachineId: init.handoffTargetMachineId,
    conversationPodiumId: undefined,
    offer: undefined,
    transcriptAvailable: false,
  }
}

/** A restored record: identity and durable state. */
export function recordFromInit(init: StoredSessionInit): SessionRecord {
  return { ...identityFromInit(init), ...durableStateFromInit(init) }
}

/** A session's construction input, without the daemon closures only a resident session has. */
export type StoredSessionInit = Omit<SessionInit, 'toDaemon' | 'sendInput'>

/** First starts use only values. Constructing even a temporary Session would build a terminal. */
export function startSessionRow(init: StoredSessionInit): SessionRow {
  return {
    ...projectSessionRow(
      identityFromInit(init),
      durableStateFromInit(init),
      init.geometry,
      init.lastResumedAt ? Date.parse(init.lastResumedAt) : 0,
    ),
    // Named at the first start only (POD-9195): a save by the machine process leaves it alone.
    ...(init.historyState ? { historyState: init.historyState } : {}),
  }
}

/** One mapping for a new session and every later save by its machine process. */
export function projectSessionRow(
  s: SessionIdentity,
  d: SessionDurableFields,
  geometry: StoredSessionInit['geometry'],
  lastResumedAtMs: number,
): SessionRow {
  return {
    id: s.sessionId,
    ownerUserId: s.ownerUserId,
    agentKind: s.agentKind,
    model: s.model ?? null,
    effort: s.effort ?? null,
    // POD-3081. The launch pair above is immutable; this pair is the last
    // runtime change this server made and is the ONLY record of it — no
    // harness stamps a REQUEST anywhere a reattach could re-learn it, which is
    // what separates this from the observed pair (no column, re-learned from
    // the transcript tail).
    requestedModel: d.requestedModel ?? null,
    requestedEffort: d.requestedEffort ?? null,
    effectiveAuth: d.effectiveAuth ?? null,
    credentialMismatch: d.credentialMismatch ?? null,
    accountId: s.accountId ?? null,
    credentialId: d.credentialId ?? null,
    loginHarness: s.loginHarness ?? null,
    cwd: d.cwd,
    title: d.title,
    name: d.name || null,
    nameSource: d.nameSource ?? null,
    archived: d.archived,
    concertmaster: d.concertmaster,
    titleLocked: d.titleLocked,
    workState: d.workState ?? null,
    originKind: s.origin.kind,
    conversationId: s.origin.kind === 'resume' ? s.origin.conversationId : null,
    resumeKind: d.resume?.kind ?? null,
    resumeValue: d.resume?.value ?? null,
    // The daemon's DECISION survives the process that made it (POD-2290 round
    // 2). `driverId` deliberately does not appear here and must not: it names
    // a live handle, and a row that claimed one across a restart would send
    // W4's migrated callers down the receipt path for a driver that is gone.
    selectedDriverId: d.selectedDriverId ?? null,
    requestedDriverId: d.requestedDriverId ?? null,
    boundDriverId: d.boundDriverId ?? null,
    boundDriverCapabilities: d.boundDriverCapabilities ?? null,
    // Stored so the record builds from the row alone (POD-6764): the daemon's
    // last bind report, what the transcript tail last showed, and a move in
    // flight. A bind and the tail's seed window restate them after a restart.
    agentState: d.agentState ?? null,
    agentStateLive: d.agentStateLive,
    agentColor: d.agentColor ?? null,
    observedModel: d.observedModel ?? null,
    observedEffort: d.observedEffort ?? null,
    observedMode: d.observedMode ?? null,
    launchPosture: d.launchPosture ?? null,
    handoffTargetMachineId: d.handoffTargetMachineId ?? null,
    conversationBinding: d.conversationBinding ?? null,
    status: d.status,
    exitCode: d.exitCode ?? null,
    spawnFailure: d.spawnFailure ?? null,
    durableLabel: s.durableLabel,
    createdAt: s.createdAt,
    lastActiveAt: d.lastActiveAt,
    finalActivityAt: d.finalActivityAt,
    finalTurnFinishedAt: d.finalTurnFinishedAt ?? null,
    finalState: d.finalState ?? null,
    startsWithPrompt: d.startsWithPrompt,
    geometry: { ...geometry },
    ...(d.workingMsTotal !== undefined ? { workingMsTotal: d.workingMsTotal } : {}),
    lastResumedAt: lastResumedAtMs > 0 ? new Date(lastResumedAtMs).toISOString() : null,
    spawnedBy: s.spawnedBy ?? null,
    ...(s.delegation ? { delegation: s.delegation } : {}),
    ...(s.createdBy ? { createdBy: s.createdBy } : {}),
    machineId: d.machineId,
    issueId: d.issueId ?? null,
    refIssueId: d.refIssueId,
    refLetter: d.refLetter,
    refDraft: d.refDraft,
    stoppedAt: d.stoppedAt ?? null,
    stopReason: d.stopReason ?? null,
    oomKilledAt: d.oomKilledAt ?? null,
    lifecycle: d.lifecycle,
    workflowRunId: s.workflowRunId ?? null,
    workflowStepId: s.workflowStepId ?? null,
    agentProfileId: s.agentProfileId ?? null,
  }
}

/** Parse a persisted work_state column; unknown strings read as unsorted. */
export function parseWorkState(raw: string | null): WorkState | undefined {
  if (raw === null) return undefined
  const parsed = WorkStateSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/**
 * HOW A STORED ROW IS RESTORED — the one mapping the boot load, a materialized
 * parked session and a durable record share. `undefined` for a row whose agent
 * kind is not one this build knows (the caller logs it).
 *
 * A live or starting row keeps its status: its process may have survived the
 * restart, and the list its machine's daemon sends after its next connect
 * decides (POD-7684). An issue restore writes its tombstones back as `exited`
 * rows (`restoreSessionsOfIssue`): deletion killed their runtime.
 */
export function storedSessionInit(
  r: SessionRow,
  ownerFallback: UserId,
): StoredSessionInit | undefined {
  const kind = AgentKind.safeParse(r.agentKind)
  if (!kind.success) return undefined
  const exitCode = r.status !== 'exited' ? null : r.exitCode
  return {
    sessionId: r.id,
    ownerUserId: r.ownerUserId ?? ownerFallback,
    agentKind: kind.data,
    cwd: r.cwd,
    title: r.title,
    origin:
      r.originKind === 'resume'
        ? { kind: 'resume', conversationId: r.conversationId ?? '' }
        : { kind: 'spawn' },
    createdAt: r.createdAt,
    geometry: { ...(r.geometry ?? { cols: 80, rows: 24 }) },
    machineId: r.machineId,
    durableLabel: r.durableLabel,
    lastActiveAt: r.lastActiveAt,
    ...(r.finalActivityAt ? { finalActivityAt: r.finalActivityAt } : {}),
    ...(r.finalTurnFinishedAt ? { finalTurnFinishedAt: r.finalTurnFinishedAt } : {}),
    ...(r.finalState ? { finalState: r.finalState } : {}),
    ...(r.startsWithPrompt ? { startsWithPrompt: true } : {}),
    ...(r.workingMsTotal != null ? { workingMsTotal: r.workingMsTotal } : {}),
    lastResumedAt: r.lastResumedAt,
    status: r.status,
    exitCode: exitCode ?? undefined,
    ...(exitCode === -1 && r.spawnFailure ? { spawnFailure: r.spawnFailure } : {}),
    ...(r.name ? { name: r.name } : {}),
    // Survives a restart — otherwise a reboot would forget that the USER named this
    // session and the next agent title would sail straight through (#490).
    ...(r.name && r.nameSource ? { nameSource: r.nameSource } : {}),
    ...(r.agentState ? { agentState: r.agentState } : {}),
    ...(r.agentStateLive === true ? { agentStateLive: true } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
    /**
     * THE RUNTIME REQUEST SURVIVES THE RESTART (POD-3081). Without this line
     * the columns are written and never read back, which is worse than not
     * having them: a reconfigured session comes back displaying the model it
     * was LAUNCHED with while its driver — whose own journal did survive —
     * goes on answering as the one it was configured to. That is the
     * requested-vs-observed split saying the thing it exists to prevent.
     *
     * Absent on the row = never configured, which is different from
     * "configured back to the launch value" and must stay different.
     */
    ...(r.requestedModel ? { requestedModel: r.requestedModel } : {}),
    ...(r.requestedEffort ? { requestedEffort: r.requestedEffort } : {}),
    ...(r.accountId ? { accountId: r.accountId } : {}),
    ...(r.credentialId ? { credentialId: r.credentialId } : {}),
    ...(r.effectiveAuth ? { effectiveAuth: r.effectiveAuth } : {}),
    ...(r.credentialMismatch ? { credentialMismatch: r.credentialMismatch } : {}),
    ...(r.loginHarness ? { loginHarness: r.loginHarness } : {}),
    ...(r.spawnedBy ? { spawnedBy: r.spawnedBy } : {}),
    // The pair survives a restart. Absent on the row = none was ever recorded
    // (a session from before the columns existed); it is not reconstructed here
    // from ownerUserId or spawnedBy, which would invent one.
    ...(r.delegation ? { delegation: r.delegation } : {}),
    ...(r.createdBy ? { createdBy: r.createdBy } : {}),
    ...(r.issueId ? { issueId: r.issueId } : {}),
    ...(r.refIssueId ? { refIssueId: r.refIssueId } : {}),
    ...(r.refLetter ? { refLetter: r.refLetter } : {}),
    ...(r.refDraft != null ? { refDraft: r.refDraft } : {}),
    ...(r.workflowRunId ? { workflowRunId: r.workflowRunId } : {}),
    ...(r.workflowStepId ? { workflowStepId: r.workflowStepId } : {}),
    ...(r.agentProfileId ? { agentProfileId: r.agentProfileId } : {}),
    archived: r.archived,
    ...(r.concertmaster ? { concertmaster: true } : {}),
    ...(r.historyState ? { historyState: r.historyState } : {}),
    ...(r.historyProblem ? { historyProblem: r.historyProblem } : {}),
    // The lock survives a restart (POD-7671): an unchanged title is not reported again.
    ...(r.titleLocked ? { titleLocked: true } : {}),
    stoppedAt: r.stoppedAt ?? null,
    stopReason: r.stopReason ?? null,
    ...(r.lifecycle ? { lifecycle: r.lifecycle } : {}),
    ...(parseWorkState(r.workState) ? { workState: parseWorkState(r.workState) } : {}),
    ...(r.resumeKind && r.resumeValue
      ? { resume: { kind: r.resumeKind, value: r.resumeValue } }
      : {}),
    /**
     * THE FIX THIS COLUMN EXISTS FOR (POD-2290 round 2). A boot restore holds a
     * persisted live/starting row with no daemon bound until one rebinds, and
     * such a row with no driver family is exactly where the panel falls
     * back to "assume a terminal" — the original bug's screen, driven live by
     * the reviewer with the daemon held down. `driverId` is deliberately NOT
     * restored beside it: that one names a live handle, and this row has none
     * until a daemon rebinds.
     */
    ...(r.selectedDriverId ? { selectedDriverId: r.selectedDriverId } : {}),
    ...(r.requestedDriverId ? { requestedDriverId: r.requestedDriverId } : {}),
    ...(r.boundDriverId ? { boundDriverId: r.boundDriverId } : {}),
    ...(r.boundDriverCapabilities ? { boundDriverCapabilities: r.boundDriverCapabilities } : {}),
    // What a daemon last reported and the transcript tail last showed (POD-6764).
    // They describe the session until it starts again, when a bind and the
    // tail's seed window state them afresh.
    ...(r.agentColor ? { agentColor: r.agentColor } : {}),
    ...(r.observedModel ? { observedModel: r.observedModel } : {}),
    ...(r.observedEffort ? { observedEffort: r.observedEffort } : {}),
    ...(r.observedMode ? { observedMode: r.observedMode } : {}),
    ...(r.launchPosture ? { launchPosture: r.launchPosture } : {}),
    ...(r.handoffTargetMachineId ? { handoffTargetMachineId: r.handoffTargetMachineId } : {}),
    // Passed through, never defaulted: a row from before this column exists
    // makes no claim about whether its launch ever had a conversation, and
    // inventing `'never'` for it would authorize discarding one.
    ...(r.conversationBinding ? { conversationBinding: r.conversationBinding } : {}),
  }
}

/** Has this launch PROVABLY never had a native conversation (POD-2392)? */
export function isNeverBound(
  d: Pick<SessionDurableFields, 'conversationBinding' | 'resume'>,
): boolean {
  return d.conversationBinding === 'never' && d.resume === undefined
}

/** Record that this launch has a native conversation. One-way: never writes `'never'`. */
export function markConversationBound(d: Pick<SessionDurableFields, 'conversationBinding'>): void {
  d.conversationBinding = 'bound'
}

/**
 * THE wire projection of a session's shared facts (S6): identity and durable
 * state (the live object's or a draft's).
 *
 * EVERY INPUT IS STORED (POD-6764). Nothing here reads a terminal or a bound
 * driver handle, so a record read from the database and a session running in
 * this process project the same value, and the record can be built by any
 * process by id. What only a running process knows (who controls the terminal
 * and at what size, busy, gated requests, last input time, context use, how
 * many clients watch) is not a record field: clients read it from the
 * `session.terminalState` and `session.condition` topics and the presence room.
 */
export function projectSessionMeta(s: SessionIdentity, d: SessionDurableFields): SessionMeta {
  // BOUND WINS OVER SELECTED, and both beat nothing (POD-2290). The selection
  // is what the daemon decided before it started the harness; the binding is
  // what it ended up with. They agree on every path that works, and where
  // they can differ — a launch that failed and fell back — the one that
  // describes a running session has to win.
  // The binding is the STORED one: what a daemon last bound, written with the
  // bind. A server restart does not change the daemon's binding, and the live
  // handle (`Session.driverId`) stays server-side routing state.
  const driverId = d.boundDriverId
  const configureFields = d.boundDriverCapabilities?.configureFields
  const attachKinds = d.boundDriverCapabilities?.attachKinds
  const driverFamily = driverFamilyForId(driverId ?? d.selectedDriverId ?? '')
  return {
    sessionId: s.sessionId,
    agentKind: s.agentKind,
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.accountId ? { accountId: s.accountId } : {}),
    ...(d.credentialId ? { credentialId: d.credentialId } : {}),
    title: d.title,
    ...(d.name ? { name: d.name } : {}),
    ...(d.name && d.nameSource ? { nameSource: d.nameSource } : {}),
    cwd: d.cwd,
    status: d.status,
    ...(d.exitCode !== undefined ? { exitCode: d.exitCode } : {}),
    ...(d.spawnFailure ? { spawnFailure: d.spawnFailure } : {}),
    ...(d.agentState ? { agentState: d.agentState } : {}),
    createdAt: s.createdAt,
    lastActiveAt: d.lastActiveAt,
    finalActivityAt: d.finalActivityAt,
    ...(d.finalTurnFinishedAt ? { finalTurnFinishedAt: d.finalTurnFinishedAt } : {}),
    ...(d.finalState ? { finalState: d.finalState } : {}),
    ...(d.startsWithPrompt ? { startsWithPrompt: true } : {}),
    origin: s.origin,
    archived: d.archived,
    ...(d.stoppedAt ? { stoppedAt: d.stoppedAt } : {}),
    ...(d.stopReason ? { stopReason: d.stopReason } : {}),
    machineId: d.machineId,
    ...(d.workState ? { workState: d.workState } : {}),
    ...lifecycleWire(d.lifecycle),
    ...(d.resume ? { resumable: true, resume: d.resume } : {}),
    // ONLY when proven. A recovery surface reads this to offer starting the
    // agent again instead of removing the row, so its absence has to stay the
    // safe answer for every session whose history we cannot vouch for.
    ...(isNeverBound(d) ? { neverBound: true as const } : {}),
    ...(d.transcriptAvailable ? { transcriptAvailable: true } : {}),
    ...(d.agentColor ? { agentColor: d.agentColor } : {}),
    ...(d.observedModel ? { observedModel: d.observedModel } : {}),
    ...(d.observedEffort ? { observedEffort: d.observedEffort } : {}),
    ...(d.observedMode ? { observedMode: d.observedMode } : {}),
    ...(d.launchPosture ? { launchPosture: structuredClone(d.launchPosture) } : {}),
    ...(d.requestedModel ? { requestedModel: d.requestedModel } : {}),
    ...(d.requestedEffort ? { requestedEffort: d.requestedEffort } : {}),
    ...(d.effectiveAuth ? { effectiveAuth: d.effectiveAuth } : {}),
    ...(d.credentialMismatch ? { credentialMismatch: d.credentialMismatch } : {}),
    // POD-3087. Published even when EMPTY, because empty is an answer — "this
    // driver changes nothing" — and a client that could not tell it from
    // "nobody told me" would hide the control on both.
    ...(configureFields ? { configureFields: [...configureFields] } : {}),
    ...(attachKinds ? { attachKinds: [...attachKinds] } : {}),
    ...(d.offer !== undefined ? { offer: d.offer } : {}),
    ...(d.handoffTargetMachineId ? { handoffTargetMachineId: d.handoffTargetMachineId } : {}),
    ...(driverId ? { driverId } : {}),
    ...(d.requestedDriverId ? { requestedDriverId: d.requestedDriverId } : {}),
    // The bound driver's FAMILY, so a client can pick a surface without
    // learning driver ids (POD-2290). Resolved through the manifests — the
    // same lookup the reap guard uses — and omitted when the id is absent or
    // no manifest claims it, because for this field absent means UNKNOWN and
    // every client reads unknown as "assume a terminal".
    //
    // THIS ASSIGNMENT IS ALSO THE ONLY THING KEEPING THE TWO SPELLINGS OF THE
    // TAXONOMY IN SYNC. `DriverFamily` lives in `@podium/harness` beside the
    // manifest axis that declares it; the wire field is a zod enum in
    // `@podium/model`, which may not import harness. Nothing reconciles them
    // except this line, where a `DriverFamily` flows into the enum's type — so
    // a fourth family added to the manifests fails HERE, at typecheck, rather
    // than being silently dropped from every client's view.
    ...(driverFamily ? { driverFamily } : {}),
    ...(d.conversationPodiumId ? { conversationPodiumId: d.conversationPodiumId } : {}),
    ...(s.spawnedBy ? { spawnedBy: s.spawnedBy } : {}),
    // THE ATTRIBUTION PAIR ON THE WIRE (POD-1516). Server-stamped and read-only:
    // it is projected from the durable pair, and nothing a client sends reaches
    // it. Omitted when none was ever recorded — which is the ONLY thing its
    // absence means, because the spawn path always stamps one.
    ...(s.delegation ? { delegation: s.delegation } : {}),
    ...(s.createdBy ? { createdBy: s.createdBy } : {}),
    ...(d.concertmaster ? { concertmaster: true } : {}),
    ...(d.historyState ? { historyState: d.historyState } : {}),
    ...(d.historyProblem ? { historyProblem: d.historyProblem } : {}),
    ...(d.issueId ? { issueId: d.issueId } : {}),
    ...(d.refIssueId ? { refIssueId: d.refIssueId } : {}),
    ...(d.refLetter ? { refLetter: d.refLetter } : {}),
    ...(d.refDraft != null ? { refDraft: d.refDraft } : {}),
    ...(s.workflowRunId ? { workflowRunId: s.workflowRunId } : {}),
    ...(s.workflowStepId ? { workflowStepId: s.workflowStepId } : {}),
    ...(s.agentProfileId ? { agentProfileId: s.agentProfileId } : {}),
  }
}

/**
 * The lifecycle on the wire (POD-6356): each key only when it says something,
 * so a session nobody has edited projects exactly as before. An absent
 * `revision` or `observedRevision` reads as 1.
 */
export function lifecycleWire(l: SessionLifecycleRow): {
  desired?: SessionDesired
  force?: boolean
  revision?: number
  observedRevision?: number
  lifecycleFailure?: SessionLifecycleFailure
} {
  return {
    ...(l.desired ? { desired: l.desired } : {}),
    ...(l.desired && l.force ? { force: true } : {}),
    ...(l.revision !== 1 ? { revision: l.revision } : {}),
    ...(l.observedRevision !== 1 ? { observedRevision: l.observedRevision } : {}),
    ...(l.failure ? { lifecycleFailure: l.failure } : {}),
  }
}
