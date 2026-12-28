// workspace-scoped (POD-6959)
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import { ObservationProvider } from '@podium/protocol'
import { and, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import type { sessionObservationCheckpoints } from '../migrations/schema'
import { captureWrite } from '../sync/capture-pg'
import { type ChangeLogCommit, inChangeLogTransaction, throughChangeLog } from './change-log-commit'
import type {
  StoreDrizzle,
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  sameWorkspace,
  WORKSPACE,
} from './executor/sync-drizzle'
import type { ObservationLeaseRecord } from './types'

const log = createLogger('server:store')

export type ObservationRebindResult =
  | {
      kind: 'accepted'
      disposition: 'advanced' | 'unchanged' | 'duplicate'
      lease: ObservationLeaseRecord
    }
  | {
      kind: 'rejected'
      rejectionReason: 'stale_observer_generation' | 'provider_binding_mismatch'
      lease: ObservationLeaseRecord
    }

/** The columns every lease read projects — the same list, spelled once. */
const LEASE_COLUMNS = (t: StoreTables) => ({
  sessionId: t.sessionObservationCheckpoints.sessionId,
  provider: t.sessionObservationCheckpoints.provider,
  providerSessionId: t.sessionObservationCheckpoints.providerSessionId,
  bindingVersion: t.sessionObservationCheckpoints.bindingVersion,
  observationGeneration: t.sessionObservationCheckpoints.observationGeneration,
  updatedAt: t.sessionObservationCheckpoints.updatedAt,
})

type LeaseSelect = Pick<
  typeof sessionObservationCheckpoints.$inferSelect,
  | 'sessionId'
  | 'provider'
  | 'providerSessionId'
  | 'bindingVersion'
  | 'observationGeneration'
  | 'updatedAt'
>

// Every query this repository runs, prepared once per store [POD-6147].

const P = (name: string) => sql.placeholder(name)
const ckSessionIs = (t: StoreTables) =>
  eq(
    t.sessionObservationCheckpoints.sessionId,
    param(t.sessionObservationCheckpoints.sessionId, 'sessionId'),
  )

const leaseOf = prepared((db, t) =>
  db
    .select(LEASE_COLUMNS(t))
    .from(t.sessionObservationCheckpoints)
    .where(inWorkspace(t.sessionObservationCheckpoints, ckSessionIs(t)))
    .prepare(),
)

const rebindReceiptOf = prepared((db, t) =>
  db
    .select({
      provider: t.sessionObservationRebinds.provider,
      fromProviderSessionId: t.sessionObservationRebinds.fromProviderSessionId,
      fromBindingVersion: t.sessionObservationRebinds.fromBindingVersion,
      fromObservationGeneration: t.sessionObservationRebinds.fromObservationGeneration,
      toProviderSessionId: t.sessionObservationRebinds.toProviderSessionId,
      resultingBindingVersion: t.sessionObservationRebinds.resultingBindingVersion,
      resultingObservationGeneration: t.sessionObservationRebinds.resultingObservationGeneration,
    })
    .from(t.sessionObservationRebinds)
    .where(
      inWorkspace(
        t.sessionObservationRebinds,
        eq(
          t.sessionObservationRebinds.sessionId,
          param(t.sessionObservationRebinds.sessionId, 'sessionId'),
        ),
      ),
    )
    .prepare(),
)

/**
 * WHICH OF A KNOWN SET OF SESSIONS HAVE A BOUND CONVERSATION (POD-7757): a lease that names its
 * provider session, of a session that is not tombstoned. The provider session id arrives with
 * the fence (a resume reference) or with the daemon's `sessionObserverIdentity` report.
 */
const boundLeasesOfIds = preparedFamily((db, t, size: number) =>
  db
    .select({ sessionId: t.sessionObservationCheckpoints.sessionId })
    .from(t.sessionObservationCheckpoints)
    .innerJoin(
      t.sessions,
      and(
        sameWorkspace(t.sessions, t.sessionObservationCheckpoints),
        eq(t.sessions.id, t.sessionObservationCheckpoints.sessionId),
      ),
    )
    .where(
      inWorkspace(
        t.sessionObservationCheckpoints,
        inListOf(t.sessionObservationCheckpoints.sessionId, size),
        isNull(t.sessions.deletedAt),
        isNotNull(t.sessionObservationCheckpoints.providerSessionId),
      ),
    )
    .prepare(),
)

/** The leases of a known set of sessions (POD-7036). */
const leasesOfIds = preparedFamily((db, t, size: number) =>
  db
    .select(LEASE_COLUMNS(t))
    .from(t.sessionObservationCheckpoints)
    .where(
      inWorkspace(
        t.sessionObservationCheckpoints,
        inListOf(t.sessionObservationCheckpoints.sessionId, size),
      ),
    )
    .prepare(),
)

/** A set of sessions' lease identities, without the checkpoint (POD-7574). */
const leaseIdentitiesOfIds = preparedFamily((db, t, size: number) =>
  db
    .select({
      sessionId: t.sessionObservationCheckpoints.sessionId,
      provider: t.sessionObservationCheckpoints.provider,
      providerSessionId: t.sessionObservationCheckpoints.providerSessionId,
    })
    .from(t.sessionObservationCheckpoints)
    .where(
      inWorkspace(
        t.sessionObservationCheckpoints,
        inListOf(t.sessionObservationCheckpoints.sessionId, size),
      ),
    )
    .prepare(),
)

const openLease = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.sessionObservationCheckpoints)
      .values({
        workspaceId: WORKSPACE,
        sessionId: P('sessionId'),
        schemaVersion: 1,
        provider: P('provider'),
        providerSessionId: P('providerSessionId'),
        bindingVersion: 1,
        observationGeneration: 0,
        updatedAt: P('updatedAt'),
      })
      // WAS `INSERT OR IGNORE`, and the two are NOT generally interchangeable
      // (spec rule 31). Measured on bun:sqlite: `OR IGNORE` suppresses UNIQUE,
      // PRIMARY KEY, NOT NULL and CHECK, while `DO NOTHING` suppresses only the
      // uniqueness conflict. Foreign keys do not enter it — NEITHER form
      // suppresses those, which is why "this table has no foreign keys" is the
      // wrong premise and is not the one relied on here.
      //
      // THE CONDITION IS THAT NO NOT NULL AND NO CHECK VIOLATION IS REACHABLE,
      // and on the shipped table it holds: no CHECK constraints, one index
      // (the primary key's own, which both forms suppress), and every NOT NULL
      // column here — schema_version, provider, binding_version,
      // observation_generation, updated_at — is supplied from a literal or a
      // non-nullable parameter. So the only violation either form can meet is
      // the primary key. The enumeration is in the commit message.
      .onConflictDoNothing(),
  ).prepare(),
)

