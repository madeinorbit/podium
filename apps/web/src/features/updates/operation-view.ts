/**
 * THE PANEL AS A PURE FUNCTION OF THE OPERATION (POD-2102, spec §6).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS FILE IS FOR
 * ---------------------------------------------------------------------------
 *
 * The client is a RENDERER of the operation (P2). Everything the panel shows
 * while an update is running — which step is current, how far it got, whether it
 * is alive, what failed — is read out of the operation object the server serves
 * verbatim. Nothing here recomputes progress, and nothing here fabricates a
 * state the server did not report; that habit is what gave the old dialog three
 * competing progress numbers for one panel (spec §1.2).
 *
 * The one thing a surface DOES compute locally is P5's local fact: "is my own
 * build still behind the target, and can I do something about it?" That arrives
 * as `local`, and it is the only input that differs between two tabs looking at
 * the same operation.
 *
 * ---------------------------------------------------------------------------
 * THE FROZEN CONTRACT, FROM THE RENDERER'S SIDE (P8)
 * ---------------------------------------------------------------------------
 *
 * This bundle is swapped DURING the operation it is drawing, so it will be
 * handed operations from a newer server: steps whose ids it has never heard of,
 * error codes that did not exist when it shipped, extra fields everywhere. So:
 *
 *  - step ids are never switched on. `prepare | machines | server | web` are the
 *    update kind's contract, but the checklist is built from whatever steps the
 *    operation carries, in order, using `title` for presentation and falling
 *    back to the id when a title is absent.
 *  - error codes are open strings. A known code gets §7's three-layer copy; an
 *    unknown one degrades to the server's own message plus a generic next
 *    action, never to a blank panel.
 *  - absent is never an error: an operation with no `steps`, no `updatedAt` and
 *    no `error` still renders.
 */
import type {
  AwaitingAsk,
  Operation,
  OperationError,
  OperationStep,
  UpdateTarget,
} from '@podium/protocol'
import { isDevChannelVersion } from '@podium/protocol/update-dev-version'
import type { IndicatorState } from './indicator-state'
import {
  describeUpdateFailure,
  machineFailureCopy,
  type Place,
  UNTRANSLATED_FAILURE_MESSAGE,
  type UpdateView,
} from './update-view'

/** The four surfaces, same vocabulary the offer copy already uses. */
export type UpdateSurface = 'web' | 'desktop-all-in-one' | 'desktop-remote' | 'mobile'

/**
 * A heartbeat older than this reads as "stopped", not as "working" (P4).
 *
 * Well under the engine's own stall deadline — §7's `stalled` copy talks in
 * minutes — so the user can tell a slow step from a stuck one long before the
 * engine gives up on it. But not much under: the first drive against a live
 * engine had `prepare` packing a bundle for a minute without a single progress
 * report, and a twenty-second threshold called that stuck while it was plainly
 * working. Crying wolf on every quiet build is the same failure as saying
 * nothing — the user still cannot tell the two apart.
 */
export const STALE_AFTER_MS = 60_000

/** How long a finished panel stays up before collapsing to the indicator (§6.2.4). */
export const DONE_COLLAPSE_MS = 6_000

export type PanelState =
  | 'none'
  | 'offer'
  | 'running'
  | 'waiting-you'
  | 'waiting-elsewhere'
  | 'done'
  | 'failed'

export type StepRowState = 'done' | 'current' | 'stalled' | 'pending' | 'failed'

export interface StepRow {
  id: string
  title: string
  state: StepRowState
  /** "1 of 3 · vmi3407763 downloading 62%" — always says what it is doing, never a bare bar. */
  substatus?: string
  /** A real percentage reported by the named place, never a step-count estimate. */
  percent?: number
}

export type PrimaryActionKind =
  | 'start'
  | 'retry'
  | 'reload'
  | 'restart-app'
  | 'install-desktop'
  | 'check'

export interface PrimaryAction {
  kind: PrimaryActionKind
  label: string
  pendingLabel: string
  /** What pressing it will do to the user's world, in their words (§6.2.3). */
  consequence?: string
}

export interface ErrorPresentation {
  /** What happened, in place language. */
  message: string
  /** The ONE next action. */
  nextAction: string
  /** Collapsed technical detail, copyable, carrying the operation id (P7). */
  detail?: string
}

/**
 * What the collapsed toolbar affordance shows (§6.1). DECLARED IN ITS OWN LEAF
 * MODULE (`./indicator-state`) and re-exported here, because the status strip
 * needs this type on the eager path and must not reach into this file to get it
 * (POD-2190) — see that module for why a type-only import was not protection
 * enough.
 */
export type { IndicatorState } from './indicator-state'

export interface UpdatePanelView {
  state: PanelState
  title: string
  subtitle?: string
  operationId?: string
  version?: string
  channel?: 'stable' | 'edge' | 'dev'
  commits?: UpdateTarget['commits']
  commitCount?: number
  branch?: string
  impactSummary?: { label: string; kind: 'interrupts' | 'background' | 'data' | 'needs-you' }[]
  dismiss?: { label: string; primary?: boolean; hint?: string }
  /** Freshness in the footer; elapsed running time stays in the subtitle. */
  freshness?: string
  /** The plan, in order. Empty for an offer (no operation exists yet). */
  steps: StepRow[]
  /** "Step 2 of 4" — honest because the steps are the plan's own named steps. */
  stepPosition?: { current: number; total: number }
  /** Offer only: the place-language rows the old dialog already got right. */
  places?: Place[]
  notes?: { summary?: string; url?: string }
  /** Why this update is not optional, when it is not. */
  reason?: string
  /** "Running for 40 s" / "No progress for 2 min" — never ambiguous (P4). */
  liveness?: string
  primary?: PrimaryAction
  /** Requests cancellation; the server owns the reversibility verdict (§3.2). */
  cancel?: { label: string; operationId: string }
  error?: ErrorPresentation
  /** A sentence about the last thing the user tried that the server declined (e.g. cancel). */
  note?: string
  /** Asks this surface cannot act on, rendered honestly (P5). */
  awaitingElsewhere: string[]
  /** Deferred-place truth: transient reconnects and permanent host-local repair blockers. */
  deferredNote?: string
  indicator: IndicatorState
  indicatorLabel: string
}

