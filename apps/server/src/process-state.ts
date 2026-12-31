/**
 * PROCESS-LEVEL STATE (POD-8103; design POD-8084, sections 1.3 to 1.5 and 2.5). One entry per
 * binding or field that lives as long as the process and is not inside a composition: where it
 * is, what it is keyed by, and its verdict.
 *
 *  - SHARED-OK: the process shares it between its workspaces, and that is right: either it holds
 *    nothing of a workspace (`holds: 'nothing'`, with one line of reason the reviewer checks), or
 *    it holds something derived from a workspace's data under a key that names the workspace
 *    (`holds: 'workspace'`), and the named two-workspace case proves a read with the SAME ids in
 *    two workspaces is scoped.
 *  - INSTALL: only the self-hosted installation's process builds or fills it.
 *  - PER (inside a composition) is not listed.
 *
 * `scripts/check-workspace-scope.ts` (in `bun run test`) refuses a new top-level binding or static
 * field the list does not have, a listed one the code no longer has, a hand-list entry whose file
 * or symbol is gone, and a case name no test has. It does not prove how an entry is keyed: the
 * cases do. An entry marked `perWorkspace` gains an entry per workspace the process serves; the
 * 300-cycle test (`server.load-cost.bun.test.ts`) reads its size after 300 loads and drops.
 *
 * This file imports nothing: the check script loads it.
 */
export interface ProcessStateEntry {
  /** Repository-relative path. */
  readonly file: string
  /** The binding; `Class.field` for a field; `function local` for a local of a function. */
  readonly symbol: string
  /** What its entries are keyed by. */
  readonly key: string
  readonly verdict: 'SHARED-OK' | 'INSTALL'
  /** Whether it holds anything derived from a workspace's data. */
  readonly holds: 'nothing' | 'workspace'
  /** Why the verdict holds: one line. */
  readonly reason: string
  /** The two-workspace case: a test name in `store/workspace-scope.test.ts`, or `file#name`. */
  readonly testCase?: string
  /** It gains an entry per workspace served: the 300-cycle test reads its size. */
  readonly perWorkspace?: true
}

const S = 'apps/server/src/'
const P = 'packages/'

/** The two-workspace cases, by test name. */
const CASE = {
  writeMetrics: 'write metrics: a write in B is counted for B alone',
  wakeUps: 'wake-ups: a change in B wakes only the listeners of B',
  edge: 'edge bindings: a request bound to B is served B',
  stores: 'store database: the store of B reads only B',
  slices: 'transcript slices: the same machine and session in A and B are cached apart',
  activity: "workspace activity: B's figures count only B",
  jobQueries: "job machine queries: B's service reads B's store",
  workerServices: "worker api services: B's services are built on B's store",
  files: 'local files: the same key in A and B holds each its own bytes',
  // POD-8181's and POD-8104's, in their own files.
  perf: `${S}server.on-demand.bun.test.ts#serves file queries and perf snapshots only from their workspace with matching ids`,
  versions: `${S}gateway/mobile-client-versions.test.ts#keeps the same client id in two workspaces on separate version histories`,
  clientLogs: `${S}modules/logs/service.test.ts#keeps the same origin of two workspaces in two folders (POD-8104)`,
}

type Options = { readonly perWorkspace?: true }

/** SHARED-OK, holding nothing of a workspace. */
function nothing(
  file: string,
  symbol: string,
  key: string,
  reason: string,
  options: Options = {},
): ProcessStateEntry {
  return { file, symbol, key, verdict: 'SHARED-OK', holds: 'nothing', reason, ...options }
}

/** SHARED-OK, holding a workspace's data under a key that names it; `testCase` proves it. */
function scoped(
  file: string,
  symbol: string,
  key: string,
  testCase: string,
  reason: string,
  options: Options = {},
): ProcessStateEntry {
  return {
    file,
    symbol,
    key,
    verdict: 'SHARED-OK',
    holds: 'workspace',
    reason,
    testCase,
    ...options,
  }
}

/** INSTALL: the self-hosted installation's process only. */
function install(file: string, symbol: string, key: string, reason: string): ProcessStateEntry {
  return { file, symbol, key, verdict: 'INSTALL', holds: 'nothing', reason }
}

const ALS = 'none: the value of the async context it runs in'
const SEQ = 'none: one counter'
const CODE = 'none: filled from code, the same in every process'
const WEAK_STORE = 'a SessionStore (one per workspace), weakly'