const advanceLeaseGeneration = prepared((db, t) =>
  // Captured: filling the provider session id binds the conversation on the record (POD-7757).
  captureWrite(
    db
      .update(t.sessionObservationCheckpoints)
      .set({
        // Read-modify-write IN THE STATEMENT, not in the caller: the fence has
        // to advance atomically with respect to any other observer.
        observationGeneration: sql`${t.sessionObservationCheckpoints.observationGeneration} + 1`,
        providerSessionId: sql`COALESCE(${t.sessionObservationCheckpoints.providerSessionId}, ${P('providerSessionId')})`,
        updatedAt: P('updatedAt'),
      })
      .where(
        inWorkspace(
          t.sessionObservationCheckpoints,
          ckSessionIs(t),
          eq(
            t.sessionObservationCheckpoints.provider,
            param(t.sessionObservationCheckpoints.provider, 'provider'),
          ),
        ),
      ),
  ).prepare(),
)

/**
 * {@link advanceLeaseGeneration} for a set of one provider's leases that keep
 * their provider identity (POD-7574): the COALESCE there changes nothing for them.
 */
const advanceLeaseGenerationsOfIds = preparedFamily((db, t, size: number) =>
  db
    .update(t.sessionObservationCheckpoints)
    .set({
      observationGeneration: sql`${t.sessionObservationCheckpoints.observationGeneration} + 1`,
      updatedAt: P('updatedAt'),
    })
    .where(
      inWorkspace(
        t.sessionObservationCheckpoints,
        eq(
          t.sessionObservationCheckpoints.provider,
          param(t.sessionObservationCheckpoints.provider, 'provider'),
        ),
        inListOf(t.sessionObservationCheckpoints.sessionId, size),
      ),
    )
    .prepare(),
)

