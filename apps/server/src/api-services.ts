/**
 * THE SERVICES A REQUEST MAY REACH (design "API without session objects", POD-8105, section
 * 3.1). Database only: every member reads and writes rows, creates a machine command or asks a
 * machine query, and none holds a session object, a daemon link or an `EventBus`.
 *
 * POD-8185 created this file as a ROOT of the api import walk (`scripts/api-boundary.ts`):
 * nothing it reaches may reach `live/`, and no constructor of a member may take an `EventBus`.
 * POD-8186 adds the first members and puts them on the data composition (`services`); POD-8187
 * adds the rest, each with its first caller.
 *
 * ONE SET PER WORKSPACE AND PROCESS, built by `composeData` on the data composition's ledger
 * (never a second `composeLedger` on the same store). A machine process's live composition takes
 * the same set: its registry registers the families it still serves on `syncWrite` and dedupes
 * through `mutations`, so a registration written against these services runs the same in an api
 * process and on the machine process's relay arm.
 */

import type { SessionId } from '@podium/model'
import type { WriteReceipt } from '@podium/protocol'
import { MutationLedger } from '@podium/sync'
import type { FeedPosition } from './gateway/feed-position'
import type { LedgerComposition } from './ledger-composition'
import { registerSessionUserStateRecord } from './modules/records/session-user-state-record'
import { SessionRecords } from './modules/sessions/records'
import { registerRename } from './modules/sessions/rename-target-path'
import type { Session } from './modules/sessions/session'
import { SessionRows } from './modules/sessions/session-rows'
import { SessionUserState } from './modules/sessions/session-user-state'
import { registerSessionUserStateCommands } from './modules/sessions/session-user-state-sync-write'
import { registerSessionTitle } from './modules/sessions/title-sync-write'
import { SyncWriteEntry } from './modules/sync-write/entry'
import { legacyMutationFallback } from './modules/sync-write/legacy-receipt'
import { SyncWriteRegistry } from './modules/sync-write/registry'
import type { SessionStore } from './store'
import { spanOpen } from './store/executor/executor'

export interface ApiServices {
  /** A request's session writes, one statement each (POD-8153). */
  readonly sessionRows: SessionRows
  /**
   * The durable session records, from rows only: an api process holds no session object, and
   * a machine process's request path reads the row as an api process does.
   */
  readonly sessionRecords: SessionRecords
  /**
   * A person's read marks and snoozes, by row (POD-8157): no session object and no write turn,
   * since they are not columns of the session row. The machine process's own writes (new
   * output re-arms unread, an ended turn clears the snoozes) use it too.
   */
  readonly sessionUserState: SessionUserState
  /** THE workspace's one dedup ledger (POD-382): a second would be a second in-flight map. */
  readonly mutations: MutationLedger
  /** The sync write entry point (ADR 12 D2) and its registry of registrations. */
  readonly syncWrite: SyncWriteEntry
}

/** What the services are built on: the data composition's store, ledger and feed position. */
export interface ApiServiceParts {
  readonly store: SessionStore
  readonly ledger: LedgerComposition
  /** Where the workspace's feed stands: the write receipt's identity. */
  readonly serving: FeedPosition
  readonly now: () => number
}

/** The registrations written against {@link ApiServices}: served by every process. */
export const API_SYNC_REGISTRATIONS = [
  'sessions.rename',
  'sessions.title',
  // A person's read mark and snooze, by row (POD-8157).
  'sessions.markRead',
  'sessions.markUnread',
  'snoozes.set',
  'snoozes.clear',
  'records.sessionUserState.edit',
  'records.sessionUserState.remove',
] as const

/** No session is resident where these services read: the records come from rows. */
const NO_RESIDENT_SESSIONS: ReadonlyMap<SessionId, Session> = new Map<SessionId, Session>()

/**
 * Build a workspace's api services. The solo-install receipt boundary (`legacy-receipt.ts`) is
 * read once here, as the registry read it at its boot.
 */
export async function composeApiServices(parts: ApiServiceParts): Promise<ApiServices> {
  const { store, ledger, serving, now } = parts
  const legacyReceiptOwner = await store.settings.retiredSoloMemberId()
  const legacyReceiptCutoff = await store.settings.legacyMutationReceiptCutoff(now())
  // Its unit is this workspace's write transaction: `apply` reads the receipt inside it, under
  // the workspace write lock, so the order of two deliveries comes from the database and not
  // from a process (POD-8100).
  const mutations = new MutationLedger(store.sync, now, async (fn) => await store.transact(fn))
  const syncWrite = new SyncWriteEntry({
    workspaceId: store.workspaceId,
    registry: new SyncWriteRegistry(),
    mutations,
    legacyFallback: (id, human) =>
      legacyMutationFallback(id, human, { owner: legacyReceiptOwner, before: legacyReceiptCutoff }),
    unitOfWork: async (fn) => await store.transact(fn),
    afterCommit: (step, label) => store.effect(step, label),
    spanOpen,
    writer: (mutationId) => ledger.writes.sync(mutationId),
    // THE RECEIPT (ADR 12 D2 step 8): the persisted feed identity and the change-log head, read
    // after the call's commit, so the head covers every row the call wrote.
    receipt: async (): Promise<WriteReceipt> => {
      const identity = await serving.identity()
      return { feedId: identity.feedId, epoch: identity.epoch, seq: await ledger.ledger.cursor() }
    },
  })
  const services: ApiServices = {
    sessionRows: new SessionRows(store),
    sessionRecords: new SessionRecords({ store, sessions: NO_RESIDENT_SESSIONS }),
    sessionUserState: new SessionUserState({ store, now }),
    mutations,
    syncWrite,
  }
  registerRename(syncWrite.registry, services)
  registerSessionTitle(syncWrite.registry, services)
  registerSessionUserStateCommands(syncWrite.registry, services)
  registerSessionUserStateRecord(syncWrite.registry, services)
  return services
}
