import type { IdentityCore } from '@podium/identity'
import type { WorkspaceId } from '@podium/model'
import type { ChildCommand } from '@podium/runtime/child-supervisor'
import type { IdentitySeam } from './identity/server-identity'
import type { NoticeMailPort } from './modules/notify/mail'
import type { PodiumPlugin, ServerErrorReport } from './plugins'
import type { MachineChildRun } from './private-child'
import type { ServerRoleConfig } from './roles'
import type { ServerMode } from './server-mode'
import type { WorkspaceLimits } from './workspace-limits'
import type { WorkspaceRates } from './workspace-rates'

/** What a composition root passes to `startServer` (server.ts). */
export interface StartServerOptions {
  /** Signed daemon bundles produced from this server's source and shipped by its deployment. */
  daemonRelease?: import('./modules/updates/prebuilt-daemon-release').PrebuiltDaemonReleaseOptions
  mail?: NoticeMailPort
  port?: number
  host?: string
  /**
   * HOSTED OR SELF-HOSTED (server-mode.ts): the one place a composition root
   * says which. Absent: self-hosted. Hosted has no machine of its own and
   * turns off every shortcut that trusts this computer.
   */
  mode?: ServerMode
  /** False when this server has no fleet machine of its own. Default: the local install. */
  hostMachine?: false
  /**
   * The launcher's hand-off for `setup.activate` when no parent supervises this
   * process (POD-7924): the `podium` an operator started after an install without
   * a terminal. Used only when there is no coordinator restart.
   */
  handOffActivation?: () => Promise<'handed-off' | 'unavailable'>
  role?: Partial<ServerRoleConfig>
  /**
   * THE PARTS THIS PROCESS RUNS (POD-7332; POD-6954 design 4.1): any of
   * `api` (the HTTP app), `machine` (the client request sockets and the daemon
   * links) and `worker` (background jobs), never `api` with `machine`; a `sync` process starts
   * through `startServerProcess`. Absent: PODIUM_SERVER_ROLES, else the self-hosted server's
   * parent: `api` and `worker` here, the machine role and Sync in child processes (POD-8168).
   * A role this process does not run opens none of its listeners or loops.
   */
  roles?: readonly string[]
  /** Build-time extensions (the cloud seam — plugins.ts). OSS ships none. */
  plugins?: PodiumPlugin[]
  /** Sync's composition-root callback; other roles use the plugin hook. */
  onServerError?: (report: ServerErrorReport) => void
  /**
   * A HOSTED PROCESS'S WORKSPACES (POD-8102): what a workspace loaded on demand takes from the
   * composition root. `identity(id)` is the identity seam of workspace `id`, asked at each
   * load of its data or Sync composition, and released when that composition closes. A
   * self-hosted server takes none: it builds its identity core on its own database.
   */
  workspaces?: {
    identity(workspaceId: WorkspaceId): IdentitySeam
    /**
     * When accounts are shared, check membership before loading a workspace. With `credentials`
     * (POD-8491), a member of a suspended or deleted workspace is told why it is refused: the
     * account a request's sign-in names is looked up in the workspace's member rows; without
     * it, every caller gets the answer for an unknown workspace.
     */
    readonly identityCore?: Pick<IdentityCore, 'workspace'> &
      Partial<Pick<IdentityCore, 'credentials'>>
  }
  /**
   * TESTS ONLY, refused outside `NODE_ENV=test` (POD-8454): a hosted process without
   * `workspaces.identity` builds each workspace's identity core on its own database, as a
   * self-hosted server does, minting a sign-in signing secret per workspace. A hosted start
   * without the seam is refused unless a test sets this.
   */
  identityWithoutSeamForTests?: true
  /**
   * TESTS ONLY (NODE_ENV=test, refused otherwise): workspaces this hosted process holds for
   * its whole life, as a self-hosted server holds its one (`permanent` holds in each host the
   * process has). The Core test fixture holds the workspace it provisioned, so the cluster
   * tests that predate loading on demand keep one workspace that is always loaded. Such a
   * process skips the check before a live load (POD-8180): those clusters run several machine
   * processes on one workspace on purpose.
   */
  holdForTests?: readonly WorkspaceId[]
  /**
   * TESTS ONLY, refused outside `NODE_ENV=test`: the live compositions start without their own
   * effect runner. The Core test fixture runs a runner of its own with its test executors, and
   * one it stopped after the load would already have swept, failing the test kinds it does not
   * know.
   */
  effectsRunnerOffForTests?: boolean
  /**
   * How long a workspace's composition with no hold stays loaded (POD-8102, operator
   * question 5). Default 60 seconds. A test sets it short.
   */
  idleDropMs?: number
  /**
   * How long a workspace whose load failed is refused before the next load is tried (POD-8102).
   * Default: `DEFAULT_FAILED_LOAD_BACKOFF_MS`. Tests set it short.
   */
  failedLoadBackoffMs?: number
  /**
   * How long a drain waits for a workspace's work holds before it closes the composition anyway
   * (POD-8102). Default: `DEFAULT_DRAIN_WAIT_MS`. Tests set it short.
   */
  drainWaitMs?: number
  /**
   * How long a frame may take before the ownership re-check runs before the next frame
   * (POD-8469, live/ownership-recheck.ts). Default: `HOLDS_CALL_TIMEOUT_MS`. Tests set it to 0,
   * so any frame counts as a stall.
   */
  ownershipRecheckLimitMs?: number
  /**
   * The limits per workspace and in all (POD-8093, workspace-limits.ts); each one given here
   * overrides its `PODIUM_WORKSPACE_*` setting.
   */
  workspaceLimits?: Partial<WorkspaceLimits>
  /**
   * The traffic rates per workspace and per socket (POD-8459, workspace-rates.ts); each one given
   * here overrides its `PODIUM_WORKSPACE_*_PER_SECOND` setting.
   */
  workspaceRates?: Partial<WorkspaceRates>
  /**
   * The front's (Caddy's) IP addresses or CIDR prefixes; overrides `PODIUM_ROUTER_ADDRESSES`.
   * A hosted process reads `x-forwarded-for` only when the socket peer matches an entry.
   */
  routerAddresses?: readonly string[]
  /**
   * How long a caller waits for a live load (or a close in progress) before it is refused
   * `workspace_loading` (POD-8093). Default: `DEFAULT_LOAD_WAIT_MS`. Tests set it short.
   */
  loadWaitMs?: number
  /**
   * Tests only: the ids of the members this server mints when it built its
   * own identity core, so a fixture's members have ids a test can name.
   */
  newMemberIdForTests?: () => string
  /** Keep `/` on the web shell while still serving Expo at `/mobile` (browser harness). */
  redirectPhoneRootToMobile?: boolean
  /**
   * Exact number of right-appending reverse-proxy hops trusted for forwarding headers.
   * Zero ignores them. A positive value requires the backend listener to be reachable only
   * through that proxy chain; direct access would violate the operator-declared boundary.
   */
  trustedProxyHops?: number
  /** Direct TLS material. Env alternatives are PODIUM_TLS_KEY_FILE/PODIUM_TLS_CERT_FILE. */
  tls?: { key: string; cert: string }
  /** Advertise the safe local all-in-one first-run default to loopback web clients. */
  localSetupDefault?: boolean
  /**
   * Whether this process mirrors daemon transcripts into the lake (PDM-26).
   *
   * A composition root that knows its own storage story may state it directly;
   * otherwise it is resolved from PODIUM_TRANSCRIPT_LAKE → config.transcriptLake
   * → 'on', which is every install that exists today.
   */
  transcriptLake?: 'on' | 'off'
  /** TEST ONLY: suppress the sync bootstrap thread in the unit-test runtime. */
  skipSyncWorkerForTests?: unknown
  /**
   * Where this process's background jobs of lane `worker` run (POD-7291), when it holds the
   * worker role. A process with no role list starts ONE background worker child (`child`);
   * a worker-only process runs them itself; any other explicit role list runs none. Tests
   * choose: `off` (the default under a test runner, so a unit test spawns no process),
   * `inline` (requires NODE_ENV=test), `child`, or a child started by their own command.
   */
  backgroundWorker?:
    | 'child'
    | 'inline'
    | 'off'
    | {
        /**
         * How to start the child. Absent: the production command, as `child` starts it (a
         * compiled root whose entry answers the child mode, `runBackgroundWorkerChildIfRequested`).
         */
        readonly command?: () => ChildCommand
        /** No heartbeat for this long restarts the child (`ChildSupervisor`'s default). */
        readonly stallMs?: number
      }
  /**
   * The Sync child (POD-7767). A process with no role list starts ONE and relays `/feed` to
   * it; any explicit role list starts none. There is no setting that turns it off: this is a
   * test's choice only, `off` being the default under a test runner (the worker child's rule),
   * `child` the production command, or a child started by the test's own command.
   */
  syncChild?: 'child' | 'off' | { readonly command: () => ChildCommand }
  /**
   * The machine child (POD-8168). A process with no role list starts ONE: the machine role of
   * this self-hosted server, in a process of its own (`machine-child.ts`), and relays
   * `/client`, `/daemon`, `/machine` and `/desktop-stream/` to it. Any explicit role list starts
   * none. There is no setting that turns it off: this is a test's choice only, `off` being the
   * default under a test runner (the worker child's rule), `child` the production command, or a
   * child started by the test's own command. The CLI's entry (`scripts/cli.ts`) always names
   * `child`: a server a test spawns with the runner's environment still serves the machine role.
   */
  machineChild?: 'child' | 'off' | { readonly command: () => ChildCommand }
  /**
   * SET ONLY BY THE MACHINE CHILD'S ENTRY (`runMachineChildIfRequested`): this process is a
   * self-hosted server's machine child, with the role `machine` alone. It listens on its private
   * listener only, reads the connection facts its parent relays, and names the parent's public
   * port as the server's.
   */
  asMachineChild?: MachineChildRun
  /**
   * TESTS ONLY, refused by a built server, and written only in the files
   * `scripts/check-api-and-machine-tests.ts` lists (`bun run lint:api-and-machine-tests`):
   * this process runs `api` and `machine` together, which no role list allows (POD-8168). For
   * unit-level tests that drive a registry and a request in one process; a test of the
   * deployed shape starts the machine child instead.
   */
  apiAndMachineInOneProcessForTests?: true
}