/** What the scan finds (rule a of the check script). */
export const PROCESS_STATE: readonly ProcessStateEntry[] = [
  nothing(
    `${S}store/executor/pg-statement-figures.ts`,
    'collecting',
    'none: one measurement flag',
    'whether the opt-in prepared-statement measurement collects process figures',
  ),
  nothing(
    `${S}store/executor/pg-statement-figures.ts`,
    'textsByConnection',
    'pool sequence and connection number',
    'measurement-only statement texts, never bound parameter values or workspace records',
  ),
  nothing(
    `${S}store/executor/pg-statement-figures.ts`,
    'pools',
    SEQ,
    'a process-local connection-pool sequence for the opt-in statement measurement',
  ),
  nothing(
    `${S}store/executor/pg-statement-figures.ts`,
    'durations',
    'none: pipeline latency samples',
    'measurement-only process durations; a reset drops the samples',
  ),
  nothing(
    `${S}store/executor/query-tags.ts`,
    'storage',
    ALS,
    "the current call chain's code-defined role and route, never workspace records",
  ),
  nothing(
    `${S}store/executor/query-tags.ts`,
    'processRole',
    'none: one process role label',
    'the server roles configured once at process start',
  ),
  scoped(
    `${S}workspace-rates.ts`,
    'limiter',
    'workspace id; each socket owns its separate bucket',
    `${S}workspace-rates.test.ts#keeps each workspace's rate apart, and counts what it refused`,
    'token balances are isolated by workspace, with eviction at MAX_RATED_WORKSPACES',
  ),
  nothing(
    `${S}support-access.ts`,
    'reads',
    CODE,
    'a function that builds read-policy declaration rows; holds no caller state',
  ),
  nothing(
    `${S}support-access.ts`,
    'writes',
    CODE,
    'a function that builds deny-policy declaration rows; holds no caller state',
  ),
  nothing(
    `${S}modules/workspace-purge/purge-job.ts`,
    'parts',
    'a StoreDatabase, weakly',
    'the purge plugin wiring of a database; holds services, no rows',
  ),
  nothing(
    `${S}modules/assistant-connections/ended-job.ts`,
    'parts',
    'a StoreDatabase, weakly',
    "the plugins told of an ended assistant connection, one database's wiring; holds services, no rows",
  ),
  nothing(
    `${S}modules/assistant-connections/notify-parts.ts`,
    'parts',
    'a StoreDatabase, weakly',
    "what the plugins say of an assistant's alerts, one database's wiring; holds services, no rows",
  ),
  nothing(
    `${S}modules/assistant-mcp/wait-tool.ts`,
    'waiting',
    'workspace id',
    "how many of this process's requests wait for tasks, per workspace; an entry goes with its last wait",
  ),
  nothing(
    `${S}modules/workspace-import/job.ts`,
    'parts',
    'a StoreDatabase, weakly',
    'the hosted import job wiring of a database (grants port, object storage, limits); holds services, no rows',
  ),
  nothing(
    `${S}modules/workspace-import/transcripts.ts`,
    'indexKey',
    CODE,
    'fixed import-spool inventory key validated at module load. The grant store owns the inventory.',
  ),
  nothing(
    `${S}modules/workspace-import/transcripts.ts`,
    'stateKey',
    CODE,
    'fixed import-spool control key validated at module load. The grant store owns the control object.',
  ),
  nothing(
    `${S}modules/workspace-import/transcripts.ts`,
    'root',
    CODE,
    'fixed transcript prefix for listing objects within the selected blob store',
  ),
  nothing(
    `${S}modules/derived-family.ts`,
    'SERVED_QUERIES',
    'family and query name',
    'query definitions registered at module load for the reach census, never request answers',
  ),
  nothing(
    `${S}modules/sessions/transcript-merge.ts`,
    'rowBytes',
    'an immutable transcript item, weakly',
    'the serialized byte size of that object; follows object identity, never a shared session id',
  ),
  nothing(
    `${S}modules/sessions/transcript-buffer.ts`,
    'processBudget',
    'a WorkspaceTranscriptBudget object',
    'process byte accounting over composition-owned buffer budgets; no copied rows, empty budgets leave',
  ),
  nothing(
    `${P}logger/src/scrub.ts`,
    'hostedUsers',
    'none: one reference count',
    'how many hosted logging users require the stricter process-wide scrub policy',
  ),
  nothing(
    `${P}logger/src/sinks.ts`,
    'dispatching',
    'the synchronous dispatch stack',
    'the scrubbed record only during synchronous sink fan-out; finally restores the previous record',
  ),
  nothing(
    `${S}runtime-health.ts`,
    'runtimeCounters',
    'fixed latency rings and reason counters',
    'process diagnostics only, no stored records or workspace keys',
  ),
  nothing(
    `${S}gateway/feed-delivery-health.ts`,
    'timings',
    'queued delivery/frame/message objects, weakly',
    'only append clocks and wake-up provenance; expires with the existing send queues',
  ),
  // --- The server: its own process facts ---
  nothing(
    `${S}build-version.ts`,
    'capturedSourceDigest',
    SEQ,
    'the source digest of the running build, read once',
  ),
  nothing(
    `${S}build-version.ts`,
    'capturedSourceVersion',
    SEQ,
    'the source version of the running build, read once',
  ),
  nothing(
    `${S}store-database.ts`,
    'installed',
    'none: one function',
    'the database opener a test or build installs',
  ),
  nothing(
    `${S}client-error-diagnostics.ts`,
    'references',
    'an error object, weakly',
    'the log reference of an error being answered; goes with the error',
  ),
  nothing(`${S}response-compression.ts`, 'activeJobs', SEQ, 'how many compressions run now'),
  nothing(
    `${S}write-provenance.ts`,
    'storage',
    ALS,
    "the open write's provenance, carried by its own call chain",
  ),
  nothing(
    `${S}plain-command-scope.ts`,
    'storage',
    ALS,
    'the open plain command, carried by its own call chain',
  ),
  nothing(
    `${S}trpc.ts`,
    'lastSlowWarnAt',
    'procedure path',
    'when a slow-call warning was last logged, per procedure; holds no data',
  ),
  nothing(`${S}trpc.ts`, 't', CODE, 'the tRPC builder with the base middleware'),
  nothing(
    `${S}modules/sessions/session.ts`,
    'Session.constructed',
    SEQ,
    'how many session objects this process built (POD-8185; the live census reads it)',
  ),
  nothing(
    `${S}modules/sessions/residency.ts`,
    'SessionResidency.sweepsArmed',
    SEQ,
    'how many residency sweeps this process armed (POD-8190; the live census reads it)',
  ),
  nothing(
    `${S}modules/sessions/session.ts`,
    'Session.NO_COLOR',
    CODE,
    'the color names a title change reads as no color; readonly',
  ),
  nothing(
    `${S}live/live-census.ts`,
    'armed',
    'none: timers',
    'the timers armed through the live census and not yet fired or cleared; handles and labels, no data',
  ),
  nothing(
    `${S}live/relay.ts`,
    'SessionRegistry.hydrateFaultForTests',
    'none: one function',
    'a test fault, read only under NODE_ENV=test',
  ),
  nothing(
    `${S}live/gateway/daemon-socket.ts`,
    'daemonConnectionSeq',
    SEQ,
    'process-local daemon socket numbers; not an identity',
  ),
  nothing(
    `${S}gateway/ws-send.ts`,
    'lastFrameWarnAt',
    'socket kind',
    'when a malformed-frame warning was last logged; holds no data',
  ),
  nothing(
    `${S}live/gateway/ws-server.ts`,
    'heldElsewhereOf',
    'a refusal Response, weakly',
    'the holder named in a refusal answer; goes with the answer',
  ),
  nothing(
    `${S}live/gateway/ws-server.ts`,
    'refusalCodeOf',
    'a refusal Response, weakly',
    'the refusal code of an answer; goes with the answer',
  ),
  nothing(
    `${S}gateway/send-budget.ts`,
    'sharedBudget',
    'none: one byte count',
    "the queued client bytes of the process; a workspace's sockets reserve at most a quarter through their composition's budget (POD-8093)",
  ),
  nothing(
    `${S}gateway/client-upgrade.ts`,
    'NO_ALLOWED_ORIGINS',
    'none',
    'an empty set, never filled',
  ),
  nothing(`${S}http-cors.ts`, 'NO_ALLOWED_ORIGINS', 'none', 'an empty set, never filled'),
  nothing(
    `${S}api-services.ts`,
    'NO_RESIDENT_SESSIONS',
    'none',
    'an empty map, never filled: no session is resident where the api services read',
  ),
  nothing(
    `${S}static-web.ts`,
    'compressedCache',
    'file path, size and time',
    'compressed bytes of the web bundle, the same for every workspace; 64 MB',
  ),
  nothing(`${S}static-web.ts`, 'compressedCacheBytes', SEQ, 'the size of compressedCache'),
  nothing(`${S}static-web.ts`, 'staleInWindow', SEQ, 'a log rate limit of stale asset requests'),
  nothing(`${S}static-web.ts`, 'staleSuppressed', SEQ, 'a log rate limit of stale asset requests'),
  nothing(
    `${S}static-web.ts`,
    'staleWindowStartedAt',
    SEQ,
    'a log rate limit of stale asset requests',
  ),
  nothing(
    `${S}web-bundle-stamp.ts`,
    'cache',
    'bundle folder',
    'the verified stamp of the installed web bundle',
  ),
  nothing(
    `${S}workspace-activity.ts`,
    'settings',
    'none',
    "the activity line's interval and bound, set at start",
  ),
  scoped(
    `${S}workspace-activity.ts`,
    'tracked',
    'workspace id',
    CASE.activity,
    'requests, frames, jobs, statements and pipe refusals per workspace (POD-8104); a drop ends its entry',
    { perWorkspace: true },
  ),
  nothing(
    `${S}workspace-lifecycle.ts`,
    'systemWrite',
    'none: one value',
    'the system write pass of this process (POD-8490); holds no data',
  ),
  // --- The edge: a request's binding to its workspace ---
  scoped(
    `${S}workspace-edge.ts`,
    'bindings',
    'a Request, weakly',
    CASE.edge,
    'the workspace a request is bound to; goes with the request',
  ),
  scoped(
    `${S}workspace-edge.ts`,
    'compositions',
    'a Request, weakly',
    CASE.edge,
    'the data composition a bound request holds; goes with the request',
  ),
  nothing(
    `${S}workspace-edge.ts`,
    'requestHolds',
    'a Request, weakly',
    "the release of a request's hold; goes with the request",
  ),
  scoped(
    `${S}workspace-edge.ts`,
    'artifactPathSlugs',
    'a Request, weakly',
    CASE.edge,
    'the slug its artifact path named, resolved to the workspace it is bound to; goes with the request',
  ),
  // --- The store and its executor ---
  nothing(
    `${S}store/commit-open.ts`,
    'openCommit',
    ALS,
    'whether a commit is open in this call chain',
  ),
  nothing(
    `${S}store/index-hints.ts`,
    'built',
    'a drizzle table, weakly',
    'index hint columns of a table, from the schema',
  ),
  nothing(
    `${S}store/executor/context.ts`,
    'storage',
    ALS,
    'the store scope of this call chain, which names its workspace',
  ),
  nothing(
    `${S}store/executor/context.ts`,
    'rootStatement',
    ALS,
    "the workspace context of this call chain's root statement",
  ),
  nothing(`${S}store/executor/context.ts`, 'nextFrameId', SEQ, 'transaction frame numbers'),
  nothing(
    `${S}store/executor/lane-intent-audit.ts`,
    'laneAudit',
    'statement text',
    'the opt-in statement-intent test report; holds SQL texts, no rows',
  ),
  nothing(
    `${S}store/executor/lane-intent-audit.ts`,
    'laneAuditHubs',
    'a probe hub, weakly',
    'the hubs the audit is attached to',
  ),
  nothing(
    `${S}store/executor/operation-scope.ts`,
    'storage',
    ALS,
    'the open operation of this call chain',
  ),
  nothing(
    `${S}store/executor/operation-scope.ts`,
    'observers',
    ALS,
    "this call chain's operation observer",
  ),
  nothing(
    `${S}store/executor/operation-scope.ts`,
    'ending',
    'an open operation, weakly',
    "an operation's end timer; goes with the operation",
  ),
  nothing(`${S}store/executor/operation-scope.ts`, 'nextOperationId', SEQ, 'operation numbers'),
  nothing(
    `${S}store/executor/pg-driver.ts`,
    'busyAtAcquisition',
    'an error, weakly',
    'marks a busy error raised at acquisition',
  ),
  nothing(`${S}store/executor/read-batch.ts`, 'storage', ALS, "this call chain's read batch"),
  nothing(
    `${S}store/executor/transaction-context.ts`,
    'mintedSystemWrite',
    'none: one value',
    'the system write pass of this process (POD-8490), minted once; holds no data',
  ),
  nothing(
    `${S}store/executor/read-scope.ts`,
    'storage',
    ALS,
    "this call chain's read scope; its slots are the scope's",
  ),
  nothing(`${S}store/executor/read-scope.ts`, 'nextScopeId', SEQ, 'read scope numbers'),
  nothing(
    `${S}store/executor/statement-probe.ts`,
    'hubsByConnection',
    'a connection, weakly',
    'the probe hub of each database connection',
  ),
  nothing(
    `${S}store/executor/statement-probe.ts`,
    'attributionInstalled',
    'a probe hub, weakly',
    'whether query attribution is attached to a hub',
  ),
  nothing(
    `${S}store/executor/sync-drizzle.ts`,
    'querySources',
    'a query handle, weakly',
    'the executor transaction, client and query layer behind a handle',
  ),
  nothing(
    `${S}store/executor/workspace-write-metrics.ts`,
    'admission',
    ALS,
    "this write lease's queue time, charged once",
  ),
  scoped(
    `${S}store/executor/workspace-write-metrics.ts`,
    'workspaceWriteMetrics',
    'workspace id',
    CASE.writeMetrics,
    'write counts and durations per workspace; at most the live limit, and a drop forgets its workspace',
    { perWorkspace: true },
  ),
  // --- Workspace package (POD-9039): schema facts ---
  nothing(
    `${S}store/workspace-package.ts`,
    'pgTables',
    'table name',
    'the Postgres table objects of the schema modules, by name',
  ),
  nothing(
    `${S}store/workspace-package.ts`,
    'plans',
    'table name',
    'the column plan of a carried table, from the schema',
  ),
  nothing(
    `${S}store/workspace-package.ts`,
    'sqliteTables',
    'table name',
    'the SQLite table objects of the schema modules, by name',
  ),
  nothing(
    `${S}store/workspace-package.ts`,
    'sectionPlans',
    'table name',
    'the column plan of an installation-section table, from the schema',
  ),
  // --- Sync capture: schema facts ---
  nothing(
    `${S}sync/capture-columns.ts`,
    'CAPTURE_COLUMNS',
    CODE,
    'the named capture columns of the reactions defined in code',
  ),
  nothing(
    `${S}sync/capture-pg.ts`,
    'tableCache',
    'table name',
    'capture facts of a table, from the schema',
  ),
  nothing(
    `${S}sync/capture-pg.ts`,
    'sourceCache',
    'the record sources, weakly',
    'capture sources, from the record declarations',
  ),
  nothing(
    `${S}sync/capture-pg.ts`,
    'cascadeCache',
    'the record sources, weakly',
    'capture cascades, from the record declarations',
  ),
  nothing(
    `${S}sync/kind-tokens.ts`,
    'collectionRules',
    'collection id',
    'the declared collection rules',
  ),
  nothing(
    `${S}sync/record-builders.ts`,
    'NO_RESIDENT_SESSIONS',
    'none',
    'an empty map, never filled',
  ),
  nothing(
    `${S}sync/record-sources.ts`,
    'SESSION_TRANSCRIPT_FLAG',
    CODE,
    'a record source declaration',
  ),
  nothing(
    `${S}sync/record-sources.ts`,
    'SESSION_TRANSCRIPT_FLAG_GONE',
    CODE,
    'a record source declaration',
  ),
  // --- Modules: registries filled from code at module load ---
  nothing(
    `${S}modules/effects/declared-kinds.ts`,
    'declared',
    'effect kind',
    'test kind definitions declared from code at module load; production uses the static kind table',
  ),
  nothing(`${S}modules/jobs/kinds.ts`, 'jobKinds', 'job kind', 'the job kinds defined in code'),
  nothing(
    `${S}modules/machine-commands/kinds.ts`,
    'machineCommandKinds',
    'command kind',
    'the machine command kinds defined in code',
  ),
  nothing(
    `${S}modules/machine-queries/kinds.ts`,
    'machineQueryKinds',
    'query kind',
    'the machine query kinds defined in code',
  ),
  nothing(
    `${S}modules/machine-settings/registry.ts`,
    'machineSettingsRegistry',
    'setting key',
    'the machine setting definitions in code; values live on records',
  ),
  nothing(
    `${S}modules/plain-command/commands.ts`,
    'composed',
    CODE,
    'the plain command registry, built once from code',
  ),
  nothing(
    `${S}modules/reactions/define.ts`,
    'reactions',
    'reaction name',
    'the reactions defined in code',
  ),
  nothing(`${S}modules/reactions/depth.ts`, 'storage', ALS, "this call chain's reaction depth"),
  nothing(`${S}modules/write-routes/direct.ts`, 'DIRECT_WRITES', 'none', 'an empty table'),
  nothing(`${S}modules/write-routes/direct.ts`, 'DIRECT_WRITE_OWNERS', 'none', 'an empty list'),
  nothing(
    `${S}modules/workflows/records.ts`,
    'operationScope',
    ALS,
    'whether a workflow commit is open in this call chain',
  ),
  nothing(
    `${S}modules/effects/sync-write.ts`,
    'stagedByInput',
    'an effect input object, weakly',
    'the files staged for one input object; goes with the input',
  ),
  nothing(
    `${S}modules/housekeeping/schedule.ts`,
    'scheduled',
    'a transaction, weakly',
    'the deadlines one transaction registered; goes with the transaction',
  ),
  nothing(
    `${S}modules/sessions/residency.ts`,
    'materializedLog',
    'session id, bounded',
    'a log rate limit; holds when a line was last logged, no data',
  ),
  nothing(
    `${S}modules/sessions/session-principals.ts`,
    'registryMissLog',
    'session id, bounded',
    'a log rate limit; holds when a line was last logged, no data',
  ),
  nothing(
    `${S}modules/sessions/transcript-merge.ts`,
    'transcriptAliases',
    'a transcript item, weakly',
    'the aliases of an item being merged; goes with the item',
  ),
  // --- Modules: per-store wiring, keyed by the store object ---
  nothing(
    `${S}composed-ledger.ts`,
    'composed',
    WEAK_STORE,
    "a store's ledger composition, reached only with that store",
  ),
  nothing(
    `${S}modules/chat-history/copies.ts`,
    'fixedAnswers',
    'a StoreDatabase, weakly',
    'what the environment and the kind of server decide above the switch; read once at boot',
  ),
  nothing(
    `${S}modules/files/job-storage.ts`,
    'storage',
    'a StoreDatabase, weakly',
    'the file job wiring of a database; holds services, no rows',
  ),
  nothing(
    `${S}modules/local-refresh/index.ts`,
    'feeds',
    'a local refresh store, weakly',
    "a store's refresh feed, reached only with that store",
  ),
  nothing(
    `${S}modules/machine-commands/command-status.ts`,
    'writers',
    WEAK_STORE,
    "a store's command status writer, reached only with that store",
  ),
  nothing(
    `${S}modules/sessions/access-stop-command.ts`,
    'handlers',
    WEAK_STORE,
    "a store's access-stop handlers, reached only with that store",
  ),
  nothing(
    `${S}modules/sessions/custody-command.ts`,
    'handlers',
    WEAK_STORE,
    "a store's message ends for released rows, reached only with that store",
  ),
  nothing(
    `${S}modules/assistant-connections/hand-over-check.ts`,
    'replyChecks',
    WEAK_STORE,
    "a store's check of what an assistant asked of a machine, reached only with that store",
  ),
  nothing(
    `${S}modules/sessions/deliver-command.ts`,
    'handlers',
    WEAK_STORE,
    "a store's delivery sender check, reached only with that store",
  ),
  nothing(
    `${S}modules/sessions/park-command.ts`,
    'handOvers',
    WEAK_STORE,
    "a store's park hand-over, reached only with that store",
  ),
  nothing(
    `${S}modules/sessions/run-end.ts`,
    'followUps',
    WEAK_STORE,
    "the machine process's follow-ups after a run of a store's session ended; reached only with that store",
  ),
  nothing(
    `${S}modules/sessions/run-command.ts`,
    'handlers',
    WEAK_STORE,
    "a store's run handlers, reached only with that store",
  ),
  // --- Perf (POD-8181) ---
  scoped(
    `${S}modules/perf/principal.ts`,
    'digestCache',
    'workspace id, then principal',
    CASE.perf,
    'principal digests per workspace; a drop removes the workspace',
    { perWorkspace: true },
  ),
  scoped(
    `${S}modules/perf/registry.ts`,
    'perf',
    'workspace id (partitions); name (deployment tables)',
    CASE.perf,
    'the perf registry; its workspace partitions are read only by their workspace and dropped with it',
  ),
  // --- The self-hosted installation's update coordinator ---
  install(
    `${S}modules/updates/operation.ts`,
    'preparing',
    'operation id',
    "the coordinator update's preparations",
  ),
  install(
    `${S}modules/updates/operation.ts`,
    'heldCoordinatorUpdates',
    'operation id',
    'prepared coordinator updates',
  ),
  install(
    `${S}modules/updates/operation.ts`,
    'coordinatorRuns',
    'the updates service, then step',
    'coordinator step runs',
  ),
  install(
    `${S}modules/updates/operation.ts`,
    'canceledCoordinatorUpdates',
    'operation id',
    'canceled coordinator updates',
  ),
  install(
    `${S}modules/updates/operation.ts`,
    'coordinatorPreflightFailures',
    'operation id',
    'coordinator preflight failures',
  ),
  install(
    `${S}modules/updates/build-scope.ts`,
    'scopeProbe',
    'none',
    'whether the build host can scope a build',
  ),
  install(
    `${S}modules/updates/build-attempt.ts`,
    'attempts',
    ALS,
    'the build attempt of this call chain',
  ),

  // --- packages/runtime ---
  nothing(
    `${P}runtime/src/config-write-lock.ts`,
    'held',
    'config path',
    'the config files this process is writing now',
  ),
  nothing(
    `${P}runtime/src/config.ts`,
    'configCache',
    'config path',
    "the process's config.json, read and cached",
  ),
  nothing(
    `${P}runtime/src/config.ts`,
    'configChangedListeners',
    'none: listeners',
    'who hears a config change of the process',
  ),
  nothing(
    `${P}runtime/src/instance.ts`,
    'MINT_SLEEP',
    'none',
    'a buffer to sleep on while minting an id',
  ),
  nothing(
    `${P}runtime/src/lifecycle-channel.ts`,
    'progressSink',
    'none',
    "the process's start progress line",
  ),
  nothing(`${P}runtime/src/logging.ts`, 'current', 'none', "the process's log configuration"),
  nothing(
    `${P}runtime/src/logging.ts`,
    'capturedSourceVersion',
    'none',
    'the source version at start',
  ),
  nothing(
    `${P}runtime/src/loop-accounting.ts`,
    'sinks',
    'none: sinks',
    'where loop time is reported',
  ),
  nothing(
    `${P}runtime/src/loop-profile.ts`,
    'warningReported',
    'none',
    'whether a bad profile level was warned about',
  ),
  nothing(
    `${P}runtime/src/moved-notice.ts`,
    'own',
    'none',
    "what this computer's old address answers after its server moved; a daemon process serves it",
  ),
  nothing(
    `${P}runtime/src/parent-control.ts`,
    'processLink',
    'none',
    "the link to the process's parent",
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'armed',
    'statement text',
    'statement texts with a slow execution; bounded',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'claimDepth',
    SEQ,
    'nesting of attribution claims',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'costs',
    'statement text',
    'cost of each statement text in the current second; no rows',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'definitionSites',
    'statement text',
    'where each statement is defined; bounded',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'heavyReads',
    'none: a queue',
    'statement texts read heavily in the current second',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'keys',
    'statement text',
    'folded statement keys; bounded',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'meter',
    'none',
    'the thread read meter, once known',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'naming',
    'none',
    'whether definition sites are kept',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'stacks',
    'statement text',
    'caller stacks per statement text at the full profile level',
  ),
  nothing(
    `${P}runtime/src/query-attribution.ts`,
    'totals',
    'statement text',
    'lifetime cost per statement text; no rows',
  ),
  nothing(
    `${P}runtime/src/release-origins.ts`,
    'processFetcher',
    'release url',
    'fetches of release files, deduplicated',
  ),
  nothing(
    `${P}runtime/src/server-follow.ts`,
    'verifier',
    'none',
    'the signature verifier, loaded once',
  ),
  nothing(`${P}runtime/src/sqlite/bun.ts`, 'Ctor', 'none', 'the bun:sqlite class, loaded once'),
  nothing(
    `${P}runtime/src/sqlite/bun.ts`,
    'rawByWrapper',
    'a database wrapper, weakly',
    'the raw handle of a wrapper',
  ),
  nothing(
    `${P}runtime/src/sqlite/query-attribution.ts`,
    'attributed',
    'a database wrapper, weakly',
    'the wrappers attribution is attached to',
  ),
  nothing(
    `${P}runtime/src/sqlite/sqlite-spec.ts`,
    'counter',
    SEQ,
    'temporary database file numbers',
  ),
  nothing(
    `${P}runtime/src/task-attribution.ts`,
    'capturesLeft',
    SEQ,
    'how many task stacks may still be captured',
  ),
  nothing(
    `${P}runtime/src/task-attribution.ts`,
    'costs',
    'task label',
    'cost per task label in the current second',
  ),
  nothing(`${P}runtime/src/task-attribution.ts`, 'labels', 'a task, weakly', 'the label of a task'),
  nothing(
    `${P}runtime/src/task-attribution.ts`,
    'totals',
    'task label',
    'lifetime cost per task label',
  ),
  // --- packages/logger ---
  nothing(
    `${P}logger/src/level-control.ts`,
    'envRead',
    'none',
    'whether the level environment was read',
  ),
  nothing(
    `${P}logger/src/level-control.ts`,
    'patternCache',
    'namespace pattern',
    'compiled namespace patterns',
  ),
  nothing(`${P}logger/src/level-control.ts`, 'state', 'none', "the process's log levels"),
  nothing(
    `${P}logger/src/logger.ts`,
    'contextSource',
    'none: one function',
    "reads the call context's fields (the workspace, POD-8104); holds none",
  ),
  nothing(
    `${P}logger/src/logger.ts`,
    'processContext',
    'none',
    "the process's own fields (role, version)",
  ),
  nothing(`${P}logger/src/node/context.ts`, 'storage', ALS, "this call chain's log fields"),
  nothing(
    `${P}logger/src/record.ts`,
    'freezeRecords',
    'none',
    'whether records are frozen, read once',
  ),
  nothing(`${P}logger/src/sinks.ts`, 'gateCache', 'log level', 'the level gate per level'),
  nothing(`${P}logger/src/sinks.ts`, 'gateCacheVersion', SEQ, 'the version gateCache was built at'),
  nothing(`${P}logger/src/sinks.ts`, 'registryVersion', SEQ, 'the version of the sink list'),
  nothing(`${P}logger/src/sinks.ts`, 'sinks', 'none: sinks', "the process's log sinks"),
  // --- packages/model: memos over the record declarations ---
  nothing(
    `${P}model/src/records/fetch-packing.ts`,
    'keyedArguments',
    'collection id',
    'a memo over the declared collections',
  ),
  nothing(
    `${P}model/src/records/rows-held.ts`,
    'ruleText',
    'collection id',
    'a memo over the declared collections',
  ),
  nothing(
    `${P}model/src/records/rows-held.ts`,
    'sources',
    'collection id',
    'a memo over the declared collections',
  ),
  nothing(
    `${P}model/src/records/rule.ts`,
    'cutoffs',
    'number of days',
    'the last time cutoff per window length; a time, no data',
  ),
  // --- packages/sync ---
  nothing(
    `${P}sync/src/adapters/browser/page-transactions.ts`,
    'ofThisPage',
    'the browser page',
    "a client app page's one transaction guard; undefined without a window, so never set on the server",
  ),
  nothing(
    `${P}sync/src/adapters/sqlite/prepared.ts`,
    'definitions',
    'definition site',
    'the prepared statement definitions in code',
  ),
  nothing(
    `${P}sync/src/adapters/sqlite/prepared.ts`,
    'bindings',
    'a drizzle handle, weakly',
    'the table binding of a handle',
  ),
  nothing(
    `${P}sync/src/adapters/sqlite/prepared.ts`,
    'familyOverflowCount',
    SEQ,
    'how often a statement family overflowed',
  ),
  nothing(
    `${P}sync/src/adapters/mobile-sqlite/store.ts`,
    'ENCODED_INSTANCE_META_PREFIX',
    'none',
    'a constant key prefix',
  ),
  nothing(
    `${P}sync/src/replica/cache-state.ts`,
    'listedOfPlain',
    'a decoded map, weakly',
    "a client app replica's listed markers; the server runs no replica",
  ),
  nothing(`${P}sync/src/replica/disk-index.ts`, 'EMPTY_SET', 'none', 'an empty set, never filled'),
  nothing(
    `${P}sync/src/replica/disk-index.ts`,
    'INDEX_HASHES',
    SEQ,
    "a client app replica's hash count; the server runs no replica",
  ),
  nothing(
    `${P}sync/src/replica/disk-index.ts`,
    'pointerEntries',
    'record kind',
    'a memo over the declared comes-with pointers',
  ),
  nothing(
    `${P}sync/src/replica/holdings.ts`,
    'collectionComesWith',
    'record kind',
    'a memo over the declared collections',
  ),
  nothing(
    `${P}sync/src/replica/instance-shapes.ts`,
    'EMPTY_SET',
    'none',
    'an empty set, never filled',
  ),
  nothing(
    `${P}sync/src/replica/instance-shapes.ts`,
    'keyFieldCache',
    'collection id',
    'a memo over the declared collections',
  ),
  nothing(
    `${P}sync/src/replica/instance-shapes.ts`,
    'keyedByKind',
    'record kind',
    'a memo over the declared collections',
  ),
  nothing(
    `${P}sync/src/replica/instance-shapes.ts`,
    'keyedShapes',
    'collection id',
    'a memo over the declared collections',
  ),
  nothing(
    `${P}sync/src/replica/instance-shapes.ts`,
    'viasByCollection',
    'collection id',
    'a memo over the declared collections',
  ),
  nothing(`${P}sync/src/replica/memory.ts`, 'MEMORY_FACTORS', 'none', 'an empty table'),
  nothing(
    `${P}sync/src/replica/side-state.ts`,
    'hook',
    'none',
    "a client app replica's side-state hook; the server runs no replica",
  ),
  // --- packages/harness. The server runs no agent: the daemon fills these. Only the transcript
  //     slice caches are filled by the server, through the transcript lake, keyed by a lake
  //     source id that names the workspace (PartedLake.sourceId). ---
  scoped(
    `${P}harness/src/store/slice.ts`,
    'sliceCache',
    'lake source id (<workspace>/transcripts/…) and version',
    CASE.slices,
    'transcript slices the lake read; bounded by bytes',
  ),
  scoped(
    `${P}harness/src/store/slice.ts`,
    'tailCache',
    'lake source id (<workspace>/transcripts/…)',
    CASE.slices,
    'the last tail read per source, for incremental tails; 64 entries',
  ),
  nothing(`${P}harness/src/store/slice.ts`, 'sliceCacheBytes', SEQ, 'the size of sliceCache'),
  nothing(`${P}harness/src/store/slice.ts`, 'sliceCacheHits', SEQ, 'a hit counter'),
  nothing(`${P}harness/src/store/slice.ts`, 'sliceCacheMisses', SEQ, 'a miss counter'),
  nothing(
    `${P}harness/src/store/slice.ts`,
    'sliceTailContinuations',
    SEQ,
    'a counter of incremental tails',
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/context.ts`,
    'headless',
    CODE,
    'a context strategy: functions',
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/context.ts`,
    'structured',
    CODE,
    'a context strategy: functions',
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/context.ts`,
    'terminal',
    CODE,
    'a context strategy: functions',
  ),
  nothing(`${P}harness/src/adapters/grok/context.ts`, 'acp', CODE, 'a context strategy: functions'),
  nothing(
    `${P}harness/src/adapters/claude-code/credentials.ts`,
    'claudeKeychainSeams',
    'none',
    'test seams; production never sets them',
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/instrumentation.ts`,
    'claudeTranscriptClassifier',
    'none',
    'a classifier built once from code',
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/keychain-credential-store.ts`,
    'coordinateTails',
    'keychain item',
    "daemon-side: serializes this machine's keychain writes",
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/keychain-lock.ts`,
    'acquireClaudeStorageWriteLock',
    'storage path',
    "daemon-side: this machine's credential file lock",
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/keychain-lock.ts`,
    'exitCleanupInstalled',
    'none',
    'daemon-side: whether the exit cleanup is installed',
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/keychain-lock.ts`,
    'ownedArtifacts',
    'file path',
    'daemon-side: lock files to remove at exit',
  ),
  nothing(
    `${P}harness/src/adapters/claude-code/keychain-security.ts`,
    'productionSecurityRunner',
    'none',
    "daemon-side: runs this machine's security tool",
  ),
  nothing(
    `${P}harness/src/adapters/codex/discovery.ts`,
    'readDiscoveryState',
    'state file path',
    "daemon-side: timed reads of this machine's Codex state",
  ),
  nothing(
    `${P}harness/src/adapters/codex/index.ts`,
    'codexCredentialAbsenceGrace',
    'home path',
    'daemon-side: grace before a missing credential counts',
  ),
  nothing(
    `${P}harness/src/adapters/codex/state-provider.ts`,
    'NO_HOST_TOOLS',
    'tool name',
    'resolves no host tool; its path memo stays empty',
  ),
  nothing(
    `${P}harness/src/adapters/codex/state-provider.ts`,
    'processScanCache',
    'none',
    "daemon-side: this machine's last process scan",
  ),
  nothing(
    `${P}harness/src/adapters/opencode/state.ts`,
    'corePromise',
    'none',
    'daemon-side: the opencode runtime, loaded once',
  ),
  nothing(
    `${P}harness/src/discovery/git/metadata.ts`,
    'summaryCache',
    'git folder',
    'daemon-side: repository discovery on this machine',
  ),
  nothing(
    `${P}harness/src/discovery/providers/codex-state.ts`,
    'sharedCodexStateMetadataReaders',
    'state file path',
    "daemon-side: shared reads of this machine's Codex state",
  ),
  nothing(
    `${P}harness/src/driver/families/claude-sdk/session.ts`,
    'publishedClaudeBindings',
    'a session handle, weakly',
    'daemon-side: published bindings',
  ),
  nothing(
    `${P}harness/src/driver/families/codex/permitted-failures.ts`,
    'CODEX_SERVER_EXHIBITED_FAILURES',
    'none',
    'an empty list',
  ),
  nothing(
    `${P}harness/src/driver/families/terminal/instrumentation.ts`,
    'installations',
    'home path',
    'daemon-side: serializes instrumentation installs',
  ),
  nothing(
    `${P}harness/src/driver/families/terminal/instrumentation.ts`,
    'warnings',
    'an object, weakly',
    'daemon-side: warnings already given',
  ),
  nothing(
    `${P}harness/src/driver/families/terminal/runtime.ts`,
    'capabilityCache',
    'a harness profile, weakly',
    'capabilities derived from a profile',
  ),
  nothing(
    `${P}harness/src/registry.ts`,
    'TEST_MANIFESTS',
    'harness id',
    'manifests a test registers; empty in production',
  ),
]

