import type { WorkspaceId } from '@podium/model'
import type { ChildCommand } from '@podium/runtime/child-supervisor'
import type { IdentitySeam } from './identity/server-identity'
import type { PodiumPlugin } from './plugins'
import type { ServerRoleConfig } from './roles'
import type { ServerMode } from './server-mode'
import type { WorkspaceLimits } from './workspace-limits'

/** What a composition root passes to `startServer` (server.ts). */
export interface StartServerOptions {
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
   * links) and `worker` (background jobs); a `sync` process starts through
   * `startServerProcess`. Absent: PODIUM_SERVER_ROLES, else all of them, which
   * is every self-hosted server. A role this process does not run opens none of
   * its listeners or loops.
   */
  roles?: readonly string[]
  /** Build-time extensions (the cloud seam — plugins.ts). OSS ships none. */
  plugins?: PodiumPlugin[]
  /**
   * NOT THE STORE'S WORKSPACE. Self-hosted: a label a router in front of the server may route
   * by (pairing commands carry it, the installation boundary and the plugins read it); the
   * store holds `local`. A hosted server names no workspace: it loads each one on first use
   * (POD-8102), and refuses this option. Removed with POD-8095.
   */
  workspaceId?: string
  /**
   * THE IDENTITY SEAM (docs/design/people-and-sign-in.md, section 3) of a server that is not
   * hosted. Absent, which is every self-hosted server: the server builds the identity core on
   * its own database. A function, because the member rows port exists only after the server
   * has opened its store. A hosted server takes {@link workspaces} instead.
   */
  identity?: IdentitySeam
  /**
   * A HOSTED PROCESS'S WORKSPACES (POD-8102): what a workspace loaded on demand takes from the
   * composition root. `identity(id)` is the identity seam of workspace `id`, asked at each
   * load of its data or Sync composition, and released when that composition closes.
   */
  workspaces?: { identity(workspaceId: WorkspaceId): IdentitySeam }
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
   * The limits per workspace and in all (POD-8093, workspace-limits.ts); each one given here
   * overrides its `PODIUM_WORKSPACE_*` setting.
   */
  workspaceLimits?: Partial<WorkspaceLimits>
  /**
   * The front router's IP addresses or CIDR prefixes; overrides `PODIUM_ROUTER_ADDRESSES`.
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
   * a worker-only process runs them inline; any other explicit role list runs none. Tests
   * choose: `off` (the default under a test runner, so a unit test spawns no process),
   * `inline`, `child`, or a child started by their own command.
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
        /**
         * `in-worker`: the command's worker composes this server's identity seam
         * (`startBackgroundWorker({ identity })`), so IT follows a separate identity database
         * and runs lane `identity` (POD-7947); this process starts neither.
         */
        readonly identity?: 'in-worker'
      }
  /**
   * The Sync child (POD-7767). A process with no role list starts ONE and relays `/feed` to
   * it; any explicit role list starts none. There is no setting that turns it off: this is a
   * test's choice only, `off` being the default under a test runner (the worker child's rule),
   * `child` the production command, or a child started by the test's own command.
   */
  syncChild?: 'child' | 'off' | { readonly command: () => ChildCommand }
}
