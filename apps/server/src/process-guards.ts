/**
 * THE IN-MEMORY GUARDS THAT STAY (POD-8132; design "One-at-a-time guards on the server", POD-7832).
 *
 * A workspace is served by several server processes (api, machine, the Sync process, the
 * background worker), so a field in one process's memory that makes work for a key wait, or drops
 * a second caller, guards nothing between them. `scripts/check-process-guards.ts` (run as
 * `bun run lint:process-guards` in `bun run test`) finds every such field in the server and the
 * packages it runs; each one must be listed here with its reason, and an entry the scan no
 * longer finds fails as stale. Whoever moves or renames the code updates its entry (`file` and
 * `name`). Never list a whole file.
 *
 * Before you add an entry, use what docs/agents/server-data.md, "One at a time across server
 * processes", names instead: a job key, a command id, a decision inside the write transaction,
 * a unique row, a job hold, or the file store's conditions.
 *
 * THE EIGHT REASONS. `why` is one sentence.
 *  - `link-order`: the order of one link, socket or log follow. `why` names, with its file, the
 *    stored value or fenced write that makes a second process harmless.
 *  - `own-transactions`: this process's own transactions and its own work: what it started,
 *    claimed through a row, or waits for at close. Nothing another process could join.
 *  - `coalescing`: "run once more after" or "join the one running"; a second run in another
 *    process would be correct, only wasteful. `why` names the stored value or fenced write that
 *    makes it so, with its file.
 *  - `cache-fill`: one fill of a per-process cache, or of a cache that lives for one call.
 *  - `awaits-machine`: correlation of a question to a machine with its answer; `until` names the
 *    task that moves it to rows.
 *  - `own-links`: this process's own sockets and child processes; `why` names the link.
 *  - `projection`: a per-process copy of stored rows that a listener or wake-up rebuilds; `why`
 *    names the listener and the stored value that re-checks a decision, with its file.
 *  - `owned`: kept until the task in `until` deletes or converts it (named in `why` too).
 */

/** The eight reasons; `scripts/check-process-guards.ts` refuses any other. */
export type ProcessGuardReason =
  | 'link-order'
  | 'own-transactions'
  | 'coalescing'
  | 'cache-fill'
  | 'awaits-machine'
  | 'own-links'
  | 'projection'
  | 'owned'

export interface ProcessGuardEntry {
  /** Repository-relative path of the file. */
  readonly file: string
  /** `Class.field`, or `function:variable` for a closure variable. */
  readonly name: string
  readonly reason: ProcessGuardReason
  readonly why: string
  /** The task that deletes or converts it: required for `owned` and `awaits-machine`. */
  readonly until?: `POD-${number}`
}

export interface GuardHelper {
  /** The class name. */
  readonly name: string
  readonly why: string
}

/**
 * Classes whose instance holds a per-key wait (a promise chain or a lock). Every `new` of one is
 * a site, wherever it is made. A class that holds a per-key promise chain is added here.
 */

export const GUARD_HELPERS: readonly GuardHelper[] = [
  {
    name: 'KeyedMutex',
    why: 'a per-key promise chain inside one process (packages/blob-store/src/internal.ts)',
  },
  {
    name: 'VersionedMutex',
    why: 'a promise chain over one in-memory state model (apps/server/src/store/executor/state-models.ts)',
  },
]

