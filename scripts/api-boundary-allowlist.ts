/**
 * THE KNOWN EXCEPTIONS OF THE API BOUNDARY (POD-8185; `scripts/api-boundary.ts`).
 *
 * Only rule 3 (`api-module-state`) has a list: top-level state that is per process by nature,
 * each with its reason. Rule 1 (`api-live-reach`) and rule 4 (`api-event-bus`) have none since
 * POD-8190 (Live bridge deleted): no file the api roots reach imports `live/`, and no member of
 * `ApiServices` takes the bus, with no exception a list could add. A ratchet: an entry that
 * matches no violation fails the check, so an entry goes in the commit that removes its cause.
 *
 * Paths are relative to `apps/server/src/`.
 */

export interface ApiModuleStateEntry {
  readonly file: string
  /** The top-level name. */
  readonly name: string
  /** Why it is per process by nature. */
  readonly reason: string
}

/** Rule `api-module-state`. Top-level mutable state in files the api roots reach. */
export const API_MODULE_STATE_ALLOWLIST: readonly ApiModuleStateEntry[] = [
  {
    file: 'store/workspace-package.ts',
    name: 'pgTables',
    reason:
      'the Postgres twins of the tables, read once from the compiled schema; the same for every workspace, never database data (reached by the server move to Podium Cloud, POD-9041)',
  },
  {
    file: 'store/workspace-package.ts',
    name: 'plans',
    reason:
      'the column plan of each table, derived from the compiled schema alone; the same for every workspace, never database data',
  },
  {
    file: 'store/workspace-package.ts',
    name: 'sqliteTables',
    reason:
      'the SQLite twins of the installation-section tables, read once from the compiled schema; the same for every workspace, never database data',
  },
  {
    file: 'store/workspace-package.ts',
    name: 'sectionPlans',
    reason:
      'the column plan of each installation-section table, derived from the compiled schema alone; the same for every workspace, never database data',
  },
  {
    file: 'modules/derived-family.ts',
    name: 'SERVED_QUERIES',
    reason:
      'query definitions registered from code at module load for the reach census, never request answers',
  },
  {
    file: 'workspace-rates.ts',
    name: 'limiter',
    reason:
      'per-process load shedding with independent workspace token buckets; account limits remain database-backed',
  },
  {
    file: 'store/executor/transaction-context.ts',
    name: 'mintedSystemWrite',
    reason:
      'the single process-local identity token minted by workspace-lifecycle.ts, never a request or stored workspace fact',
  },
  {
    file: 'store/executor/query-tags.ts',
    name: 'processRole',
    reason: 'the process roles configured once at start, used outside a call-specific query route',
  },
  {
    file: 'modules/assistant-mcp/wait-tool.ts',
    name: 'waiting',
    reason:
      "how many requests of this process a workspace's assistants hold open now: its share of the process's own request slots, never a stored fact",
  },
  {
    file: 'modules/sessions/transcript-buffer.ts',
    name: 'processBudget',
    reason:
      "this process's physical byte budget over composition-owned transcript buffers, with no copied rows",
  },
  {
    file: 'store/executor/pg-statement-figures.ts',
    name: 'collecting',
    reason:
      "the opt-in flag for this process's prepared-statement measurement, off during ordinary serving",
  },
  {
    file: 'store/executor/pg-statement-figures.ts',
    name: 'textsByConnection',
    reason:
      'measurement-only statement texts by process-local pool and connection, never bound parameter values',
  },
  {
    file: 'store/executor/pg-statement-figures.ts',
    name: 'pools',
    reason:
      'a process-local connection-pool sequence for the opt-in prepared-statement measurement',
  },
  {
    file: 'store/executor/pg-statement-figures.ts',
    name: 'durations',
    reason: 'measurement-only process pipeline latency samples, dropped on reset',
  },
  {
    file: 'modules/effects/declared-kinds.ts',
    name: 'declared',
    reason:
      "a test's own effect kinds, declared by code at module load: the same in every process and every workspace, empty in production (POD-8161)",
  },
  {
    file: 'trpc.ts',
    name: 'lastSlowWarnAt',
    reason: 'log throttling of slow procedures, per process by nature',
  },
  {
    file: 'modules/perf/principal.ts',
    name: 'digestCache',
    reason: 'a pure memo of a principal digest (same input, same output), per process by nature',
  },
  {
    file: 'store/executor/context.ts',
    name: 'nextFrameId',
    reason: "a process-local id of a transaction frame in this process's executor",
  },
  {
    file: 'store/executor/read-scope.ts',
    name: 'nextScopeId',
    reason: "a process-local id of a read scope in this process's executor",
  },
  {
    file: 'store/executor/operation-scope.ts',
    name: 'nextOperationId',
    reason: 'a process-local id of an operation scope (one tRPC call or daemon frame)',
  },
  {
    file: 'store-database.ts',
    name: 'installed',
    reason: "the process's database driver, installed once at start",
  },
  {
    file: 'build-version.ts',
    name: 'capturedSourceVersion',
    reason: "this process's build version, read once from its own source",
  },
  {
    file: 'build-version.ts',
    name: 'capturedSourceDigest',
    reason: "this process's build digest, read once from its own source",
  },
  {
    file: 'modules/updates/build-scope.ts',
    name: 'scopeProbe',
    reason: "whether this machine's service manager runs a build scope, probed once",
  },
  {
    file: 'modules/plain-command/commands.ts',
    name: 'composed',
    reason: 'the plain command declarations, composed once from code (no workspace data)',
  },
  {
    file: 'sync/capture-pg.ts',
    name: 'tableCache',
    reason: 'the capture shape of a table, derived from the schema in code (no workspace data)',
  },
  {
    file: 'sync/record-builders.ts',
    name: 'NO_RESIDENT_SESSIONS',
    reason:
      'an always-empty map handed to the record projection: it names that no session object is read',
  },
  {
    file: 'workspace-activity.ts',
    name: 'settings',
    reason: "this process's activity accounting settings, set once at start (POD-8104)",
  },
  {
    file: 'workspace-activity.ts',
    name: 'tracked',
    reason:
      'what this process did for each workspace, bounded, for the operator route and its log line (POD-8104): per process by nature',
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'preparing',
    reason:
      "the self-hosted installation's update preparation per operation: only its single process runs the update (POD-8160 option c)",
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'heldCoordinatorUpdates',
    reason:
      "the self-hosted installation's prepared coordinator update per operation: only its single process runs the update (POD-8160 option c)",
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'coordinatorRuns',
    reason:
      "the self-hosted installation's coordinator runs per operation: only its single process runs the update (POD-8160 option c)",
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'canceledCoordinatorUpdates',
    reason:
      "the self-hosted installation's canceled coordinator updates: only its single process runs the update (POD-8160 option c)",
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'coordinatorPreflightFailures',
    reason:
      "the self-hosted installation's first preflight failure per operation (POD-5289): only its single process runs the update (POD-8160 option c)",
  },
]
