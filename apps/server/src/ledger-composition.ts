/**
 * THE LEDGER COMPOSITION: HOW A PROCESS WRITES RECORDS (POD-7755).
 *
 * Every process that writes the model writes it the same way: through ONE Ledger over its
 * workspace's store, whose Authority drains the database's change capture and appends the
 * records a write reached (POD-6920), under the sharing rules (feed visibility) that record each
 * person's access moves (POD-7552). This function builds that, from a store and nothing else:
 *
 * - the records built from the model tables (`databaseRecords`);
 * - feed visibility, the grants policy over them;
 * - the Ledger, with its ports: the store's transaction, post-commit work and the baseline fold
 *   on the outermost commit, the command's provenance, the access-move log, and the reactions
 *   (POD-7842): every declared reaction's job row saved with the change it follows;
 * - the write contexts (ADR 12 D9): the one scope mint, and the declared origins;
 * - the hooks on the store's write funnels, so a write to one of those tables reaches the log
 *   whoever makes it: sessions' record writes, the event log, messages, superagent threads,
 *   notices, the Concertmaster conversation, person memory, the instance settings blob, effect
 *   records and interactions. Without them such a write would run outside any change-log commit;
 * - the settlers that end a record in the transaction that ended its machine command (a Stop's,
 *   `session-interrupt-settler.ts`).
 *
 * It holds no subscriber, socket, feed or delivery state: nothing here serves a device. The
 * serving process builds its relay ON this composition (`relay.ts`), and the background worker
 * child (`background-worker.ts`) and a worker-only process's job runner build it for every
 * workspace whose job they run. So a job, or an effect settler, writes records in a worker
 * exactly as it does in a serving process, and devices get those records from the serving
 * edge's log tail (POD-7288).
 *
 * ONE PER STORE. Two Ledgers over one store would each keep their own dedup baseline and
 * broadcast order (`Ledger.authority`). The serving process's relay composes its store with
 * {@link composeLedger}, which replaces a composition made before (a relay built again over the
 * same store, as a test's restart does, owns its hooks as it always did); a job runner asks with
 * {@link ledgerFor}, which takes the store's composition when there is one and builds it only
 * where none exists (the background worker child, another workspace of a worker-only process).
 */

import { asUserId, type WorkspaceId } from '@podium/model'
import {
  CHANGE_LOG_OBSERVER,
  type GrantEdgeVisibilityPolicy,
  Ledger,
  type RecordSourcePort,
} from '@podium/sync'
import { FEED_RESCOPE_THRESHOLD } from '@podium/sync/bootstrap-worker'
import { composedLedgerOf, registerComposedLedger } from './composed-ledger'
import { edgeMovesAccess, type FeedVisibility } from './feed-visibility'
import { makeConcertmasterFeedCapture } from './modules/concertmaster/records'
import { makeEffectFeedCapture } from './modules/effects/feed'
import { InteractionFeedPublisher } from './modules/interactions/feed'
import { makeMachineRecordCompare, storeCheckoutReach } from './modules/machines/records'
import { MessageFeedPublisher } from './modules/message-feed/feed'
import { makeNoticeFeedCapture } from './modules/notices/records'
import { makePersonMemoryFeedCapture } from './modules/person-memory/records'
import type { ReactionRegistry } from './modules/reactions/define'
import { reactionScheduler } from './modules/reactions/schedule'
import { serverReactions } from './modules/reactions/server-reactions'
import { registerSessionInterruptSettler } from './modules/sessions/session-interrupt-settler'
import { makeInstancePreferencesFeedCapture } from './modules/settings/instance-record'
import { makeThreadFeedCapture } from './modules/superagent/thread-records'
import { asSystemWrite, syncedWriteProvenance } from './plain-command-scope'
import { composeReading, type LedgerCompositionOptions as ReadingOptions } from './read-composition'
import type { SessionStore, StoreDatabase } from './store'
import { changeLogCommit } from './store/change-log-commit'
import { applyAfterCommit, spanOpen } from './store/executor/executor'
import { installSessionSourceWrites } from './sync/session-source-writes'
import { WriteContexts } from './write-contexts'