export interface LocalFacts {
  /**
   * Is the build running THIS surface behind the operation's target? The one
   * locally-computed fact in the whole panel (P5/§3.5).
   */
  behind: boolean
  /** Can this surface reload itself? (A page can; a headless embedder cannot.) */
  canReload: boolean
  /** Is this surface the desktop shell, with a signed update it may install? */
  canInstallDesktop: boolean
  /**
   * The desktop shell has not yet answered whether a newer build of ITSELF exists. Until it
   * does, a finished update is not "done" for this surface (POD-7823).
   */
  appCheckPending?: boolean
}

export interface DesktopInstallProgress {
  phase: 'downloading' | 'installing'
  percent?: number
}

/**
 * A rejection from an action this panel dispatched — a refused `updates.start`,
 * a shell `installUpdate` that failed. It is NOT part of the operation, and
 * that is exactly why it is here: before this, a rejected `installUpdate`
 * vanished into `runAction`'s try/finally and the user saw a spinner stop
 * (retired POD-2091).
 */
export interface ActionError {
  code?: string
  message?: string
  detail?: string
}

export interface OperationViewInput {
  /** `undefined` until read; `null` is the server's ordinary "none" answer. */
  operation: Operation | null | undefined
  /** The offer surface, when no operation exists yet (§6.2.1). */
  offer: UpdateView | null
  local: LocalFacts
  surface: UpdateSurface
  /** Render clock. Injected, so liveness is testable without a timer. */
  now: number
  desktopProgress?: DesktopInstallProgress
  actionError?: ActionError
  /** A refusal sentence from the last declined action (see {@link cancelRefusalSentence}). */
  note?: string
  /**
   * A failed operation the user already dismissed. The panel collapses, but the
   * indicator keeps the warning until a new operation replaces it — a failure
   * is never allowed to evaporate (§6.2.5).
   */
  acknowledgedFailureId?: string
}

const TERMINAL: ReadonlySet<string> = new Set(['done', 'failed', 'canceled'])

export function isOperationTerminal(operation: Operation | null | undefined): boolean {
  return operation !== null && operation !== undefined && TERMINAL.has(operation.state)
}

/**
 * Is this operation still worth polling at one second? Used by the state hook to
 * pick its cadence, and defined here so "active" means one thing in the app.
 */
export function isOperationActive(operation: Operation | null | undefined): boolean {
  return operation !== null && operation !== undefined && !TERMINAL.has(operation.state)
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  return `${Math.round(minutes / 6) / 10} h`
}

function operationTarget(operation: Operation): Partial<UpdateTarget> | undefined {
  const target = (operation.details as { target?: unknown } | undefined)?.target
  return target && typeof target === 'object' ? (target as Partial<UpdateTarget>) : undefined
}

function displayVersion(version: string): string {
  return version.startsWith('dev+') ? version : (version.split('+')[0] ?? version)
}

function channelFor(version: string): 'stable' | 'edge' | 'dev' {
  return isDevChannelVersion(version) ? 'dev' : version.includes('-edge.') ? 'edge' : 'stable'
}

function offerSubtitle(
  offer: Extract<UpdateView, { state: 'available' | 'required' }>,
): string | undefined {
  const parts = offer.runningVersion ? [`You're on ${displayVersion(offer.runningVersion)}`] : []
  if (channelFor(offer.version) === 'dev') {
    const count = offer.commitCount ?? offer.commits?.length
    if (count !== undefined)
      parts.push(
        `${count} new ${count === 1 ? 'commit' : 'commits'}${offer.branch ? ` on ${offer.branch}` : ''}`,
      )
    else if (offer.branch) parts.push(offer.branch)
  } else if (offer.releasedAt) {
    const date = new Date(offer.releasedAt)
    if (Number.isFinite(date.getTime()))
      parts.push(
        `released ${new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(date)}`,
      )
  }
  return parts.join(' · ') || offer.restartNote
}

function impactSummary(
  offer: Extract<UpdateView, { state: 'available' | 'required' }>,
): NonNullable<UpdatePanelView['impactSummary']> {
  const summary: NonNullable<UpdatePanelView['impactSummary']> = []
  if (offer.places.some((p) => p.kind === 'server'))
    summary.push({ label: 'Server restarts', kind: 'interrupts' })
  if (offer.machineCount)
    summary.push({
      label: `${offer.machineCount} ${offer.machineCount === 1 ? 'machine' : 'machines'}`,
      kind: 'background',
    })
  else if (offer.places.some((p) => p.kind === 'machines'))
    summary.push({ label: 'Machines update', kind: 'background' })
  if (offer.places.some((p) => p.kind === 'database'))
    summary.push({ label: 'Database migrates', kind: 'data' })
  if (summary.length === 0) {
    for (const place of offer.places)
      summary.push({
        label: `${place.label} ${place.kind === 'phone' ? 'needs a reload' : 'updates'}`,
        kind: place.impact ?? 'background',
      })
  }
  return summary
}