export const PROCESS_GUARD_ALLOWLIST: readonly ProcessGuardEntry[] = [
  {
    file: 'apps/server/src/runtime-health.ts',
    name: 'ProcessRuntimeHealth.diagnosticSample',
    reason: 'cache-fill',
    why: 'Coalesces the one five-second process runtime diagnostic sample declared in server-data.md (POD-8707); holds only aggregates and process counters, never rows, workspace keys, admission or write decisions. Each process samples its own health independently.',
  },
  {
    file: 'apps/server/src/runtime-health.ts',
    name: 'ProcessRuntimeHealth.summarizing',
    reason: 'own-transactions',
    why: "Coalesces this process's own diagnostic reads and minute log line; every other process must publish its own counters and native delay histogram independently.",
  },
  {
    file: 'apps/server/src/server.ts',
    name: 'bootServer:tempSweepWork',
    reason: 'own-transactions',
    why: "This process's own start-up sweep of its temporary files, waited for at close; it touches no workspace row.",
  },
  {
    file: 'apps/server/src/server.ts',
    name: 'bootServer:syncWorkerStarting',
    reason: 'own-transactions',
    why: "This process's own start of its Sync worker child, waited for at close; another process starts its own.",
  },
  {
    file: 'apps/server/src/server.ts',
    name: 'bootServer:jobsStarting',
    reason: 'own-transactions',
    why: "This process's own start of its job runner, waited for at close; claims of jobs are guarded by the jobs row.",
  },
  {
    file: 'apps/server/src/installation.ts',
    name: 'InstallationChildren.backgroundFilesPaused',
    reason: 'own-links',
    why: "Pauses this installation's own background worker child (its child link) while files move; another process supervises its own children.",
  },
  {
    file: 'apps/server/src/installation.ts',
    name: 'InstallationChildren.jobsStarting',
    reason: 'own-links',
    why: "This installation's own job start, awaited before its background worker child link is paused; it decides nothing for another process.",
  },
  {
    file: 'apps/server/src/installation.ts',
    name: 'startInstallation:lakeConversionWork',
    reason: 'own-transactions',
    why: "This installation's own one-time transcript lake conversion at start, awaited at close; the conversion records its progress on disk.",
  },
  {
    file: 'apps/server/src/installation.ts',
    name: 'startLiveInstallation:settling',
    reason: 'own-links',
    why: "One settle at a time of this installation's own deferred data plane child (its child link); each process settles its own children.",
  },
  {
    file: 'apps/server/src/transfer-store-control.ts',
    name: 'ownerForChild:turn',
    reason: 'own-links',
    why: "Orders fence, release and restart asks from this process's own machine child on its control link, and holds the fence in this parent's memory; another process supervises its own child.",
  },
  {
    file: 'apps/server/src/sync-worker/worker-client.ts',
    name: 'SyncWorkerClient.terminations',
    reason: 'own-links',
    why: "This process's own Sync worker child processes still exiting, awaited at close; the children are links of this process only.",
  },
  {
    file: 'apps/server/src/workspace-host.ts',
    name: 'WorkspaceHost.entries',
    reason: 'cache-fill',
    why: "One load per workspace of this process's per-workspace composition; another process loads its own, and every load reads the stored rows.",
  },
  {
    file: 'apps/server/src/workspace-host.ts',
    name: 'WorkspaceHost.running',
    reason: 'own-transactions',
    why: 'Caps how many workspace loads this process runs at once (its own memory and start-up work); each process caps its own loads.',
  },
  {
    file: 'apps/server/src/workspace-edge.ts',
    name: 'createWorkspaceEdge:httpInFlight',
    reason: 'own-transactions',
    why: 'Caps admitted HTTP requests of each hosted workspace in this api process through response completion; other api processes protect their own HTTP capacity independently.',
  },
  {
    file: 'apps/server/src/sync/routes.ts',
    name: 'registerSyncRoutes:active',
    reason: 'own-transactions',
    why: 'Caps the delta reads this process serves at once (its own memory); a refused client retries, and each process protects its own capacity.',
  },
  {
    file: 'apps/server/src/client-relocation.ts',
    name: 'clientRelocations:operations',
    reason: 'own-links',
    why: "The plaintext move claims for this server's own client sockets, kept until it tells them where to go; the code hashes are rows, and moves are self-hosted only (POD-8160 refuses them on hosted; POD-7832 keeps it).",
  },
  {
    file: 'apps/server/src/identity/identity-changes.ts',
    name: 'listenForIdentityChanges:recovering',
    reason: 'coalescing',
    why: "Joins callers onto one recovery that schedules the identity catch-up jobs; scheduling is an upsert of the jobs row by kind and key (modules/jobs/schedule.ts), so a second process's recovery schedules the same rows.",
  },
  {
    file: 'apps/server/src/auto-continue.ts',
    name: 'AutoContinueController.loops',
    reason: 'owned',
    why: 'In-memory auto-continue retry loops per session; POD-7676 moves session continuation to its machine and deletes them.',
    until: 'POD-7676',
  },
  {
    file: 'apps/server/src/live/relay.ts',
    name: 'SessionRegistry.recovering',
    reason: 'owned',
    why: 'One recovery pass of the resident sessions of this process at a time; goes with the session objects of the machine process (POD-7710).',
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/live/relay.ts',
    name: 'SessionRegistry.backgroundTasks',
    reason: 'owned',
    why: 'Background work of resident sessions, awaited at close; goes with the session objects of the machine process (POD-7710).',
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/worker-services.ts',
    name: 'createWorkerServices:kept',
    reason: 'cache-fill',
    why: "One build per workspace of the background worker's own api services, keyed by workspace id; another process builds its own, and every service reads and writes the stored rows.",
  },
  {
    file: 'apps/server/src/store.ts',
    name: 'StoreDatabase.workspaces',
    reason: 'cache-fill',
    why: "One open of each workspace's store in this process, keyed by workspace id; another process opens its own handle on the same database.",
  },
  {
    file: 'apps/server/src/store.ts',
    name: 'StoreDatabase.releasing',
    reason: 'own-transactions',
    why: "This process's own release of a workspace's store handle, waited for by its next open; keyed by workspace id.",
  },
  {
    file: 'apps/server/src/store.ts',
    name: 'StoreDatabase.closing',
    reason: 'own-transactions',
    why: "One close of this process's own database handle; a second close joins it.",
  },
  {
    file: 'apps/server/src/store.ts',
    name: 'StoreDatabase.legacyScrub',
    reason: 'cache-fill',
    why: 'One run per process of the legacy snapshot scrub; the scrub reads and rewrites stored rows and is safe to run again in another process.',
  },
  {
    file: 'apps/server/src/store.ts',
    name: 'StoreDatabase.changeLogAttached',
    reason: 'cache-fill',
    why: "One attach per process of the change capture to this process's own database handle; each handle attaches its own.",
  },
  {
    file: 'apps/server/src/store/events.ts',
    name: 'EventsRepository.appendDrain',
    reason: 'own-transactions',
    why: "Drains this process's own batched event appends in order before a read or close; another process appends its own batch.",
  },
  {
    file: 'apps/server/src/store/executor/executor.ts',
    name: 'createStoreExecutor:workspaceEffects',
    reason: 'own-transactions',
    why: "The post-commit effects of this process's own transactions per workspace, awaited at a workspace's release; keyed by workspace id.",
  },
  {
    file: 'apps/server/src/store/executor/post-commit.ts',
    name: 'PostCommitRunner.draining',
    reason: 'own-transactions',
    why: "Runs this process's own post-commit effects one batch at a time, in commit order; another process drains its own commits.",
  },
  {
    file: 'apps/server/src/store/executor/post-commit.ts',
    name: 'PostCommitRunner.inFlightEffects',
    reason: 'own-transactions',
    why: "This process's own post-commit effects still running, awaited when it drains or closes; another process runs the effects of its own commits.",
  },
  {
    file: 'apps/server/src/store/executor/scheduler.ts',
    name: 'createScheduler:pending',
    reason: 'own-transactions',
    why: "The queue of this process's own transactions waiting for its connection or SQLite writer; between processes the driver's BEGIN IMMEDIATE or workspace row lock decides.",
  },
  {
    file: 'apps/server/src/store/executor/scheduler.ts',
    name: 'createScheduler:persistenceSettled',
    reason: 'own-transactions',
    why: "Whether this process's own last write has reached disk before it closes; another process tracks its own writes.",
  },
  {
    file: 'apps/server/src/store/executor/scheduler.ts',
    name: 'acquireAndRun:revoking',
    reason: 'own-transactions',
    why: "The revoke of this process's own lease activity, awaited by the same acquire; it lives for one call.",
  },
  {
    file: 'apps/server/src/store/executor/scheduler.ts',
    name: 'createScheduler.detachedRead:revoking',
    reason: 'own-transactions',
    why: "The revoke of this process's own detached read activity, awaited by the same read; it lives for one call.",
  },
  {
    file: 'apps/server/src/store/executor/state-models.ts',
    name: 'VersionedMutex.tail',
    reason: 'own-transactions',
    why: "Orders this process's own writes to one in-memory state model; the stored write runs in the workspace's write transaction, which orders processes.",
  },
  {
    file: 'apps/server/src/store/repos.ts',
    name: 'ReposRepository.transactionRegistries',
    reason: 'cache-fill',
    why: 'One repository registry read per transaction of this process (keyed by the transaction object); each transaction reads the rows again.',
  },
  {
    file: 'apps/server/src/store/workspace-wake-up-pg.ts',
    name: 'pgWakeUpTransport:listening',
    reason: 'own-links',
    why: "This process's own Postgres LISTEN connection for wake-ups, awaited at close; each process listens on its own connection.",
  },
  {
    file: 'apps/server/src/store/workspace-wake-up.ts',
    name: 'WakeUpHub.receiveWindows',
    reason: 'coalescing',
    why: "Bounds only this process's Postgres hint-triggered reads; listeners re-read the stored feed head (store/wake-up-reads.ts), member access rows, job queue and workspace state. A trailing broad wake-up (store/workspace-wake-up.ts) preserves coalesced hints; every other process independently reads the same durable rows.",
  },
  {
    file: 'apps/server/src/store/workspace-wake-up.ts',
    name: 'WakeUpHub.flushImmediate',
    reason: 'coalescing',
    why: "Coalesces this process's wake-up sends into one per turn; a second process sends its own, and every receiver reads the stored feed head (store/workspace-wake-up.ts) after a wake-up.",
  },
  {
    file: 'apps/server/src/store/workspace-wake-up.ts',
    name: 'WakeUpHub.sending',
    reason: 'coalescing',
    why: "One send of this process's wake-ups at a time; a wake-up only asks a receiver to read the stored feed head (store/workspace-wake-up.ts), so a second one from another process is harmless.",
  },
  {
    file: 'apps/server/src/live/gateway/daemon-socket.ts',
    name: 'wireDaemonSocket:acceptedCaps',
    reason: 'own-links',
    why: 'The capabilities this daemon socket accepted at its handshake; the socket exists only in this process.',
  },
  {
    file: 'apps/server/src/live/gateway/daemon-socket.ts',
    name: 'wireDaemonSocket:pendingFrames',
    reason: 'own-links',
    why: 'Caps queued frames of one daemon socket while its handshake and attach complete; the socket exists only in this process.',
  },
  {
    file: 'apps/server/src/live/gateway/daemon-socket.ts',
    name: 'wireDaemonSocket:serial',
    reason: 'own-links',
    why: 'Orders the frames of one daemon socket through its handshake and attach; the socket exists only in this process.',
  },
  {
    file: 'apps/server/src/live/gateway/daemon-socket.ts',
    name: 'wireMachineSocket:attached',
    reason: 'own-links',
    why: 'The attach of one supervisor socket, awaited by its later frames; the socket exists only in this process.',
  },
  {
    file: 'apps/server/src/live/gateway/daemon-socket.ts',
    name: 'wireMachineSocket:pendingPreAuthFrames',
    reason: 'own-links',
    why: 'Caps frames one supervisor socket may send before it is authenticated; the socket exists only in this process.',
  },
  {
    file: 'apps/server/src/live/gateway/daemon-socket.ts',
    name: 'wireMachineSocket:preAuthSerial',
    reason: 'own-links',
    why: 'Orders the frames one supervisor socket sends before authentication; the socket exists only in this process.',
  },
  {
    file: 'apps/server/src/gateway/feed-serving.ts',
    name: 'FeedServing.connections',
    reason: 'own-links',
    why: 'The feed connection of each client socket held here; a client socket exists only in this process.',
  },
  {
    file: 'apps/server/src/gateway/feed-serving.ts',
    name: 'FeedServing.admissions',
    reason: 'own-links',
    why: 'One admission at a time per client socket held here; a client socket exists only in this process.',
  },
  {
    file: 'apps/server/src/gateway/feed-serving.ts',
    name: 'FeedServing.inFlight',
    reason: 'own-links',
    why: "Admissions of this process's client sockets still running, awaited at close.",
  },
  {
    file: 'apps/server/src/gateway/feed-serving.ts',
    name: 'FeedServing.servedVersion',
    reason: 'own-links',
    why: 'The wire version each client socket held here was served at; a client socket exists only in this process.',
  },
  {
    file: 'apps/server/src/gateway/feed-serving.ts',
    name: 'FeedServing.pendingFlush',
    reason: 'link-order',
    why: "Orders the flushes of this process's client sockets; what is flushed is read from the log by the log tail (gateway/feed-tail.ts), so another process flushes the same rows to its own sockets.",
  },
  {
    file: 'apps/server/src/gateway/feed-serving.ts',
    name: 'FeedServing.publishTail',
    reason: 'link-order',
    why: "One publication at a time to this process's client sockets; every batch is read from the stored log after the tail's position (gateway/feed-tail.ts), never from this process's memory, and frames certify log sequences.",
  },
  {
    file: 'apps/server/src/gateway/feed-tail.ts',
    name: 'FeedTail.following',
    reason: 'link-order',
    why: "This process's one follow of a workspace's stored log while it holds a socket; the position moves only over rows read from the log (gateway/feed-tail.ts).",
  },
  {
    file: 'apps/server/src/gateway/member-access-follower.ts',
    name: 'MemberAccessFollower.scheduled',
    reason: 'coalescing',
    why: "Coalesces this process's reads of member access changes into one pass; each pass reads the member rows and their authorization generation (gateway/member-access-follower.ts), so another process's pass is harmless.",
  },
  {
    file: 'apps/server/src/gateway/member-access-follower.ts',
    name: 'MemberAccessFollower.running',
    reason: 'coalescing',
    why: 'The pass now running, joined by later requests; each pass reads the member rows and their authorization generation (gateway/member-access-follower.ts).',
  },
  {
    file: 'apps/server/src/gateway/presence-routing.ts',
    name: 'PresenceRouting.windowWrites',
    reason: 'link-order',
    why: 'Orders the window writes of one client socket held here; the write renews the stored member_window_presence row by the database clock (gateway/presence-routing.ts).',
  },
  {
    file: 'apps/server/src/gateway/presence-routing.ts',
    name: 'PresenceRouting.windowRenewedAt',
    reason: 'own-links',
    why: 'When this client socket last renewed its window, to skip a write within a minute; it never answers whether a member is visible.',
  },
  {
    file: 'apps/server/src/gateway/activity-feed.ts',
    name: 'ActivityFeed.work',
    reason: 'coalescing',
    why: "One activity batch of this process at a time; each batch reads the stored activity rows (gateway/activity-feed.ts), so a second process's batch is harmless.",
  },
  {
    file: 'apps/server/src/live/gateway/client-mux.ts',
    name: 'ClientMux.sessionWork',
    reason: 'own-links',
    why: 'Orders the session work of one client socket (keyed by the socket in a WeakMap); the socket exists only in this process.',
  },
  {
    file: 'apps/server/src/live/effects-runner.ts',
    name: 'EffectsRunner.live',
    reason: 'own-transactions',
    why: 'Effect runs this process started (each claimed by its stored effect row), so it can abort them at close.',
  },
  {
    file: 'apps/server/src/live/effects-runner.ts',
    name: 'EffectsRunner.work',
    reason: 'own-transactions',
    why: 'Effect work this process started, awaited at close.',
  },
  {
    file: 'apps/server/src/live/effects-runner.ts',
    name: 'EffectsRunner.dispatching',
    reason: 'coalescing',
    why: "Joins callers onto one dispatch of an effect in this process; a dispatch claims the effect record with a guarded UPDATE (live/effects-runner.ts) before it acts, so another process's dispatch finds it taken.",
  },
  {
    file: 'apps/server/src/live/effects-runner.ts',
    name: 'EffectsRunner.sweeping',
    reason: 'coalescing',
    why: 'One sweep of due effects at a time in this process; every effect is claimed by a guarded UPDATE of its record (live/effects-runner.ts) before it runs.',
  },
  {
    file: 'apps/server/src/live/lifecycle-controller.ts',
    name: 'SessionLifecycleController.chains',
    reason: 'coalescing',
    why: "Runs a session's pass once more after the running one; a second pass, also in the old machine process during a hand-over, acts only while its revision is still the row's pending wish, decided in the action's write transaction (wishStillPending in modules/sessions/lifecycle-wish.ts: stop-rows.ts, session-teardown.ts, run-request.ts), and the acknowledgement writes only at the revision acted on.",
  },
  {
    file: 'apps/server/src/live/session-follower.ts',
    name: 'SessionFollower.running',
    reason: 'coalescing',
    why: "One pass of this process's session follower at a time; each pass reads the stored session rows (live/session-follower.ts).",
  },
  {
    file: 'apps/server/src/modules/jobs/runner.ts',
    name: 'JobRunner.active',
    reason: 'own-transactions',
    why: 'Job runs this process claimed, awaited at close; each run holds its jobs row claim.',
  },
  {
    file: 'apps/server/src/modules/jobs/runner.ts',
    name: 'JobRunner.renewing',
    reason: 'own-transactions',
    why: "One renewal of this process's own held claims at a time; the renewal is a guarded update of each jobs row.",
  },
  {
    file: 'apps/server/src/modules/jobs/runner.ts',
    name: 'JobRunner.scanning',
    reason: 'own-transactions',
    why: 'One due scan of this process at a time; the claim that follows is a guarded update of the jobs row.',
  },
  {
    file: 'apps/server/src/modules/logs/queued-writer.ts',
    name: 'QueuedRecordWriter.scheduled',
    reason: 'own-transactions',
    why: "One scheduled flush of this process's own queued log records.",
  },
  {
    file: 'apps/server/src/modules/logs/level-director.ts',
    name: 'ClientLogLevelHolder.queue',
    reason: 'own-transactions',
    why: "Orders this process's own changes of its log level; each process holds its own level.",
  },
  {
    file: 'apps/server/src/modules/local-refresh/index.ts',
    name: 'LocalRefreshFeed.following',
    reason: 'link-order',
    why: "This process's one follow of the stored change feed for local refresh; listeners are refreshed from the rows read (modules/local-refresh/index.ts).",
  },
  {
    file: 'apps/server/src/modules/local-refresh/index.ts',
    name: 'LocalRefreshFeed.stopping',
    reason: 'own-transactions',
    why: "This process's own stop of its local refresh follow, awaited by a restart.",
  },
  {
    file: 'apps/server/src/modules/live-readings/saved-readings.ts',
    name: 'SavedReadings.reading',
    reason: 'coalescing',
    why: 'Orders the saved-reading passes of one topic in this process; each pass reads and writes the stored saved reading row (modules/live-readings/saved-readings.ts).',
  },
  {
    file: 'apps/server/src/modules/messages/service.ts',
    name: 'PassIssueMembers.lists',
    reason: 'cache-fill',
    why: "One read of an issue's member list per delivery pass; it lives for one pass and reads the stored rows.",
  },
  {
    file: 'apps/server/src/modules/machine-commands/service.ts',
    name: 'MachineCommandService.links',
    reason: 'own-links',
    why: "The machine links this process holds; a machine's link lives in one process (machine_links).",
  },
  {
    file: 'apps/server/src/modules/machine-commands/service.ts',
    name: 'MachineCommandService.chains',
    reason: 'link-order',
    why: "Orders one machine's command work in the process holding its link; marks and hand-over decide inside store.transact against heads, and reports compare report.epoch with heads.epoch (modules/machine-commands/service.ts).",
  },
  {
    file: 'apps/server/src/modules/machine-commands/service.ts',
    name: 'MachineCommandService.handOver:wanted',
    reason: 'coalescing',
    why: 'Turns gathered during one hand-over call; the hand-over decides inside store.transact against the stored heads (modules/machine-commands/service.ts).',
  },
  {
    file: 'apps/server/src/modules/machine-reports/service.ts',
    name: 'MachineReportService.chains',
    reason: 'link-order',
    why: "One machine's report frames in arrival order; a batch saved through or under a moved epoch is given up and handled again from the database (modules/machine-reports/service.ts).",
  },
  {
    file: 'apps/server/src/modules/machine-reports/service.ts',
    name: 'MachineReportService.frames',
    reason: 'link-order',
    why: "Caps frames queued on this process's machine report link; savedThrough and epoch are compared inside the write before a batch applies (modules/machine-reports/service.ts).",
  },
  {
    file: 'apps/server/src/modules/jobs/runner.ts',
    name: 'JobRunner.stopRelease',
    reason: 'own-transactions',
    why: "Joins this stopping runner's own hold-release statement; store/jobs.ts releases only the rows matching its job holds, so another runner cannot join this work.",
  },
  {
    file: 'apps/server/src/live/ownership-recheck.ts',
    name: 'OwnershipRecheck.running',
    reason: 'coalescing',
    why: "Joins this process's live-holder re-read after a stalled frame; store/live-holder.ts reads the stored holder and epoch and fences writes, so another process re-checking its own holdings is harmless.",
  },
  {
    file: 'apps/server/src/modules/machine-nudges/index.ts',
    name: 'MachineNudges.queued',
    reason: 'coalescing',
    why: "Coalesces this process's nudge reads into one; each read takes the stored nudge counters (store/machine-nudges.ts), so a read in another process is harmless.",
  },
  {
    file: 'apps/server/src/modules/machine-nudges/index.ts',
    name: 'MachineNudges.reading',
    reason: 'coalescing',
    why: 'The nudge read now running in this process; it reads the stored nudge counters (store/machine-nudges.ts).',
  },
  {
    file: 'apps/server/src/modules/machine-nudges/index.ts',
    name: 'MachineNudges.running',
    reason: 'own-transactions',
    why: 'Nudge handlers this process started, awaited at close.',
  },
  {
    file: 'apps/server/src/modules/machine-queries/link-rows.ts',
    name: 'LinkRows.writes',
    reason: 'own-links',
    why: "Orders the machine_links row writes about this process's own link to one machine.",
  },
  {
    file: 'apps/server/src/modules/machine-queries/service.ts',
    name: 'MachineQueryService.recentControlCalls',
    reason: 'own-links',
    why: 'Recent control call ids answered over a machine link held here, to drop a frame the same link repeats.',
  },
  {
    file: 'apps/server/src/modules/machines/condition-topic.ts',
    name: 'MachineConditionTopic.changes',
    reason: 'own-links',
    why: "The last change of a machine's connection as this process saw it; connection state of a link held here.",
  },
  {
    file: 'apps/server/src/modules/machines/service.ts',
    name: 'MachinesService.availabilityWrites',
    reason: 'link-order',
    why: "Orders this process's writes of its links' availability; each write is a stored machine row update by this link's holder (modules/machines/service.ts).",
  },
  {
    file: 'apps/server/src/modules/machines/service.ts',
    name: 'MachinesService.daemons',
    reason: 'own-links',
    why: 'The daemon sockets this process holds; a daemon socket exists only in the process it connected to.',
  },
  {
    file: 'apps/server/src/modules/machines/service.ts',
    name: 'MachinesService.heldRequests',
    reason: 'own-links',
    why: 'A request held for a daemon socket of this process until its answer.',
  },
  {
    file: 'apps/server/src/modules/machines/service.ts',
    name: 'MachinesService.supervisors',
    reason: 'own-links',
    why: 'The supervisor sockets this process holds.',
  },
  {
    file: 'apps/server/src/modules/machines/service.ts',
    name: 'MachinesService.sendOrder',
    reason: 'own-links',
    why: 'Orders frames sent over one daemon socket held here.',
  },
  {
    file: 'apps/server/src/modules/desktop/stream-transport.ts',
    name: 'DesktopStreamTransport.views',
    reason: 'own-links',
    why: 'View grants of desktop streams carried over sockets held by this process.',
  },
  {
    file: 'apps/server/src/modules/operations/engine.ts',
    name: 'OperationEngine.chains',
    reason: 'own-transactions',
    why: 'Orders the steps of an operation this process drives: its start claimed the exclusion group row (store.claimGroup), and a successor adopts the operation from its row.',
  },
  {
    file: 'apps/server/src/modules/operations/engine.ts',
    name: 'OperationEngine.handoffs',
    reason: 'own-transactions',
    why: 'Seals of operations this process drives (claimed by store.claimGroup); the stored hand-off bytes stay adoptable elsewhere.',
  },
  {
    file: 'apps/server/src/modules/operations/engine.ts',
    name: 'OperationEngine.sealing',
    reason: 'own-transactions',
    why: "Keeps this process's own step timer from writing a stall while the operation's runner writes its seal; the operation is this process's (claimed by store.claimGroup).",
  },
  {
    file: 'apps/server/src/modules/operations/engine.ts',
    name: 'OperationEngine.activeRunners',
    reason: 'own-transactions',
    why: 'The runner inside ensure of an operation this process drives (claimed by store.claimGroup); only it may seal its row.',
  },
  {
    file: 'apps/server/src/modules/operations/engine.ts',
    name: 'OperationEngine.cancelRuns',
    reason: 'own-transactions',
    why: 'One cleanup run per operation this process drives (claimed by store.claimGroup); a pending cleanup is retried by the operations.cleanup job.',
  },
  {
    file: 'apps/server/src/modules/issues/git-ref-watch-refresh.ts',
    name: 'GitRefWatchRefresh.running',
    reason: 'coalescing',
    why: "One refresh of watched git refs at a time in this process; the refresh reads the stored refs and asks machines again (modules/issues/git-ref-watch.ts), so another process's refresh is harmless.",
  },
  {
    file: 'apps/server/src/modules/issues/git-ref-watch.ts',
    name: 'GitRefWatch.running',
    reason: 'own-transactions',
    why: 'Ref refreshes this process started, awaited by idle and close.',
  },
  {
    file: 'apps/server/src/modules/issues/service/core.ts',
    name: 'IssueStore.resolveRefs:prefixes',
    reason: 'cache-fill',
    why: 'One lookup per repository prefix within one resolveRefs call; it lives for that call.',
  },
  {
    file: 'apps/server/src/modules/issues/service/core.ts',
    name: 'IssueStore.resolveRefs:resolver',
    reason: 'cache-fill',
    why: 'One registry resolver within one resolveRefs call; it lives for that call.',
  },
  {
    file: 'apps/server/src/modules/issues/service/deck.ts',
    name: 'readDeck:rows',
    reason: 'cache-fill',
    why: 'The issue rows already read within one deck read; it lives for that call.',
  },
  {
    file: 'apps/server/src/modules/memory/transcript-indexer.ts',
    name: 'TranscriptIndexer.running',
    reason: 'coalescing',
    why: 'One index run per transcript in this process, run once more after; the conditional write of the stored indexed_bytes cursor (modules/memory/transcript-indexer.ts) keeps indexing correct across processes.',
  },
  {
    file: 'apps/server/src/modules/memory/transcript-indexer.ts',
    name: 'TranscriptIndexer.backfilling',
    reason: 'coalescing',
    why: 'One backfill per machine in this process; every append is guarded by the conditional write of the stored indexed_bytes cursor (modules/memory/transcript-indexer.ts), so a second backfill cannot index a range twice.',
  },
  {
    file: 'apps/server/src/modules/hibernation/parking-facts.ts',
    name: 'ParkingFacts.draining',
    reason: 'coalescing',
    why: 'One refresh of parking facts at a time in this process; each refresh reads the stored rows (modules/hibernation/parking-facts.ts).',
  },
  {
    file: 'apps/server/src/modules/quota-history/quota-topic.ts',
    name: 'AccountQuotaTopic.passes',
    reason: 'cache-fill',
    why: "Counts the live quota passes of this process's subscribers; the published values are the saved quota publications (modules/quota-history/quota-topic.ts).",
  },
  {
    file: 'apps/server/src/modules/sessions/repository.ts',
    name: 'SessionRepository.sessionWriteTail',
    reason: 'owned',
    why: 'Orders writes of the session object in memory; goes with the session objects of the machine process (POD-7710).',
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/modules/sessions/repository.ts',
    name: 'SessionRepository.replayingTranscripts',
    reason: 'owned',
    why: 'One transcript replay per resident session in this process; goes with the session objects (POD-7710).',
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/modules/sessions/residency.ts',
    name: 'SessionResidency.loading',
    reason: 'owned',
    why: "One load per session into this process's resident sessions; goes with the session objects (POD-7710).",
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/modules/sessions/session-binding.ts',
    name: 'SessionBindingReceipts.projectedConfidence',
    reason: 'owned',
    why: 'Kept per resident Session object (a WeakMap); goes with the session objects (POD-7710).',
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/modules/sessions/daemon-lifecycle.ts',
    name: 'SessionDaemonLifecycle.unfencedExitsAwaitingBind',
    reason: 'owned',
    why: 'Exits a machine link reported before their session was bound, held in the machine process; goes with the Machine service (POD-7710).',
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/modules/sessions/daemon-projection.ts',
    name: 'SessionDaemonProjection.metadataQueue',
    reason: 'owned',
    why: "Orders one session's metadata reports onto its resident session object; goes with the session objects (POD-7710).",
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/modules/sessions/publication/broadcast.ts',
    name: 'SessionBroadcastCoordinator.running',
    reason: 'coalescing',
    why: 'One session broadcast at a time in this process, run once more after; each broadcast reads the stored session rows (modules/sessions/publication/broadcast.ts).',
  },
  {
    file: 'apps/server/src/modules/sessions/access-stop-holds.ts',
    name: 'AccessStopHolds.off',
    reason: 'own-transactions',
    why: 'Whether this process already listens for session changes; it subscribes once.',
  },
  {
    file: 'apps/server/src/modules/sessions/access-stop-holds.ts',
    name: 'AccessStopHolds.queue',
    reason: 'owned',
    why: 'Orders access stop holds of resident sessions in this process; goes with the session objects of the machine process (POD-7710).',
    until: 'POD-7710',
  },
  {
    file: 'apps/server/src/modules/sessions/drive-verdicts.ts',
    name: 'DriveVerdicts.allowed',
    reason: 'cache-fill',
    why: "This process's declared cache of drive allows (POD-8862, docs/agents/server-data.md Caching 8): a held allow skips this process's own full read, and another process reads its own; nothing waits on it.",
  },
  {
    file: 'apps/server/src/modules/sessions/activity-history.ts',
    name: 'SessionActivityHistory.recording',
    reason: 'coalescing',
    why: 'Skips a phase sample equal to the last one this process saved; a second process saves one more session.phase_sample event (modules/sessions/activity-history.ts), which the waterfall draws as no change.',
  },
  {
    file: 'apps/server/src/modules/sessions/concurrency-history.ts',
    name: 'AgentConcurrencyHistory.recording',
    reason: 'coalescing',
    why: 'Skips a count equal to the last one this process saved; a second process saves one more fleet.agent_concurrency event (modules/sessions/concurrency-history.ts), which the history draws as no change.',
  },
  {
    file: 'apps/server/src/modules/sessions/runtime-gateway.ts',
    name: 'SessionRuntimeGateway.sliceYield',
    reason: 'own-transactions',
    why: "Yields this process's own event loop once per slice of runtime work; it decides nothing for another process.",
  },
  {
    file: 'apps/server/src/modules/sessions/transcript-follows.ts',
    name: 'TranscriptFollows.sessions',
    reason: 'own-links',
    why: "The follow list of this process's own client sockets: each connection's follow and preview live only for the socket connected here, each follow reads the stored chat_items (chat-items.ts), and the gate's committed slices publish to it in session-wiring.ts; another process holds its own sockets' list.",
  },
  {
    file: 'apps/server/src/modules/sessions/settings-refresh.ts',
    name: 'AutoContinueSettingsRefresh.applied',
    reason: 'owned',
    why: 'The last auto-continue decision per member in this process; POD-7676 moves session continuation to its machine and deletes it.',
    until: 'POD-7676',
  },
  {
    file: 'apps/server/src/modules/credentials/vault.ts',
    name: 'Vault.dataKey',
    reason: 'cache-fill',
    why: "This process's copy of the vault data key, read from the stored vault_key row; another process reads its own copy.",
  },
  {
    file: 'apps/server/src/modules/credentials/vault.ts',
    name: 'Vault.creating',
    reason: 'coalescing',
    why: "Joins callers onto one creation of the vault key in this process; the row is made by insertVaultKeyIfAbsent (modules/credentials/vault.ts), so a second process reads the first one's key.",
  },
  {
    file: 'apps/server/src/modules/credentials/vault.ts',
    name: 'Vault.refreshing',
    reason: 'coalescing',
    why: 'Joins callers onto one reread of the vault key in this process; it reads the stored vault_key row (modules/credentials/vault.ts).',
  },
  {
    file: 'apps/server/src/modules/credentials/health.ts',
    name: 'CredentialHealth.holding',
    reason: 'own-transactions',
    why: "The machine process's input hold on a session it judges or whose stop it saves, until the saved stop's own hold (rows, AccessStopHolds) takes over; a machine process that takes the links over judges each session again at reattach (session-wiring.ts, accessRefused).",
  },
  {
    file: 'apps/server/src/modules/credentials/health.ts',
    name: 'CredentialHealth.unsaved',
    reason: 'own-transactions',
    why: "Stops the machine process's own save could not hand to their machine, saved again by it at the session's next turn boundary with the hold kept; a machine process that takes the links over judges each session again at reattach (session-wiring.ts, accessRefused).",
  },
  {
    file: 'apps/server/src/modules/connect/publisher.ts',
    name: 'ConnectPublisher.#inFlight',
    reason: 'coalescing',
    why: "One publication of this installation's Connect record at a time; a repeat is accepted by Connect and a newer installation generation wins there (modules/connect/publisher.ts).",
  },
  {
    file: 'apps/server/src/modules/server-transfer/hosted-target.ts',
    name: 'sendParts:checking',
    reason: 'coalescing',
    why: 'Lost upload replies within a move share a status read of the hosted spool (modules/workspace-import/spool.ts), whose conditional puts make repeat uploads harmless.',
  },
  {
    file: 'apps/server/src/modules/server-transfer/hosted-target.ts',
    name: 'sendParts:reserved',
    reason: 'own-transactions',
    why: 'Limits the bytes this source process reads concurrently for a single hosted move.',
  },
  {
    file: 'apps/server/src/modules/server-transfer/lock.ts',
    name: 'TransferLock.handle',
    reason: 'own-transactions',
    why: "This process's handle of the transfer lock file; between processes the exclusive create of the file decides.",
  },
  {
    file: 'apps/server/src/modules/server-transfer/service.ts',
    name: 'ServerTransferService.recovery',
    reason: 'own-transactions',
    why: "Host and client calls join the installation host's ongoing recovery of its local transfer journal (modules/server-transfer/journal.ts), owned by the single host service in installation-services.ts.",
  },
  {
    file: 'apps/server/src/modules/server-transfer/service.ts',
    name: 'ServerTransferService.releasing',
    reason: 'own-transactions',
    why: "Makes a new move of this process wait for its own release of an aborted move's machines instead of failing on the lock; between processes the transfer lock file, which the release holds, decides.",
  },
  {
    file: 'apps/server/src/modules/server-transfer/portable-fence.ts',
    name: 'PortableStateFence.held',
    reason: 'own-transactions',
    why: "Fences this process's own writers of portable state while it takes a transfer snapshot.",
  },
  {
    file: 'apps/server/src/modules/server-transfer/portable-fence.ts',
    name: 'PortableStateFence.activeWriters',
    reason: 'own-transactions',
    why: "Counts this process's own writers of portable state, so a snapshot waits for them.",
  },
  {
    file: 'apps/server/src/modules/updates/service.ts',
    name: 'UpdatesService.rollouts',
    reason: 'owned',
    why: 'Update rollout state kept in this process; POD-8131 (design) moves it to rows.',
    until: 'POD-8131',
  },
  {
    file: 'apps/server/src/modules/updates/service.ts',
    name: 'UpdatesService.machineStates',
    reason: 'owned',
    why: 'Update rollout state kept in this process; POD-8131 (design) moves it to rows.',
    until: 'POD-8131',
  },
  {
    file: 'apps/server/src/modules/updates/service.ts',
    name: 'UpdatesService.pendingGrants',
    reason: 'owned',
    why: 'Update rollout state kept in this process; POD-8131 (design) moves it to rows.',
    until: 'POD-8131',
  },
  {
    file: 'apps/server/src/modules/updates/channel-targets.ts',
    name: 'ChannelTargets.targets',
    reason: 'owned',
    why: 'Update channel targets kept in this process; POD-8131 (design) moves the update state to rows.',
    until: 'POD-8131',
  },
  {
    file: 'apps/server/src/modules/updates/channel-targets.ts',
    name: 'ChannelTargets.withdrawnTargets',
    reason: 'owned',
    why: 'Update channel targets kept in this process; POD-8131 (design) moves the update state to rows.',
    until: 'POD-8131',
  },
  {
    file: 'apps/server/src/modules/updates/channel-targets.ts',
    name: 'ChannelTargets.refreshesInFlight',
    reason: 'owned',
    why: 'Update channel targets kept in this process; POD-8131 (design) moves the update state to rows.',
    until: 'POD-8131',
  },
  {
    file: 'apps/server/src/modules/updates/release-approval.ts',
    name: 'createReleaseApprovalFlow:admission',
    reason: 'owned',
    why: 'One release approval admission at a time in this process; part of the update state POD-8131 (design) moves to rows.',
    until: 'POD-8131',
  },
  {
    file: 'apps/server/src/modules/updates/dev-bundle.ts',
    name: 'buildDevBundle:renewal',
    reason: 'own-transactions',
    why: "Orders the renewals of this process's own bundle lock file during one build; the lock file decides between processes (modules/updates/dev-bundle-lock.ts).",
  },
  {
    file: 'apps/server/src/modules/updates/dev-bundle.ts',
    name: 'createDevBundlePublisher:inFlight',
    reason: 'coalescing',
    why: 'One bundle build in this process, joined by later requests; between processes the bundle lock file decides (modules/updates/dev-bundle-lock.ts).',
  },
  {
    file: 'apps/server/src/modules/updates/dev-bundle.ts',
    name: 'createDevBundlePublisher:failure',
    reason: 'coalescing',
    why: 'The last failed build of this process, so a request for the same commit is answered without a new build; the bundle lock file guards builds between processes (modules/updates/dev-bundle-lock.ts).',
  },
  {
    file: 'apps/server/src/modules/updates/dev-bundle.ts',
    name: 'createDevBundlePublisher:admissions',
    reason: 'coalescing',
    why: "Orders this process's admissions of bundle builds; the bundle lock file guards builds between processes (modules/updates/dev-bundle-lock.ts).",
  },
  {
    file: 'apps/server/src/modules/updates/dev-publisher-wiring.ts',
    name: 'wireDevBundlePublisher:proofInFlight',
    reason: 'coalescing',
    why: 'One proof of a built bundle per key in this process; the proof only reads the built files on disk (modules/updates/dev-publisher-wiring.ts), so a second one is harmless.',
  },
  {
    file: 'apps/server/src/modules/updates/dev-web-build.ts',
    name: 'createDevWebBuilder:inFlight',
    reason: 'coalescing',
    why: 'One web build per source identity in this process; the build output is written by identity (modules/updates/dev-web-build.ts), so a second build rewrites the same files.',
  },
  {
    file: 'apps/server/src/modules/updates/head-sha-cache.ts',
    name: 'createHeadShaCache:inFlight',
    reason: 'cache-fill',
    why: "One lookup of the head commit at a time for this process's cache; another process looks it up for its own.",
  },
  {
    file: 'apps/server/src/modules/updates/head-sha-cache.ts',
    name: 'createGitHeadShaCache:located',
    reason: 'cache-fill',
    why: 'One location of the git refs per process; another process locates its own.',
  },
  {
    file: 'packages/blob-store/src/local.ts',
    name: 'LocalBlobStore.mutex',
    reason: 'coalescing',
    why: "Queues one key's writes in this process in front of its per-key lock file; between processes the lock file and link decide (packages/blob-store/src/local.ts, 'Conditional writes').",
  },
  {
    file: 'packages/blob-store/src/internal.ts',
    name: 'KeyedMutex.tails',
    reason: 'coalescing',
    why: "Queues one key's writes in this process in front of its lock file; between processes the lock file and link decide (packages/blob-store/src/local.ts, 'Conditional writes').",
  },
  {
    file: 'packages/harness/src/driver/boundary-context.ts',
    name: 'createBoundaryContext:pending',
    reason: 'own-transactions',
    why: "One pending boundary context attempt of this process's own harness driver; it decides nothing for another process.",
  },
  {
    file: 'packages/harness/src/driver/delivery-queue.ts',
    name: 'withDeliveryQueue:held',
    reason: 'own-transactions',
    why: "Deliveries this process's harness driver holds for its own agent; another process holds none of them.",
  },
  {
    file: 'packages/harness/src/driver/delivery-queue.ts',
    name: 'withDeliveryQueue:draining',
    reason: 'own-transactions',
    why: "One drain of this process's own harness delivery queue at a time.",
  },
  {
    file: 'packages/harness/src/inventory/usage.ts',
    name: 'makeQuotaFetcher:inFlight',
    reason: 'cache-fill',
    why: 'One quota fetch per agent kind in this process; another process fetches for its own cache.',
  },
  {
    file: 'packages/harness/src/store/annotations.ts',
    name: 'transcriptAnnotationStore:made',
    reason: 'cache-fill',
    why: 'One creation per process of the annotation folder (mkdir with recursive, safe to repeat).',
  },
  {
    file: 'packages/harness/src/store/tailer.ts',
    name: 'tailTranscript:dropLeadingPartial',
    reason: 'own-transactions',
    why: 'State of one transcript tail this process reads; it lives for that tail.',
  },
  {
    file: 'packages/harness/src/store/tailer.ts',
    name: 'tailTranscript:reading',
    reason: 'own-transactions',
    why: 'One read at a time of one transcript tail this process reads; it lives for that tail.',
  },
  {
    file: 'packages/identity/src/membership/engine.ts',
    name: 'bind:current',
    reason: 'coalescing',
    why: 'Joins callers onto one membership load of this process; the load applies stored membership rows (packages/identity/src/membership/engine.ts), so a second load applies nothing new.',
  },
  {
    file: 'packages/identity/src/membership/engine.ts',
    name: 'bind:next',
    reason: 'coalescing',
    why: 'The one load queued after the current one; the load applies stored membership rows (packages/identity/src/membership/engine.ts).',
  },
  {
    file: 'packages/identity/src/sign-in.ts',
    name: 'signInOperations:equalWorkHash',
    reason: 'cache-fill',
    why: 'One hash per process of a constant password, so a sign-in for no account costs the same work; another process hashes its own.',
  },
  {
    file: 'packages/runtime/src/child-supervisor.ts',
    name: 'ChildSupervisor.exited',
    reason: 'own-links',
    why: "The exit of this process's own supervised child process.",
  },
  {
    file: 'packages/runtime/src/loop-profile-capture.ts',
    name: 'createProfileCapture:running',
    reason: 'own-transactions',
    why: 'One loop profile capture of this process at a time.',
  },
  {
    file: 'packages/runtime/src/machine-supervisor.ts',
    name: 'createMachineSupervisorConnection:resolving',
    reason: 'own-links',
    why: "The in-flight live-directory ask of one machine supervisor connection (the CLI's own server link, POD-9105); it only skips overlapping dials and drops stale answers for this socket, the server imports only loadSupervisorState and builds no connection, and another process's link asks independently.",
  },
  {
    file: 'packages/runtime/src/machine-update.ts',
    name: 'MachineUpdateExecutor.active',
    reason: 'owned',
    why: 'The update run of this installation; part of the update state POD-8131 (design) moves to rows.',
    until: 'POD-8131',
  },
  {
    file: 'packages/runtime/src/machine-update.ts',
    name: 'MachineUpdateExecutor.admission',
    reason: 'owned',
    why: 'Orders admissions of update runs of this installation; part of the update state POD-8131 (design) moves to rows.',
    until: 'POD-8131',
  },
  {
    file: 'packages/runtime/src/update-participant.ts',
    name: 'createGrantRunner:active',
    reason: 'owned',
    why: 'The update grant this participant runs; part of the update state POD-8131 (design) moves to rows.',
    until: 'POD-8131',
  },
  {
    file: 'packages/sync/src/authority/authority.ts',
    name: 'Authority.broadcastTail',
    reason: 'own-transactions',
    why: "Delivers this process's own committed changes to its own subscribers in append order; other processes' commits reach sockets through the log tail (apps/server/src/gateway/feed-tail.ts).",
  },
  {
    file: 'packages/sync/src/authority/authority.ts',
    name: 'Authority.catchUp',
    reason: 'coalescing',
    why: "Joins callers onto one catch-up of this process's Authority; it reads the stored change log after its position (packages/sync/src/authority/authority.ts).",
  },
  {
    file: 'packages/sync/src/feed/identity.ts',
    name: 'FeedIdentityRegistry.resolving',
    reason: 'cache-fill',
    why: 'One resolve per process of the stored feed identity; another process reads the same row.',
  },
  {
    file: 'packages/sync/src/mirror.ts',
    name: 'MirrorService.active',
    reason: 'coalescing',
    why: 'One mirror read per machine in this process; part writes are conditional and the cursor advance is a compare-and-set of mirrored_bytes (packages/sync/src/mirror.ts), so a second process cannot interleave bytes.',
  },
  {
    file: 'packages/sync/src/mirror.ts',
    name: 'MirrorService.paused',
    reason: 'own-transactions',
    why: "Pauses this process's own mirror writes while it takes a transfer snapshot.",
  },
  {
    file: 'packages/telemetry/src/emitter.ts',
    name: 'TelemetryEmitter.starting',
    reason: 'own-transactions',
    why: "One start of this process's own telemetry emitter.",
  },
  {
    file: 'packages/harness/src/discovery/providers/codex-state.ts',
    name: 'createTimedCodexStateMetadataReader:entries',
    reason: 'own-links',
    why: "State of one agent's Codex state metadata reads in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/discovery/providers/codex-state.ts',
    name: 'createCodexStateMetadataReader:inFlightKey',
    reason: 'own-links',
    why: "State of one agent's Codex state metadata read in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/discovery/providers/codex-state.ts',
    name: 'createCodexStateMetadataReader:inFlight',
    reason: 'own-links',
    why: "State of one agent's Codex state metadata read in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/cursor/state.ts',
    name: 'tailCursorTranscript:offset',
    reason: 'own-links',
    why: "State of one agent's transcript tail in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/cursor/state.ts',
    name: 'tailCursorTranscript:reading',
    reason: 'own-links',
    why: "State of one agent's transcript tail in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/claude-code/state-provider.ts',
    name: 'ClaudeCausalObserver.lastOffset',
    reason: 'own-links',
    why: "State of one agent's transcript observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/claude-code/state-provider.ts',
    name: 'ClaudeCausalObserver.epochOpen',
    reason: 'own-links',
    why: "State of one agent's transcript observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/claude-code/state-provider.ts',
    name: 'ClaudeCausalObserver.seen',
    reason: 'own-links',
    why: "State of one agent's transcript observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/claude-code/context.ts',
    name: 'bindClaudeContext:inFlight',
    reason: 'own-links',
    why: "State of one agent's context binding in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/claude-code/context.ts',
    name: 'bindClaudeContext:queued',
    reason: 'own-links',
    why: "State of one agent's context binding in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/claude-code/keychain-lock.ts',
    name: 'createClaudeStorageLockFactory.(callback):heartbeatWork',
    reason: 'own-links',
    why: "State of one agent's credential storage lock heartbeat (the lock itself is a file) in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/grok/state-provider.ts',
    name: 'tailGrokUpdates:reading',
    reason: 'own-links',
    why: "State of one agent's update tail in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/grok/index.ts',
    name: 'start.onSession:lookupInFlight',
    reason: 'own-links',
    why: "State of one agent's session lookup in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/codex/state-provider.ts',
    name: 'observeCodexState:offset',
    reason: 'own-links',
    why: "State of one agent's state observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/codex/state-provider.ts',
    name: 'observeCodexState:reading',
    reason: 'own-links',
    why: "State of one agent's state observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/codex/state-provider.ts',
    name: 'observeCodexState:nextNativeTitlePollAt',
    reason: 'own-links',
    why: "State of one agent's state observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/codex/index.ts',
    name: '(callback):inspecting',
    reason: 'own-links',
    why: "State of one agent's start-up inspection in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/pi/state.ts',
    name: 'observePiState:locating',
    reason: 'own-links',
    why: "State of one agent's state observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/pi/state.ts',
    name: 'tailPiTranscript:offset',
    reason: 'own-links',
    why: "State of one agent's transcript tail in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/pi/state.ts',
    name: 'tailPiTranscript:reading',
    reason: 'own-links',
    why: "State of one agent's transcript tail in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/opencode/state.ts',
    name: 'observeOpencodeState:bundle',
    reason: 'own-links',
    why: "State of one agent's state observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/harness/src/adapters/opencode/state.ts',
    name: 'observeOpencodeState:lastPollMtimeMs',
    reason: 'own-links',
    why: "State of one agent's state observer in the process that runs the agent (the daemon); the server loads this file through the harness registry (packages/harness/src/registry.ts) and runs no agent.",
  },
  {
    file: 'packages/runtime/src/parent-process.ts',
    name: 'ParentProcess.movedNotice',
    reason: 'own-links',
    why: 'The installation parent holds its own fallback HTTP listener on the old address until handover or shutdown.',
  },
  {
    file: 'packages/runtime/src/parent-process.ts',
    name: 'ParentProcess.topologyStops',
    reason: 'own-links',
    why: "The installation's parent process and its own child processes (run by the command line and the daemon's host); the server imports two functions of this file (packages/runtime/src/child-supervisor.ts) and builds no ParentProcess.",
  },
  {
    file: 'packages/runtime/src/parent-process.ts',
    name: 'ParentProcess.handoverInFlight',
    reason: 'own-links',
    why: "The installation's parent process and its own child processes (run by the command line and the daemon's host); the server imports two functions of this file (packages/runtime/src/child-supervisor.ts) and builds no ParentProcess.",
  },
  {
    file: 'packages/runtime/src/parent-process.ts',
    name: 'ParentProcess.bootObservation',
    reason: 'own-links',
    why: "The installation's parent process and its own child processes (run by the command line and the daemon's host); the server imports two functions of this file (packages/runtime/src/child-supervisor.ts) and builds no ParentProcess.",
  },
  {
    file: 'packages/runtime/src/parent-process.ts',
    name: 'ParentProcess.daemonRefusalObservation',
    reason: 'own-links',
    why: "The installation's parent process and its own child processes (run by the command line and the daemon's host); the server imports two functions of this file (packages/runtime/src/child-supervisor.ts) and builds no ParentProcess.",
  },
  {
    file: 'packages/runtime/src/server-follow.ts',
    name: 'ServerFollower.#looking',
    reason: 'own-links',
    why: "A client app's or the daemon's own follow of a server address; the server imports its record parser only (packages/runtime/src/setup.ts) and builds no ServerFollower.",
  },
  {
    file: 'packages/runtime/src/server-follow.ts',
    name: 'ServerFollower.#inFlight',
    reason: 'own-links',
    why: "A client app's or the daemon's own follow of a server address; the server imports its record parser only (packages/runtime/src/setup.ts) and builds no ServerFollower.",
  },
]
