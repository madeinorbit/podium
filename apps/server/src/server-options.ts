import type { ChildCommand } from '@podium/runtime/child-supervisor'
import type { IdentitySeam } from './identity/server-identity'
import type { PodiumPlugin } from './plugins'
import type { ServerRoleConfig } from './roles'
import type { ServerMode } from './server-mode'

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
   * THE WORKSPACE THIS PROCESS LOADS. Hosted: required; the store, the files
   * and the identity open this id, and a request is bound to it at the edge
   * (workspace-edge.ts). Self-hosted: a label a router in front of the
   * server may route by (pairing commands carry it); the store holds
   * `local`.
   */
  workspaceId?: string
  /** Hosted: the loaded workspace's slug, which a request's selector may name. */
  workspaceSlug?: string
  /**
   * THE IDENTITY SEAM (docs/design/people-and-sign-in.md, section 3). Absent,
   * which is every self-hosted server: the server builds the identity core on
   * its own database. Present: a hosted composition root hands the server the
   * workspace half of a core it built on Postgres. A function, because the
   * member rows port exists only after the server has opened its store.
   */
  identity?: IdentitySeam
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