/**
 * RAISE A LEASE'S GENERATION TO THE DAEMON'S (POD-7684). A daemon that picked a session up again
 * by itself took the highest generation it knew plus one; the server's copy follows, so the next
 * observer it fences counts on from there. Only ever raised: the WHERE keeps a higher lease.
 */
const raiseLeaseGeneration = prepared((db, t) =>
  db
    .update(t.sessionObservationCheckpoints)
    .set({
      observationGeneration: P('observationGeneration'),
      updatedAt: P('updatedAt'),
    })
    .where(
      inWorkspace(
        t.sessionObservationCheckpoints,
        ckSessionIs(t),
        lt(
          t.sessionObservationCheckpoints.observationGeneration,
          param(t.sessionObservationCheckpoints.observationGeneration, 'observationGeneration'),
        ),
      ),
    )
    .prepare(),
)

/**
 * GIVE BACK A GENERATION NOTHING EVER RAN UNDER (POD-9264): the one a restart took for a start its
 * machine then refused, with the old process untouched. Only while the lease still stands at it.
 */
const returnLeaseGeneration = prepared((db, t) =>
  db
    .update(t.sessionObservationCheckpoints)
    .set({
      observationGeneration: sql`${t.sessionObservationCheckpoints.observationGeneration} - 1`,
      updatedAt: P('updatedAt'),
    })
    .where(
      inWorkspace(
        t.sessionObservationCheckpoints,
        ckSessionIs(t),
        eq(
          t.sessionObservationCheckpoints.observationGeneration,
          param(t.sessionObservationCheckpoints.observationGeneration, 'observationGeneration'),
        ),
      ),
    )
    .prepare(),
)

const rebindLease = prepared((db, t) =>
  captureWrite(
    db
      .update(t.sessionObservationCheckpoints)
      .set({
        providerSessionId: P('nextProviderSessionId'),
        bindingVersion: P('nextBindingVersion'),
        observationGeneration: P('nextObservationGeneration'),
        updatedAt: P('updatedAt'),
      })
      .where(
        inWorkspace(
          t.sessionObservationCheckpoints,
          ckSessionIs(t),
          eq(
            t.sessionObservationCheckpoints.provider,
            param(t.sessionObservationCheckpoints.provider, 'provider'),
          ),
          eq(
            t.sessionObservationCheckpoints.bindingVersion,
            param(t.sessionObservationCheckpoints.bindingVersion, 'bindingVersion'),
          ),
          eq(
            t.sessionObservationCheckpoints.observationGeneration,
            param(t.sessionObservationCheckpoints.observationGeneration, 'observationGeneration'),
          ),
          // THE FULL COMPARE-AND-SWAP: equal, or both NULL, which is what lets a
          // lease with no provider session id be rebound at all (`= NULL` would
          // match no row). `IS NOT DISTINCT FROM` says exactly that on both
          // engines; the long form `= ? OR (… IS NULL AND ? IS NULL)` gives
          // Postgres a bare parameter it cannot type.
          sql`${t.sessionObservationCheckpoints.providerSessionId} IS NOT DISTINCT FROM ${P('providerSessionId')}`,
        ),
      ),
  ).prepare(),
)

const rebindReceiptColumns = {
  provider: P('provider'),
  fromProviderSessionId: P('fromProviderSessionId'),
  fromBindingVersion: P('fromBindingVersion'),
  fromObservationGeneration: P('fromObservationGeneration'),
  toProviderSessionId: P('toProviderSessionId'),
  resultingBindingVersion: P('resultingBindingVersion'),
  resultingObservationGeneration: P('resultingObservationGeneration'),
  updatedAt: P('updatedAt'),
}

const upsertRebindReceipt = prepared((db, t) =>
  db
    .insert(t.sessionObservationRebinds)
    .values({ workspaceId: WORKSPACE, sessionId: P('sessionId'), ...rebindReceiptColumns })
    .onConflictDoUpdate({
      target: [t.sessionObservationRebinds.workspaceId, t.sessionObservationRebinds.sessionId],
      set: rebindReceiptColumns,
    })
    .prepare(),
)

/**
 * THE DAEMON'S OBSERVER IDENTITY, ON THE LEASE ROW (POD-7757): the provider session id the daemon
 * learned, written only onto the row that still has the report's provider, binding version and
 * generation and names no provider session yet. A report of an older (or newer) lease, or for a
 * row that already names one, matches no row.
 */
