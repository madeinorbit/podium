/**
 * EVERY KIND OF MACHINE REPORT THIS DAEMON MAKES, DECLARED ONCE (POD-7725).
 *
 * One declaration per kind of the shared list (`MACHINE_REPORT_KINDS` in the protocol); a test
 * checks that none is missing. The value kinds name where their current values are, so a new
 * epoch reports each of them again:
 * - `sessionAgentState`: the generic table, one per session (POD-9448), so its value is stamped
 *   with `observedAt` like every source of a saved reading. Reported again it is `replayed`: the
 *   server stores the value and starts no reactions for it. Two values are equal when the state
 *   is and the old one differs at most in its observation (`isWorthReporting`, POD-8052);
 * - `sessionObserverIdentity` (POD-7757): the lease of each `observation_checkpoints` row (its
 *   provider, provider session id, binding version and generation); the checkpoint itself is
 *   never reported.
 * The machine command result's report takes the command's row with it once the server saved it.
 * `machineCommandProgress` (POD-8017) keeps the step of each running command that reported one
 * in the generic table, keyed by the command id, at most one send per 2 seconds; the command's
 * end forgets it and drops a report of it that still waits (`machine-commands.ts`).
 * `foundConversation` reads the worker-owned disk index in pages, with removals (POD-8013);
 * `conversationScanDiagnostics` keeps the last scan diagnostics in the generic table.
 * `sessionTitle` (POD-7671) keeps its current values in the generic table: an unchanged title
 * (its source aside) stores nothing.
 * `gitRefTip` (POD-7677) keeps its current values in the generic table, one per watched ref.
 * `sessionActivity` (POD-7679) keeps its current values in the generic table, one per held session:
 * set only when the session turns active or quiet, busy or not busy, with no smallest gap (the two
 * windows bound the rate). The keeper seeds itself from them after a restart and removes a
 * session's value when the session is gone.
 * `sessionModel`, `sessionMode` and `sessionColor` (POD-8002) keep their current values in the
 * generic table, one per session, with no smallest gap: equal bodies store nothing, and a model
 * without an effort keeps the stored effort. `session-facts.ts` sets and removes them.
 * `sessionAuth` (POD-8003) keeps the harness's sign-in reading in the generic table, one per
 * session, with no smallest gap; an unchanged reading stores nothing.
 * `machineInventory` and `machineHarnessDescriptors` (POD-8005) keep one value each in the
 * generic table, under a constant key: each probe sets them, and an equal value stores nothing.
 * `sessionCwd` (POD-8004) keeps the root of the checkout each session works in in the generic
 * table, one per session, with no smallest gap. An unchanged root stores nothing; a declaration
 * carries its time, so each one is stored. `worktree-resolve.ts`'s tracker sets, seeds itself
 * from and removes them.
 */
import { isDeepStrictEqual } from 'node:util'
import type { ObservedAgentState } from '@podium/harness'
import { type AgentRuntimeState, recordOf } from '@podium/model'
import {
  equalMachineQuota,
  gitRefTipKey,
  MACHINE_COMMAND_PROGRESS_MIN_GAP_MS,
  MACHINE_QUOTA_MIN_GAP_MS,
  MACHINE_REPORT_KINDS,
  type MachineReportBody,
  machineDiagnosticKey,
} from '@podium/protocol/daemon'
import { connectionOf, type DaemonDatabase } from './connection'
import {
  type MachineReportStore,
  openMachineReportStore,
  type ReportEvent,
  type ReportValue,
} from './machine-reports'
import type { ReportStore } from './reports'

/** The key of a value kind with one value per machine. */
const MACHINE_VALUE_KEY = 'machine'

/** The `sessionActivity` kind's throttles, as the saved reading `session.activity` declares them. */
export const sessionActivityThrottles = {
  minGapMs: recordOf('session').liveReadings['session.activity'].source.minGapMs,
  atOnce: recordOf('session').liveReadings['session.activity'].source.atOnce,
} as const

/** The declared kinds, each the function its store calls. */
export type FoundConversationPages = () => AsyncIterable<
  readonly MachineReportBody<'foundConversation'>[]
>