/**
 * THE HAND LIST: state the scan cannot see. Fields of objects the process builds once, and
 * locals of functions that run once per process. The check proves only that each file and
 * symbol still exists.
 */
export const PROCESS_STATE_BY_HAND: readonly ProcessStateEntry[] = [
  // --- StoreDatabase: one per process ---
  scoped(
    `${S}store.ts`,
    'StoreDatabase.workspaces',
    'workspace id',
    CASE.stores,
    "each workspace's open store; the data composition's close releases it",
    { perWorkspace: true },
  ),
  nothing(
    `${S}store.ts`,
    'StoreDatabase.releasing',
    'workspace id',
    'releases in progress; an entry leaves when its release ends',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/executor/executor.ts`,
    'createStoreExecutor unhealthyWorkspaces',
    'workspace id',
    "the error of a workspace's failed commit application; refuses only that workspace's work until its store is released",
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/executor/executor.ts`,
    'createStoreExecutor workspaceEffects',
    'workspace id',
    "a workspace's after-commit effects in flight, as promises; an empty set is removed",
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/executor/scheduler.ts`,
    'createScheduler leasesHeld',
    'workspace id',
    'the read leases each workspace holds now (POD-8093), at most 3; an entry leaves with the last lease',
    { perWorkspace: true },
  ),
  // --- The wake-up hub (StoreDatabase.wakeUps): one per database ---
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.receiveWindows',
    'subscribed workspace id, or undefined for process-wide job and state hints',
    'Postgres notice flood windows and pending signal kinds, never row values or named ids; expire after one second and leave with the last listener',
    { perWorkspace: true },
  ),
  scoped(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.subscriptions',
    'workspace id',
    CASE.wakeUps,
    "a workspace's change listeners and the head they saw; leaves with the last listener",
    { perWorkspace: true },
  ),
  scoped(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.nudgeListeners',
    'workspace id',
    CASE.wakeUps,
    "a workspace's machine nudge listeners",
    { perWorkspace: true },
  ),
  scoped(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.memberAccessListeners',
    'workspace id',
    CASE.wakeUps,
    "a workspace's member access listeners",
    { perWorkspace: true },
  ),
  scoped(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.visibilityListeners',
    'workspace id',
    CASE.wakeUps,
    "a workspace's visibility listeners",
    { perWorkspace: true },
  ),
  scoped(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.effectListeners',
    'workspace id',
    CASE.wakeUps,
    "a workspace's effect listeners",
    { perWorkspace: true },
  ),
  scoped(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.credentialListeners',
    'workspace id',
    CASE.wakeUps,
    "a workspace's credential listeners",
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.jobListeners',
    'none: listeners',
    "the job runners' listeners; a wake-up carries its workspace id",
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.workspaceStateListeners',
    'none: listeners',
    'the workspace-state listeners (POD-8490); a wake-up carries its workspace id',
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pending',
    'workspace id',
    'workspaces with a change to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pendingNudges',
    'workspace id',
    'nudges to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pendingMemberAccess',
    '(workspace id, member id)',
    'member access wake-ups to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pendingVisibility',
    '(workspace id, member id)',
    'visibility wake-ups to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pendingJobs',
    '(workspace id, job key)',
    'job wake-ups to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pendingWorkspaceStates',
    'workspace id',
    'workspace-state wake-ups to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pendingEffects',
    '(workspace id, effect id)',
    'effect wake-ups to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up.ts`,
    'WakeUpHub.pendingCredentials',
    '(workspace id, credential id)',
    'credential wake-ups to publish; emptied by every publish',
    { perWorkspace: true },
  ),
  nothing(
    `${S}store/workspace-wake-up-local.ts`,
    'peers',
    'a socket',
    'the sockets of the other processes on one SQLite file',
  ),
  // --- The hosts: a data host in every process, a live host with the machine role ---
  nothing(
    `${S}workspace-host.ts`,
    'WorkspaceHost.entries',
    'workspace id',
    'the loaded compositions; a drop removes the entry',
    { perWorkspace: true },
  ),
  nothing(
    `${S}workspace-host.ts`,
    'WorkspaceHost.failedUntil',
    'workspace id',
    'the back-off end after a failed load; removed at the next load',
    { perWorkspace: true },
  ),
  nothing(
    `${S}workspace-host.ts`,
    'WorkspaceHost.refused',
    'refusal code',
    'how many acquires were refused, per code',
  ),
  nothing(
    `${S}workspace-host.ts`,
    'WorkspaceHost.loadedListeners',
    'none: listeners',
    "the process's listeners on loads",
  ),
  nothing(
    `${S}workspace-host.ts`,
    'WorkspaceHost.droppedListeners',
    'none: listeners',
    "the process's listeners on drops",
  ),
  nothing(
    `${S}live/holder-check.ts`,
    'HolderCheck.notAnswering',
    '(workspace id, holder id)',
    'the time a holder of the workspace first did not answer `holds` (POD-8180); bounded, least recently used, 1,000 entries',
  ),
  nothing(
    `${S}admission-refusals.ts`,
    'AdmissionRefusals.byAddress',
    'caller address',
    "a caller's refused admissions this minute (POD-8093); bounded, 10,000 entries",
  ),
  nothing(
    `${S}admission-refusals.ts`,
    'AdmissionRefusals.byWorkspaceAndAddress',
    '(workspace id, caller address)',
    "a caller's refused admissions in one workspace this minute (POD-8093); bounded, 10,000 entries",
  ),
  // --- startServer: once per process ---
  nothing(
    `${S}server.ts`,
    'startServer requestPeerAddresses',
    'a Request, weakly',
    "a request's peer address; goes with the request",
  ),
  nothing(
    `${S}server.ts`,
    'startServer observedRequests',
    'a Request, weakly',
    'the request a handler saw; goes with the request',
  ),
  nothing(
    `${S}server.ts`,
    'startServer storedMachineQueries',
    'a DataComposition, weakly',
    "a data composition's machine query service, reached only with that composition",
  ),
  nothing(
    `${S}server.ts`,
    'startServer desktopStreamsByLive',
    'a LiveComposition, weakly',
    "a live composition's desktop stream transport, reached only with that composition",
  ),
  scoped(
    `${S}modules/machine-queries/job-queries.ts`,
    'createJobMachineQueries services',
    'workspace id',
    CASE.jobQueries,
    "the link-less machine query service of a workspace a job asks in; a data drop (the worker's: its job store's drop) forgets it",
    { perWorkspace: true },
  ),
  scoped(
    `${S}modules/machine-queries/pipe.ts`,
    'PipeLoad.byWorkspace',
    'workspace id',
    `${S}modules/machine-queries/pipe.test.ts#refuses a ninth query while another workspace still runs`,
    'active calls per workspace, bounded by the listener limit and removed with the last call',
    { perWorkspace: true },
  ),
  // The background worker child's: the server's 300-cycle test does not run it (POD-8471).
  scoped(
    `${S}worker-services.ts`,
    'createWorkerServices kept',
    'workspace id',
    CASE.workerServices,
    "the api services of a workspace a background worker job asked for; its job store's drop forgets them",
  ),
  nothing(
    `${S}background-worker.ts`,
    'startBackgroundWorker logIngest',
    'none: one service',
    "the client log ingestion a job's api services take; it opens no file until a client forwards logs, which no job does",
  ),
  scoped(
    `${S}file-storage.ts`,
    'createServerFileStorage others',
    'workspace id',
    CASE.files,
    "each hosted workspace's local file folder; a data drop forgets it",
    { perWorkspace: true },
  ),
  // --- The socket plane: once per process ---
  nothing(
    `${S}live/gateway/ws-server.ts`,
    'attachWebSockets aliveClients',
    'a socket, weakly',
    'heartbeat answers; goes with the socket',
  ),
  nothing(
    `${S}live/gateway/ws-server.ts`,
    'attachWebSockets aliveDaemons',
    'a socket, weakly',
    'heartbeat answers; goes with the socket',
  ),
  nothing(
    `${S}live/gateway/ws-server.ts`,
    'attachWebSockets reapedDaemons',
    'a socket, weakly',
    'heartbeat termination cause for the close diagnostic; goes with the socket',
  ),
  nothing(
    `${S}live/gateway/ws-server.ts`,
    'attachWebSockets admitting',
    'a socket',
    'sockets between upgrade and admission',
  ),
  nothing(
    `${S}workspace-edge.ts`,
    'createWorkspaceEdge answers',
    'a Request, weakly',
    "a request's edge answer; goes with the request",
  ),
  nothing(
    `${S}workspace-edge.ts`,
    'createWorkspaceEdge refusedByGate',
    'a Request, weakly',
    'requests the sign-in gate refused; goes with the request',
  ),
  // --- The perf registry's fields ---
  scoped(
    `${S}modules/perf/registry.ts`,
    'PerfRegistry.partitions',
    'workspace id',
    CASE.perf,
    "a workspace's perf partition (POD-8181); a data drop removes it",
    { perWorkspace: true },
  ),
  nothing(
    `${S}modules/perf/registry.ts`,
    'PerfRegistry.rpc',
    'procedure name',
    'deployment-wide call timings; not served on hosted (POD-8181)',
  ),
  nothing(
    `${S}modules/perf/registry.ts`,
    'PerfRegistry.phases',
    'phase name',
    'deployment-wide phase timings; not served on hosted (POD-8181)',
  ),
  // --- The process log writers (process-log-writers.ts) ---
  scoped(
    `${S}gateway/mobile-client-versions.ts`,
    'MobileClientVersions.histories',
    'workspace id and client id',
    CASE.versions,
    'the client app versions seen per workspace (POD-8181)',
  ),
  scoped(
    `${S}gateway/mobile-client-versions.ts`,
    'MobileClientVersions.clients',
    'workspace id, then connection',
    CASE.versions,
    'the connected client app versions per workspace (POD-8181)',
  ),
  scoped(
    `${S}modules/logs/queued-writer.ts`,
    'QueuedRecordWriter.sinks',
    'file under a workspace folder',
    CASE.clientLogs,
    'open log files of client apps and machines, one folder per workspace (POD-8104); bounded',
  ),
  nothing(
    `${S}modules/logs/queued-writer.ts`,
    'QueuedRecordWriter.pending',
    'none: a queue',
    'records waiting for their file; each names its own file',
  ),
  // --- The job runner: one per process with the worker role ---
  nothing(
    `${S}modules/jobs/runner.ts`,
    'JobRunner.active',
    'a run',
    'the runs in progress; each carries its workspace',
  ),
  nothing(
    `${S}modules/jobs/runner.ts`,
    'JobRunner.heldWatches',
    'job kind',
    'the held kinds being watched',
  ),
  nothing(`${S}modules/jobs/runner.ts`, 'JobRunner.stats', 'job kind', 'run counts per kind'),
  nothing(
    `${S}modules/jobs/runner.ts`,
    'JobRunner.unknownKinds',
    'job kind',
    'kinds the runner does not know',
  ),
  // --- The Sync process ---
  nothing(
    `${S}sync-process.ts`,
    'startSyncProcess sockets',
    'a socket',
    "the Sync process's feed sockets; each belongs to one workspace's connection",
  ),
  nothing(
    `${S}sync-process.ts`,
    'startSyncProcess connectionOf',
    'a socket',
    "a socket's feed connection, which holds its workspace's composition",
  ),
  // --- Prepared statements: one per definition and handle ---
  nothing(
    `${P}sync/src/adapters/sqlite/prepared.ts`,
    'perInstance',
    'a drizzle handle, weakly',
    "a definition's prepared statement per handle: SQL text, parameters bound per call",
  ),
]
