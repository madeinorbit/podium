/**
 * EVERY KIND OF MACHINE REPORT THIS DAEMON MAKES, DECLARED ONCE (POD-7725).
 *
 * One declaration per kind of the shared list (`MACHINE_REPORT_KINDS` in the protocol); a test
 * checks that none is missing. The value kinds name where their current values are, so a new
 * epoch reports each of them again:
 * - `sessionAgentState`: the `session_agent_state` rows, reported again as `replayed` (the
 *   server stores the value and starts no reactions for it);
 * - `sessionObservationCheckpoint`: the `observation_checkpoints` rows that hold a checkpoint,
 *   reported again as `snapshot_applied` (stored, with no terminal candidate).
 * The machine command result's report takes the command's row with it once the server saved it.
 * `sessionTitle` (POD-7671) keeps its current values in the generic table: an unchanged title
 * (its source aside) stores nothing.
 * `gitRefTip` (POD-7677) keeps its current values in the generic table, one per watched ref.
 */
import { gitRefTipKey, MACHINE_REPORT_KINDS, type MachineReportBody } from '@podium/protocol/daemon'
import { connectionOf, type DaemonDatabase } from './connection'
import {
  type MachineReportStore,
  openMachineReportStore,
  type ReportEvent,
  type ReportValue,
} from './machine-reports'
import type { ReportStore } from './reports'

/** The declared kinds, each the function its store calls. */
export interface DaemonReportKinds {
  readonly sessionAgentState: ReportValue<MachineReportBody<'sessionAgentState'>>
  readonly sessionObservationCheckpoint: ReportValue<
    MachineReportBody<'sessionObservationCheckpoint'>
  >
  readonly sessionProviderRebound: ReportEvent<MachineReportBody<'sessionProviderRebound'>>
  readonly sessionEnded: ReportEvent<MachineReportBody<'sessionEnded'>>
  readonly machineCommandStarted: ReportEvent<MachineReportBody<'machineCommandStarted'>>
  readonly machineCommandResult: ReportEvent<MachineReportBody<'machineCommandResult'>>
  readonly sessionTitle: ReportValue<MachineReportBody<'sessionTitle'>>
  readonly gitRefTip: ReportValue<MachineReportBody<'gitRefTip'>>
}

/** A database's machine report store with this daemon's kinds declared on it. */
export interface DaemonReports {
  readonly store: MachineReportStore
  readonly kinds: DaemonReportKinds
}

const byDatabase = new WeakMap<DaemonDatabase, DaemonReports>()

/**
 * The machine report store of the database `reports` writes to, with every kind of this daemon
 * declared: made at the first call, the same one after. Every store of a feature that reports
 * reaches its kinds here, so a kind is declared once per database however many stores open.
 */
export function machineReportsOf(reports: ReportStore): DaemonReports {
  let found = byDatabase.get(reports.db)
  if (!found) {
    const store = openMachineReportStore(reports.db, reports)
    found = { store, kinds: declareDaemonReportKinds(reports.db, store) }
    byDatabase.set(reports.db, found)
  }
  return found
}

/** Declare every kind on `store`. Once per database; {@link machineReportsOf} does it. */
function declareDaemonReportKinds(
  db: DaemonDatabase,
  store: MachineReportStore,
): DaemonReportKinds {
  const { sql } = connectionOf(db)
  const agentStates = sql.prepare('SELECT session_id, state FROM session_agent_state')
  const checkpoints = sql.prepare(
    'SELECT session_id, provider, provider_session_id, binding_version, observer_generation, ' +
      'checkpoint FROM observation_checkpoints WHERE checkpoint IS NOT NULL',
  )
  const deleteEndedCommand = sql.prepare(
    "DELETE FROM machine_commands WHERE id = ? AND state NOT IN ('received', 'running')",
  )
  const kinds = MACHINE_REPORT_KINDS
  return {
    sessionAgentState: store.value(kinds.sessionAgentState, {
      key: (body) => body.sessionId,
      source: {
        *list() {
          for (const row of agentStates.all() as { session_id: string; state: string }[]) {
            let state: unknown
            try {
              state = JSON.parse(row.state)
            } catch {
              continue
            }
            yield {
              sessionId: row.session_id,
              state,
              replayed: true,
            } as MachineReportBody<'sessionAgentState'>
          }
        },
      },
    }),
    sessionObservationCheckpoint: store.value(kinds.sessionObservationCheckpoint, {
      key: (body) => body.sessionId,
      source: {
        *list() {
          for (const row of checkpoints.all() as {
            session_id: string
            provider: string
            provider_session_id: string | null
            binding_version: number
            observer_generation: number
            checkpoint: string
          }[]) {
            let checkpoint: unknown
            try {
              checkpoint = JSON.parse(row.checkpoint)
            } catch {
              continue
            }
            yield {
              sessionId: row.session_id,
              provider: row.provider,
              providerSessionId: row.provider_session_id,
              bindingVersion: row.binding_version,
              observerGeneration: row.observer_generation,
              checkpoint,
              outcome: 'snapshot_applied',
            } as MachineReportBody<'sessionObservationCheckpoint'>
          }
        },
      },
    }),
    sessionProviderRebound: store.event(kinds.sessionProviderRebound),
    sessionEnded: store.event(kinds.sessionEnded),
    machineCommandStarted: store.event(kinds.machineCommandStarted),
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
  }
}