export interface DaemonReportKinds {
  readonly foundConversation: ReportValue<MachineReportBody<'foundConversation'>, { id: string }>
  readonly conversationScanDiagnostics: ReportValue<
    MachineReportBody<'conversationScanDiagnostics'>
  >
  readonly machineQuota: ReportValue<MachineReportBody<'machineQuota'>>
  readonly idleSleepDue: ReportEvent<MachineReportBody<'idleSleepDue'>>
  readonly machineQuotaHistory: ReportEvent<MachineReportBody<'machineQuotaHistory'>>
  readonly sessionAgentState: ReportValue<MachineReportBody<'sessionAgentState'>>
  readonly sessionObserverIdentity: ReportValue<MachineReportBody<'sessionObserverIdentity'>>
  readonly sessionProviderRebound: ReportEvent<MachineReportBody<'sessionProviderRebound'>>
  readonly sessionEnded: ReportEvent<MachineReportBody<'sessionEnded'>>
  readonly machineCommandStarted: ReportEvent<MachineReportBody<'machineCommandStarted'>>
  readonly machineCommandProgress: ReportValue<MachineReportBody<'machineCommandProgress'>>
  readonly machineCommandResult: ReportEvent<MachineReportBody<'machineCommandResult'>>
  readonly sessionTitle: ReportValue<MachineReportBody<'sessionTitle'>>
  readonly gitRefTip: ReportValue<MachineReportBody<'gitRefTip'>>
  readonly repositoryCheckouts: ReportValue<MachineReportBody<'repositoryCheckouts'>>
  readonly sessionActivity: ReportValue<MachineReportBody<'sessionActivity'>>
  readonly sessionContextUse: ReportValue<MachineReportBody<'sessionContextUse'>>
  readonly sessionModel: ReportValue<MachineReportBody<'sessionModel'>>
  readonly sessionMode: ReportValue<MachineReportBody<'sessionMode'>>
  readonly sessionColor: ReportValue<MachineReportBody<'sessionColor'>>
  readonly sessionAuth: ReportValue<MachineReportBody<'sessionAuth'>>
  readonly machineInventory: ReportValue<MachineReportBody<'machineInventory'>>
  readonly machineHarnessDescriptors: ReportValue<MachineReportBody<'machineHarnessDescriptors'>>
  readonly sessionCwd: ReportValue<MachineReportBody<'sessionCwd'>>
  readonly machineHarnessVersion: ReportValue<MachineReportBody<'machineHarnessVersion'>>
  readonly machineDiagnostic: ReportValue<MachineReportBody<'machineDiagnostic'>>
  readonly machineModels: ReportValue<MachineReportBody<'machineModels'>>
}

/** A database's machine report store with this daemon's kinds declared on it. */
export interface DaemonReports {
  readonly store: MachineReportStore
  readonly kinds: DaemonReportKinds
  /** Bound to the discovery worker before the report sender connects. */
  setFoundConversationSource(pages: FoundConversationPages): void
}

const byDatabase = new WeakMap<DaemonDatabase, DaemonReports>()

/**
 * The old agent state as it leaves the machine (POD-8052): without how sure (`stateConfidence`)
 * and when (`stateObservedAt`) it was last observed; `stateSource` stays. Every
 * `sessionAgentState` report holds this form.
 */
export function reportedAgentState(state: ObservedAgentState): AgentRuntimeState {
  const { stateObservedAt: _at, stateConfidence: _confidence, ...rest } = state
  return rest
}

/** The state without the three fields that say only how and when it was last observed. */
function withoutObservation(state: ObservedAgentState): Record<string, unknown> {
  const {
    stateObservedAt: _at,
    stateSource: _source,
    stateConfidence: _confidence,
    ...rest
  } = state
  return rest
}

/**
 * Whether `next` is worth telling the server, given the state last reported: anything but the
 * observation (`stateObservedAt`, `stateConfidence`, `stateSource`) differs. With nothing
 * reported yet, it is.
 */
export function isWorthReporting(
  reported: ObservedAgentState | undefined,
  next: ObservedAgentState | undefined,
): boolean {
  if (reported === undefined || next === undefined) return reported !== next
  return !isDeepStrictEqual(withoutObservation(reported), withoutObservation(next))
}

/**
 * The machine report store of the database `reports` writes to, with every kind of this daemon
 * declared: made at the first call, the same one after. Every store of a feature that reports
 * reaches its kinds here, so a kind is declared once per database however many stores open.
 */
export function machineReportsOf(reports: ReportStore): DaemonReports {
  let found = byDatabase.get(reports.db)
  if (!found) {
    const store = openMachineReportStore(reports.db, reports)
    let pages: FoundConversationPages | undefined
    found = {
      store,
      kinds: declareDaemonReportKinds(reports.db, store, () => {
        if (!pages) throw new Error('conversation discovery source is not bound')
        return pages()
      }),
      setFoundConversationSource(source) {
        pages = source
      },
    }
    byDatabase.set(reports.db, found)
  }
  return found
}