function stepTitle(step: OperationStep): string {
  return step.title ?? step.id
}

/**
 * The one place a place row becomes a sentence. `state` is the kind's own
 * vocabulary (`downloading`, `restarting`, …) and is printed as it arrives:
 * a renderer that only knew a closed list would go silent on the first new one.
 */
function realPercent(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined
}

function placeLine(place: {
  name?: string
  state?: string
  percent?: number
  detail?: string
}): string | undefined {
  const name = place.name ?? place.detail
  const state = place.state
  if (state === 'cannot-take-delivery') {
    const subject = place.name ?? 'Machine'
    const reason = place.detail ? `: ${place.detail}` : ''
    return `${subject} cannot take delivery${reason}`
  }
  const percent =
    realPercent(place.percent) !== undefined ? ` ${Math.round(place.percent ?? 0)}%` : ''
  if (name && state) return `${name} ${state}${percent}`
  if (name) return name
  if (state) return `${state}${percent}`
  return undefined
}

/**
 * THE KIND'S VOCABULARY, READ WHERE THE KIND WRITES IT (POD-2171).
 *
 * Place states are the kind's open vocabulary, not a frozen contract like step
 * ids, so a filter that switches on them owes its reader a source. This one is
 * `projectMachines` and `reconcileUpdateOperation` in
 * `apps/server/src/modules/updates/operation.ts`: the update kind writes
 * `current`, `restarting`, `offline` and `pending`, plus the raw convergence
 * words a daemon reports (`granted`, `downloading`, `rejected`, `stuck`).
 *
 * It never writes `done` — that word appears only in §3.1's illustrative
 * payload — and the previous filter excluded exactly that word, so a machine
 * that had FINISHED (`current`) matched "moving" as readily as one still
 * downloading, and the step line named the wrong machine for the whole of the
 * other's download. `done` stays listed as converged anyway: reading a word the
 * spec prints costs nothing and is what the frozen-contract law asks of a
 * reader (P8).
 *
 * Only the two ends of the vocabulary are named. Everything else — including a
 * word this bundle has never heard of — counts as movement, because a new place
 * state is overwhelmingly a new phase, and ranking it below `pending` would
 * make the panel go quiet exactly when the kind learned to say more.
 */
const PLACE_CONVERGED: ReadonlySet<string> = new Set(['current', 'done', 'cannot-take-delivery'])
const PLACE_RESTING: ReadonlySet<string> = new Set(['pending', 'offline'])
const PLACE_VERDICT: ReadonlySet<string> = new Set(['rejected', 'stuck'])

/** The place a human wants named: the one actually moving, else the first one left. */
function interestingPlace(step: OperationStep) {
  const places = step.places ?? []
  const left = places.filter(
    (place) => place.state === undefined || !PLACE_CONVERGED.has(place.state),
  )
  const moving = left.find(
    (place) =>
      place.state !== undefined &&
      !PLACE_RESTING.has(place.state) &&
      !PLACE_VERDICT.has(place.state),
  )
  // Nothing is moving, so the machine that said why is the news — and on a
  // stalled or failed step it is the only place a machine gets named at all.
  const verdict = left.find((place) => place.state !== undefined && PLACE_VERDICT.has(place.state))
  return moving ?? verdict ?? left[0] ?? places[0]
}