export { composedLedgerOf } from './composed-ledger'
export {
  composeReading,
  composeReadLedger,
  type ReadComposition,
  type ReadLedgerComposition,
} from './read-composition'

/** How a writing process composes its Ledger: the reading options, and its reactions. */
export interface LedgerCompositionOptions extends ReadingOptions {
  /**
   * The reactions the write path schedules (POD-7842). Default: the server's
   * (`modules/reactions/server-reactions.ts`); a test passes its own registry.
   */
  readonly reactions?: ReactionRegistry
}

export interface LedgerComposition {
  readonly store: SessionStore
  readonly records: RecordSourcePort
  readonly feedVisibility: FeedVisibility
  /** The grants policy over feed visibility, the Ledger's and the relay's room routing. */
  readonly visibility: GrantEdgeVisibilityPolicy
  readonly ledger: Ledger
  readonly writes: WriteContexts
  /**
   * Raise the access-move mark before the process ends (bounded), so the next start has no
   * tail to replay. Call it once nothing else commits.
   */
  flush(): Promise<void>
}

/** `store`'s composition: the one already built, else a new one with `options`. */
export function ledgerFor(
  store: SessionStore,
  options: LedgerCompositionOptions,
): LedgerComposition {
  return composedLedgerOf(store) ?? composeLedger(store, options)
}

/**
 * Build `store`'s ledger composition, in place of any made before. Composition only: no
 * statement runs here. The caller attaches the store's change capture first
 * (`SessionStore.attachChangeLog`).
 */
export function composeLedger(
  store: SessionStore,
  options: LedgerCompositionOptions,
): LedgerComposition {
  const { now } = options
  const { records, feedVisibility, visibility } = composeReading(store, options)
  const ledger = new Ledger({
    visibility,
    anchors: feedVisibility.anchors,
    rescopeThreshold: FEED_RESCOPE_THRESHOLD,
    listenerPrincipal: CHANGE_LOG_OBSERVER,
    repo: store.sync,
    // POD-7552: each human's last access move, kept past the log's retention.
    accessMoves: {
      recordAccessMoves: async (moves, through) =>
        await store.sync.recordAccessMoves(moves, through),
      readRecordedThrough: async () => await store.sync.readRecordedThrough(),
      raiseRecordingStart: async (seq) => await store.sync.raiseRecordingStart(seq),
      movesAccess: edgeMovesAccess,
      // THE WRITER TELLS WHOSE ACCESS MOVED (POD-7766, design 10): the process that holds a
      // person's rooms and topics may be another one, and re-checks them on this signal.
      onMoved: (humans) => {
        for (const human of humans) {
          store.database.wakeUps.publishVisibility(store.workspaceId, asUserId(human))
        }
      },
    },
    now,
    transact: async (fn) => await store.transact(fn),
    // Subscriber delivery waits for the OUTERMOST commit, not for the nested savepoint this
    // commit may be [POD-3260, spec §3.3 mechanism 3]. With no span open (the common case, a
    // top-level ledger.commit) it runs at once, as a tracked effect rather than a floating
    // promise: its visibility pass reads sessions, and a delivery still reading when the store
    // began to close had that read refused, unhandled [POD-6226].
    postCommit: (step, label) => store.effect(step, label),
    // The BASELINE FOLD is mechanism 1 on the same commit, and it is a separate port because it
    // is a separate contract: an outer rollback must take the fold with it, or process memory
    // keeps claiming rows the database never kept [POD-3328, spec §3.3 mechanism 1].
    applyCommit: { spanOpen, onCommit: applyAfterCommit },
    // WHICH COMMAND IS APPENDING (ADR 2 D8, POD-6273): the sync write entry point opens a
    // provenance scope around each command's unit of work, and the Authority stamps every row it
    // appends there with the command's mutationId and causationId. Outside a scope it stamps
    // nothing. Inside a plain command (ADR 12 D8, POD-6360) it refuses: a plain handler has no
    // access to the Authority, so it cannot write synced data by accident.
    provenance: syncedWriteProvenance,
    // DERIVED CHANGE CAPTURE (POD-6920, design POD-6253 §3): a commit names nothing; the
    // Authority drains what the write changed.
    records,
    // REACTIONS (POD-7842, POD-7833 design D3): the follow-ups a feature declared on a record
    // type are saved as job rows in the commit's transaction, whichever process writes.
    reactions: reactionScheduler(store, options.reactions ?? serverReactions),
  })
  // WHO MAY WRITE (ADR 12 D9, POD-6592): the Ledger's scope mint, taken once, here. The sync
  // write entry point mints each command's scope from it; every other writer is a declared
  // origin (`write-contexts.ts`).
  const writes = new WriteContexts(ledger, ledger.takeScopeMint())
  installStoreWriteHooks(store, writes, now)
  // A Stop's record ends in the transaction that ended its command, in this process (POD-7675).
  registerSessionInterruptSettler({
    store,
    writer: writes.system('effects.session-interrupt'),
    now,
  })
  const composition: LedgerComposition = {
    store,
    records,
    feedVisibility,
    visibility,
    ledger,
    writes,
    flush: async () => await ledger.authority.flushAccessMoves(),
  }
  registerComposedLedger(store, composition)
  return composition
}

