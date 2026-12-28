import { asUserId } from '@podium/model'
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
import { withDeclaredPublication } from './modules/effects/declared-kinds'
import { makeEffectFeedCapture } from './modules/effects/feed'
import { effectPublication, SERVED_EFFECT_KINDS } from './modules/effects/published-input'
import { EffectExecutorRegistry } from './modules/effects/registry'
import { InteractionFeedPublisher } from './modules/interactions/feed'
import { registerCommandStatusWriter } from './modules/machine-commands/command-status'
// Machine command kinds whose ends any role may run (POD-8060): the background worker's expiry
// deletes a save's file rows, so its kind is known wherever a store is composed. A clone's end
// registers the repository in whichever process ended it (POD-8082).
import './modules/files/write-command'
// Uninstalling Podium from a machine (POD-8116): created by an api process, ended by the machine
// process (or a machine's removal, a cancel, the worker's expiry), each of which runs its end.
import './modules/fleet/uninstall-command'
// The harness machine command kinds (POD-8074), in every role that composes a ledger: their
// commands are created by an api process, ended by a machine process and expired by the
// background worker.
import './modules/machines/harness-commands'
import './modules/repos/clone-command'
import './modules/fleet/folder-commands'
// An approved operation on a machine (POD-8076): its end settles the approval record wherever
// the command ends, the background worker's expiry and an api process's withdrawal included.
import './modules/approvals/machine-operations'
import './modules/sessions/upload-command'
import './modules/sessions/model-commands'
// A look at another session's work folder (POD-8073): the request in an api process creates the
// first leg; each leg's end, in whichever role ended it, creates the next one or ends the record.
import './modules/sessions/workspace-peek'
// Removing a copied login and a home, and clearing a person's browser sign-ins (POD-8075): a
// removal is created by an api process or the background worker, and ended by whichever role
// ended its command; the sign-ins summary is a machine query any api process passes on.
import './modules/credentials/removal-commands'
import './modules/cloud/prepare-sleep'
import './modules/cloud/project-hooks'
import './modules/desktop/sign-ins'
// A desktop action (POD-8123): the live control kind `desktop.act`, acted from any role's process
// and sent by the one that holds the machine's link.
import './modules/desktop/live-control'
// A sign-in on a machine and its home (POD-8117): started by an api process, its `home.ensure`
// ended by the machine's report, a cancel or the worker's expiry, wherever that is.
import './modules/credentials/sign-in-attempts'
// A ChatGPT sign-in's listener on a machine (POD-8189): created with the attempt by an api
// process, ended by the machine's report, a paste's cancel or the worker's expiry, wherever that is.
import './modules/credentials/chatgpt-plan/listen-command'
// An issue's worktree made for the sessions it has (POD-8068): created by whichever process
// starts the issue, ended by the machine's report, a cancel or the worker's expiry.
import './modules/issues/worktree-ensure-command'
import './modules/issues/worktree-remove-command'
// An issue's git actions as machine commands (POD-8067).
import './modules/issues/issue-git-commands'
// A session's run (POD-8068): created by any process that starts or wakes a session, its end
// written wherever it ended.
import './modules/sessions/run-command'
// A person's Stop (POD-8395): its record ends when the worker expires an offline machine's
// command, without loading a live session.
import './modules/sessions/interrupt-command'
// A queued message's delivery and withdraw (POD-8062): created by any role (the api queues, the
// background worker retries), handed over and ended by the machine process.
import './modules/sessions/deliver-command'
// Which rows a session's machine holds, and the release of rows that will never go again
// (POD-9031): created by the machine process (a reconnect, a turn boundary), an issue's close in
// any role, and the worker's queued-row expiry; ended wherever its end arrives.
import './modules/sessions/custody-command'
// An answer to an agent's question applied by the session's driver (POD-8064): created with the
// question's claim by any process that answers, ended wherever its end arrives.
import './modules/interactions/answer-command'
// A deleted session's end on its machine (POD-8066): created by whichever process deletes the
// session (an api request, the machine's own report, a sign-in's end), ended wherever it ends.
import './modules/sessions/session-remove-command'
// Bringing an issue's branch to another machine (POD-8071): the first leg is created by the
// process that starts the issue or ends the failed run; each leg's end, in whichever role ended
// it (the worker's expiry included), creates the next one or finishes the start.
import './modules/issues/branch-transfer'
// An agent's own branch, saved in Podium and brought to its task (POD-9345): created by the turn's
// end or the session's, ended wherever the command ends.
import './modules/cloud/agent-branches'
import { endSandboxesOf } from './modules/cloud/end'
// A deleted sandbox's return (POD-9333): each step's end, wherever it ends, makes the next one.
import './modules/cloud/return'
// Moving a session to another machine (POD-8072): the opening is a request; each leg's end, in
// whichever role ended it (the worker's expiry included), moves the record and creates the next.
import './modules/sessions/handoff/move'
import { makeMachineRecordCompare, storeCheckoutReach } from './modules/machines/records'
import { MessageFeedPublisher } from './modules/message-feed/feed'
import { makeNoticeFeedCapture } from './modules/notices/records'
import { makePersonMemoryFeedCapture } from './modules/person-memory/records'
import type { ReactionRegistry } from './modules/reactions/define'
import { reactionScheduler } from './modules/reactions/schedule'
import { serverReactions } from './modules/reactions/server-reactions'
import { makeInstancePreferencesFeedCapture } from './modules/settings/instance-record'
import { asSystemWrite, syncedWriteProvenance } from './plain-command-scope'
import { composeReading, type LedgerCompositionOptions as ReadingOptions } from './read-composition'
import type { SessionStore, StoreDatabase } from './store'
import { changeLogCommit } from './store/change-log-commit'
import { applyAfterCommit, spanOpen } from './store/executor/executor'
import { resolveAboveDatabase } from './store/settings'
import { installSessionSourceWrites } from './sync/session-source-writes'
import { type Hosted, WorkspaceHost } from './workspace-host'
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
  // A machine command's effect record is written and moved in the command's transaction, in
  // this process (POD-8015).
  registerCommandStatusWriter({ store, writer: writes.system('effects.command-status'), now })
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

