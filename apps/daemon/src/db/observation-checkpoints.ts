/**
 * THE OBSERVER CHECKPOINT ROWS (POD-7682; ADR 15 D2, D4): one `observation_checkpoints` row per
 * session of a causal provider.
 *
 * Each write and its report are one transaction:
 * - ACCEPTING an observation stores the checkpoint the daemon's acceptance check produced and
 *   queues it as the value `observation-checkpoint:<sessionId>` (`sessionObservationCheckpoint`).
 * - REBINDING to a replaced provider session moves the lease (provider session id, binding
 *   version, generation), clears the checkpoint and queues the `sessionProviderRebound` event.
 * - FENCING a new generation (a spawn or reattach) only moves the row's lease; nothing is reported.
 *
 * A row is kept after its session ends, like the agent state row: a resume on this machine
 * continues from it.
 *
 * Only the session observers (`apps/daemon/src/session-observers.ts`) call this store.
 */
import type { ObservationProvider, SessionObservationCheckpointV1 } from '@podium/protocol'
import type { ObservationCheckpointOutcome } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import type { ReportStore } from './reports'

/** The `type`s of the reports, as the report store keys them. */
export const SESSION_OBSERVATION_CHECKPOINT = 'sessionObservationCheckpoint'
export const SESSION_PROVIDER_REBOUND = 'sessionProviderRebound'

/** The value key of a session's waiting checkpoint report. */
export const observationCheckpointReportKey = (sessionId: string): string =>
  `observation-checkpoint:${sessionId}`

/** One session's observer lease and its accepted checkpoint, as stored. */
export interface StoredObservationLease {
  readonly sessionId: string
  readonly provider: ObservationProvider
  /** UNBRANDED BY DECISION: the provider's own session id. */
  readonly providerSessionId: string | null
  readonly bindingVersion: number
  readonly observerGeneration: number
  /** `null` before the first accepted observation of this binding. */
  readonly checkpoint: SessionObservationCheckpointV1 | null
}

export interface ProviderRebound {
  readonly sessionId: string
  readonly provider: ObservationProvider
  readonly priorProviderSessionId: string | null
  readonly nextProviderSessionId: string
  readonly resumeKind: string
  readonly bindingVersion: number
  readonly observerGeneration: number
}

export interface ObservationCheckpointStore {
  read(sessionId: string): StoredObservationLease | undefined
  /** Store the lease a spawn or reattach fenced, keeping the stored checkpoint as given. */
  fence(lease: StoredObservationLease): void
  /**
   * Store an accepted checkpoint and queue its `sessionObservationCheckpoint` report, in one
   * transaction. Returns the report as stored, for the caller to send.
   */
  accept(
    lease: Omit<StoredObservationLease, 'checkpoint'>,
    checkpoint: SessionObservationCheckpointV1,
    outcome: ObservationCheckpointOutcome,
  ): { type: string; deliveryId: string }
  /**
   * Move the lease to a replaced provider session, clear the checkpoint, and queue the
   * `sessionProviderRebound` report, in one transaction. Returns the report as stored.
   */
  rebind(rebound: ProviderRebound): { type: string; deliveryId: string }
}

interface Row {
  session_id: string
  provider: string
  provider_session_id: string | null
  binding_version: number
  observer_generation: number
  checkpoint: string | null
}

const toLease = (row: Row): StoredObservationLease => {
  let checkpoint: SessionObservationCheckpointV1 | null = null
  if (row.checkpoint !== null) {
    try {
      checkpoint = JSON.parse(row.checkpoint) as SessionObservationCheckpointV1
    } catch {
      // An unreadable checkpoint reads as none: the observer boots from the transcript, the
      // direction that never claims a position it cannot prove.
      checkpoint = null
    }
  }
  return {
    sessionId: row.session_id,
    provider: row.provider as ObservationProvider,
    providerSessionId: row.provider_session_id,
    bindingVersion: row.binding_version,
    observerGeneration: row.observer_generation,
    checkpoint,
  }
}

export function openObservationCheckpointStore(
  db: DaemonDatabase,
  reports: ReportStore,
  opts: { readonly now?: () => number } = {},
): ObservationCheckpointStore {
  const { sql } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const select = statement(
    'SELECT session_id, provider, provider_session_id, binding_version, observer_generation, ' +
      'checkpoint FROM observation_checkpoints WHERE session_id = ?',
  )
  const upsert = statement(
    'INSERT INTO observation_checkpoints (session_id, provider, provider_session_id, ' +
      'binding_version, observer_generation, checkpoint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (session_id) DO UPDATE SET provider = excluded.provider, ' +
      'provider_session_id = excluded.provider_session_id, ' +
      'binding_version = excluded.binding_version, ' +
      'observer_generation = excluded.observer_generation, checkpoint = excluded.checkpoint, ' +
      'updated_at = excluded.updated_at',
  )
  const write = (
    lease: Omit<StoredObservationLease, 'checkpoint'>,
    checkpoint: SessionObservationCheckpointV1 | null,
  ): void => {
    upsert.run(
      lease.sessionId,
      lease.provider,
      lease.providerSessionId,
      lease.bindingVersion,
      lease.observerGeneration,
      checkpoint === null ? null : JSON.stringify(checkpoint),
      now(),
    )
  }
  return {
    read(sessionId) {
      const row = select.get(sessionId) as Row | undefined
      return row ? toLease(row) : undefined
    },
    fence(lease) {
      reports.transaction(() => write(lease, lease.checkpoint))
    },
    accept(lease, checkpoint, outcome) {
      return reports.transaction(() => {
        write(lease, checkpoint)
        return reports.enqueueValue(observationCheckpointReportKey(lease.sessionId), {
          type: SESSION_OBSERVATION_CHECKPOINT,
          sessionId: lease.sessionId,
          provider: lease.provider,
          providerSessionId: lease.providerSessionId,
          bindingVersion: lease.bindingVersion,
          observerGeneration: lease.observerGeneration,
          checkpoint,
          outcome,
        })
      })
    },
    rebind(rebound) {
      return reports.transaction(() => {
        write(
          {
            sessionId: rebound.sessionId,
            provider: rebound.provider,
            providerSessionId: rebound.nextProviderSessionId,
            bindingVersion: rebound.bindingVersion,
            observerGeneration: rebound.observerGeneration,
          },
          null,
        )
        const message = { type: SESSION_PROVIDER_REBOUND, ...rebound }
        const deliveryId = reports.enqueueDurable(message)
        return { ...message, deliveryId }
      })
    },
  }
}