/** Declare every kind on `store`. Once per database; {@link machineReportsOf} does it. */
function declareDaemonReportKinds(
  db: DaemonDatabase,
  store: MachineReportStore,
  conversationPages: FoundConversationPages,
): DaemonReportKinds {
  const { sql } = connectionOf(db)
  const leases = sql.prepare(
    'SELECT session_id, provider, provider_session_id, binding_version, observer_generation ' +
      'FROM observation_checkpoints',
  )
  const deleteEndedCommand = sql.prepare(
    "DELETE FROM machine_commands WHERE id = ? AND state NOT IN ('received', 'running')",
  )
  const kinds = MACHINE_REPORT_KINDS
  return {
    foundConversation: store.value(kinds.foundConversation, {
      key: (body) => body.id,
      source: { pages: conversationPages },
    }),
    conversationScanDiagnostics: store.value(kinds.conversationScanDiagnostics, {
      key: () => MACHINE_VALUE_KEY,
    }),
    machineQuota: store.value(kinds.machineQuota, {
      key: () => MACHINE_VALUE_KEY,
      equals: equalMachineQuota,
      minGapMs: MACHINE_QUOTA_MIN_GAP_MS,
    }),
    idleSleepDue: store.event(kinds.idleSleepDue),
    machineQuotaHistory: store.event(kinds.machineQuotaHistory),
    sessionAgentState: store.value(kinds.sessionAgentState, {
      key: (body) => body.sessionId,
      equals: (stored, next) =>
        isDeepStrictEqual(stored.state, next.state) &&
        !isWorthReporting(stored.runtime, next.runtime),
      reReport: (body) => ({ ...body, replayed: true as const }),
    }),
    sessionObserverIdentity: store.value(kinds.sessionObserverIdentity, {
      key: (body) => body.sessionId,
      source: {
        *list() {
          for (const row of leases.all() as {
            session_id: string
            provider: string
            provider_session_id: string | null
            binding_version: number
            observer_generation: number
          }[]) {
            // A lease never fenced (generation 0) or never bound has no identity to state.
            if (row.binding_version < 1 || row.observer_generation < 1) continue
            yield {
              sessionId: row.session_id,
              provider: row.provider,
              providerSessionId: row.provider_session_id,
              bindingVersion: row.binding_version,
              observerGeneration: row.observer_generation,
            } as MachineReportBody<'sessionObserverIdentity'>
          }
        },
      },
    }),
    sessionProviderRebound: store.event(kinds.sessionProviderRebound),
    sessionEnded: store.event(kinds.sessionEnded),
    machineCommandStarted: store.event(kinds.machineCommandStarted),
    // The newest step of a running command (POD-8017): an unchanged step stores nothing.
    machineCommandProgress: store.value(kinds.machineCommandProgress, {
      key: (body) => body.id,
      minGapMs: MACHINE_COMMAND_PROGRESS_MIN_GAP_MS,
    }),
    machineCommandResult: store.event(kinds.machineCommandResult, {
      // The command's row goes with its saved result (POD-7688).
      onSaved: (body) => {
        deleteEndedCommand.run(body.id)
      },
    }),
    // The stable title, cut and filtered by `session-titles.ts`. The same title seen by the
    // other source is no change.
    sessionTitle: store.value(kinds.sessionTitle, {
      key: (body) => body.sessionId,
      equals: (a, b) => a.title === b.title,
    }),
    // The tip of each watched ref (POD-7677): an unchanged tip stores nothing.
    gitRefTip: store.value(kinds.gitRefTip, { key: gitRefTipKey }),
    repositoryCheckouts: store.value(kinds.repositoryCheckouts, { key: (body) => body.path }),
    // The activity facts of a session (POD-7679): equal bodies store nothing. Its two throttles
    // come from the declaration (POD-8054): a flag or a submit goes at once, a time that only
    // moved at most once per smallest gap.
    sessionActivity: store.value(kinds.sessionActivity, {
      key: (body) => body.sessionId,
      ...sessionActivityThrottles,
    }),
    sessionContextUse: store.value(kinds.sessionContextUse, {
      key: (body) => body.sessionId,
      minGapMs: recordOf('session').liveReadings['session.contextUse'].source.minGapMs,
      equals: (a, b) =>
        a.usedTokens === b.usedTokens &&
        a.capacityTokens === b.capacityTokens &&
        a.percent === b.percent,
    }),
    // The model with its effort (POD-8002): an omitted effort is not a reset.
    sessionModel: store.value(kinds.sessionModel, {
      key: (body) => body.sessionId,
      merge: (stored, next) =>
        next.effort === undefined && stored.effort !== undefined
          ? { ...next, effort: stored.effort }
          : next,
    }),
    // The permission mode and the accent colour (POD-8002): equal bodies store nothing.
    sessionMode: store.value(kinds.sessionMode, { key: (body) => body.sessionId }),
    sessionColor: store.value(kinds.sessionColor, { key: (body) => body.sessionId }),
    sessionAuth: store.value(kinds.sessionAuth, { key: (body) => body.sessionId }),
    // The machine's inventory and its served descriptors (POD-8005): one value each.
    machineInventory: store.value(kinds.machineInventory, { key: () => MACHINE_VALUE_KEY }),
    machineHarnessDescriptors: store.value(kinds.machineHarnessDescriptors, {
      key: () => MACHINE_VALUE_KEY,
    }),
    // The folder a session works in (POD-8004): equal bodies store nothing.
    sessionCwd: store.value(kinds.sessionCwd, { key: (body) => body.sessionId }),
    // Probe times are metadata: an unchanged version stores and sends nothing (POD-8006).
    machineHarnessVersion: store.value(kinds.machineHarnessVersion, {
      key: (body) => body.harness,
      equals: (stored, next) => stored.harness === next.harness && stored.version === next.version,
    }),
    machineDiagnostic: store.value(kinds.machineDiagnostic, { key: machineDiagnosticKey }),
    machineModels: store.value(kinds.machineModels, {
      key: () => MACHINE_VALUE_KEY,
      equals: (stored, next) =>
        JSON.stringify(stored.byAgent) === JSON.stringify(next.byAgent) &&
        JSON.stringify(stored.byHome) === JSON.stringify(next.byHome),
    }),
  }
}
