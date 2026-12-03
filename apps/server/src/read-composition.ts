/**
 * THE READING HALF OF THE LEDGER COMPOSITION (POD-7766).
 *
 * What reading a workspace's change log takes, and nothing that writes: the records built from
 * the model tables, feed visibility and the grants policy over them, and (for the Sync process)
 * an Authority that reads pages of the log and scopes them. The writing composition
 * (`ledger-composition.ts`) builds its Ledger on {@link composeReading}; the Sync process builds
 * {@link composeReadLedger} and imports nothing of the writing half: no write hook, no settler,
 * no scope mint, no access-move recording.
 */

import {
  Authority,
  GrantEdgeVisibilityPolicy,
  NoDelegationsGranted,
  type RecordSourcePort,
} from '@podium/sync'
import { FEED_RESCOPE_THRESHOLD } from '@podium/sync/bootstrap-worker'
import { type FeedVisibility, makeFeedVisibility } from './feed-visibility'
import type { EffectExecutorRegistry } from './modules/effects/registry'
import type { SessionStore } from './store'
import { databaseRecords } from './sync/record-source'

export interface LedgerCompositionOptions {
  /**
   * The effect kinds this server serves, as an effect record publishes its input: the server's
   * executor registry (its kinds register on it after the composition is built), or, in a
   * process that holds no executor, `effectPublication(kinds)` with the kinds the server named.
   */
  readonly effectExecutors: Pick<EffectExecutorRegistry, 'get'>
  /** The server's clock. */
  readonly now: () => number
}

/**
 * THE READING HALF (POD-7766): what reading the log takes and nothing that writes. The records
 * built from the model tables and the sharing rules over them. Shared by the writing
 * composition (`ledger-composition.ts`) and by the Sync process's {@link composeReadLedger}, so a socket on either
 * is scoped by the same rules.
 */
export interface ReadComposition {
  readonly store: SessionStore
  readonly records: RecordSourcePort
  readonly feedVisibility: FeedVisibility
  /** The grants policy over feed visibility. */
  readonly visibility: GrantEdgeVisibilityPolicy
}

/** Build the reading half over `store`. Composition only: no statement runs, nothing installs. */
export function composeReading(
  store: SessionStore,
  options: LedgerCompositionOptions,
): ReadComposition {
  // EVERY RECORD, BUILT FROM THE MODEL TABLES (design POD-6253 §1). The Authority drains the
  // database's change capture through it and builds the records a write reached (POD-6920),
  // and the start-up load and the sharing rules read current values from it (POD-6770).
  const records = databaseRecords({
    store,
    effectExecutors: options.effectExecutors,
    now: options.now,
  })
  const feedVisibility = makeFeedVisibility({
    store,
    audiencesFor: (kind, ids) => store.grants.visibilityAudiencesFor(kind, ids),
    authorizationRevision: () => store.grants.visibilityRevision(),
    currentRecords: records.build,
  })
  const visibility = new GrantEdgeVisibilityPolicy(feedVisibility.state, new NoDelegationsGranted())
  return { store, records, feedVisibility, visibility }
}

/**
 * THE SYNC PROCESS'S COMPOSITION (POD-7766): the reading half and an Authority over the log
 * that can read pages and scope them, and nothing else. No write hook on the store, no
 * settler, no scope mint, no access-move recording, no post-commit work: the Authority's
 * write funnel is there because the class has one, and nothing here calls it; on the Sync
 * process's read-only connection a write could not commit anyway.
 */
export interface ReadLedgerComposition extends ReadComposition {
  readonly authority: Authority
}

/** Build {@link ReadLedgerComposition} over `store`. No statement runs here. */
export function composeReadLedger(
  store: SessionStore,
  options: LedgerCompositionOptions,
): ReadLedgerComposition {
  const reading = composeReading(store, options)
  const authority = new Authority({
    store: store.sync,
    now: options.now,
    transact: async (fn) => await store.transact(fn),
    visibility: reading.visibility,
    anchors: reading.feedVisibility.anchors,
    rescopeThreshold: FEED_RESCOPE_THRESHOLD,
    records: reading.records,
  })
  return { ...reading, authority }
}