function substatusFor(step: OperationStep): string | undefined {
  const parts: string[] = []
  if (step.progress && Number.isFinite(step.progress.total) && step.progress.total > 0) {
    parts.push(`${step.progress.done} of ${step.progress.total}`)
  }
  const place = placeLine(interestingPlace(step) ?? {})
  if (place) parts.push(place)
  if (step.detail) parts.push(step.detail)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function rowState(step: OperationStep): StepRowState {
  switch (step.state) {
    case 'done':
      return 'done'
    case 'running':
      return 'current'
    case 'stalled':
      return 'stalled'
    case 'failed':
      return 'failed'
    default:
      return 'pending'
  }
}

/**
 * The checklist. `skipped` steps are dropped rather than dimmed: the plan is
 * "what this update does", and a step that does not apply was never part of it
 * (§3.1) — showing it as skipped noise is what the plan-as-plan model replaced.
 */
export function stepRows(operation: Operation): StepRow[] {
  return (operation.steps ?? [])
    .filter((step) => step.state !== 'skipped')
    .map((step) => {
      const substatus = substatusFor(step)
      const percent = interestingPlace(step)?.percent
      return {
        id: step.id,
        title: stepTitle(step),
        state: rowState(step),
        ...(substatus ? { substatus } : {}),
        ...(realPercent(percent) !== undefined &&
        (step.state === 'running' || step.state === 'stalled')
          ? { percent }
          : {}),
      }
    })
}

function currentStep(operation: Operation): OperationStep | undefined {
  const steps = (operation.steps ?? []).filter((step) => step.state !== 'skipped')
  return (
    steps.find((step) => step.state === 'running' || step.state === 'stalled') ??
    steps.find((step) => step.state === 'failed') ??
    steps.find((step) => step.state === 'pending')
  )
}

function stepPositionOf(rows: StepRow[]): { current: number; total: number } | undefined {
  if (rows.length === 0) return undefined
  const index = rows.findIndex((row) => row.state !== 'done')
  return { current: index === -1 ? rows.length : index + 1, total: rows.length }
}

/**
 * The liveness line (P4). Two readings, and the difference between them is the
 * whole point: a step that stamped progress recently is WORKING and says how
 * long it has been at it; one that has not is STUCK and says how long it has
 * been silent. A bar that cannot tell you which is banned by §6.3.
 */
function livenessLine(operation: Operation, step: OperationStep | undefined, now: number): string {
  const lastProgress = step?.lastProgressAt ?? operation.updatedAt
  const silentFor = lastProgress === undefined ? undefined : now - lastProgress
  const stale =
    step?.state === 'stalled' || (silentFor !== undefined && silentFor >= STALE_AFTER_MS)
  if (stale && silentFor !== undefined) return `No progress for ${formatDuration(silentFor)}`
  const startedAt = step?.startedAt ?? operation.startedAt
  if (startedAt !== undefined) return `Running for ${formatDuration(now - startedAt)}`
  return 'Working…'
}

/**
 * An ask, as a sentence for somebody who is NOT the one who can act on it.
 *
 * `required` picks which field: a required ask gates correctness, and the
 * server writes its `detail` for the onlooker ("Finish this in Podium Desktop
 * on ludovico"), which is exactly what this surface needs to say. A voluntary
 * ask's detail is written for the ACTOR ("Takes about 2 seconds") and
 * would be a lie here, so its `title` is used instead.
 */
function askLine(ask: AwaitingAsk): string {
  const chosen = ask.required ? (ask.detail ?? ask.title) : (ask.title ?? ask.detail)
  const parts = [chosen ?? ask.id]
  if (ask.place && !parts[0]?.includes(ask.place)) parts.push(`on ${ask.place}`)
  return parts.join(' ')
}

/**
 * Asks that belong to somebody else's surface. Rendered as sentences, never as
 * buttons: a browser tab does not restart a person's desktop app (P5).
 */
function elsewhereAsks(operation: Operation, surface: UpdateSurface): string[] {
  return (operation.awaiting ?? [])
    .filter((ask) => ask.surface !== undefined && ask.surface !== surface)
    .map(askLine)
}

function deferredSubject(deferred: readonly { name?: string }[]): string {
  const names = deferred.flatMap((place) => (place.name ? [place.name] : []))
  // Names only when every place has one: a partial list would hide the unnamed.
  if (names.length === deferred.length && names.length <= 3) return names.join(', ')
  return deferred.length + ' machine' + (deferred.length === 1 ? '' : 's')
}

function deferredNote(operation: Operation): string | undefined {
  const deferred = operation.deferred ?? []
  if (deferred.length === 0) return undefined
  const legacy = deferred.filter((place) => place.reason === 'legacy-instance-trust')
  /**
   * THE RELEASE THESE MACHINES WERE WAITING FOR IS GONE (POD-3040).
   *
   * Retention is finite, so a machine that slept through a newer publish is no
   * longer waiting for anything this operation can deliver. "Will update when
   * it reconnects" would be a reassurance about work that cannot happen, so it
   * gets its own sentence — and one that says the machine is not stranded.
   */
  const gone = deferred.filter(
    (place) => place.reason === 'target-superseded' || place.reason === 'target-unavailable',
  )
  const reconnecting = deferred.filter(
    (place) => place.reason !== 'legacy-instance-trust' && !gone.includes(place),
  )
  const notes: string[] = []
  if (legacy.length > 0) {
    const subject = deferredSubject(legacy)
    notes.push(
      subject +
        (legacy.length === 1 ? ' needs' : ' need') +
        ' a manual fix before ' +
        (legacy.length === 1 ? 'it' : 'they') +
        " can take development updates. Reconnecting won't fix it. " +
        'Run scripts/repair-stranded-update.sh there, as described in ' +
        'docs/updating-a-dev-instance.md.',
    )
  }
  if (gone.length > 0) {
    const subject = deferredSubject(gone)
    const superseded = gone.some((place) => place.reason === 'target-superseded')
    notes.push(
      subject +
        " did not come back before this update's package was " +
        (superseded ? 'replaced by a newer one' : 'withdrawn') +
        '. ' +
        (gone.length === 1 ? 'It' : 'They') +
        ' will take the current update instead.',
    )
  }
  if (reconnecting.length > 0) {
    const subject = deferredSubject(reconnecting)
    const one = reconnecting.length === 1
    // Only a running update takes a returning machine along. After it a person starts the next one
    // (POD-9581): the server never updates a machine on its own.
    notes.push(
      subject +
        (TERMINAL.has(operation.state)
          ? `${one ? ' was' : ' were'} offline. Once ${one ? 'it is' : 'they are'} back, update ` +
            `${one ? 'it' : 'them'} under Settings → Updates.`
          : ` will update when ${one ? 'it reconnects' : 'they reconnect'}.`),
    )
  }
  return notes.join(' ')
}

/**
 * Who a failure is about, or `undefined` when the operation did not say.
 *
 * `undefined` rather than a fallback string, because the fallback is not one
 * word: "A machine", "This machine" and "Podium" each belong to a particular
 * sentence, and choosing here would put the wrong one in most of them. The copy
 * table picks its own (POD-2241).
 */
function placeSubject(places: readonly string[] | undefined): string | undefined {
  if (!places || places.length === 0) return undefined
  if (places.length <= 2) return places.join(' and ')
  return `${places.length} machines`
}

/**
 * §7's taxonomy: every failure becomes what happened / the one next action /
 * collapsed technical detail. `code` is an open string, so an unrecognized one
 * still produces all three layers — the server's own message becomes layer one
 * and the generic retry becomes layer two.
 *
 * The desktop shell's codes (POD-2135: `debug-build`, `signature-invalid`,
 * `install-failed`, `restart-failed`, `no-pending-update`, `no-update-available`,
 * `update-target-changed`)
 * are in the same kebab-case namespace and are mapped here too, because to the
 * user "the update failed" is one story regardless of which half reported it.
 */
export function presentOperationError(
  error: Pick<OperationError, 'code' | 'message' | 'detail' | 'places'> | ActionError,
  context: { operationId?: string; kind?: string } = {},
): ErrorPresentation {
  const code = error.code ?? ''
  const places = 'places' in error ? error.places : undefined
  const detailLines = [
    error.detail ?? error.message,
    code ? `code: ${code}` : undefined,
    context.operationId ? `operation: ${context.operationId}` : undefined,
  ].filter((line): line is string => typeof line === 'string' && line.length > 0)
  const detail = detailLines.length > 0 ? detailLines.join('\n') : undefined
  const layers = errorCopy(context.kind ?? 'update', code, error.message, places)
  return { ...layers, ...(detail ? { detail } : {}) }
}

function errorCopy(
  kind: string,
  code: string,
  message: string | undefined,
  places: readonly string[] | undefined,
): { message: string; nextAction: string } {
  if (kind !== 'update') {
    return {
      message: message ?? `The ${kind} operation failed.`,
      nextAction: 'Try again, or check the server log.',
    }
  }

  /**
   * EVERY MACHINE FAILURE, FROM THE ONE TABLE (POD-2241).
   *
   * These arms used to be written out here, a second time, in wording that had
   * drifted from `describeUpdateFailure`'s — which is how the same refusal came
   * to read one way on the ActionError path and another on the operation path.
   * One table now serves both, keyed by the code the shared classifier
   * produces, and TypeScript reds `update-view.ts` when a code arrives with no
   * sentence for the human.
   *
   * Consulted BEFORE the switch so a machine code can never be answered twice.
   */
  const machine = machineFailureCopy(code, placeSubject(places))
  if (machine) return machine

  switch (code) {
    case 'server-did-not-reach-target':
      return {
        message: 'The server restarted but came back on its old version. Nothing else was changed.',
        nextAction: 'Try again, or check the server log.',
      }
    case 'web-build-failed':
      return {
        message:
          'The app rebuild failed on the server. Machines that already updated stay updated.',
        nextAction: 'Try again.',
      }
    case 'stalled':
      return {
        message: message ?? 'The update stopped making progress. Podium retried once.',
        nextAction: 'Try again, or cancel.',
      }
    case 'preparation-failed':
      // The SERVER's sentence, verbatim when it has one. §7's template — "The
      // server couldn't prepare this update: <public reason>" — is what the
      // server already writes, so wrapping it again produced the sentence
      // twice in one line, which is what a real failed pack showed on the
      // first drive against a live engine.
      return {
        message: message ?? "The server couldn't prepare this update.",
        nextAction: 'Try again once the reason above is resolved.',
      }
    // The desktop shell's half of the taxonomy (POD-2135).
    case 'desktop-bridge-incompatible':
      return {
        message: message ?? 'This Podium server needs a newer desktop shell.',
        nextAction: 'Update Podium Desktop before continuing.',
      }
    case 'debug-build':
      return {
        message: 'Desktop updates are turned off in this development build.',
        nextAction: 'Install a released build of Podium Desktop to update it.',
      }
    case 'invalid-update-channel':
      return {
        message: message ?? 'Podium received an unsupported desktop update channel.',
        nextAction: 'Report this as a Podium bug.',
      }
    case 'updater-unavailable':
      return {
        message: message ?? 'Podium could not start the desktop update checker.',
        nextAction: 'Restart Podium, then check again.',
      }
    case 'no-release-on-channel':
      return {
        message: message ?? 'Nothing has been published on this update channel yet.',
        nextAction: 'Choose a different release channel.',
      }
    case 'network-unreachable':
      return {
        message: message ?? 'Podium could not reach the desktop update channel.',
        nextAction: "Check this machine's internet connection, then check again.",
      }
    case 'update-check-failed':
      return {
        message: message ?? 'Podium could not read this channel’s desktop release information.',
        nextAction: 'Ask the release publisher to check the desktop manifest.',
      }
    case 'signature-invalid':
      return {
        message: "The desktop update couldn't be verified, so Podium refused to install it.",
        nextAction: 'Try again; if it keeps failing, download Podium again from the release page.',
      }
    case 'install-failed':
      return {
        message: "Podium couldn't install the desktop update.",
        nextAction: 'Try again, and check this machine has free disk space.',
      }
    case 'restart-failed':
      return {
        message: 'The desktop update installed, but Podium could not restart itself.',
        nextAction: 'Quit Podium and open it again to finish.',
      }
    case 'no-pending-update':
    case 'no-update-available':
      return {
        message: 'There is no desktop update ready to install.',
        nextAction: 'Check for updates again.',
      }
    case 'update-target-changed':
      return {
        message: message ?? 'The desktop update channel changed while this operation was running.',
        nextAction: 'Check for updates again before installing.',
      }
    default: {
      // NO CODE, OR ONE THIS BUNDLE PREDATES. Two chances before the generic
      // sentence: first `describeUpdateFailure`, which holds the accumulated
      // knowledge about what a raw delivery sentence means (dirty checkout,
      // unsupported platform, unreachable source); then, when it recognized
      // nothing, the SERVER'S OWN message — a §7 error carries a user-facing
      // sentence, and a bundle that predates the code still owes the user that
      // sentence rather than a shrug.
      const described = describeUpdateFailure(message, places?.[0])
      const translated = described.message !== UNTRANSLATED_FAILURE_MESSAGE
      return {
        message: translated ? described.message : (message ?? described.message),
        nextAction: described.guidance,
      }
    }
  }
}

/**
 * WHY CANCEL IS ALWAYS OFFERED WHILE THE OPERATION RUNS.
 *
 * Reversibility is a property of the KIND's step runners and deliberately does
 * not ride the wire (`OperationDefinition.runners[].reversible`, server-side).
 * The renderer therefore cannot pre-compute whether cancel is allowed — and the
 * engine already answers that question the right way round: `operations.cancel`
 * RETURNS a typed refusal rather than throwing, precisely so the panel can say
 * "this can't be canceled now, it will finish or fail" (§3.2, operations/trpc).
 *
 * So the button is offered, and the refusal becomes a sentence. The alternative
 * — hiding it on a guess — is how you get a user hunting for a button that the
 * design says exists.
 */
export function cancelRefusalSentence(
  refused: 'not-found' | 'already-finished' | 'irreversible' | string,
  step?: string,
): string {
  if (refused === 'already-finished') return 'This update already finished.'
  if (refused === 'not-found') return 'This update is no longer running.'
  return step
    ? `This update can't be canceled while it is ${step}. It will finish or fail.`
    : "This update can't be canceled now. It will finish or fail."
}

function localAction(input: OperationViewInput): PrimaryAction | undefined {
  if (input.local.canInstallDesktop) {
    return {
      kind: 'install-desktop',
      label: 'Restart Podium',
      pendingLabel: 'Installing…',
      consequence: 'Installs the update and restarts Podium. Your sessions keep running.',
    }
  }
  if (input.local.canReload) {
    return {
      kind: 'reload',
      label: 'Reload',
      pendingLabel: 'Reloading…',
      consequence: 'Takes about 2 seconds. Your sessions keep running.',
    }
  }
  return undefined
}

function offerView(input: OperationViewInput): UpdatePanelView {
  const offer = input.offer
  if (!offer) return noneView()

  /**
   * The two answers a MANUAL check produces. Neither carries an indicator: the
   * user opened this themselves and an "everything is fine" dot living in the
   * toolbar forever is exactly the noise §6.1 removed. The panel says its
   * sentence and collapses.
   */
  if (offer.state === 'checking') {
    return {
      ...noneView(),
      state: 'offer',
      title: 'Checking for updates…',
      subtitle: 'Asking your server and machines.',
    }
  }
  if (offer.state === 'current') {
    return {
      ...noneView(),
      state: 'done',
      title: 'Podium is up to date',
      subtitle: `Version ${offer.version} is the latest.`,
      version: offer.version,
    }
  }
  if (offer.state === 'blocked') {
    return {
      state: 'offer',
      title: 'Manual fix needed',
      subtitle: offer.blockedNote,
      version: offer.version,
      steps: [],
      awaitingElsewhere: [],
      indicator: 'attention',
      indicatorLabel: 'Manual fix needed',
    }
  }
  if (offer.state === 'local-stale') {
    const primary = localAction(input)
    return {
      state: 'waiting-you',
      title: finishTitle(primary),
      subtitle: staleSubtitle(primary),
      version: offer.version,
      steps: [],
      ...(offer.notes ? { notes: offer.notes } : {}),
      ...(primary ? { primary } : {}),
      awaitingElsewhere: [],
      indicator: 'attention',
      indicatorLabel:
        primary?.kind === 'install-desktop' ? 'Restart to finish' : 'Reload to finish',
    }
  }
  if (offer.state !== 'available' && offer.state !== 'required') return noneView()
  const primary: PrimaryAction = {
    kind: 'start',
    label: 'Update now',
    pendingLabel: 'Starting…',
  }
  return {
    state: 'offer',
    title: `Podium ${displayVersion(offer.version)}`,
    subtitle: offerSubtitle(offer),
    channel: channelFor(offer.version),
    commits: offer.commits,
    commitCount: offer.commitCount,
    branch: offer.branch,
    impactSummary: impactSummary(offer),
    version: offer.version,
    steps: [],
    places: offer.places,
    ...(offer.notes ? { notes: offer.notes } : {}),
    ...(offer.reason ? { reason: offer.reason } : {}),
    ...(offer.blockedNote ? { deferredNote: offer.blockedNote } : {}),
    primary,
    awaitingElsewhere: [],
    indicator: offer.state === 'required' ? 'attention' : 'idle-dot',
    indicatorLabel: `Podium ${offer.version} is ${offer.state === 'required' ? 'required' : 'available'}`,
  }
}

/** Without a local action this surface cannot finish anything, so it only reports. */
function finishTitle(primary: PrimaryAction | undefined): string {
  if (!primary) return 'Updated, except this app'
  return primary.kind === 'install-desktop' ? 'Restart to finish' : 'Reload to finish'
}

function staleSubtitle(primary: PrimaryAction | undefined): string {
  return primary?.kind === 'install-desktop'
    ? 'Your server and machines are updated. This app is still on the old version.'
    : 'Your server and machines are updated. This tab is still on the old version.'
}

/**
 * Names the machine being waited on only when every other surface's ask names
 * the same one. Otherwise it stays neutral: the ask may belong to the desktop
 * app on this very machine, so "another machine" would misdirect.
 */
function waitingTitle(operation: Operation, surface: UpdateSurface): string {
  const asks = (operation.awaiting ?? []).filter(
    (ask) => ask.surface !== undefined && ask.surface !== surface,
  )
  const places = new Set(asks.map((ask) => ask.place))
  const [place] = places
  return places.size === 1 && place ? `Waiting on ${place}` : 'Waiting to finish'
}

function noneView(): UpdatePanelView {
  return {
    state: 'none',
    title: '',
    steps: [],
    awaitingElsewhere: [],
    indicator: 'none',
    indicatorLabel: '',
  }
}

/**
 * THE VIEW MODEL.
 *
 * One function, one output, no hidden clock and no fetch: everything the panel
 * and the indicator draw is derived here from the operation the server served,
 * the offer facts, and this surface's local fact.
 */
export function operationView(input: OperationViewInput): UpdatePanelView {
  const view = computeView(input)
  // The note is about the last thing that happened to the USER (a refused
  // cancel, a spent reload budget), not about the operation, so it rides on
  // whatever the operation happens to be saying right now.
  const dismiss =
    view.state === 'done'
      ? { label: 'Got it', primary: true, hint: 'Closes by itself when you get back to work' }
      : { label: view.state === 'offer' ? 'Later' : view.state === 'failed' ? 'Close' : 'Hide' }
  return { ...view, dismiss, ...(input.note && view.state !== 'none' ? { note: input.note } : {}) }
}

function failureCanRetry(code: string | undefined): boolean {
  return code !== 'artifact-unreachable'
}

function computeView(input: OperationViewInput): UpdatePanelView {
  const operation = input.operation

  // A cold page has not established that no operation exists yet. Silence is
  // the only honest view for startable offers until that first fact arrives;
  // local asset staleness is a read-only fact that is safe to show immediately.
  if (operation === undefined) {
    if (input.offer?.state === 'local-stale') return offerView(input)
    return noneView()
  }

  if (input.actionError?.code === 'PRECONDITION_FAILED') {
    const version = input.offer && 'version' in input.offer ? input.offer.version : undefined
    if (version !== undefined) {
      return offerView({
        ...input,
        actionError: undefined,
        offer: input.local.behind
          ? { state: 'local-stale', version }
          : { state: 'current', version },
      })
    }
    return noneView()
  }

  // An action that failed is the panel's problem even when the server has no
  // operation to hang it on: this is the path a rejected `installUpdate` used
  // to fall down (retired POD-2091).
  if (input.actionError) {
    const error = presentOperationError(input.actionError, {
      ...(operation ? { operationId: operation.id } : {}),
    })
    const primary =
      input.actionError.code === 'network-unreachable'
        ? { kind: 'check' as const, label: 'Check again', pendingLabel: 'Checking…' }
        : input.actionError.code === 'no-release-on-channel' ||
            input.actionError.code === 'invalid-update-channel' ||
            input.actionError.code === 'updater-unavailable' ||
            input.actionError.code === 'update-check-failed' ||
            input.actionError.code === 'desktop-bridge-incompatible' ||
            !failureCanRetry(input.actionError.code)
          ? undefined
          : { kind: 'retry' as const, label: 'Try again', pendingLabel: 'Trying again…' }
    return {
      state: 'failed',
      title: 'Update failed',
      ...(operation ? { operationId: operation.id } : {}),
      steps: operation ? stepRows(operation) : [],
      error,
      ...(primary ? { primary } : {}),
      awaitingElsewhere: [],
      indicator: 'attention',
      indicatorLabel: 'Update failed',
    }
  }

  if (!operation) return offerView(input)

  const rows = stepRows(operation)
  const position = stepPositionOf(rows)
  const target = operationTarget(operation)
  const version = typeof target?.version === 'string' ? target.version : undefined
  const deferred = deferredNote(operation)
  const hasDeliveryRefusal =
    (operation.deferred ?? []).some((place) => place.reason !== 'offline') ||
    (operation.steps ?? []).some((step) =>
      step.places?.some((place) => place.state === 'cannot-take-delivery'),
    )
  const elsewhere = elsewhereAsks(operation, input.surface)
  const base = {
    operationId: operation.id,
    steps: rows,
    ...(position ? { stepPosition: position } : {}),
    ...(version ? { version } : {}),
    ...(target?.notes ? { notes: target.notes } : {}),
    ...(deferred ? { deferredNote: deferred } : {}),
    awaitingElsewhere: elsewhere,
  }

  if (operation.state === 'failed') {
    const error = presentOperationError(operation.error ?? {}, { operationId: operation.id })
    return {
      ...base,
      state: 'failed',
      title: 'Update failed',
      error,
      ...(failureCanRetry(operation.error?.code)
        ? {
            primary: {
              kind: 'retry' as const,
              label: 'Try again',
              pendingLabel: 'Trying again…',
            },
          }
        : {}),
      indicator: 'attention',
      indicatorLabel: 'Update failed',
    }
  }

  // A canceled operation is not a story the panel has to tell: the user asked
  // for it to stop, it stopped, and whatever is still available comes back as
  // an offer on the next poll.
  if (operation.state === 'canceled') return noneView()

  // A straggler surface after the operation itself finished (§3.5): the shared
  // work is over, this tab is still on the old bundle, so it self-serves. Same
  // panel, later step — never a second dialog.
  if (operation.state === 'done') {
    if (input.local.behind) {
      const primary = localAction(input)
      return {
        ...base,
        state: 'waiting-you',
        title: finishTitle(primary),
        subtitle: staleSubtitle(primary),
        ...(primary ? { primary } : {}),
        indicator: 'attention',
        indicatorLabel:
          primary?.kind === 'install-desktop' ? 'Restart to finish' : 'Reload to finish',
      }
    }
    /**
     * NOT DONE UNTIL THIS APP HAS ANSWERED (POD-7823). After the services restart, the desktop
     * shell's check of its own feed answers a few seconds after the operation reads `done`. A
     * success card in that gap told a 0.3.1 app "You're on Podium 0.4.0" while the app itself
     * was still 0.3.1, and the user dismissed it before "Restart to finish" could appear.
     */
    if (input.local.appCheckPending) {
      return {
        ...base,
        state: 'running',
        title: version ? `Updating to ${displayVersion(version)}` : 'Updating…',
        subtitle: 'Your server and machines are updated. Checking this app.',
        indicator: 'animating',
        indicatorLabel: 'Checking this app',
      }
    }
    const permanentlyDeferred = (operation.deferred ?? []).some(
      (place) => place.reason === 'legacy-instance-trust',
    )
    return {
      ...base,
      state: 'done',
      title: version ? `You're on Podium ${displayVersion(version)}` : 'Podium is up to date',
      subtitle:
        [
          deferred
            ? `Updated, except ${deferredSubject(operation.deferred ?? [])}. ${deferred}`
            : hasDeliveryRefusal
              ? `Updated, except some machines. ${(operation.steps ?? [])
                  .flatMap((step) =>
                    (step.places ?? [])
                      .filter((place) => place.state === 'cannot-take-delivery')
                      .map((place) => placeLine(place)),
                  )
                  .filter(Boolean)
                  .join(' · ')}`
              : undefined,
          operation.startedAt !== undefined && operation.finishedAt != null
            ? `Updated in ${formatDuration(operation.finishedAt - operation.startedAt)}`
            : undefined,
        ]
          .filter(Boolean)
          .join(' ') || undefined,
      indicator: permanentlyDeferred ? 'attention' : 'idle-dot',
      indicatorLabel: permanentlyDeferred
        ? 'Manual fix needed'
        : version
          ? 'Podium is on ' + version
          : 'Podium is up to date',
    }
  }

  const step = currentStep(operation)
  const liveness =
    input.desktopProgress !== undefined
      ? desktopProgressLine(input.desktopProgress)
      : livenessLine(operation, step, input.now)

  if (operation.state === 'waiting') {
    const mine = (operation.awaiting ?? []).some(
      (ask) => ask.surface === undefined || ask.surface === input.surface,
    )
    /**
     * BEING BEHIND IS NOT EVIDENCE THAT THIS SURFACE IS THE LAST ONE (POD-2168,
     * §3.5/§4).
     *
     * `behind` used to stand alone here, and in the all-in-one flow that is
     * always true for a browser: the plan is empty, the one required ask
     * belongs to the desktop shell, and the server cannot have been replaced
     * until that shell installs. So every tab was told "the shared steps are
     * done, this page is the last one" and offered a Reload that fetches the
     * same old bundle from the same un-updated server — three sentences, all
     * false, and the `waiting-elsewhere` branch written for precisely this case
     * was unreachable, because it required a surface to be current before the
     * install it is waiting for had happened.
     *
     * So this surface's own staleness only earns a button when nobody ELSE is
     * being asked. When someone is, the honest reading is that the wait is
     * theirs; a surface that is genuinely stale on its own account gets its
     * button back the moment the operation finishes, from the straggler branch
     * above. A browser is never offered an action only the desktop app can take
     * (P5).
     */
    const selfServes = input.local.behind && elsewhere.length === 0
    const primary = mine || selfServes ? localAction(input) : undefined
    if (primary) {
      return {
        ...base,
        state: 'waiting-you',
        title: finishTitle(primary),
        subtitle: staleSubtitle(primary),
        // NO LIVENESS LINE HERE, on purpose. Liveness reports on WORK; the
        // shared work has finished and the operation is waiting on a person, so
        // the same heartbeat that means "alive" while running would read as
        // "no progress for 26 s" the moment it is the user who is not moving —
        // an alarm about their own hesitation. What the panel says instead is
        // what pressing the button will do.
        ...(input.desktopProgress !== undefined ? { liveness } : {}),
        primary,
        indicator: 'attention',
        indicatorLabel:
          primary.kind === 'install-desktop' ? 'Restart to finish' : 'Reload to finish',
      }
    }
    return {
      ...base,
      state: 'waiting-elsewhere',
      title: waitingTitle(operation, input.surface),
      // The first ask becomes the subtitle, so it is not repeated below it.
      awaitingElsewhere: elsewhere.slice(1),
      subtitle:
        elsewhere[0] ??
        (input.surface === 'web'
          ? 'Finish this in Podium Desktop on that machine.'
          : 'Waiting for Podium to finish somewhere else.'),
      // Same reason as above: the wait is on a PERSON somewhere else, and
      // counting the seconds of their inattention is not liveness, it is
      // nagging about something this surface cannot do anything about (P5).
      indicator: 'animating',
      indicatorLabel: 'Update waiting to finish',
    }
  }

  const stalled = step?.state === 'stalled'
  return {
    ...base,
    state: 'running',
    title: version ? `Updating to ${displayVersion(version)}` : 'Updating…',
    subtitle: `Your agents keep working. ${liveness}.`,
    liveness,
    freshness: liveness.startsWith('No progress')
      ? liveness
      : (step?.lastProgressAt ?? operation.updatedAt) !== undefined
        ? `Live · updated ${formatDuration(input.now - (step?.lastProgressAt ?? operation.updatedAt ?? input.now))} ago`
        : 'Working…',
    cancel: { label: 'Cancel', operationId: operation.id },
    indicator: stalled ? 'attention' : 'animating',
    indicatorLabel: position
      ? `Update running: step ${position.current} of ${position.total}`
      : 'Update running',
  }
}

function desktopProgressLine(progress: DesktopInstallProgress): string {
  const percent = typeof progress.percent === 'number' ? ` ${Math.round(progress.percent)}%` : ''
  return progress.phase === 'downloading' ? `Downloading${percent}` : `Installing${percent}`
}
