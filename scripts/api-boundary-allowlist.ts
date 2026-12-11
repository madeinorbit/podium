/**
 * THE KNOWN EXCEPTIONS OF THE API BOUNDARY (POD-8185; `scripts/api-boundary.ts`).
 *
 * A ratchet: an entry that matches no violation fails the check, so an entry goes in the commit
 * that removes its cause. Rule 1's list (`API_LIVE_REACH_ALLOWLIST`) is empty when POD-8190
 * (Live bridge deleted) lands; every entry names the task of the design "API without session
 * objects" (POD-8105, section 8) that removes it. Rule 3's entries name why the state is per
 * process by nature, or the task that takes it out of memory. Rule 4's name POD-8187.
 *
 * Paths are relative to `apps/server/src/`.
 */

/** The tasks of the design that own an exception (POD-8105, section 8.1), and the owners outside it. */
export type ApiBoundaryOwner =
  | 'POD-8127'
  | 'POD-8156'
  | 'POD-8161'
  | 'POD-8162'
  | 'POD-8164'
  | 'POD-8167'
  | 'POD-8168'
  | 'POD-8187'
  | 'POD-8190'

export interface ApiLiveReachEntry {
  /** The reached file that imports `live/`. */
  readonly from: string
  /** The file under `live/` it imports. */
  readonly to: string
  readonly owner: ApiBoundaryOwner
  readonly why: string
}

/**
 * Rule `api-live-reach`. Today's edges into `live/` from files the api roots reach. The live
 * constructors that still live outside `live/` count themselves in the live census
 * (`live/live-census.ts`): that edge is the reach of a live part from request code made visible,
 * and goes when POD-8167 moves the constructor under `live/`.
 */
export const API_LIVE_REACH_ALLOWLIST: readonly ApiLiveReachEntry[] = [
  {
    from: 'relay.ts',
    to: 'live/gateway/client-mux.ts',
    owner: 'POD-8167',
    why: 'the registry builds the client frame router; relay.ts moves under live/ with the live services',
  },
  {
    from: 'relay.ts',
    to: 'live/gateway/daemon-mux.ts',
    owner: 'POD-8167',
    why: 'the registry builds the daemon frame router; relay.ts moves under live/ with the live services',
  },
  {
    from: 'relay.ts',
    to: 'live/session-follower.ts',
    owner: 'POD-8167',
    why: 'the registry builds the session follower (POD-8153); relay.ts moves under live/',
  },
  {
    from: 'relay.ts',
    to: 'live/host-metrics.ts',
    owner: 'POD-8167',
    why: 'the registry builds the host samples its daemons push (POD-8187 split them off the api service); relay.ts moves under live/',
  },
  {
    from: 'relay.ts',
    to: 'live/settings-follower.ts',
    owner: 'POD-8167',
    why: 'the registry builds the reactions to the preference records (POD-8187); relay.ts moves under live/',
  },
  {
    from: 'relay.ts',
    to: 'live/lifecycle-controller.ts',
    owner: 'POD-8167',
    why: 'the registry builds the lifecycle controller (POD-8158) as it builds the session follower; relay.ts moves under live/',
  },
  {
    from: 'relay.ts',
    to: 'live/effects-runner.ts',
    owner: 'POD-8167',
    why: 'the registry builds the effects runner (moved under live/ by POD-8161: only a machine process runs records); relay.ts moves under live/',
  },
  {
    from: 'relay.ts',
    to: 'live/effect-executors.ts',
    owner: 'POD-8167',
    why: 'the registry registers the effect executors (POD-8161: the run half of every kind, machine process only); relay.ts moves under live/',
  },
  {
    from: 'relay.ts',
    to: 'live/live-census.ts',
    owner: 'POD-8167',
    why: 'SessionRegistry and its MemberAccessFollower count themselves; relay.ts moves under live/',
  },
  {
    from: 'modules/sessions/residency.ts',
    to: 'live/live-census.ts',
    owner: 'POD-8167',
    why: 'the residency sweep counts itself; it is a live service built by the registry',
  },
  {
    from: 'gateway/ws-server.ts',
    to: 'live/live-composition.ts',
    owner: 'POD-8167',
    why: 'the socket plane holds the live composition for /client, /daemon, /machine and the desktop stream (verdict e); its live half moves under live/gateway/',
  },
  {
    from: 'installation.ts',
    to: 'live/live-composition.ts',
    owner: 'POD-8168',
    why: "the self-hosted installation's live half (startLiveInstallation) takes the live composition; the data composition reaches it through server-process-context.ts; the machine child of the self-hosted server takes it",
  },
]

export interface ApiModuleStateEntry {
  readonly file: string
  /** The top-level name. */
  readonly name: string
  readonly reason: string
  /** The task that takes it out of memory, when it is not per process by nature. */
  readonly owner?: ApiBoundaryOwner
}

/** Rule `api-module-state`. Top-level mutable state in files the api roots reach. */
export const API_MODULE_STATE_ALLOWLIST: readonly ApiModuleStateEntry[] = [
  {
    file: 'gateway/daemon-socket.ts',
    name: 'daemonConnectionSeq',
    reason:
      'a process-local connection number for the device half of a machine principal; never persisted',
  },
  {
    file: 'modules/effects/declared-kinds.ts',
    name: 'declared',
    reason:
      "a test's own effect kinds, declared by code at module load: the same in every process and every workspace, empty in production (POD-8161)",
  },
  {
    file: 'machine-role-required.ts',
    name: 'thrown',
    reason:
      'how many machine_role_required this process threw, for the live census: per process by nature',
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
    file: 'web-bundle-stamp.ts',
    name: 'cache',
    reason: "the stamp of the web bundle on this machine's disk, keyed by its path and times",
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
    file: 'sync/kind-tokens.ts',
    name: 'collectionRules',
    reason: 'collection predicates declared from code at module load (no workspace data)',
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
      "the self-hosted installation's update preparation per operation (one installation, POD-8148)",
    owner: 'POD-8127',
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'heldCoordinatorUpdates',
    reason: "the self-hosted installation's prepared coordinator update per operation",
    owner: 'POD-8127',
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'coordinatorRuns',
    reason: "the self-hosted installation's coordinator runs per operation",
    owner: 'POD-8127',
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'canceledCoordinatorUpdates',
    reason: "the self-hosted installation's canceled coordinator updates",
    owner: 'POD-8127',
  },
  {
    file: 'modules/updates/operation.ts',
    name: 'coordinatorPreflightFailures',
    reason: "the self-hosted installation's first preflight failure per operation (POD-5289)",
    owner: 'POD-8127',
  },
]

export interface ApiEventBusEntry {
  /** The member of `ApiServices`. */
  readonly member: string
  readonly owner: 'POD-8187'
  readonly why: string
}

/**
 * Rule `api-event-bus`. Empty: no member of `ApiServices` takes the bus (POD-8186 added the
 * first members without one). A member that still did would get an entry here, owned by
 * POD-8187, which builds every member without a bus.
 */
export const API_EVENT_BUS_ALLOWLIST: readonly ApiEventBusEntry[] = []