/**
 * HOW THIS PROCESS WRITES ONE WORKSPACE'S RECORDS: its ledger composition, and the one effect
 * executor registry of that workspace in this process. Only the machine process's live part
 * registers executors on it (`live/effect-executors.ts`); every other process leaves it empty.
 * An effect's input is published by the rule of the kinds the server serves
 * (`effectPublication`), the same in every process, never by an executor (POD-8161).
 */
export interface WorkspaceLedger {
  readonly ledger: LedgerComposition
  readonly effectExecutors: EffectExecutorRegistry
}

/**
 * Compose {@link WorkspaceLedger} for `store`, in place of any made before: a new executor
 * registry and the ledger composition on it. Composition only, as {@link composeLedger}; the
 * caller attaches the store's change capture first. The data composition calls it once per
 * workspace (`workspace-composition.ts`); a registry built without one calls it for itself.
 */
export function composeWorkspaceLedger(
  store: SessionStore,
  options: { readonly now: () => number },
): WorkspaceLedger {
  return {
    // Every process publishes an effect's input by the same data (POD-8161).
    ledger: composeLedger(store, {
      effectExecutors: withDeclaredPublication(effectPublication(SERVED_EFFECT_KINDS)),
      now: options.now,
    }),
    effectExecutors: new EffectExecutorRegistry(),
  }
}

/**
 * A workspace's store as a job runner holds it (POD-8296): its change capture attached and its
 * ledger composed, so a job's write, and every handler it runs, writes records as a serving
 * process does. Its close raises the access-move mark and releases the store.
 */
export interface RecordWritingStore extends Hosted {
  readonly store: SessionStore
}

/**
 * THE STORES OF A PROCESS THAT RUNS JOBS AND HAS NO DATA HOST (the background worker): a
 * workspace's store opens on its first job's hold and is released when the last hold ended and
 * the host's idle time passed (`heldJobStores`), so the process keeps no store, no ledger
 * composition and no change capture of a workspace whose jobs are done. Its `close` closes
 * every one, before the database closes. A process with a data host holds its jobs' stores
 * there instead. `host.idleDropMs`: the host's idle time (a test's 0 drops at once).
 */
export function recordWritingStores(
  database: Pick<StoreDatabase, 'workspace' | 'releaseWorkspace'>,
  options: LedgerCompositionOptions,
  host: { readonly idleDropMs?: number } = {},
): WorkspaceHost<RecordWritingStore> {
  return new WorkspaceHost<RecordWritingStore>({
    ...host,
    compose: async (id) => {
      const store = await database.workspace(id)
      try {
        // The Ledger drains the store's change capture (POD-6920); once per database.
        await store.attachChangeLog()
        const composition = ledgerFor(store, options)
        return {
          id,
          store,
          close: async () => {
            try {
              await composition.flush()
            } finally {
              await database.releaseWorkspace(id)
            }
          },
        }
      } catch (error) {
        await database.releaseWorkspace(id)
        throw error
      }
    },
    // A job row names the workspace whose store scheduled it.
    exists: async () => true,
  })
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
  store.events.setLogCommit(changeLogCommit(writes.system('events.runtime')))
  // ONE HOOK ON THE ONE WRITE FUNNEL (POD-4764): every write to the messages table hands its
  // rows to the chat message feed inside its own transaction, so a person's messages and their
  // delivery status reach every device from the write path, whichever module moved them.
  const messageFeed = new MessageFeedPublisher({ ledger: writes.system('feed.messages') })
  store.messages.setFeedCapture(messageFeed.capture)
  store.sessions.setMessageWindowWrite(messageFeed.writeSessions)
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
  // ONE HOOK ON THE CLOUD MACHINE WRITES (POD-8516): every write to `cloud_machines` reaches
  // the feed inside its own transaction, from a command, a job or the control plane's report.
  store.cloudMachines.setLogCommit(changeLogCommit(writes.system('feed.cloudMachines')))
  store.users.setMemberRemoved(async (userId, deleted) => {
    await asSystemWrite(async () => {
      await store.removeMemberData(userId, deleted)
      await endSandboxesOf(store, userId)
    })
  })
  // ONE HOOK ON THE SETTINGS BLOB WRITE (POD-6677): every write of `meta['settings']`
  // publishes the instance settings record to every member inside its own transaction.
  const captureInstancePreferences = makeInstancePreferencesFeedCapture(
    writes.system('feed.instancePreferences'),
  )
  // Configuration above the database is resolved at boot. A settings write supplies its own
  // stored channel inside the transaction.
  const channelAboveSettings = resolveAboveDatabase('updateChannel')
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
