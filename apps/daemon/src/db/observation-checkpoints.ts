/**
 * THE OBSERVER CHECKPOINT ROWS (POD-7682; ADR 15 D2, D4): one `observation_checkpoints` row per
 * session of a causal provider.
 *
 * Each write and its report are one transaction:
 * - ACCEPTING an observation stores the checkpoint the daemon's acceptance check produced. The
 *   checkpoint is not reported: it stays on this machine (POD-7757).
 * - REBINDING to a replaced provider session moves the lease (provider session id, binding
 *   version, generation), clears the checkpoint and queues the `sessionProviderRebound` event.
 * - FENCING a new generation (a spawn or reattach) moves the row's lease.
 *
 * Any of the three that changes the lease's observer identity (provider, provider session id,
 * binding version, generation) sets the session's value of the `sessionObserverIdentity` machine
 * report in the same transaction. An observation that changes none of the four reports nothing.
 *
 * A row is kept after its session ends, like the agent state row: a resume on this machine
 * continues from it.
 *
 * Only the session observers (`apps/daemon/src/session-observers.ts`) call this store.
 */
import type { ObservationProvider, SessionObservationCheckpointV1 } from '@podium/protocol'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { machineReportsOf } from './report-kinds'
import type { ReportStore } from './reports'

/** The kinds of the reports, as the report store keys them. */
export const SESSION_OBSERVER_IDENTITY = 'sessionObserverIdentity'
export const SESSION_PROVIDER_REBOUND = 'sessionProviderRebound'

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

/** The body of an observer identity report: the four facts of a lease. */
export type ObserverIdentity = MachineReportBody<'sessionObserverIdentity'>

export interface ObservationCheckpointStore {
  read(sessionId: string): StoredObservationLease | undefined
  /**
   * Store the lease a spawn or reattach fenced, keeping the stored checkpoint as given. Returns
   * the identity report it set when the lease's identity changed.
   */
  fence(lease: StoredObservationLease): ObserverIdentity | undefined
  /**
   * Store an accepted checkpoint, in one transaction with the identity report when the lease's
   * identity changed (the provider session id learned after the start). Returns that report.
   */
  accept(
    lease: Omit<StoredObservationLease, 'checkpoint'>,
    checkpoint: SessionObservationCheckpointV1,
  ): ObserverIdentity | undefined
  /**
   * Move the lease to a replaced provider session, clear the checkpoint, and queue the
   * `sessionProviderRebound` report and then the new identity, in one transaction.
   */
  rebind(rebound: ProviderRebound): {
    readonly rebound: MachineReportBody<'sessionProviderRebound'>
    readonly identity: ObserverIdentity | undefined
  }
}

/** The identity of a lease, as its report states it. */
export function observerIdentityOf(
  lease: Omit<StoredObservationLease, 'checkpoint'>,
): ObserverIdentity {
  return {
    sessionId: lease.sessionId,
    provider: lease.provider,
    providerSessionId: lease.providerSessionId,
    bindingVersion: lease.bindingVersion,
    observerGeneration: lease.observerGeneration,
  } as ObserverIdentity
}

/** Whether `next` changes one of the four identity facts of `previous` (none: a new lease). */
export function identityChanged(
  previous: Omit<StoredObservationLease, 'checkpoint'> | undefined,
  next: Omit<StoredObservationLease, 'checkpoint'>,
): boolean {
  return (
    previous === undefined ||
    previous.provider !== next.provider ||
    previous.providerSessionId !== next.providerSessionId ||
    previous.bindingVersion !== next.bindingVersion ||
    previous.observerGeneration !== next.observerGeneration
  )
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
  const declared = machineReportsOf(reports).kinds
  const kinds = {
    identity: declared.sessionObserverIdentity,
    rebound: declared.sessionProviderRebound,
  }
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
  const read = (sessionId: string): StoredObservationLease | undefined => {
    const row = select.get(sessionId) as Row | undefined
    return row ? toLease(row) : undefined
  }
  /** Write the row; set the identity report when the lease's identity changed. */
  const write = (
    lease: Omit<StoredObservationLease, 'checkpoint'>,
    checkpoint: SessionObservationCheckpointV1 | null,
  ): ObserverIdentity | undefined => {
    const changed = identityChanged(read(lease.sessionId), lease)
    upsert.run(
      lease.sessionId,
      lease.provider,
      lease.providerSessionId,
      lease.bindingVersion,
      lease.observerGeneration,
      checkpoint === null ? null : JSON.stringify(checkpoint),
      now(),
    )
    // A lease with no generation or binding yet states no identity (the report needs both).
    if (!changed || lease.bindingVersion < 1 || lease.observerGeneration < 1) return undefined
    const identity = observerIdentityOf(lease)
    kinds.identity.set(identity)
    return identity
  }
  return {
    read,
    fence(lease) {
      return reports.transaction(() => write(lease, lease.checkpoint))
    },
    accept(lease, checkpoint) {
      return reports.transaction(() => write(lease, checkpoint))
    },
    rebind(rebound) {
      return reports.transaction(() => {
        const body = { ...rebound } as MachineReportBody<'sessionProviderRebound'>
        // The event first: the server moves its lease with it, and the identity after it then
        // names the lease the server already holds.
        kinds.rebound.report(body)
        const identity = write(
          {
            sessionId: rebound.sessionId,
            provider: rebound.provider,
            providerSessionId: rebound.nextProviderSessionId,
            bindingVersion: rebound.bindingVersion,
            observerGeneration: rebound.observerGeneration,
          },
          null,
        )
        return { rebound: body, identity }
      })
    },
  }
}