/** The workspaces' stores a job runner runs its jobs on, each with its ledger composition. */
export interface RecordWritingStores {
  /**
   * `workspaceId`'s store, its change capture attached and its ledger composed (the one the
   * process already has, else a new one): a job's write, and every handler it runs, writes
   * records as a serving process does. The job runner's `workspaceStore`.
   */
  store(workspaceId: WorkspaceId): Promise<SessionStore>
  /** Raise the access-move mark of every composition handed out (bounded), before the close. */
  flush(): Promise<void>
}

/** {@link RecordWritingStores} over `database`, composing with `options` where none exists. */
export function recordWritingStores(
  database: Pick<StoreDatabase, 'workspace'>,
  options: LedgerCompositionOptions,
): RecordWritingStores {
  const used = new Set<LedgerComposition>()
  return {
    store: async (workspaceId) => {
      const store = await database.workspace(workspaceId)
      // The Ledger drains the store's change capture (POD-6920); once per database.
      await store.attachChangeLog()
      used.add(ledgerFor(store, options))
      return store
    },
    flush: async () => {
      await Promise.all([...used].map(async (composition) => await composition.flush()))
    },
  }
}

/**
 * THE HOOKS ON THE STORE'S WRITE FUNNELS: each table below reaches the log from its write path,
 * whichever module, process or job writes it, inside the write's own transaction.
 */