const applyLeaseIdentity = prepared((db, t) =>
  captureWrite(
    db
      .update(t.sessionObservationCheckpoints)
      .set({
        providerSessionId: P('providerSessionId'),
        updatedAt: P('updatedAt'),
      })
      .where(
        inWorkspace(
          t.sessionObservationCheckpoints,
          ckSessionIs(t),
          eq(
            t.sessionObservationCheckpoints.provider,
            param(t.sessionObservationCheckpoints.provider, 'provider'),
          ),
          eq(
            t.sessionObservationCheckpoints.bindingVersion,
            param(t.sessionObservationCheckpoints.bindingVersion, 'bindingVersion'),
          ),
          eq(
            t.sessionObservationCheckpoints.observationGeneration,
            param(t.sessionObservationCheckpoints.observationGeneration, 'observationGeneration'),
          ),
          isNull(t.sessionObservationCheckpoints.providerSessionId),
        ),
      ),
  ).prepare(),
)

const deleteLease = prepared((db, t) =>
  captureWrite(
    db
      .delete(t.sessionObservationCheckpoints)
      .where(inWorkspace(t.sessionObservationCheckpoints, ckSessionIs(t))),
  ).prepare(),
)

/** Durable causal observer leases: the observer identity of each observed session. */
export class ObservationCheckpointsRepository {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /**
   * The query builder every method below reads through [spec rules 34, 34a].
   *
   * A GETTER, not a field assigned in the constructor: rule 35 makes transaction
   * routing ambient, so this has to resolve the ENCLOSING transaction on every
   * access, and a field frozen at construction never could. B1 changes this one
   * line; no call site moves.
   */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * The change-log commit a fence that binds a lease runs in (POD-7757), set by the composition
   * root (`installSessionSourceWrites`). The session record reads of a lease whether it names a
   * provider session, so a fence with a provider session id (a resume, a handoff) that opens a
   * lease bound, or fills one in, changes the record and has to append it. A fence without one
   * binds nothing and runs in its own transaction. Without a hook (a store-level test) both do.
   */
  sessionRecordWrite?: ChangeLogCommit

  private async mapRow(r: LeaseSelect): Promise<ObservationLeaseRecord | null> {
    const provider = ObservationProvider.safeParse(r.provider)
    if (!provider.success) {
      log.warn('ignoring an observation lease with an invalid provider', {
        sessionId: String(r.sessionId),
        provider: r.provider,
      })
      return null
    }
    return {
      sessionId: r.sessionId,
      provider: provider.data,
      providerSessionId: r.providerSessionId,
      bindingVersion: r.bindingVersion,
      observationGeneration: r.observationGeneration,
      updatedAt: r.updatedAt,
    }
  }

  private async read(sessionId: SessionId): Promise<ObservationLeaseRecord | null> {
    const row = await leaseOf(this.db).get({ sessionId })
    return row ? await this.mapRow(row) : null
  }

  private async readRebindReceipt(sessionId: SessionId): Promise<{
    provider: ObservationLeaseRecord['provider']
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    fromProviderSessionId: string | null
    fromBindingVersion: number
    fromObservationGeneration: number
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    toProviderSessionId: string
    resultingBindingVersion: number
    resultingObservationGeneration: number
  } | null> {
    const row = await rebindReceiptOf(this.db).get({ sessionId })
    if (!row) return null
    const provider = ObservationProvider.safeParse(row.provider)
    if (!provider.success) return null
    return {
      provider: provider.data,
      fromProviderSessionId: row.fromProviderSessionId,
      fromBindingVersion: row.fromBindingVersion,
      fromObservationGeneration: row.fromObservationGeneration,
      toProviderSessionId: row.toProviderSessionId,
      resultingBindingVersion: row.resultingBindingVersion,
      resultingObservationGeneration: row.resultingObservationGeneration,
    }
  }