function installStoreWriteHooks(
  store: SessionStore,
  writes: WriteContexts,
  now: () => number,
): void {
  // ONE HOOK ON THE MACHINE, GRANT AND MEMBER WRITES (POD-6920): each is one change-log commit
  // that appends the machine and access records it reached, with the checkout reach they moved.
  // A member row the background worker's lane `identity` writes goes through it too (POD-7954):
  // without it the write runs uncommitted and the store refuses its undrained capture.
  const compareMachineRecords = makeMachineRecordCompare(
    store,
    writes.system('machines.records'),
    storeCheckoutReach(store, now),
  )
  store.grants.machineRecordWrites.compare = async (write, writer) =>
    await asSystemWrite(async () => await compareMachineRecords(write, writer))
  installSessionSourceWrites(store, writes.system('sessions.live'))
  store.sessions.setSnoozeLapseCommit(changeLogCommit(writes.system('sessions.snoozeLapse')))
  // ONE HOOK ON THE ONE APPEND (POD-1772): every orchestrator event write goes through
  // `store.events.appendEvent`, and every retention batch through `pruneEventBatch`. Each runs
  // this commit in its own transaction, which drains the change capture, so the issue-event
  // window and a session's transcript flag reach the feed from the write path (POD-6920).
  store.events.setLogCommit(changeLogCommit(writes.system('feed.issueEvents')))
  // ONE HOOK ON THE ONE WRITE FUNNEL (POD-4764): every write to the messages table hands its
  // rows to the chat message feed inside its own transaction, so a person's messages and their
  // delivery status reach every device from the write path, whichever module moved them.
  const messageFeed = new MessageFeedPublisher({ ledger: writes.system('feed.messages') })
  store.messages.setFeedCapture(messageFeed.capture)
  store.sessions.setMessageWindowWrite(messageFeed.writeSessions)
  // ONE HOOK ON THE THREAD WRITE FUNNEL (POD-6675): every write to `superagent_threads`
  // publishes the thread's record to its owner's devices inside its own transaction.
  store.superagent.setThreadFeedCapture(
    makeThreadFeedCapture(writes.system('feed.superagentThreads')),
  )
  store.users.setMemberCreated(
    async (userId) =>
      await asSystemWrite(async () => await store.superagent.seedMemberGlobalThread(userId)),
  )
  // ONE HOOK ON THE NOTICE WRITE FUNNEL (POD-6881): every write to `notices` publishes the open
  // notice (or its removal) to its recipient's devices inside its own transaction.
  store.notices.setFeedCapture(makeNoticeFeedCapture(writes.system('feed.notices')))
  // ONE HOOK ON THE CONCERTMASTER CONVERSATION'S WRITE FUNNEL (POD-7211): every write to
  // `concertmaster_entries` publishes the entry to the devices that show its session's
  // conversation, inside its own transaction.
  store.concertmaster.setFeedCapture(
    makeConcertmasterFeedCapture(writes.system('feed.concertmaster')),
  )
  // ONE HOOK ON THE PERSON MEMORY WRITE FUNNEL (POD-7745): every write to `memory_facts`
  // publishes the fact (or its removal) to its owner's devices inside its own transaction. A
  // removed member's memory goes in the removal's.
  store.personMemory.setFeedCapture(makePersonMemoryFeedCapture(writes.system('feed.personMemory')))
  store.users.setMemberRemoved(async (userId) => {
    await asSystemWrite(async () => await store.personMemory.deleteOwner(userId))
  })
  // ONE HOOK ON THE SETTINGS BLOB WRITE (POD-6677): every write of `meta['settings']`
  // publishes the instance settings record to every member inside its own transaction.
  const captureInstancePreferences = makeInstancePreferencesFeedCapture(
    writes.system('feed.instancePreferences'),
  )
  // Configuration above the database is resolved at boot. A settings write supplies its own
  // stored channel inside the transaction.
  const channelAboveSettings = store.settings.resolve('updateChannel', undefined, {})
  const fixedFleetChannel =
    channelAboveSettings.source === 'default' ? undefined : channelAboveSettings.value
  store.settings.setInstanceFeedCapture(async (write, next) => {
    // A preference write with no blob of its own (personal rows): its blob write, if any,
    // comes back through here with `next`.
    if (next === undefined) return await captureInstancePreferences(write)
    await store.machines.recordContext.writeFleetChannel(
      fixedFleetChannel ?? next.deployment.updateChannel ?? 'stable',
      async () => await captureInstancePreferences(write, next),
    )
  })
  // ONE-SHOT EFFECTS AS DATA (ADR 12 D5 E2, POD-6357): every write to the effects table reaches
  // the feed inside its own transaction.
  store.effects.setFeedCapture(makeEffectFeedCapture(writes.system('feed.effects')))
  // Pending agent questions (POD-2020): every write to the interactions table.
  const interactionFeed = new InteractionFeedPublisher({
    ledger: writes.system('feed.interactions'),
  })
  store.interactions.setFeedCapture(interactionFeed.capture)
}