  /**
   * WHICH OF THESE SESSIONS HAVE A BOUND CONVERSATION (POD-7757): their lease names a provider
   * session. What a durable session record reads of its lease, one statement per 500 ids; a
   * tombstoned session is never in it.
   */
  async boundOf(sessionIds: readonly SessionId[]): Promise<Set<SessionId>> {
    const bound = new Set<SessionId>()
    for (let at = 0; at < sessionIds.length; at += 500) {
      const chunk = sessionIds.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await boundLeasesOfIds(this.db, size).all(inListValues(chunk, size))) {
        bound.add(row.sessionId as SessionId)
      }
    }
    return bound
  }

  async get(sessionId: SessionId): Promise<ObservationLeaseRecord | null> {
    return await this.read(sessionId)
  }

  /** {@link get} for a known set of sessions, one statement per 500 ids
   *  (POD-7036). A session with no lease is absent. */
  async leasesOf(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, ObservationLeaseRecord>> {
    const leases = new Map<SessionId, ObservationLeaseRecord>()
    const unique = [...new Set(sessionIds)]
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await leasesOfIds(this.db, size).all(inListValues(chunk, size))) {
        const lease = await this.mapRow(row)
        if (lease) leases.set(lease.sessionId, lease)
      }
    }
    return leases
  }

  /**
   * Fence a new observer before spawn/reattach is sent. Existing exact provider
   * identity is never replaced by a conflicting resume hint.
   */
  async advanceGeneration(
    sessionId: SessionId,
    provider: ObservationLeaseRecord['provider'],
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    providerSessionId: string | null,
  ): Promise<ObservationLeaseRecord> {
    const hook = providerSessionId === null ? undefined : this.sessionRecordWrite
    return await inChangeLogTransaction(hook, this.createOrJoinTransaction, async () => {
      const updatedAt = new Date().toISOString()
      // `DO NOTHING`, not `OR IGNORE`: see `openLease`.
      await openLease(this.db).run({ sessionId, provider, providerSessionId, updatedAt })
      await advanceLeaseGeneration(this.db).run({
        sessionId,
        provider,
        providerSessionId,
        updatedAt,
      })
      const lease = await this.read(sessionId)
      if (!lease || lease.provider !== provider) {
        throw new Error(`unable to advance observation generation for ${sessionId}`)
      }
      return lease
    })
  }

  /**
   * {@link advanceGeneration} for a set of sessions, in one transaction and a
   * fixed number of statements per 500 sessions (POD-7574): a daemon attach
   * fences every survivor it probes, thousands on a machine with that many
   * exited sessions, and one transaction each was a commit and five statements
   * each. Same result per session: a missing lease is opened, the generation
   * advances, and a provider id fills in only where none is stored.
   *
   * A lease another provider holds is where `advanceGeneration` throws. Here it
   * fails alone (POD-7574 review F5): that session is left untouched and is
   * ABSENT from the result, and the rest are fenced. The caller decides.
   */
  async advanceGenerations(
    entries: readonly {
      sessionId: SessionId
      provider: ObservationLeaseRecord['provider']
      /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
      providerSessionId: string | null
    }[],
  ): Promise<Map<SessionId, ObservationLeaseRecord>> {
    const wanted = new Map(entries.map((entry) => [entry.sessionId, entry]))
    if (wanted.size === 0) return new Map()
    // Only a provider session id can bind a lease (see `sessionRecordWrite`).
    const binds = entries.some((entry) => entry.providerSessionId !== null)
    const hook = binds ? this.sessionRecordWrite : undefined
    return await inChangeLogTransaction(hook, this.createOrJoinTransaction, async () => {
      const updatedAt = new Date().toISOString()
      const before = await this.leaseRowsOf([...wanted.keys()])
      // Another provider's lease is not touched at all.
      for (const [sessionId, row] of before) {
        if (row.provider !== wanted.get(sessionId)?.provider) wanted.delete(sessionId)
      }
      if (wanted.size === 0) return new Map()
      const ids = [...wanted.keys()]
      // Grouped by provider for the set update; a lease that is missing, or that
      // takes the provider id it lacks, goes through the one-row statements.
      const byProvider = new Map<ObservationLeaseRecord['provider'], SessionId[]>()
      for (const entry of wanted.values()) {
        const row = before.get(entry.sessionId)
        if (!row || (row.providerSessionId === null && entry.providerSessionId !== null)) {
          if (!row) await openLease(this.db).run({ ...entry, updatedAt })
          await advanceLeaseGeneration(this.db).run({ ...entry, updatedAt })
          continue
        }
        const group = byProvider.get(entry.provider) ?? []
        group.push(entry.sessionId)
        byProvider.set(entry.provider, group)
      }
      for (const [provider, group] of byProvider) {
        for (let at = 0; at < group.length; at += 500) {
          const chunk = group.slice(at, at + 500)
          const size = inListSize(chunk.length)
          await advanceLeaseGenerationsOfIds(this.db, size).run(
            inListValues(chunk, size, 'in', { provider, updatedAt }),
          )
        }
      }
      const leases = await this.leasesOf(ids)
      // A lease another provider opened meanwhile (Postgres, READ COMMITTED).
      for (const entry of wanted.values()) {
        if (leases.get(entry.sessionId)?.provider !== entry.provider) leases.delete(entry.sessionId)
      }
      return leases
    })
  }

  /**
   * THE DAEMON'S OBSERVER GENERATIONS (POD-7684): each lease below the generation the daemon
   * states is raised to it, in one transaction with one read of the leases. A lease at or above
   * it, or a session without a lease, is left as it is.
   *
   * Returns the sessions whose lease was raised.
   */
  async raiseGenerations(
    entries: readonly { sessionId: SessionId; observationGeneration: number }[],
  ): Promise<SessionId[]> {
    const wanted = new Map<SessionId, number>()
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.observationGeneration) || entry.observationGeneration < 1)
        continue
      wanted.set(
        entry.sessionId,
        Math.max(wanted.get(entry.sessionId) ?? 0, entry.observationGeneration),
      )
    }
    if (wanted.size === 0) return []
    const ids = [...wanted.keys()]
    const generations = await this.generationsOf(ids)
    const lower = ids.filter((id) => {
      const current = generations.get(id)
      return current !== undefined && current < (wanted.get(id) ?? 0)
    })
    if (lower.length === 0) return []
    return await this.createOrJoinTransaction(async () => {
      const updatedAt = new Date().toISOString()
      for (const sessionId of lower) {
        await raiseLeaseGeneration(this.db).run({
          sessionId,
          observationGeneration: wanted.get(sessionId) ?? 0,
          updatedAt,
        })
      }
      return lower
    })
  }

  /**
   * The start that took `observationGeneration` never happened and the process before it runs on:
   * the lease goes back to that process's generation, so its events and its end are not stale.
   * A lease that moved on meanwhile is left as it is.
   */
  async returnGeneration(sessionId: SessionId, observationGeneration: number): Promise<void> {
    await returnLeaseGeneration(this.db).run({
      sessionId,
      observationGeneration,
      updatedAt: new Date().toISOString(),
    })
  }

  /** The lease generation of each of a set of sessions that has a lease. */
  private async generationsOf(sessionIds: readonly SessionId[]): Promise<Map<SessionId, number>> {
    const generations = new Map<SessionId, number>()
    for (let at = 0; at < sessionIds.length; at += 500) {
      const chunk = sessionIds.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await leasesOfIds(this.db, size).all(inListValues(chunk, size))) {
        generations.set(row.sessionId as SessionId, Number(row.observationGeneration))
      }
    }
    return generations
  }

  /** The raw lease rows of a set of sessions, unparsed: what the fence decides on. */
  private async leaseRowsOf(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, { provider: string; providerSessionId: string | null }>> {
    const rows = new Map<SessionId, { provider: string; providerSessionId: string | null }>()
    for (let at = 0; at < sessionIds.length; at += 500) {
      const chunk = sessionIds.slice(at, at + 500)
      const size = inListSize(chunk.length)
      for (const row of await leaseIdentitiesOfIds(this.db, size).all(inListValues(chunk, size))) {
        rows.set(row.sessionId as SessionId, {
          provider: row.provider,
          providerSessionId: row.providerSessionId,
        })
      }
    }
    return rows
  }

  /**
   * Atomically replace one exact native provider binding. Both fences advance,
   * so observations and acknowledgements from the predecessor become inert.
   * Duplicate old→already-current-next requests return the durable current
   * lease without advancing again, including after process restart.
   */
  async rebindExact(input: {
    sessionId: SessionId
    provider: ObservationLeaseRecord['provider']
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    providerSessionId: string | null
    bindingVersion: number
    observationGeneration: number
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    nextProviderSessionId: string
  }): Promise<ObservationRebindResult> {
    return await this.createOrJoinTransaction(async () => {
      const current = await this.read(input.sessionId)
      if (!current) throw new Error(`missing observation lease for ${input.sessionId}`)
      if (current.provider !== input.provider) {
        return { kind: 'rejected', rejectionReason: 'provider_binding_mismatch', lease: current }
      }
      if (
        current.providerSessionId === input.nextProviderSessionId &&
        current.providerSessionId === input.providerSessionId &&
        current.bindingVersion === input.bindingVersion &&
        current.observationGeneration === input.observationGeneration
      ) {
        return { kind: 'accepted', disposition: 'unchanged', lease: current }
      }
      const receipt = await this.readRebindReceipt(input.sessionId)
      if (
        receipt?.provider === input.provider &&
        receipt.fromProviderSessionId === input.providerSessionId &&
        receipt.fromBindingVersion === input.bindingVersion &&
        receipt.fromObservationGeneration === input.observationGeneration &&
        receipt.toProviderSessionId === input.nextProviderSessionId &&
        current.providerSessionId === input.nextProviderSessionId &&
        current.bindingVersion === receipt.resultingBindingVersion &&
        current.observationGeneration >= receipt.resultingObservationGeneration
      ) {
        return { kind: 'accepted', disposition: 'duplicate', lease: current }
      }
      if (current.observationGeneration !== input.observationGeneration) {
        return {
          kind: 'rejected',
          rejectionReason: 'stale_observer_generation',
          lease: current,
        }
      }
      if (
        current.providerSessionId !== input.providerSessionId ||
        current.bindingVersion !== input.bindingVersion
      ) {
        return { kind: 'rejected', rejectionReason: 'provider_binding_mismatch', lease: current }
      }

      const bindingVersion = current.bindingVersion + 1
      const observationGeneration = current.observationGeneration + 1
      const updatedAt = new Date().toISOString()
      const result = await rebindLease(this.db).run({
        sessionId: input.sessionId,
        provider: input.provider,
        bindingVersion: input.bindingVersion,
        observationGeneration: input.observationGeneration,
        providerSessionId: input.providerSessionId,
        nextProviderSessionId: input.nextProviderSessionId,
        nextBindingVersion: bindingVersion,
        nextObservationGeneration: observationGeneration,
        updatedAt,
      })
      if (Number(result.changes) !== 1) {
        throw new Error(`observation rebind lease changed for ${input.sessionId}`)
      }
      const receiptRow = {
        sessionId: input.sessionId,
        provider: input.provider,
        fromProviderSessionId: input.providerSessionId,
        fromBindingVersion: input.bindingVersion,
        fromObservationGeneration: input.observationGeneration,
        toProviderSessionId: input.nextProviderSessionId,
        resultingBindingVersion: bindingVersion,
        resultingObservationGeneration: observationGeneration,
        updatedAt,
      }
      await upsertRebindReceipt(this.db).run(receiptRow)
      const lease = await this.read(input.sessionId)
      if (!lease) throw new Error(`missing rebound observation lease for ${input.sessionId}`)
      return { kind: 'accepted', disposition: 'advanced', lease }
    })
  }

  /**
   * THE DAEMON'S OBSERVER IDENTITY (POD-7757): write the provider session id the daemon learned
   * onto the lease, when the lease still has this provider, binding version and generation and
   * names no provider session yet. Returns whether the row changed; a report of another lease,
   * or one without a provider session id, changes nothing.
   */
  async applyIdentity(identity: {
    sessionId: SessionId
    provider: ObservationLeaseRecord['provider']
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    providerSessionId: string | null
    bindingVersion: number
    observationGeneration: number
  }): Promise<boolean> {
    const providerSessionId = identity.providerSessionId
    if (providerSessionId === null) return false
    // Binding a lease changes the session record: a change-log commit (see `sessionRecordWrite`).
    return await throughChangeLog(this.sessionRecordWrite, async () => {
      const result = await applyLeaseIdentity(this.db).run({
        sessionId: identity.sessionId,
        provider: identity.provider,
        bindingVersion: identity.bindingVersion,
        observationGeneration: identity.observationGeneration,
        providerSessionId,
        updatedAt: new Date().toISOString(),
      })
      return Number(result.changes) === 1
    })
  }

  async purge(sessionId: SessionId): Promise<void> {
    await deleteLease(this.db).run({ sessionId })
  }
}
