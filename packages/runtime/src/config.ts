/**
 * Install config + THE layered config resolver (#251).
 *
 * Precedence — ONE order, everywhere: env (PODIUM_*) → file (config.json) → built-in
 * default. A third, server-side-only layer exists for a few keys: a settings ROW in
 * podium.db can override/extend at request time (e.g. `apiKeys.anthropic`); that layer
 * is applied by apps/server where the settings store lives — never here. Each resolved
 * key gets a typed accessor below (`resolvePort`, `resolveUpdateChannel`, …) so callers
 * stop hand-rolling `process.env.X ?? config.y ?? default` with drifting precedence.
 *
 * Provenance: `resolveSetting(key)` also reports WHICH LAYER answered, for every
 * key in `LAYERED_KEYS`. A value the environment set locks its UI control and
 * refuses its mutation rather than no-oping. Operator-facing write-up:
 * docs/configuration.md.
 *
 * PODIUM_* environment-variable inventory (the full set, including keys whose
 * accessors deliberately live elsewhere):
 *
 * | Variable                      | Layered over            | Read by / accessor                                     |
 * |-------------------------------|-------------------------|--------------------------------------------------------|
 * | PODIUM_INSTANCE               | — → default             | global selector; state/ports/runtime/services |
 * | PODIUM_STATE_DIR              | — (env-only)            | `stateDir()` (config/run-registry/logs home)           |
 * | PODIUM_PORT                   | config.port → per-id    | `resolvePort()` (cli, scripts entrypoints)             |
 * | PODIUM_HOOK_PORT              | config.hookPort → per-id| `resolveHookPort()` (daemon hook ingest)                |
 * | PODIUM_AGENT_RELAY_PORT       | config.agentRelayPort   | `resolveAgentRelayPort()` (daemon CLI relay)            |
 * | PODIUM_AGENT_HOME             | config.agentHome        | `resolveAgentHomeDir()` (native runtime/history)       |
 * | PODIUM_ADOPT_STATE            | — (env-only flag)       | explicit adoption of named non-empty state roots       |
 * | PODIUM_HOST                   | config.bindHost → loopback | apps/server bindHost (promotion config is explicit)    |
 * | PODIUM_PASSWORD               | — (env-only, one-shot)  | apps/server applyEnvPassword (headless deploy seam)    |
 * | PODIUM_UPDATE_CHANNEL         | config.updateChannel    | `resolveUpdateChannel()`                               |
 * | PODIUM_MODE                   | config.mode             | `resolveMode()` — the deployment owns the mode          |
 * | PODIUM_PUBLIC_URL             | config.publicUrl        | `resolvePublicUrl()` — https unless loopback, immutable |
 * | PODIUM_APP_URL                | config.appUrl           | `resolveAppUrl()` — where the web UI is served from     |
 * | PODIUM_ALLOWED_ORIGINS        | config.allowedOrigins   | `resolveAllowedOrigins()` — credentialed CORS list      |
 * | PODIUM_UPDATE_SCOPE           | config.updateScope      | `resolveUpdateScope()` — 'fleet-only' = CI owns server  |
 * | PODIUM_TRANSCRIPT_LAKE        | config.transcriptLake   | `resolveTranscriptLake()` — 'off' = no mirroring        |
 * | PODIUM_SERVER_ROLES           | — (env-only, per process)| `resolveServerProcessRoles()` — api,machine,worker,sync; api,worker (+ children) if unset |
 * | PODIUM_MCP_URL                | — (env-only, per process)| apps/server `configuredMcpUrl()` — where agents reach `/mcp` |
 * | PODIUM_FILE_STORAGE_BACKEND   | config.fileStorage      | `resolveFileStorage()` — 'local' (default) or 's3'     |
 * | PODIUM_FILE_STORAGE_ENDPOINT/_BUCKET/_REGION | config.fileStorage.* | `resolveFileStorage()` — the bucket, for 's3' |
 * | PODIUM_FILE_STORAGE_ACCESS_KEY_ID/_SECRET_ACCESS_KEY | — (env-only secret) | `resolveFileStorage()` — the bucket's key pair |
 * | PODIUM_CONNECT                | config.connect.enabled  | `resolveConnectEnabled()` — 'off' = never publish      |
 * | PODIUM_CONNECT_URL            | config.connect.baseUrl  | `resolveConnectBaseUrl()`                              |
 * | PODIUM_CONNECT_PROBE_KEYS     | config.connect.trustedProbeKeys | `resolveConnectProbeKeys()` — extra verifiers  |
 * | DO_NOT_TRACK                  | — (env-only kill switch)| @podium/telemetry `telemetrySuppressedBy()` [SP-f933]  |
 * | PODIUM_TELEMETRY              | — (env-only kill switch)| `=off` suppresses sending AND the setup prompt         |
 * | PODIUM_TELEMETRY_ENDPOINT     | config.telemetry.endpoint| @podium/telemetry `resolveTelemetryEndpoint()`         |
 * | PODIUM_UPDATE_FEED_POLLING    | config.updateFeedPolling | `resolveUpdateFeedPolling()` — on by default           |
 * | PODIUM_UPDATE_FEED            | config.updateFeed       | `resolveUpdateFeed()`                                  |
 * | PODIUM_DEV_ARTIFACT_BASE_URL  | config.publicUrl        | `resolveDevArtifactOrigin()` (source publisher only)   |
 * | PODIUM_DEV_SOURCE_ROOT        | — (env-only opt-in)     | installed development publisher checkout              |
 * | PODIUM_UPDATE_TARGET          | — → 'linux-x86_64'      | `resolveUpdateTarget()`                                |
 * | PODIUM_HOME                   | — → dirname(execPath)   | `resolveInstallDir()` (headless launcher exports it)   |
 * | PODIUM_RUN_MODE               | — (env-only)            | `resolveRunRecordMode()` ('detached' set by cli-spawn) |
 * | NOTIFY_SOCKET (systemd's)     | — (env-only)            | `resolveRunRecordMode()`, sd-notify                    |
 * | PODIUM_DESKTOP_SUPERVISED     | — (env-only flag)       | `resolveLoggingMode()` (desktop sidecar → file sink)   |
 * | PODIUM_LOGGING_MODE           | — (env-only)            | `resolveLoggingMode()` (parent states it for children) |
 * | PODIUM_AGENT_RELAY            | — (env-only)            | `resolveAgentRelay()` (daemon-injected per AGENT)      |
 * | PODIUM_SESSION_RELAY          | — (env-only)            | `resolveSessionRelay()` (per SESSION, shells included) |
 * | PODIUM_NO_RELAY               | — (env-only flag)       | both resolvers (shed inherited relay; escape hatch)    |
 * | PODIUM_ISSUE_RELAY            | — (env-only, LEGACY)    | `resolveAgentRelay()` read-only alias (dual-read, 1 rel)|
 * | PODIUM_SESSION_ID             | — (env-only)            | daemon-injected agent identity (control/session.ts)    |
 * | PODIUM_INSTANCE_UUID          | — (env-only)            | daemon-owned process identity (instance reaper)       |
 * | PODIUM_BOOT_TIMEOUT_MS        | — → 45000               | boot.ts boot watchdog                                  |
 * | PODIUM_LOOP_PROFILE           | config.loopProfile      | `resolveLoopProfileLevel()` (level name; parent states it) |
 * | PODIUM_LOOP_PROFILE_STALL_MS  | — → 1000                | `resolveProfileStallMs()` (stall that arms a CPU profile)   |
 * | PODIUM_LOOP_PROFILE_ON_STALL  | config.profileOnStall   | `resolveProfileOnStall()` (automatic arming; OFF by default) |
 * | PODIUM_LOOP_PROFILE_SAMPLE_US | — → 10000               | `resolveProfileSampleUs()` (sampler period a parent states)  |
 * | BUN_JSC_sampleInterval        | — (JSC's own option)    | `resolveEffectiveSampleUs()` (what the sampler WILL run at)  |
 * | VITEST / NODE_ENV=test        | — (env-only evidence)   | `resolveLoopProfileLevel()` (a test run defaults to `off`) |
 * | ?switchTrace=1 / podium.switchTrace | — (browser runtime toggle; off by default) | optional long-task marks + console output          |
 * | PODIUM_APP_VERSION            | — (BUILD-time --define) | server /version; must stay a literal `process.env.…`   |
 * | PODIUM_WEB_DIR                | — → bundled dist path   | apps/server static web (packaged bundle sets it)       |
 * | PODIUM_MOBILE_WEB_DIR         | — → bundled dist path   | apps/server static mobile web                          |
 * | PODIUM_PTY_BACKEND            | — → auto by runtime     | agent-bridge PTY backend selection                     |
 * | PODIUM_NO_SCOPE               | — (env-only flag)       | agent-bridge: skip per-master systemd-run scopes       |
 * | PODIUM_SESSION_MEMORY_MAX     | — → 50% RAM (2–16 GiB)  | per-session scope MemoryMax (`infinity` lifts it)      |
 * | PODIUM_SESSION_MEMORY_HIGH    | — → UNSET               | reclaim-only throttle; any band below max can wedge    |
 * | PODIUM_SESSION_MEMORY_SWAP_MAX| — → 0                   | per-session MemorySwapMax (`0` is a value; swap adds)  |
 * | PODIUM_SESSION_TASKS_MAX      | — → 4096 (attach: 256)  | per-session scope TasksMax                             |
 * | PODIUM_SESSIONS_MEMORY_HIGH   | — → 75% RAM             | aggregate throttle on the instance's sessions slice     |
 * | PODIUM_BUILD_MEMORY_MAX       | — → 4 GiB (≤50% RAM)    | per-build scope MemoryMax (`infinity` lifts it)        |
 * | PODIUM_BUILD_MEMORY_SWAP_MAX  | — → 0 (no swap)         | MemorySwapMax per build AND for the builds slice total  |
 * | PODIUM_BUILD_TASKS_MAX        | — → 2048                | TasksMax per build and for the builds slice            |
 * | PODIUM_BUILDS_MEMORY_MAX      | — → 50% RAM             | aggregate CAP on the instance's builds slice           |
 * | PODIUM_NO_SESSION_BUDGET      | — (env-only flag)       | keep the slice/scope tree, drop every limit            |
 * | PODIUM_CGROUP_ROOT            | — → /sys/fs/cgroup      | cgroup2 mount for session observation (tests point it) |
 * | PODIUM_CODEX_HOOK_*           | — (env-only)            | daemon codex hook plumbing (codex-hooks.ts)            |
 * | PODIUM_CLOUD_*                | — (env-only)            | apps/server cloud-runtime seam (hosted provider)       |
 * | PODIUM_UPDATE_SIGNING_KEY     | — (env-only)            | scripts/build-bun.ts + release tooling                 |
 * | PODIUM_INSTALL_PUBKEY         | — (env-only)            | install.sh signed-install override                     |
 * | PODIUM_UPDATE_TEST_AUTOCONFIRM| — (env-only flag)       | desktop updater verification script (test-only)        |
 * | PODIUM_ALLOWED_HOSTS          | — (env-only)            | apps/web vite dev-server host check                    |
 * | PODIUM_WEB_PORT               | — → 55556               | apps/web vite dev-server port                          |
 * | PODIUM_TRUSTED_PROXY_HOPS     | — → 0                   | apps/server `resolveTrustedProxyHops()` (server.ts)    |
 * | PODIUM_TLS_KEY_FILE           | — (env-only)            | apps/server `tlsFromEnv()`; pairs with the cert file   |
 * | PODIUM_TLS_CERT_FILE          | — (env-only)            | apps/server `tlsFromEnv()`; pairs with the key file    |
 * | PODIUM_DB_PATH                | — (env-only)            | apps/server migrations/restore.ts (`--db` default)     |
 * | PODIUM_UNDER_PARENT           | — (env-only flag)       | daemon/cli parent-supervision handshake                |
 * | PODIUM_E2E_DISABLE_LOCAL_UPDATE_PARTICIPANT | — (env-only, test) | apps/server local update participant     |
 * | test-only: PODIUM_STUB_*, PODIUM_SKIP_*, PODIUM_GROK_CHAT_OK, PODIUM_CURL_LOG,      |
 * |   PODIUM_DISCOVERY_BENCH_DB, PODIUM_FEED_PORT, PODIUM_HEADLESS_FEED_PORT — fixtures |
 *
 * The always-on client switch collector records bounded traces. The optional long-task
 * observer and console output are off by default. Add ?switchTrace=1 to the browser URL,
 * or set device-local podium.switchTrace to 1, for a diagnostic session; remove the query
 * or clear that setting to disable the optional diagnostics.
 *
 * ---------------------------------------------------------------------------
 * BOOT-PINNED OR LIVE — every field is one or the other (POD-3840)
 * ---------------------------------------------------------------------------
 *
 * `loadConfig` is CACHED on the file's stat signature, and that stat itself is
 * rate-limited to one per {@link CONFIG_STAT_MAX_AGE_MS} (250 ms), so reading
 * it in a loop costs nothing and is no longer a reason to hoist the call.
 *
 * THAT BOUND IS THE FRESHNESS CONTRACT OF EVERY `LIVE` FIELD BELOW: a write by
 * another process — `podium channel`, `podium setup`, a hand edit — is seen by
 * the next call at least 250 ms after the loader last looked, rather than by
 * the very next call. A write by THIS process is seen immediately, because
 * `saveConfig` primes the cache with the bytes it wrote.
 *
 * What the cache does NOT change is which fields a running process is allowed
 * to notice changing, and that was never a property of the loader:
 *
 * - BOOT-PINNED: read ONCE, into a value that outlives the read. Changing the
 *   file does nothing until the process restarts, by design — the value is
 *   already committed to something (a bound socket, a chosen process shape, an
 *   armed sampler, an open connection's trust decision).
 * - LIVE: read THROUGH `loadConfig` at the moment the answer is needed, so an
 *   external `podium channel` / `podium setup` / hand edit takes effect within
 *   the freshness bound above. A live field must never be hoisted into a
 *   boot-time `const`;
 *   that is the one way to turn a live field into a pinned one by accident, and
 *   it does not announce itself.
 *
 * | Field                  | Kind  | Why / where it is read                          |
 * |------------------------|-------|-------------------------------------------------|
 * | port                   | BOOT  | the socket is already bound (`resolvePort`)     |
 * | bindHost               | BOOT  | ditto — the listener's address                  |
 * | mode                   | BOOT  | chooses the process shape at startup            |
 * | allowedOrigins         | BOOT  | a trust decision; must not move under an open   |
 * |                        |       | socket (apps/server/src/server.ts says so)      |
 * | loopProfile            | BOOT  | the sampler is armed once, at startup           |
 * | fileStorage            | BOOT  | the server builds its blob storage once         |
 * | usage                  | BOOT  | the background worker registers the cadence     |
 * | updateChannel          | LIVE  | every machine listing; `podium channel` writes  |
 * |                        |       | it from another process entirely                |
 * | publicUrl / appUrl     | LIVE  | thunks, per request (`serverIdentity`, the      |
 * |                        |       | join command, /version)                         |
 * | auth.openMode          | LIVE  | `credentialsRequired()` is a thunk, per gate    |
 * | telemetry.*            | LIVE  | consent is re-read per decision                 |
 * | feature overrides      | LIVE  | `getFeatureStates` defaults to a fresh load     |
 *
 * NO WATCHER AND NO TIMER back any of this. A live field is fresh because the
 * reader asked, and the loader's stat saw a different file.
 */
import { randomUUID } from 'node:crypto'
import {
  constants,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createLogger } from '@podium/logger'
import { z } from 'zod'
import { withConfigWriteLock } from './config-write-lock'
import { fsyncPath } from './fsync'
import {
  assertInstanceStateIdentity,
  claimInstanceStateRoot,
  defaultInstancePorts,
  instanceStateDir,
  resolveInstanceId,
} from './instance'
import { HostedMoveStatement, OwnMoveStatement } from './move-statement'
import { liveRecord } from './run-registry'
import { desiredParentUnit, legacyUnitNames, userUnitDir } from './topology-migration'

export { withConfigWriteLock } from './config-write-lock'
export { resolveInstanceId, selectInstance } from './instance'

const log = createLogger('runtime:config')

/** Deployment mode chosen at setup. Unset = not yet configured. */
export const PodiumMode = z.enum(['all-in-one', 'daemon', 'client', 'server', 'supervisor'])
export type PodiumMode = z.infer<typeof PodiumMode>

/**
 * THE CONFIG SCHEMA VERSION — bumped by any migration below.
 *
 * Why a version field exists at all (POD-333): without one, "the config does not
 * say X" is ambiguous between *this deployment does not want X* and *this file
 * predates X*, and the CLI resolved that ambiguity by carrying MIGRATION STATES
 * IN THE LAUNCH PLAN. Two of `LaunchPlan`'s variants existed only to repair a
 * config shape — `reconcile-pending-persistence` and `interactive-setup`'s
 * `incomplete-headless-config` reason — so every reader of the launch matrix had
 * to know the history of the config format to know which branches were real.
 *
 * With a version, absence is an answer: a v3 config that names no `persistence`
 * is a box that is not headless-managed (the desktop sidecar), full stop. A
 * pre-v3 file that names none is migrated ONCE, at load, and then it is a v3
 * config like any other. A config is either current or migrated; it is never
 * special-cased downstream.
 *
 * v1 = the unversioned original (no `configVersion` key).
 * v2 = `pendingPersistence` folded into `persistence` — see CONFIG_MIGRATIONS.
 * v3 = infer missing persistence from legacy host evidence before reconciliation.
 */
export const CURRENT_CONFIG_VERSION = 3

/** Persisted install config — the single source of truth shared by the CLI and the
 *  (later) Tauri shell. `serverUrl` is a ws://|wss:// relay URL for daemon/client modes. */
export const PodiumConfig = z.object({
  /**
   * Schema version. OPTIONAL, and absent means v1 — the unversioned original.
   * It is stamped by {@link saveConfig}, so the only files without it are ones
   * written before POD-333, which is exactly the population the migrations
   * target. A required field with a default would make every legacy file claim
   * to be current, which is the failure this field exists to prevent.
   */
  configVersion: z.number().int().positive().optional(),
  mode: PodiumMode.optional(),
  serverUrl: z.string().optional(),
  /**
   * THE SERVER THIS BOX IS PAIRED WITH (POD-4533): the installation id and
   * wire-form public key the server named at pairing time (mobile envelopes
   * carry both; daemon/client boxes learn them from the joined server's
   * `/version`). They sit beside `serverUrl`/`uiUrl` because they answer the
   * same question — "which server do I dial" — one step later: when the known
   * URL goes dark, the box resolves the locator record and only adopts a
   * candidate that proves it holds this installation's key (POD-5921,
   * `@podium/runtime/server-follow`). The desktop shell reads the same two
   * fields, and a desktop window rewrites them after each authenticated login.
   *
   * ABSENT on every box paired before this shipped, and absent stays a fully
   * supported state: without both halves resolution stays off and the box
   * dials exactly as it always has. Both-or-neither — a key without its id,
   * or the reverse, is not an identity.
   */
  installationId: z
    .string()
    .regex(/^pdm_[A-Za-z0-9_-]{43}$/)
    .optional(),
  installationPublicKey: z
    .string()
    .regex(/^ed25519:[A-Za-z0-9_-]{43}$/)
    .optional(),
  /** Immutable hosted workspace registry id carried by joined machines. */
  workspaceId: z.string().min(1).optional(),
  /** A machine may have switched before its desktop client app confirms the move. */
  desktopMoveSource: z.string().optional(),
  desktopCloudSignIn: z.boolean().optional(),
  /**
   * THIS BOX SERVED A WORKSPACE THAT MOVED TO PODIUM CLOUD (POD-9041). Written with the daemon
   * config of the move's hand-over; while present, the daemon-mode run answers the old web
   * address with "This workspace moved to <appUrl>" and serves nothing else there. Removing the
   * install removes it.
   */
  movedTo: z
    .object({
      /** API for clients and app for browsers, respectively. */
      url: z.string().min(1),
      appUrl: z.string().min(1),
      /** The moved workspace's slug: the notice links its page at the app (POD-9045). */
      workspaceSlug: z.string().min(1).optional(),
      // PODIUM_HOST can name a single interface or an IPv6 address.
      bindHost: z.string().min(1),
      port: z.number().int().positive(),
      at: z.string().min(1),
      /** What this box signed as the server, for its machines that were offline (POD-9199). */
      statement: HostedMoveStatement.optional(),
    })
    .optional(),
  /**
   * THIS BOX WAS THE SERVER, WHICH MOVED TO ANOTHER OWN MACHINE (POD-9199). While present, the
   * daemon-mode run answers a machine that still asks the old address with the signed statement of
   * the move. Gone once this box is the server again.
   */
  serverMovedTo: z
    .object({
      bindHost: z.string().min(1),
      port: z.number().int().positive(),
      statement: OwnMoveStatement,
    })
    .optional(),
  port: z.number().int().positive().optional(),
  /** Durable server listen contract. Set by promotion; absent preserves legacy env/default. */
  bindHost: z.enum(['127.0.0.1', '0.0.0.0']).optional(),
  /** Stable daemon hook-ingest endpoint; env PODIUM_HOOK_PORT wins. */
  hookPort: z.number().int().positive().optional(),
  /** Stable per-session CLI relay endpoint; env PODIUM_AGENT_RELAY_PORT wins. */
  agentRelayPort: z.number().int().positive().optional(),
  /** Native agent HOME/history root. Explicit values opt into sharing that root. */
  agentHome: z.string().min(1).optional(),
  /** One-shot pairing code for daemon mode (consumed once → token; a stale value is harmless). */
  pairCode: z.string().optional(),
  /** Local admin disable-only policy; the server can never override true. */
  agentExecutionLockout: z.boolean().optional(),
  /** Whether this joined daemon is a Podium-managed host (default true). */ podiumManaged: z
    .boolean()
    .optional(),
  /** Base URL of the self-update feed (`podium update`). Env PODIUM_UPDATE_FEED wins. */
  updateFeed: z.string().optional(),
  /** Automatic release feed reads. Env PODIUM_UPDATE_FEED_POLLING=on|off wins. */
  updateFeedPolling: z.boolean().optional(),
  /**
   * The FLEET DEFAULT update channel (desktop is always stable). Default 'stable'.
   * It governs this instance's own self-update AND every joined machine that has
   * not pinned an override of its own (POD-1882). `dev` is a Podium-development
   * channel: reachable only while Settings → Labs has "Podium development"
   * on, but honoured here whatever the UI is currently showing.
   */
  updateChannel: z.enum(['stable', 'edge', 'dev']).optional(),
  /**
   * How much this install's server and daemon measure their own event loops
   * (docs/internal/superpowers/specs/2026-09-10-loop-profile-levels-design.md
   * §3). Absent means the channel decides: `attribution` on `dev`
   * and on a source run, `off` everywhere else, so a customer install pays
   * nothing and a development install is always already measuring. A cloud
   * host sets `accounting` here (or in its unit's environment) for the cheap
   * tier. Each level installs what the one before it does and more, so this
   * is a dial, not a set of independent switches.
   */
  loopProfile: z.enum(['off', 'accounting', 'attribution', 'full']).optional(),
  /**
   * Whether a long stall ARMS a CPU profile by itself (POD-3834). Absent means
   * no: Bun's sampler cannot be stopped, so the first automatic arming buys the
   * process a permanent drain cost, and on the reference server that was a
   * measured 4.05 percent of wall — worst minute 10.6 — for stalls nobody was
   * watching. An operator who wants the automatic capture turns it on for the
   * investigation; `podium perf profile` arms one on request either way.
   */
  profileOnStall: z.boolean().optional(),
  /** Device-reachable base URL captured at setup; embedded into machine join tokens. */
  publicUrl: z.string().optional(),
  /**
   * WHERE THE WEB UI LIVES WHEN IT IS NOT THIS SERVER.
   *
   * Absent for every self-hosted install: the server serves its own clients, and
   * `publicUrl` is the whole address. Present when the UI is a separate origin —
   * the hosted shape, `https://app.…` in front of an API-only `https://api.…` —
   * and then it is what the server ADVERTISES to clients and what the desktop
   * shell navigates to. It is not a second name for this server; a request that
   * arrives at the API origin looking for a page is redirected here.
   */
  appUrl: z.string().optional(),
  /**
   * WHERE THE UI LIVES FOR THE SERVER *THIS BOX POINTS AT* — the client-side
   * mirror of `appUrl`, learned at connect/join time from the remote's
   * `/version` and re-learned whenever the server URL is re-pointed.
   *
   * It is a SEPARATE key rather than a reuse of `appUrl` because the two mean
   * opposite things on the same file: `appUrl` is "the UI I advertise", set by
   * whoever runs a server; `uiUrl` is "the UI for the server I dial", set by
   * whoever joined this machine. A daemon that is also, later, a server would
   * otherwise have one field answering two questions with one value.
   *
   * The desktop shell reads it (and only it) to decide what the window loads in
   * client and daemon mode; absent means "load the server's own URL", which is
   * every self-hosted install (PDM-34).
   */
  uiUrl: z.string().optional(),
  /**
   * Browser origins allowed to make CREDENTIALED cross-site requests to this
   * instance (consumed by the CORS/WS checks, PDM-24). A DEPLOYMENT FACT — the
   * hosted control plane serves its web app from a different origin than its API
   * — not an authentication switch, which is why this one has an env layer where
   * `auth.openMode` deliberately does not: it widens trust only to an explicit,
   * fully-qualified list, never to a wildcard, and never to "anyone".
   */
  allowedOrigins: z.array(z.string()).optional(),
  /**
   * WHO REPLACES THIS SERVER'S OWN BINARY. `all` (the default) is the
   * self-hosted shape: the coordinator updates itself along with its fleet.
   * `fleet-only` says the deployment replaces the server out-of-band — a
   * container image, a CI deploy — and Podium must only ever update the JOINED
   * MACHINES.
   *
   * It is a DECLARATION rather than a runtime probe because the current
   * correctness is accidental: a container has no parent supervisor, so the
   * local update participant happens not to start and `canRestartServer`
   * happens to be false — while the wave planner still holds the host row
   * `coordinator-last` and the UI still offers a server update that can never
   * land.
   */
  updateScope: z.enum(['all', 'fleet-only']).optional(),
  /**
   * Whether this server mirrors and indexes daemon transcripts into the lake
   * under `<stateDir>/transcripts`. `on` (the default) is every install that
   * exists today. `off` is for a deployment whose disk is ephemeral or whose
   * blob store does not exist yet: the mirror, the indexer and the lake's disk
   * footprint all go away, and turning it back on resumes from the persisted
   * cursors rather than re-fetching history.
   */
  transcriptLake: z.enum(['on', 'off']).optional(),
  /**
   * WHERE USER FILES LIVE (POD-6963 design 2.8): issue artifacts, uploads and
   * the transcript lake. `local` (the default) keeps them under the state
   * directory; `s3` keeps them in one S3-compatible bucket, under a prefix per
   * workspace. Hosted sets it through `PODIUM_FILE_STORAGE_*`; a self-hosted
   * operator may choose `s3` as well (supported, not advertised).
   *
   * The key pair is deliberately NOT a field: it comes from
   * `PODIUM_FILE_STORAGE_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` only, so a secret
   * is never written to this file (zod strips an unknown key on load). The shape
   * is lenient here and checked by {@link resolveFileStorage} at server boot,
   * so a mistyped bucket fails the server's start, not every CLI command.
   */
  fileStorage: z
    .object({
      backend: z.enum(['local', 's3']),
      endpoint: z.string().optional(),
      bucket: z.string().optional(),
      region: z.string().optional(),
    })
    .optional(),
  /** Storage measurement cadence; independent of the hosted plan catalog. */
  usage: z.object({ measureEveryHours: z.number().positive().finite().default(6) }).optional(),
  /** How the reachable URL is exposed. Saved so Settings can restore the operator's choice. */
  networkOption: z
    .enum(['tailscale-funnel', 'tailscale-serve', 'cloudflare-tunnel', 'manual'])
    .optional(),
  /**
   * How the headless backend is kept running, chosen at setup (docs/internal/superpowers/specs/
   * 2026-07-06-headless-process-model-design.md): `systemd` = supervised `--user` units that
   * survive reboot; `detached` = setsid spawn-and-forget (survives logout, dies on reboot).
   * ABSENT = not a headless-managed install: the desktop sidecar, or a plain
   * foreground run. Since v2 that is the field's ONLY meaning — "pre-dates the
   * choice" was the second meaning, and it is what {@link CONFIG_MIGRATIONS}
   * removes.
   *
   * It records the CHOICE, not whether the backend is currently up under it.
   * Liveness is a run-registry question and is answered there; conflating the
   * two is what produced `pendingPersistence` (v1), a second field meaning
   * "chosen but not yet applied".
   */
  persistence: z.enum(['systemd', 'detached']).optional(),
  // RETIRED at POD-309 (ADR 5 D8 "Retirement"): `upstream: { url, token }` named the hub
  // a NODE dialed. Federation is deferred, the dialer is deleted, and a
  // config key nothing reads is a promise the binary does not keep. The key is NOT
  // re-reserved as an inert optional: zod objects strip unknown keys by default, so an
  // operator's stale `upstream` block loads WITHOUT crash-looping the box (it is dropped
  // from the file on the next `saveConfig`, which is the honest outcome for a retired
  // key rather than a field pretending to still do something). `config.test.ts` pins
  // both halves. A future hub (POD-353) re-declares it, with a live reader.
  /**
   * Operator feature-flag overrides. Keys are stable feature ids
   * from the protocol registry (`FEATURES`); values force enable/disable and
   * lock the Experimental UI toggle. There is deliberately no general
   * `PODIUM_FEATURES` env layer (hidden flags are enableable only via this
   * file, except in development mode where they are listed); the one env
   * switch is `PODIUM_DEVELOPMENT` (see `resolveFeatureOverrides`).
   */
  features: z.record(z.string(), z.boolean()).optional(),
  /**
   * INSTANCE LOGIN POLICY (POD-1554). `openMode: true` means *this instance serves
   * everything without a login* — the loopback / all-in-one default, and a regime an
   * operator can deliberately return to. Absent and `false` both mean login is required
   * whenever any account has a credential.
   *
   * It lives HERE, and it is NOT credential deletion, which was the alternative. Deleting
   * every credential would keep one source of truth, but it makes an ADMIN's instance-level
   * choice destroy other people's passwords, and turning login back on would make everyone
   * re-enrol. A flag is reversible: flip it back and every account's password still works.
   *
   * The cost — two pieces of state behind one question — is contained by there being ONE
   * reader that joins them (`credentialsRequired()` in apps/server/src/server.ts, passed to
   * every gate as `loginRequired`). Nothing else may read this key and conclude anything
   * about whether a request needs a session.
   *
   * Config-file-and-command only: there is deliberately no `PODIUM_OPEN_MODE` env layer.
   * "Serve with no authentication" is not something a stray environment variable should be
   * able to turn on.
   */
  auth: z
    .object({
      openMode: z.boolean().optional(),
    })
    .optional(),
  /**
   * Telemetry consent + identity operator overrides. Here so
   * `podium telemetry off` works whether or not the server is running — and so
   * a user can turn it off with a text editor.
   *
   * Each tier is TRI-state: `on` | `off` | ABSENT. Absent takes the tier's
   * default (POD-5922): usage counts as on, crash as off. An explicit `off`
   * always wins, and DO_NOT_TRACK=1 / PODIUM_TELEMETRY=off override everything
   * (env kill switches, resolved in @podium/telemetry's consent.ts, which is
   * also the only writer of this key).
   *
   * `installId` + `since` are minted once a tier is on, never by an opt-out:
   * a box with every tier off never gets an identifier. The
   * `endpoint` override is the config layer of the relay-URL precedence
   * (PODIUM_TELEMETRY_ENDPOINT → here → signed update manifest → baked-in).
   */
  /**
   * PODIUM CONNECT (PDM-51): the locator at connect.podium.do that tells a
   * client where this installation is reachable today, and the checker that
   * tells the operator whether a public URL works. ON BY DEFAULT once a public
   * URL exists — nothing is sent before then — and one switch turns it off.
   * `trustedProbeKeys` widens which cloud keys may probe `/.well-known/podium`;
   * the built-in Podium Cloud key is always trusted.
   */
  connect: z
    .object({
      enabled: z.boolean().optional(),
      baseUrl: z.string().optional(),
      trustedProbeKeys: z.array(z.string()).optional(),
      /**
       * A joined machine's record that its server once answered the locate
       * proof (POD-5921). Until then a Connect candidate too old to answer it
       * may still be accepted on its `/version`; after, only a proof moves the
       * box. Written by the daemon, never by hand. Remove with that fallback.
       */
      locateProofVerified: z.boolean().optional(),
    })
    .optional(),
  telemetry: z
    .object({
      /** Random UUIDv4 (not derived from the machine); `podium telemetry reset-id` rotates it. */
      installId: z.string().uuid().optional(),
      /** Epoch ms the clock started — set with installId on first opt-in (D5). */
      since: z.number().int().positive().optional(),
      usage: z.enum(['on', 'off']).optional(),
      crash: z.enum(['on', 'off']).optional(),
      endpoint: z.string().optional(),
    })
    .optional(),
  /**
   * HTTP sync tuning, file only (POD-7979, POD-7981, POD-7987). A client behind by more
   * changes than `deltaGapCutoff` resumes its socket from the head and heals the gap over the
   * collapsed `/sync/delta` ({@link resolveSyncDeltaGapCutoff}); a gap of more than
   * `deltaCollapseScanBound` changes reloads ({@link resolveSyncDeltaCollapseScanBound}). A
   * value that is not valid is ignored, never a reason to drop the file.
   */
  sync: z
    .object({
      deltaGapCutoff: z.number().int().positive().safe().optional().catch(undefined),
      deltaCollapseScanBound: z.number().int().positive().safe().optional().catch(undefined),
      // LEGACY(remove-after: 2027-04): the emergency fallback to the uncollapsed replay catch-up; removing it drops the uncollapsed replay path and this setting.
      /**
       * `"replay"` serves the catch-up as before POD-7979 and POD-7981: every change of the
       * range, unbounded, and a socket resume never refused for its gap. Read once at startup
       * ({@link resolveSyncDeltaCatchUp}); any other value is the collapsed catch-up.
       */
      deltaCatchUp: z.enum(['collapsed', 'replay']).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
})
export type PodiumConfig = z.infer<typeof PodiumConfig>

/**
 * POD-7979 — the default gap cutoff, in changes. Measured on a live instance (design
 * catch-up-after-absence §3): a delta row averages 1.9 KB raw and a reload row 0.93 KB, and
 * a full reload is about 35,000 rows, so by bytes a delta passes a full reload at about
 * 17,000 changes.
 */
export const DEFAULT_SYNC_DELTA_GAP_CUTOFF = 17_000

/** The gap cutoff in changes: config.json `sync.deltaGapCutoff`, else the default. */
export function resolveSyncDeltaGapCutoff(config: PodiumConfig = loadConfig()): number {
  return config.sync?.deltaGapCutoff ?? DEFAULT_SYNC_DELTA_GAP_CUTOFF
}

/**
 * POD-7981 — the default scan bound of a collapsed delta, in changes. A collapsed answer
 * reads the name of every change in its range before its first byte. Through the primary
 * key alone that names scan took 49 s cold at 200,000 changes on a copy of a live database
 * (POD-7980 report, section G); through the covering `changes_names` index it took 304 ms
 * cold. The whole two-pass answer at 200,000 changes over 5,000 records sent its first byte
 * after 0.5 s on SQLite and 1.8 s on Postgres, and finished in 0.7 s and 2.1 s, where the
 * uncollapsed delta of the same range took 8.4 s and 13.5 s (POD-7981 bench).
 */
export const DEFAULT_SYNC_DELTA_COLLAPSE_SCAN_BOUND = 200_000

/** The collapsed delta's scan bound in changes: config.json `sync.deltaCollapseScanBound`, else the default. */
export function resolveSyncDeltaCollapseScanBound(config: PodiumConfig = loadConfig()): number {
  return config.sync?.deltaCollapseScanBound ?? DEFAULT_SYNC_DELTA_COLLAPSE_SCAN_BOUND
}

// LEGACY(remove-after: 2027-04): selects the uncollapsed replay fallback; removing it drops the uncollapsed replay path and the `sync.deltaCatchUp` setting.
/**
 * POD-7987 — how a client catches up after an absence: `collapsed` (the default, and the only
 * behaviour once the fallback is removed) or `replay`, config.json `sync.deltaCatchUp`. The
 * server reads it once at startup; a change needs a restart.
 */
export type SyncDeltaCatchUp = 'collapsed' | 'replay'
// LEGACY(remove-after: 2027-04): resolves the uncollapsed replay fallback; removing it drops the uncollapsed replay path and the `sync.deltaCatchUp` setting.
export function resolveSyncDeltaCatchUp(config: PodiumConfig = loadConfig()): SyncDeltaCatchUp {
  return config.sync?.deltaCatchUp ?? 'collapsed'
}

/** The Podium state directory: $PODIUM_STATE_DIR, else ~/.podium. Home for config.json, the
 *  run registry (run/), logs (logs/), etc. */
export function stateDir(): string {
  return instanceStateDir()
}

/** $PODIUM_STATE_DIR/config.json, else ~/.podium/config.json. */
export function configPath(): string {
  return join(stateDir(), 'config.json')
}

export interface ConfigInspection {
  /** missing = fresh box; ok = parsed; corrupt = a file EXISTS but won't parse/validate. */
  state: 'missing' | 'ok' | 'corrupt'
  config: PodiumConfig
  /** The JSON/zod failure, when corrupt. */
  error?: string
  /**
   * Migrations applied to reach {@link CURRENT_CONFIG_VERSION}, in order, by
   * `describe`. Empty on a current file. The CLI entry point persists the result
   * once when this is non-empty — see {@link migrateConfig} on why the WRITE is
   * not done here.
   */
  migrated: string[]
}

// ---------------------------------------------------------------------------
// One-shot migrations (POD-333)
// ---------------------------------------------------------------------------

/**
 * One step from version `to - 1` to `to`, applied to the RAW parsed JSON.
 *
 * Raw, not a `PodiumConfig`: zod strips unknown keys, so a migration reading a
 * key the current schema no longer declares (`pendingPersistence` is exactly
 * that) would find it already gone if it ran after parsing. Migrations run
 * BEFORE validation for that reason, and the result is validated afterwards —
 * so a migration that produces a malformed config fails loudly at the same place
 * a hand-edited one does.
 */
export interface ConfigMigration {
  /** The version this step produces. */
  to: number
  /**
   * One line for the load-time log and the ledger.
   *
   * It names WHAT THE VERSION MEANS, not the edit performed — because a step
   * legitimately runs on a config it does not change. A v1 desktop-sidecar
   * config has no `pendingPersistence` to fold, but it is still migrated: at v2
   * its absent `persistence` stops being ambiguous and starts meaning
   * "unmanaged". Phrased as the edit ("folded pendingPersistence into
   * persistence"), the load-time message told that box something untrue about
   * itself.
   */
  describe: string
  apply(raw: Record<string, unknown>, evidence?: PersistenceEvidence): Record<string, unknown>
}

export interface PersistenceEvidence {
  env?: NodeJS.ProcessEnv
  unitDir?: string
  instanceId?: string
  detachedParentLive?: () => boolean
}

/** Host evidence is consulted only while upgrading an absent desired state. */
export function inferLegacyPersistence(
  evidence: PersistenceEvidence = {},
): PodiumConfig['persistence'] {
  const env = evidence.env ?? process.env
  // A desktop may inherit the login session's systemd environment.
  if (env.PODIUM_DESKTOP_SUPERVISED === '1') return undefined
  if (env.INVOCATION_ID || env.JOURNAL_STREAM) return 'systemd'
  const id = evidence.instanceId ?? resolveInstanceId()
  const names = new Set([
    desiredParentUnit(id),
    ...legacyUnitNames(id).filter((name) => name.endsWith('.service')),
  ])
  try {
    if (readdirSync(evidence.unitDir ?? userUnitDir(env)).some((name) => names.has(name)))
      return 'systemd'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if ((evidence.detachedParentLive ?? (() => liveRecord('parent')?.mode === 'detached'))())
    return 'detached'
  return undefined
}

export const CONFIG_MIGRATIONS: readonly ConfigMigration[] = [
  {
    to: 2,
    describe: 'v2: persistence is one field, and absent means not headless-managed',
    /**
     * v1 recorded a persistence INTENT separately from the persistence itself:
     * the web setup (`setup.complete` / `setup.join`) runs inside the serving
     * process and cannot self-daemonize — stopping the old backend would kill
     * the request in flight — so it wrote `pendingPersistence` and left the next
     * `podium` invocation to "reconcile" it (issue #20).
     *
     * The split was the mistake. `persistence` is the operator's CHOICE, and it
     * was chosen the moment the web setup wrote it down; whether a backend is
     * currently running under that choice is a RUN-REGISTRY question, and the
     * managed launch paths already answer it. Two fields for one fact meant the
     * launch resolver had to branch on which of them was set, which is the
     * migration state POD-333 deletes.
     *
     * `persistence` wins if both are somehow present: it is the fulfilled one.
     */
    apply(raw) {
      const { pendingPersistence, ...rest } = raw
      if (typeof rest.persistence === 'string') return rest
      if (pendingPersistence === 'systemd' || pendingPersistence === 'detached') {
        return { ...rest, persistence: pendingPersistence }
      }
      return rest
    },
  },
  {
    to: 3,
    describe: 'v3: legacy managed installs declare their persistence desired state',
    apply(raw, evidence) {
      if (raw.persistence !== undefined) return raw
      const persistence = inferLegacyPersistence(evidence)
      return persistence ? { ...raw, persistence } : raw
    },
  },
]

/**
 * Bring a raw config object up to {@link CURRENT_CONFIG_VERSION}, in order.
 *
 * Reads host evidence for v3, but does not write. The write is the caller's, and deliberately: this
 * runs on every `loadConfig` in every process — server, daemon, worker, each
 * CLI invocation — and a loader that rewrites the file would have N processes
 * racing to save the same result on every boot. The CLI entry point persists it
 * once (`migrateConfigFile`); everyone else gets the migrated shape in memory
 * and never has to know which version the file is at.
 *
 * Idempotent by construction: a config already at the current version applies no
 * steps, and re-running a step on its own output is a no-op (asserted in
 * config.test.ts, because "the migration ran twice" is the normal outcome of the
 * in-memory design above).
 */
export function migrateConfig(
  raw: unknown,
  evidence?: PersistenceEvidence,
): {
  config: Record<string, unknown>
  applied: string[]
} {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: {}, applied: [] }
  }
  let config = { ...(raw as Record<string, unknown>) }
  // Absent = v1, the unversioned original. A non-numeric value is treated the
  // same rather than trusted: a hand-edited `"configVersion": "2"` must not skip
  // migrations by claiming to be current.
  const from = typeof config.configVersion === 'number' ? config.configVersion : 1
  const applied: string[] = []
  for (const migration of CONFIG_MIGRATIONS) {
    if (migration.to <= from) continue
    config = migration.apply(config, evidence)
    applied.push(migration.describe)
  }
  // A file from a NEWER Podium keeps its own version rather than being stamped
  // backwards: downgrading the number would make the next run of the old binary
  // re-apply migrations it already has.
  config.configVersion = Math.max(from, CURRENT_CONFIG_VERSION)
  return { config, applied }
}

/**
 * Read the config WITHOUT collapsing "corrupt" into "missing" (issue #21): callers that
 * would overwrite the file (setup flows) must distinguish a fresh box from a broken file —
 * silently re-setting-up over a corrupt config destroys whatever the operator had.
 */
export function inspectConfig(path = configPath()): ConfigInspection {
  assertInstanceStateIdentity(resolveInstanceId(), dirname(path))
  try {
    // Migrate BEFORE validating: zod strips unknown keys, so a step reading a
    // field the current schema no longer declares must see the raw object.
    const { config, applied } = migrateConfig(JSON.parse(readFileSync(path, 'utf8')))
    return { state: 'ok', config: PodiumConfig.parse(config), migrated: applied }
  } catch (err) {
    // Read directly instead of preflighting with existsSync: besides removing a
    // TOCTOU window, this keeps config reads reliable in syscall-emulated Linux
    // environments where statx may be unavailable while open/read still works.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'missing', config: {}, migrated: [] }
    }
    // A ZodError's message is the full issues array as JSON — condense it to
    // one `path: message` line per issue so boot logs stay readable.
    const error =
      err instanceof z.ZodError
        ? err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
        : err instanceof Error
          ? err.message
          : String(err)
    return { state: 'corrupt', config: {}, error, migrated: [] }
  }
}

// ---------------------------------------------------------------------------
// The stat-invalidated load cache (POD-3840)
// ---------------------------------------------------------------------------

/**
 * How many distinct config paths the loader remembers at once, least-recently
 * used evicted first.
 *
 * A process reads ONE config path, or two while a transfer is in flight — the
 * bound exists because `transfer-lifecycle` validates each new config by saving
 * it to a temporary path carrying a fresh UUID, and an unbounded map keyed by
 * path would accumulate one dead entry per transfer for the life of the server.
 */
export const CONFIG_CACHE_MAX_PATHS = 8

/**
 * How far in the past an mtime must lie before a signature can be trusted.
 *
 * THIS IS NOT A DEBOUNCE. The kernel stamps mtime from a coarse clock — 1 ms on
 * this repository's Linux hosts (CONFIG_HZ=1000), and measurably coarser under
 * load — so a file written at time W is stamped somewhere in (W - G, W]. Given a
 * stat at time S, a LATER write can still land on the same stamp unless
 * S - mtime >= G, and because `writeFileSync` truncates in place the inode and
 * often the size do not move either. Six back-to-back same-size writes share one
 * (mtimeNs, size, ino) triple, measured. So a signature is only evidence about
 * content once it has aged past the granularity; inside the window the loader
 * re-reads. Generous by two orders of magnitude, and it costs nothing that
 * matters: a server's config was written at setup, not this millisecond.
 */
const CONFIG_SIGNATURE_SETTLE_MS = 10

/**
 * How long one stat's answer stands before the loader takes another —
 * THE FRESHNESS BOUND FOR AN EXTERNAL EDIT (POD-3858).
 *
 * The signature cache made a cached load cost exactly one `statSync`, which is
 * cheap until something asks for it often enough. A server resolving a
 * machine's update channel per machine per session listing did: `statSync` was
 * 11% of the main thread's own time on the first production profile after the
 * signature cache landed, and none of those stats could report anything new,
 * because the file behind them changes at setup time and not since.
 *
 * So the stat itself gets a rate: inside this window the loader answers from
 * the entry it already holds, and takes no syscall at all. The cost is a
 * BOUNDED delay before a write by ANOTHER process — `podium channel`, `podium
 * setup`, a hand edit — reaches this one. Nothing in the repository reads the
 * config in a loop tighter than this expecting to see another process's write
 * land mid-loop, and the value is a quarter of a second: below what a person
 * running the command can perceive, and four orders of magnitude above what
 * the hot path pays for it.
 *
 * A write by THIS process is unaffected and needs no window: {@link saveConfig}
 * primes the cache with the bytes it wrote, immediately.
 *
 * The window is measured from the STAT, not from the last read: serving an
 * entry inside the window does not extend it, so it is a true maximum rather
 * than an idle timeout that a busy caller could hold open forever.
 */
export const CONFIG_STAT_MAX_AGE_MS = 250

/** The signature of a path that does not exist — its own cacheable state. */
const ABSENT_SIGNATURE = 'absent'

interface ConfigCacheEntry {
  signature: string
  config: PodiumConfig
  /**
   * When the stat that produced {@link signature} was taken. Set ONCE, by that
   * stat, and never refreshed by a load served from this entry — see
   * {@link CONFIG_STAT_MAX_AGE_MS} for why that distinction is the whole point.
   */
  statAt: number
  /**
   * `write` = this process wrote these bytes and knows them without reading;
   * `read` = parsed from the file. The two are trusted in opposite halves of
   * the settle window — see {@link isTrustworthy}.
   */
  source: 'read' | 'write'
  /**
   * Was the signature ALREADY SETTLED when these bytes were read?
   *
   * A read taken inside the racy window is not evidence about the file: another
   * process's same-size rewrite lands under the same (mtimeNs, size, ino), so
   * the signature cannot tell the two contents apart. Such an entry must never
   * become trustworthy later merely because the CLOCK moved past the settle
   * boundary — the stamp is no fresher for having aged.
   *
   * The loader used to be protected from that by accident: it re-read on every
   * call inside the window, so the entry standing at the boundary had been read
   * after it. {@link CONFIG_STAT_MAX_AGE_MS} removed those calls, so the
   * property is now recorded instead of relied upon.
   */
  settledAtRead: boolean
}

interface ConfigSignature {
  signature: string
  /** True once a later write is guaranteed to produce a different signature. */
  settled: boolean
  /** When this stat was taken, for {@link CONFIG_STAT_MAX_AGE_MS}. */
  at: number
}

/** Insertion-ordered, so the first key is the least recently used. */
const configCache = new Map<string, ConfigCacheEntry>()

/**
 * One `statSync` — the whole cost of a cached load.
 *
 * `bigint: true` takes the stamp at whatever resolution the filesystem kept it,
 * for free. On this repository's hosts that turns out to be 1 ms and no finer —
 * which is not a reason to drop it (another kernel or filesystem stamps finer),
 * but IS the reason {@link CONFIG_SIGNATURE_SETTLE_MS} exists: precision in the
 * field is not precision in the clock behind it.
 *
 * `undefined` means "do not use the cache for this call". A stat that fails for
 * any reason OTHER than the file's absence is exactly the case
 * {@link inspectConfig} documents — syscall-emulated Linux where `statx` is
 * unavailable while `open`/`read` still work — so the loader falls through to
 * reading the file directly rather than inventing an answer from a failed stat.
 */
function configSignature(path: string): ConfigSignature | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    const at = Date.now()
    const ageMs = at - Number(stat.mtimeNs / 1_000_000n)
    return {
      signature: `${stat.mtimeNs}:${stat.size}:${stat.ino}`,
      settled: ageMs >= CONFIG_SIGNATURE_SETTLE_MS,
      at,
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { signature: ABSENT_SIGNATURE, settled: true, at: Date.now() }
    }
    return undefined
  }
}

/**
 * Whether an entry may answer for the signature now on disk.
 *
 * A READ entry is trusted only when the signature had ALREADY settled when its
 * bytes were read AND is settled now, for the reason
 * {@link CONFIG_SIGNATURE_SETTLE_MS} gives — see {@link
 * ConfigCacheEntry.settledAtRead} for why both halves are needed. A WRITE entry is the mirror image:
 * it is trusted only BEFORE the signature settles, which is precisely the
 * window in which the file cannot have been re-stamped by anyone else either,
 * and this process holds the bytes it wrote. Letting it expire at the settle
 * boundary costs one read per save and buys back the guarantee that a config
 * another process rewrote in the same millisecond is eventually seen.
 */
function isTrustworthy(entry: ConfigCacheEntry, stat: ConfigSignature): boolean {
  if (entry.signature !== stat.signature) return false
  return entry.source === 'read' ? entry.settledAtRead && stat.settled : !stat.settled
}

function rememberConfig(path: string, entry: ConfigCacheEntry): PodiumConfig {
  // Re-insert to move the path to the most-recently-used end.
  configCache.delete(path)
  configCache.set(path, entry)
  while (configCache.size > CONFIG_CACHE_MAX_PATHS) {
    const oldest = configCache.keys().next()
    if (oldest.done) break
    configCache.delete(oldest.value)
  }
  return entry.config
}

/**
 * Read + validate the config; a missing file yields {}. A CORRUPT file also yields {}
 * (boot must not crash-loop on it) but is logged LOUDLY (#21) — it used to be silent.
 *
 * CACHED, KEYED ON THE FILE'S STAT SIGNATURE (POD-3840). This ran a `readFileSync`,
 * a `JSON.parse`, the migration pass, a zod validation AND a second read of
 * `instance.json` (through `assertInstanceStateIdentity`) on every call — and the
 * server calls it once per machine per machine listing, which the first production
 * loop profile put at two thirds of the main thread's time. Now a call that finds
 * the same signature returns the SAME object for one `statSync`, and only a changed
 * signature re-reads, re-parses, re-migrates, re-validates and re-asserts the
 * instance identity.
 *
 * WHAT THE CALLER MAY DO WITH THE RESULT: read it. The object is shared between
 * callers now, so it is effectively immutable — every writer in this repository
 * already spreads into a fresh object before {@link saveConfig}, and that is now
 * the rule rather than a habit.
 *
 * WHEN AN EXTERNAL WRITER IS SEEN: on the next call after its write lands, which
 * is the semantics readers already had. Nothing watches the file and nothing
 * polls it — the invalidation IS the stat every caller pays for anyway.
 *
 * ABSENCE AND CORRUPTION ARE CACHED TOO, each under its own signature, so a box
 * with no config does not turn every read into a failed open, and a corrupt file
 * is announced once per distinct version of itself rather than once per call.
 */
export function loadConfig(path = configPath()): PodiumConfig {
  const fresh = configCache.get(path)
  // BEFORE the stat, because the stat is what this skips. `rememberConfig`
  // moves the entry to the most-recently-used end and leaves `statAt` alone, so
  // a caller in a loop keeps its entry from being evicted without ever pushing
  // the re-stat further away.
  if (fresh && Date.now() - fresh.statAt < CONFIG_STAT_MAX_AGE_MS) {
    return rememberConfig(path, fresh)
  }
  const stat = configSignature(path)
  if (stat) {
    const cached = configCache.get(path)
    if (cached && isTrustworthy(cached, stat)) {
      return rememberConfig(path, { ...cached, statAt: stat.at })
    }
    // A path that does not exist has nothing to open. `configSignature` has
    // already separated this from the stat failures that mean "the stat is not
    // to be believed", which still fall through to a direct read below.
    if (stat.signature === ABSENT_SIGNATURE) {
      return rememberConfig(path, {
        signature: ABSENT_SIGNATURE,
        config: {},
        source: 'read',
        statAt: stat.at,
        settledAtRead: stat.settled,
      })
    }
  }
  const res = inspectConfig(path)
  if (res.state === 'corrupt') {
    log.error(
      'config file exists but is invalid — treating this box as unconfigured; fix the file or run `podium setup --repair`',
      { path, reason: res.error },
    )
  }
  if (!stat) return res.config
  return rememberConfig(path, {
    signature: stat.signature,
    config: res.config,
    source: 'read',
    statAt: stat.at,
    settledAtRead: stat.settled,
  })
}

/**
 * Drop what the loader remembers about `path`.
 *
 * FOR THE WRITER `saveConfig` CANNOT SPEAK FOR: this process put bytes at a
 * config path by a route that never wrote to it — an atomic rename of a
 * validated temporary file over `config.json` (`transfer-lifecycle`), or a
 * rename that moves a corrupt one away (`repairConfig`). `saveConfig` primes
 * the path it WROTE, which in both cases is the temporary one; the live path is
 * left holding an entry that describes the file it used to be.
 *
 * Before {@link CONFIG_STAT_MAX_AGE_MS} the next stat happened to catch this,
 * because the rename moves the inode. It is not a stat's job to cover for a
 * writer that knows exactly what it changed, and now that stats are rate-limited
 * it cannot: the writer says so.
 *
 * Not needed for a write by ANOTHER process — that is what the re-stat age is.
 */
export function forgetConfig(path = configPath()): void {
  configCache.delete(path)
}

// ---------------------------------------------------------------------------
// config.changed — the in-process subscribe seam (POD-3840)
// ---------------------------------------------------------------------------

/** What a {@link saveConfig} changed, for an in-process subscriber. */
export interface ConfigChange {
  /** The file written — a temporary path during a transfer, not always the live one. */
  path: string
  previous: PodiumConfig
  next: PodiumConfig
}

export type ConfigChangedListener = (change: ConfigChange) => void

const configChangedListeners = new Set<ConfigChangedListener>()

/**
 * Observe config writes made BY THIS PROCESS. Returns its own unsubscribe.
 *
 * Deliberately in-process and deliberately not an event bus: `@podium/runtime`
 * is below the server's bus and is loaded by the CLI and the daemon too. The
 * server bridges this onto its bus as `config.changed`, beside `settings.changed`
 * — see `apps/server/src/modules/settings/service.ts`.
 *
 * A write by ANOTHER process does not arrive here. Nothing watches the file
 * (no `fs.watch`, no timer); such a write is seen by the next {@link loadConfig},
 * which is the freshness readers already had.
 */
export function onConfigChanged(listener: ConfigChangedListener): () => void {
  configChangedListeners.add(listener)
  return () => {
    configChangedListeners.delete(listener)
  }
}

function notifyConfigChanged(change: ConfigChange): void {
  for (const listener of [...configChangedListeners]) {
    try {
      listener(change)
    } catch (err) {
      log.warn('config.changed listener threw', { err, path: change.path })
    }
  }
}

/** Consume one acknowledged code from fresh bytes, never the live-read cache.
 * Native can replace a code inside the cache freshness window. Keep all other
 * raw fields, and publish durably before the supervisor retires its receipt. */
export function consumeConfigPairCode(code: string, path = configPath()): void {
  assertInstanceStateIdentity(resolveInstanceId(), dirname(path))
  withConfigWriteLock(path, () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const bytes = readFileSync(path, 'utf8')
      const raw: unknown = JSON.parse(bytes)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('invalid pairing config')
      const config = raw as Record<string, unknown>
      if (config.pairCode !== code) {
        forgetConfig(path)
        return
      }
      const previous = PodiumConfig.parse(migrateConfig(config).config)
      delete config.pairCode
      const next = PodiumConfig.parse(migrateConfig(config).config)
      const temporary = `${path}.consume-${randomUUID()}`
      try {
        writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
          mode: 0o600,
          flag: 'wx',
        })
        fsyncPath(temporary)
        // Do not overwrite a replacement or another config edit observed during IO.
        if (readFileSync(path, 'utf8') !== bytes) continue
        renameSync(temporary, path)
        fsyncPath(dirname(path))
        forgetConfig(path)
        notifyConfigChanged({ path, previous, next })
        return
      } finally {
        try {
          unlinkSync(temporary)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            log.warn('could not remove transient pairing config', { err: error })
        }
      }
    }
    throw new Error('config changed while consuming acknowledged pairing code')
  })
}

/** Validate + write the config (pretty JSON). Throws on an invalid config — including a
 *  daemon/client mode without a serverUrl, which would exit-2 crash-loop at boot under
 *  Restart=always; catch it at SAVE time instead (#21). */
export function saveConfig(config: PodiumConfig, path = configPath()): void {
  // Stamp the version on every write, so a file this binary has touched is never
  // re-migrated. Callers do not pass it — a caller that had to remember would
  // eventually forget, and the forgotten case is silent.
  const parsed = PodiumConfig.parse({ ...config, configVersion: CURRENT_CONFIG_VERSION })
  claimInstanceStateRoot({ dir: dirname(path) })
  if (
    (parsed.mode === 'daemon' || parsed.mode === 'client' || parsed.mode === 'supervisor') &&
    !parsed.serverUrl
  ) {
    throw new Error(
      `refusing to save a mode=${parsed.mode} config without a serverUrl — the ${parsed.mode} ` +
        'would crash-loop at boot. Provide a server URL (join code) first.',
    )
  }
  withConfigWriteLock(path, () => {
    // Another owner may have published while this writer waited for the lock.
    forgetConfig(path)
    // BEFORE the write, and through the cache, so the pair this announces is the
    // real one. On the hot path this is the one `statSync` a cached load costs.
    const previous = loadConfig(path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`)
    // PRIME, so a process reads its own write without going back to disk. The
    // entry is a `write` entry: it is believed for exactly as long as the file's
    // signature cannot yet have been re-stamped by anyone else — see
    // {@link isTrustworthy}. A stat that fails here leaves the cache alone rather
    // than storing bytes under a signature nothing can invalidate.
    const stat = configSignature(path)
    if (stat && stat.signature !== ABSENT_SIGNATURE) {
      rememberConfig(path, {
        signature: stat.signature,
        config: parsed,
        source: 'write',
        statAt: stat.at,
        // A write entry is trusted by the mirrored rule below and never by this
        // flag; it is stated so the field is never absent on an entry.
        settledAtRead: stat.settled,
      })
    } else {
      configCache.delete(path)
    }
    // Only on a real difference, for the reason `settings.changed` gives: several
    // boot paths persist the config they just loaded, and an identical write must
    // not make every subscriber re-run.
    if (JSON.stringify(previous) !== JSON.stringify(parsed)) {
      notifyConfigChanged({ path, previous, next: parsed })
    }
  })
}

/**
 * Persist a migrated config ONCE, at the CLI entry point.
 *
 * Separate from `loadConfig` on purpose — see {@link migrateConfig}: the loader
 * runs in every process, and a loader that wrote would have the server, the
 * daemon, the background worker and every CLI invocation racing to save the same result on
 * every boot. Here the write happens on the one invocation a human ran.
 *
 * Returns the migrations applied, or [] when the file was already current (or
 * missing, or corrupt — a corrupt file is not an old file, and rewriting it
 * would destroy whatever the operator had).
 */
export function migrateConfigFile(path = configPath()): string[] {
  // Diagnostics and already-current configs remain read-only. Recheck under
  // ownership only when an actual migration needs to publish.
  const initial = inspectConfig(path)
  if (initial.state !== 'ok' || initial.migrated.length === 0) return []
  return withConfigWriteLock(path, () => {
    const res = inspectConfig(path)
    if (res.state !== 'ok' || res.migrated.length === 0) return []
    // Keep the pre-upgrade bytes beside the config, without replacing an earlier backup.
    try {
      copyFileSync(path, `${path}.v${CURRENT_CONFIG_VERSION}-backup`, constants.COPYFILE_EXCL)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    saveConfig(res.config, path)
    return res.migrated
  })
}

/** True until a deployment mode has been chosen. */
export function needsSetup(config: PodiumConfig): boolean {
  return !config.mode
}

// ---------------------------------------------------------------------------
// Layered resolvers (#251) — env (PODIUM_*) → config.json → default, one typed
// accessor per key. See the inventory table at the top of this file. All take
// their sources as parameters (defaulting to the real ones) so they stay pure
// and snapshot-testable.
// ---------------------------------------------------------------------------

/** An env source for the resolvers — pass `process.env` (the default) or a snapshot. */
export type EnvSource = Readonly<Record<string, string | undefined>>

/** The port the local server binds / local CLIs dial: PODIUM_PORT → config.port → 18787.
 *  A non-numeric or zero PODIUM_PORT falls through (never NaN into a listen call). */
export function resolvePort(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): number {
  return resolveSetting('port', config, env).value
}

/**
 * Resolve the interface to bind. Defaults to loopback (127.0.0.1) so a fresh/open-source
 * install is NOT reachable from the LAN/internet out of the box — reaching the server lets
 * a caller drive agents that hold the user's OAuth creds and a shell. Exposing it on the
 * network is a deliberate opt-in via PODIUM_HOST (e.g. 0.0.0.0), and should be paired with
 * a login password (see the open-exposure warning in startServer).
 */
export function resolveBindHost(opts: { host?: string }, env: EnvSource = process.env): string {
  return opts.host ?? env.PODIUM_HOST ?? '127.0.0.1'
}

/**
 * The host the LOCAL daemon dials to reach its server (POD-1585).
 *
 * The pair has to agree, and until now only one of them read `PODIUM_HOST`: the
 * server binds `resolveBindHost()` (`PODIUM_HOST` → `127.0.0.1`), while the
 * bundled daemon dialed a hard-coded `localhost`. Set `PODIUM_HOST` to a real
 * interface — which is exactly what you do to reach Podium from another device —
 * and the server binds THAT ADDRESS ONLY. Loopback is then not listening, the
 * local daemon's connect is refused on every retry, and the host machine never
 * attaches: it reads offline forever, its folders cannot be browsed, no agent can
 * be placed, and first-run onboarding cannot complete. The UI itself is fine over
 * the network, so the whole failure looks like a broken server rather than a
 * daemon that is dialing an address nothing is listening on.
 *
 * A WILDCARD BIND STAYS ON LOOPBACK. `0.0.0.0`/`::` mean "every interface",
 * which includes 127.0.0.1, so the daemon keeps its short, DNS-free local path;
 * dialing `0.0.0.0` as a destination is not portable and would be a regression.
 * Any other value is the only address the server can be reached on, so it is the
 * only correct thing for the daemon to dial.
 */
export function resolveLocalServerHost(env: EnvSource = process.env): string {
  const host = env.PODIUM_HOST?.trim()
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') return 'localhost'
  // A bare IPv6 literal has to be bracketed before it can go in a URL authority.
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * The base URL a LOCAL component dials to reach its server — `resolveLocalServerHost()`
 * applied to a whole URL (POD-1607).
 *
 * POD-1585 fixed the bundled daemon's hard-coded `localhost`; every CLI verb still had
 * its own copy of it (`podium issue`, `mail`, `session`, the worker's `--server`, the
 * health poll, the daemon's `ws://`). Bind `PODIUM_HOST` to a real interface — what the
 * setup wizard tells you to do to reach Podium from another device — and loopback is not
 * listening, so every one of those dials was refused while a browser reached the server
 * fine. One builder rather than a dozen call sites deciding this independently.
 */
export function localServerUrl(port: number, env: EnvSource = process.env): string {
  return `http://${resolveLocalServerHost(env)}:${port}`
}

/** The websocket form of {@link localServerUrl} — what the local daemon dials. */
export function localServerWsUrl(port: number, env: EnvSource = process.env): string {
  return `ws://${resolveLocalServerHost(env)}:${port}`
}

export function resolveHookPort(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): number {
  return resolveSetting('hookPort', config, env).value
}

export function resolveAgentRelayPort(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): number {
  return resolveSetting('agentRelayPort', config, env).value
}

/** Native harness HOME/history root. Named instances isolate it unless sharing is explicit. */
export function resolveAgentHomeDir(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
  home: string = env.HOME || homedir(),
): string {
  return env.PODIUM_AGENT_HOME || config.agentHome || defaultAgentHome(env, home)
}

/**
 * The channels an INSTANCE can default its fleet to. Deliberately the same three
 * values as `UpdateChannel` in @podium/model, which is what a single machine may
 * pin — a fleet default and a per-machine override answer the same question at
 * two scopes, so they must range over the same answers (POD-1882). Restated here
 * rather than imported because @podium/runtime is the lower layer.
 */
export type FleetUpdateChannel = 'stable' | 'edge' | 'dev'

/** Fleet default update channel: PODIUM_UPDATE_CHANNEL → config.updateChannel → 'stable'. */
export function resolveUpdateChannel(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): FleetUpdateChannel {
  return resolveSetting('updateChannel', config, env).value
}

/**
 * The event-loop profiling levels, weakest first (loop-profile-levels design
 * §3.1). The order IS
 * the semantics: `atLeast` in @podium/runtime/loop-profile compares indices
 * here, so a level added in the middle changes what every existing gate means.
 */
export const LOOP_PROFILE_LEVELS = ['off', 'accounting', 'attribution', 'full'] as const
export type LoopProfileLevel = (typeof LOOP_PROFILE_LEVELS)[number]

/** The variable the parent states to its children (§3.3), and an operator sets by hand. */
export const LOOP_PROFILE_ENV = 'PODIUM_LOOP_PROFILE'

export interface ResolvedLoopProfile {
  level: LoopProfileLevel
  /** Which layer decided, for `podium perf level` and the boot record. */
  source: 'env' | 'config' | 'default'
  /**
   * Present when the environment held something that is not a level name. The
   * value is REFUSED and the next layer answers, because this variable used to
   * be a boolean flag (`PODIUM_LOOP_PROFILE=1`) and a stale unit drop-in or
   * shell export must not silently pin a level it never meant. The caller logs
   * this once at startup — see @podium/runtime/loop-profile.
   */
  warning?: string
}

function isLoopProfileLevel(value: string): value is LoopProfileLevel {
  return (LOOP_PROFILE_LEVELS as readonly string[]).includes(value)
}

/**
 * PODIUM_LOOP_PROFILE → config.loopProfile → channel default (§3.2).
 *
 * Unlike the layered keys above, a bad env value here WARNS and falls through
 * rather than throwing: the level is a diagnostic, and refusing to boot a
 * server because its profiling knob is misspelled would trade an observability
 * gap for an outage.
 *
 * The default is `attribution` for the `dev` channel and for a source run, and
 * `off` for everything else. The source-run test is `PODIUM_APP_VERSION`: it is
 * a BUILD-time --define, so a packaged binary carries a version literal here
 * and only a checkout leaves it at `dev`. The literal read has to stay written
 * out (`process.env.PODIUM_APP_VERSION`) for the substitution to find it; the
 * injected `env` is consulted first so a test can state either answer.
 *
 * A TEST RUN is the one exception to that default, and it is `off` (POD-3827).
 * The suite runs from source, so it would otherwise inherit the source-run
 * answer and every file in the repository would install the SQL and scheduler
 * seams — and write per-minute records under `<stateDir>/perf` — for a
 * diagnostic none of them reads. The exception sits BELOW env and config, so a
 * test that exercises the instrument states `PODIUM_LOOP_PROFILE` itself.
 */
export function resolveLoopProfileLevel(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): ResolvedLoopProfile {
  const raw = env[LOOP_PROFILE_ENV]?.trim()
  let warning: string | undefined
  if (raw) {
    if (isLoopProfileLevel(raw)) return { level: raw, source: 'env' }
    warning =
      `${LOOP_PROFILE_ENV} is not a profile level: expected one of ` +
      `${LOOP_PROFILE_LEVELS.join(', ')}, got ${JSON.stringify(raw)}`
  }
  const carry = warning ? { warning } : {}
  if (config.loopProfile) return { level: config.loopProfile, source: 'config', ...carry }
  // Under a runner, nothing above named a level, so nothing asked to measure.
  // The predicate is `inTestRunner()`'s, from apps/server/src/store-database.ts:
  // `VITEST` present at ALL — presence is what the runner sets — or `NODE_ENV`
  // exactly `test`, which is not the same as `NODE_ENV` being set.
  if (env.VITEST !== undefined || env.NODE_ENV === 'test') {
    return { level: 'off', source: 'default', ...carry }
  }
  const appVersion = env.PODIUM_APP_VERSION ?? process.env.PODIUM_APP_VERSION ?? 'dev'
  const development = resolveUpdateChannel(config, env) === 'dev' || appVersion === 'dev'
  return { level: development ? 'attribution' : 'off', source: 'default', ...carry }
}

/** Stall length that arms an automatic CPU profile, ms (spec §8). */
export const LOOP_PROFILE_STALL_MS_ENV = 'PODIUM_LOOP_PROFILE_STALL_MS'
/** Default: a full second of blocked loop. Below this, the minute record is the record. */
export const DEFAULT_PROFILE_STALL_MS = 1000

/**
 * How long a tick must block before it arms a profile capture (spec §8).
 *
 * Env-only and deliberately so: it is a threshold an operator turns down for one
 * investigation and back up afterwards, not a property of the install. A value
 * that is not a positive number falls back to the default rather than throwing —
 * same reasoning as {@link resolveLoopProfileLevel}, a mistyped diagnostic knob
 * must not be able to stop a server booting.
 */
export function resolveProfileStallMs(env: EnvSource = process.env): number {
  const raw = env[LOOP_PROFILE_STALL_MS_ENV]?.trim()
  if (!raw) return DEFAULT_PROFILE_STALL_MS
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_PROFILE_STALL_MS
}

/** Whether a stall arms a capture on its own; `podium perf profile` is unaffected. */
export const PROFILE_ON_STALL_ENV = 'PODIUM_LOOP_PROFILE_ON_STALL'

/**
 * Does a long tick arm a CPU profile by itself? [POD-3834]
 *
 * DEFAULT NO, which is the whole point. Bun's sampling profiler has no stop
 * call: the first arming runs the sampler thread for the life of the process
 * and every drain afterwards is main-thread work proportional to the traces in
 * the buffer. Automatic arming therefore is not "a profile when something goes
 * wrong", it is "this process pays for a profiler from the first bad minute
 * onwards" — measured on the reference server at a mean 4.05 percent of wall
 * and a worst minute of 10.6, against a 0.5 percent budget.
 *
 * Env overrides config in BOTH directions so an operator can turn it on for one
 * investigation without editing the install's config, and off again on a host
 * whose config asked for it. Anything that states neither is ignored rather
 * than throwing — same reasoning as {@link resolveProfileStallMs}.
 */
export function resolveProfileOnStall(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): boolean {
  const raw = env[PROFILE_ON_STALL_ENV]?.trim().toLowerCase()
  if (raw === '1' || raw === 'true') return true
  if (raw === '0' || raw === 'false') return false
  return config.profileOnStall ?? false
}

/** The sampler period a parent states to its children, microseconds. */
export const PROFILE_SAMPLE_US_ENV = 'PODIUM_LOOP_PROFILE_SAMPLE_US'
/** 10 ms. Ten times JSC's default, and the whole cost reduction (POD-3834). */
export const DEFAULT_PROFILE_SAMPLE_US = 10_000
/**
 * JSC's OWN option name for the sampler period. Bun forwards `BUN_JSC_<option>`
 * into `JSC::Options` at VM start, and this is the only way to change the
 * period: `startSamplingProfiler` takes a directory, not an interval — passing
 * it a number is accepted and ignored, and assigning `process.env` before the
 * first call is too late (both measured on Bun 1.3.14, 2026-09-10).
 */
export const JSC_SAMPLE_INTERVAL_ENV = 'BUN_JSC_sampleInterval'
/** What JSC samples at when nothing states otherwise: 1 ms. */
export const JSC_DEFAULT_SAMPLE_US = 1_000
/**
 * The period below which arming is refused (POD-3834).
 *
 * Cost is set by the SAMPLE rate, not the drain rate — draining twice as often
 * cost the same 5.2 ms per busy second in an interleaved A/B — so this is the
 * only number that bounds it, and 1 ms is the value that blew the budget.
 */
export const PROFILE_MIN_SAMPLE_US = 5_000

/**
 * The sampler period this install wants, microseconds (§8, POD-3834).
 *
 * A positive number or the default; a malformed one falls back rather than
 * throwing, because a mistyped diagnostic knob must not stop a server booting.
 */
export function resolveProfileSampleUs(env: EnvSource = process.env): number {
  const raw = env[PROFILE_SAMPLE_US_ENV]?.trim()
  if (!raw) return DEFAULT_PROFILE_SAMPLE_US
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_PROFILE_SAMPLE_US
}

/**
 * What a parent puts in a child's environment so the child's sampler is slow.
 *
 * It has to be the environment: the period is read once when JSC builds its
 * options table, so nothing the child does to `process.env` afterwards can
 * change it. Spread this into every spawn that could end up profiling.
 */
export function profileSamplerEnv(env: EnvSource = process.env): Record<string, string> {
  return { [JSC_SAMPLE_INTERVAL_ENV]: String(resolveProfileSampleUs(env)) }
}

/**
 * What the sampler in THIS process will actually run at, and whether anybody
 * asked for it.
 *
 * `stated` is the half that matters: an absent or malformed option is one JSC
 * ignores, so the sampler is at its 1 ms default and nobody chose that. The
 * capture guard refuses to arm on an unstated fast period, and accepts a stated
 * one at any value — an operator who writes `BUN_JSC_sampleInterval=1000` has
 * said what they are buying.
 */
export function resolveEffectiveSampleUs(env: EnvSource = process.env): {
  us: number
  stated: boolean
} {
  const raw = env[JSC_SAMPLE_INTERVAL_ENV]?.trim()
  const value = raw ? Number(raw) : Number.NaN
  return Number.isFinite(value) && value > 0
    ? { us: value, stated: true }
    : { us: JSC_DEFAULT_SAMPLE_US, stated: false }
}

/** Env switch for the `podium-development` Labs flag on test and development
 *  instances; see {@link resolveFeatureOverrides}. */
export const PODIUM_DEVELOPMENT_ENV = 'PODIUM_DEVELOPMENT'

/**
 * Operator feature-flag overrides: config.json `features`, plus one env switch.
 * There is deliberately no general env layer (`PODIUM_FEATURES`): hidden flags
 * are enableable only via the file (except in development mode, where they are
 * listed in Experimental).
 *
 * The one exception is `PODIUM_DEVELOPMENT=1` (or `0`), which forces Labs →
 * Podium development on (or off) above the file. Test and development
 * instances set it so their telemetry reports can be told apart from real
 * installs; an environment variable is the one setting a VM, lab box or
 * throwaway instance can carry without editing its config first. Returns `{}`
 * when neither is set.
 */
export function resolveFeatureOverrides(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): Record<string, boolean> {
  const overrides = { ...(config.features ?? {}) }
  const raw = env[PODIUM_DEVELOPMENT_ENV]?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'on') overrides['podium-development'] = true
  else if (raw === '0' || raw === 'false' || raw === 'off') overrides['podium-development'] = false
  return overrides
}

/** Self-update feed override: PODIUM_UPDATE_FEED → config.updateFeed → undefined
 *  (undefined = the default GitHub Releases feed). */
export function resolveUpdateFeed(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): string | undefined {
  return resolveSetting('updateFeed', config, env).value
}

/** Explicit per-instance release feed polling policy; normal installs poll by default. */
export function resolveUpdateFeedPolling(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): boolean {
  return resolveSetting('updateFeedPolling', config, env).value
}

/** Which machines this instance's updater may replace. See `config.updateScope`. */
export type UpdateScope = 'all' | 'fleet-only'

/** Whether this instance mirrors daemon transcripts. See `config.transcriptLake`. */
export type TranscriptLakeMode = 'on' | 'off'

// ---------------------------------------------------------------------------
// PROVENANCE (PDM-26) — ONE implementation of the precedence rule.
//
// The accessors above each stated "env ?? file ?? default" in their own words.
// That was fine while a forced value only had to be COMPUTED. It stops being
// fine the moment the UI has to say WHICH LAYER a value came from, because a
// per-key `envForced` boolean is a second copy of the same rule sitting next to
// the accessor it can drift from — and the one key that already needed it
// (`PODIUM_UPDATE_CHANNEL`) was about to become six.
//
// So the rule lives once, in `resolveSetting`, and every accessor below is a
// projection of it. Adding a layered key is one edit to `LAYERED_READERS`, and
// that edit cannot forget the provenance half.
// ---------------------------------------------------------------------------

/**
 * Which layer answered.
 *
 * `settings` is the persisted instance-tier settings row, and it exists for the
 * instance-scoped keys. Environment and config.json overrides sit above these
 * choices. Bootstrap and operator-only keys never read the settings row.
 */
export type SettingSource = 'env' | 'file' | 'settings' | 'default'

/**
 * A resolved value and where it came from. `env` names the VARIABLE and is
 * present exactly when `source === 'env'` — it is what a refusal message and a
 * disabled control quote back, so an operator is told which string to unset
 * rather than that "something" overrode them.
 */
export interface Resolved<T> {
  value: T
  source: SettingSource
  env?: string
}

/**
 * Every key with layered provenance, including file-only authOpenMode.
 *
 * Security-sensitive authOpenMode has no environment reader: a stray variable
 * must not turn off authentication. Feature overrides use their own registry.
 * See docs/configuration.md.
 */
export const LAYERED_KEYS = [
  'port',
  'hookPort',
  'agentRelayPort',
  'agentHome',
  'updateChannel',
  'updateFeed',
  'updateFeedPolling',
  'mode',
  'publicUrl',
  'appUrl',
  'allowedOrigins',
  'updateScope',
  'transcriptLake',
  'connectEnabled',
  'connectBaseUrl',
  'connectProbeKeys',
  'telemetryUsage',
  'telemetryCrash',
  'authOpenMode',
  'telemetryInstallId',
  'telemetrySince',
] as const
export type LayeredKey = (typeof LAYERED_KEYS)[number]

/** The variable each layered key reads. */
export const LAYERED_ENV: Readonly<Record<LayeredKey, string | undefined>> = {
  port: 'PODIUM_PORT',
  hookPort: 'PODIUM_HOOK_PORT',
  agentRelayPort: 'PODIUM_AGENT_RELAY_PORT',
  agentHome: 'PODIUM_AGENT_HOME',
  updateChannel: 'PODIUM_UPDATE_CHANNEL',
  updateFeed: 'PODIUM_UPDATE_FEED',
  updateFeedPolling: 'PODIUM_UPDATE_FEED_POLLING',
  mode: 'PODIUM_MODE',
  publicUrl: 'PODIUM_PUBLIC_URL',
  appUrl: 'PODIUM_APP_URL',
  allowedOrigins: 'PODIUM_ALLOWED_ORIGINS',
  updateScope: 'PODIUM_UPDATE_SCOPE',
  transcriptLake: 'PODIUM_TRANSCRIPT_LAKE',
  connectEnabled: 'PODIUM_CONNECT',
  connectBaseUrl: 'PODIUM_CONNECT_URL',
  connectProbeKeys: 'PODIUM_CONNECT_PROBE_KEYS',
  telemetryUsage: 'PODIUM_TELEMETRY',
  telemetryCrash: 'PODIUM_TELEMETRY',
  authOpenMode: undefined,
  telemetryInstallId: undefined,
  telemetrySince: undefined,
}

/** What each layered key resolves TO. */
export interface LayeredValues {
  authOpenMode: boolean
  telemetryInstallId: string | undefined
  telemetrySince: number | undefined
  port: number
  hookPort: number
  agentRelayPort: number
  agentHome: string
  updateChannel: FleetUpdateChannel
  updateFeed: string | undefined
  updateFeedPolling: boolean
  mode: PodiumMode | undefined
  publicUrl: string | undefined
  appUrl: string | undefined
  allowedOrigins: string[]
  updateScope: UpdateScope
  transcriptLake: TranscriptLakeMode
  connectEnabled: boolean
  connectBaseUrl: string
  telemetryUsage: 'on' | 'off' | 'absent'
  telemetryCrash: 'on' | 'off' | 'absent'
  connectProbeKeys: string[]
}
export type LayeredValue<K extends LayeredKey> = LayeredValues[K]

/**
 * A boot-time env parse failure. Thrown before the server listens, naming the
 * variable AND the accepted values: the person reading this is looking at a
 * container log with no other context, so the message has to be self-contained.
 */
function envError(name: string, detail: string): never {
  throw new Error(`${name} is invalid: ${detail}`)
}

function parseEnum<T extends string>(raw: string, accepted: readonly T[], name: string): T {
  const value = raw.trim() as T
  if (!accepted.includes(value)) {
    envError(name, `expected one of ${accepted.join(', ')}, got ${JSON.stringify(raw)}`)
  }
  return value
}

/** Loopback hostnames the https rule exempts — a container probing itself, and
 *  every local development shape. */
function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname.endsWith('.localhost')
  )
}

/**
 * The ENV public URL, held to a stricter rule than the file layer.
 *
 * The file layer is what an operator typed at setup and is deliberately
 * unchanged: a self-hosted `http://box.lan:18787` keeps working. The env layer
 * is what a deployment platform injects, and a platform that can inject a URL
 * can inject an https one — so a plaintext origin here is a misconfiguration
 * worth failing the boot on, not a preference. Loopback is exempt because a
 * container talking to itself has no certificate to present.
 *
 * BARE ORIGIN ONLY. This URL is embedded into join tokens and mobile pairing
 * payloads and then has routes appended to it; a path, query or fragment
 * silently reinterprets every one of them.
 */
function parseEnvPublicUrl(raw: string): string {
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return envError('PODIUM_PUBLIC_URL', `not a valid URL: ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    envError('PODIUM_PUBLIC_URL', 'must start with https:// (or http:// for loopback)')
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    envError('PODIUM_PUBLIC_URL', `must use https:// unless the host is loopback (got ${trimmed})`)
  }
  if (url.search !== '' || url.hash !== '' || (url.pathname !== '' && url.pathname !== '/')) {
    envError(
      'PODIUM_PUBLIC_URL',
      `must be a bare origin with no path, query or fragment (got ${trimmed})`,
    )
  }
  return url.origin
}

/**
 * The origin the web UI is served from, when it is not this server.
 *
 * HTTPS ONLY, and unlike the public URL there is no loopback exemption: an
 * `appUrl` exists precisely because the UI is on a DIFFERENT site from the API,
 * which means a real browser doing real cross-site requests, which means a
 * secure context. A self-hoster whose UI is this server does not set this key at
 * all.
 *
 * Bare origin, because it is advertised to clients that append their own routes
 * to it — the same reason `publicUrl` is.
 */
function parseAppUrl(raw: string, name: string): string {
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return envError(name, `not a valid URL: ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'https:') {
    envError(name, `must be an https:// origin (got ${trimmed})`)
  }
  if (url.search !== '' || url.hash !== '' || (url.pathname !== '' && url.pathname !== '/')) {
    envError(name, `must be a bare origin with no path, query or fragment (got ${trimmed})`)
  }
  return url.origin
}

/**
 * The registrable domain, APPROXIMATED as the last two labels.
 *
 * Deliberately not a public-suffix list. What this guards is a coarse mistake —
 * an `appUrl` pointing at a site nothing about this deployment relates to — and
 * the precise answer is already available by other means: an operator whose
 * setup genuinely spans two registrable domains states the second one in
 * `allowedOrigins`, which is the explicit list that decides trust anyway. A PSL
 * here would make the approximation stricter without making the DECISION any
 * different, because the escape hatch is the same either way.
 */
function registrableDomain(hostname: string): string {
  const labels = hostname.toLowerCase().split('.')
  return labels.slice(-2).join('.')
}

/**
 * A comma-separated origin allowlist.
 *
 * Every entry must be EXACTLY an origin — scheme, host, optional port, nothing
 * else — so that the `origin === entry` comparison downstream cannot be widened
 * by a stray path, and so a wildcard cannot arrive disguised as a hostname.
 * Duplicates are dropped, first occurrence wins, order is preserved.
 */
function parseAllowedOrigins(raw: string, name: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw.split(',').map((part) => part.trim())) {
    if (entry === '') continue
    let url: URL
    try {
      url = new URL(entry)
    } catch {
      return envError(name, `${JSON.stringify(entry)} is not a valid origin`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      envError(name, `${JSON.stringify(entry)} must use http:// or https://`)
    }
    if (url.hostname === '' || url.hostname.includes('*')) {
      envError(name, `${JSON.stringify(entry)} must name a host and may not use a wildcard`)
    }
    if (url.origin !== entry.replace(/\/$/, '')) {
      envError(
        name,
        `${JSON.stringify(entry)} must be a bare origin with no path, query or fragment`,
      )
    }
    if (seen.has(url.origin)) continue
    seen.add(url.origin)
    out.push(url.origin)
  }
  return out
}

/** The agent HOME root when neither env nor config names one. Shared by
 *  `resolveAgentHomeDir` and the layer table so the two cannot disagree. */
function defaultAgentHome(env: EnvSource, home: string): string {
  return resolveInstanceId(env) === 'default'
    ? home
    : join(instanceStateDir(resolveInstanceId(env), env, home), 'agent-home')
}

/**
 * Per-key layer readers. `env` and `file` return `undefined` for "this layer has
 * nothing to say"; `default` always answers.
 *
 * `default` takes the env source because two defaults are themselves
 * env-derived — the per-instance port block and the agent home root both follow
 * `PODIUM_INSTANCE`. That is precedence WITHIN the default layer, not a second
 * env layer, and `resolveSetting` reports those as `default` accordingly.
 */
function telemetryOverride(env: EnvSource): 'off' | undefined {
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase()
  return dnt === '1' || dnt === 'true' || env.PODIUM_TELEMETRY?.trim().toLowerCase() === 'off'
    ? 'off'
    : undefined
}

const LAYERED_READERS: {
  [K in LayeredKey]: {
    env(env: EnvSource): LayeredValues[K] | undefined
    file(config: PodiumConfig): LayeredValues[K] | undefined
    default(env: EnvSource): LayeredValues[K]
  }
} = {
  port: {
    env: (env) => Number(env.PODIUM_PORT) || undefined,
    file: (config) => config.port || undefined,
    default: (env) => defaultInstancePorts(resolveInstanceId(env)).server,
  },
  hookPort: {
    env: (env) => Number(env.PODIUM_HOOK_PORT) || undefined,
    file: (config) => config.hookPort || undefined,
    default: (env) => defaultInstancePorts(resolveInstanceId(env)).hook,
  },
  agentRelayPort: {
    env: (env) => Number(env.PODIUM_AGENT_RELAY_PORT) || undefined,
    file: (config) => config.agentRelayPort || undefined,
    default: (env) => defaultInstancePorts(resolveInstanceId(env)).agentRelay,
  },
  agentHome: {
    env: (env) => env.PODIUM_AGENT_HOME || undefined,
    file: (config) => config.agentHome || undefined,
    default: (env) => defaultAgentHome(env, env.HOME || homedir()),
  },
  updateChannel: {
    env: (env) => env.PODIUM_UPDATE_CHANNEL as FleetUpdateChannel | undefined,
    file: (config) => config.updateChannel,
    default: () => 'stable',
  },
  updateFeed: {
    env: (env) => env.PODIUM_UPDATE_FEED,
    file: (config) => config.updateFeed,
    default: () => undefined,
  },
  updateFeedPolling: {
    env: (env) =>
      env.PODIUM_UPDATE_FEED_POLLING === undefined
        ? undefined
        : parseEnum(
            env.PODIUM_UPDATE_FEED_POLLING,
            ['on', 'off'] as const,
            'PODIUM_UPDATE_FEED_POLLING',
          ) === 'on',
    file: (config) => config.updateFeedPolling,
    default: () => true,
  },
  mode: {
    env: (env) =>
      env.PODIUM_MODE === undefined
        ? undefined
        : parseEnum(env.PODIUM_MODE, PodiumMode.options, 'PODIUM_MODE'),
    file: (config) => config.mode,
    default: () => undefined,
  },
  publicUrl: {
    env: (env) =>
      env.PODIUM_PUBLIC_URL === undefined ? undefined : parseEnvPublicUrl(env.PODIUM_PUBLIC_URL),
    file: (config) => config.publicUrl,
    default: () => undefined,
  },
  appUrl: {
    env: (env) =>
      env.PODIUM_APP_URL === undefined
        ? undefined
        : parseAppUrl(env.PODIUM_APP_URL, 'PODIUM_APP_URL'),
    file: (config) =>
      config.appUrl === undefined ? undefined : parseAppUrl(config.appUrl, 'appUrl'),
    default: () => undefined,
  },
  allowedOrigins: {
    env: (env) =>
      env.PODIUM_ALLOWED_ORIGINS === undefined
        ? undefined
        : parseAllowedOrigins(env.PODIUM_ALLOWED_ORIGINS, 'PODIUM_ALLOWED_ORIGINS'),
    file: (config) =>
      config.allowedOrigins === undefined
        ? undefined
        : parseAllowedOrigins(config.allowedOrigins.join(','), 'allowedOrigins'),
    default: () => [],
  },
  updateScope: {
    env: (env) =>
      env.PODIUM_UPDATE_SCOPE === undefined
        ? undefined
        : parseEnum(env.PODIUM_UPDATE_SCOPE, ['all', 'fleet-only'] as const, 'PODIUM_UPDATE_SCOPE'),
    file: (config) => config.updateScope,
    default: () => 'all',
  },
  telemetryInstallId: {
    env: () => undefined,
    file: (config) => config.telemetry?.installId,
    default: () => undefined,
  },
  telemetrySince: {
    env: () => undefined,
    file: (config) => config.telemetry?.since,
    default: () => undefined,
  },
  authOpenMode: {
    env: () => undefined,
    file: (config) => config.auth?.openMode,
    default: () => false,
  },
  telemetryUsage: {
    env: (env) => telemetryOverride(env),
    file: (config) => config.telemetry?.usage,
    default: () => 'absent',
  },
  telemetryCrash: {
    env: (env) => telemetryOverride(env),
    file: (config) => config.telemetry?.crash,
    default: () => 'absent',
  },
  transcriptLake: {
    env: (env) =>
      env.PODIUM_TRANSCRIPT_LAKE === undefined
        ? undefined
        : parseEnum(env.PODIUM_TRANSCRIPT_LAKE, ['on', 'off'] as const, 'PODIUM_TRANSCRIPT_LAKE'),
    file: (config) => config.transcriptLake,
    default: () => 'on',
  },
  connectEnabled: {
    env: (env) =>
      env.PODIUM_CONNECT === undefined
        ? undefined
        : parseEnum(env.PODIUM_CONNECT, ['on', 'off'] as const, 'PODIUM_CONNECT') === 'on',
    file: (config) => config.connect?.enabled,
    default: () => true,
  },
  connectBaseUrl: {
    env: (env) =>
      env.PODIUM_CONNECT_URL === undefined
        ? undefined
        : parseConnectBaseUrl(env.PODIUM_CONNECT_URL, 'PODIUM_CONNECT_URL'),
    file: (config) =>
      config.connect?.baseUrl === undefined
        ? undefined
        : parseConnectBaseUrl(config.connect.baseUrl, 'connect.baseUrl'),
    default: () => DEFAULT_CONNECT_BASE_URL,
  },
  connectProbeKeys: {
    env: (env) =>
      env.PODIUM_CONNECT_PROBE_KEYS === undefined
        ? undefined
        : parseProbeKeys(env.PODIUM_CONNECT_PROBE_KEYS.split(','), 'PODIUM_CONNECT_PROBE_KEYS'),
    file: (config) =>
      config.connect?.trustedProbeKeys === undefined
        ? undefined
        : parseProbeKeys(config.connect.trustedProbeKeys, 'connect.trustedProbeKeys'),
    default: () => [],
  },
}

export const DEFAULT_CONNECT_BASE_URL = 'https://connect.podium.do'

/** An https origin (http only on loopback, for a local worker), no path. */
function parseConnectBaseUrl(raw: string, name: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return envError(name, `expected an https origin, got ${JSON.stringify(raw)}`)
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))
  ) {
    return envError(name, `expected an https origin, got ${JSON.stringify(raw)}`)
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username) {
    return envError(name, `expected a bare origin, got ${JSON.stringify(raw)}`)
  }
  return url.origin
}

const WIRE_KEY_RE = /^ed25519:[A-Za-z0-9_-]{43}$/

/** Wire-form keys (`ed25519:<base64url 32 bytes>`); blanks dropped, order kept. */
function parseProbeKeys(raw: readonly string[], name: string): string[] {
  const out: string[] = []
  for (const entry of raw) {
    const key = entry.trim()
    if (!key) continue
    if (!WIRE_KEY_RE.test(key)) {
      envError(name, `expected ed25519:<base64url key>, got ${JSON.stringify(entry)}`)
    }
    if (!out.includes(key)) out.push(key)
  }
  return out
}

/**
 * THE PRECEDENCE RULE: env → config.json → instance settings → built-in default,
 * with provenance from the layer that answered.
 *
 * Every layered accessor in this file is `resolveSetting(key, …).value`, and the
 * server's `instance.provenance` is this function over `LAYERED_KEYS`. There is
 * no second place that decides what wins.
 */
/** Storage scope for every layered key. Bootstrap and operator values have no UI writer. */
export const LAYERED_SCOPES = {
  port: 'bootstrap',
  hookPort: 'bootstrap',
  agentRelayPort: 'bootstrap',
  agentHome: 'bootstrap',
  mode: 'bootstrap',
  publicUrl: 'bootstrap',
  appUrl: 'bootstrap',
  updateFeed: 'operator',
  updateFeedPolling: 'operator',
  allowedOrigins: 'operator',
  updateScope: 'operator',
  connectBaseUrl: 'operator',
  connectProbeKeys: 'operator',
  updateChannel: 'instance',
  transcriptLake: 'instance',
  connectEnabled: 'instance',
  telemetryUsage: 'instance',
  telemetryCrash: 'instance',
  authOpenMode: 'instance',
  telemetryInstallId: 'instance',
  telemetrySince: 'instance',
} as const satisfies Record<LayeredKey, 'bootstrap' | 'operator' | 'instance' | 'member'>

export type LayeredSettings = Partial<LayeredValues>

export function resolveSetting<K extends LayeredKey>(
  key: K,
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
  settings: LayeredSettings = {},
): Resolved<LayeredValue<K>> {
  const reader = LAYERED_READERS[key]
  const fromEnv = reader.env(env)
  if (fromEnv !== undefined) {
    const variable = LAYERED_ENV[key]
    if (variable === undefined) throw new Error(`No environment variable is declared for ${key}`)
    return {
      value: fromEnv as LayeredValue<K>,
      source: 'env',
      env:
        (key === 'telemetryUsage' || key === 'telemetryCrash') &&
        ['1', 'true'].includes(env.DO_NOT_TRACK?.trim().toLowerCase() ?? '')
          ? 'DO_NOT_TRACK'
          : variable,
    }
  }
  const fromFile = reader.file(config)
  if (fromFile !== undefined) return { value: fromFile as LayeredValue<K>, source: 'file' }
  const stored = LAYERED_SCOPES[key] === 'instance' ? settings[key] : undefined
  if (stored !== undefined) return { value: stored, source: 'settings' }
  return { value: reader.default(env) as LayeredValue<K>, source: 'default' }
}

/**
 * DEPLOYMENT MODE: PODIUM_MODE → config.mode → undefined (not yet configured).
 *
 * The key whose absence made a headless boot impossible. `mode` gates the whole
 * data plane through readiness and had no env layer, so a container with a
 * perfectly specified environment and an empty state dir still had to be walked
 * through a setup wizard by a human before it would serve anything.
 */
export function resolveMode(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): PodiumMode | undefined {
  return resolveSetting('mode', config, env).value
}

/**
 * Device-reachable base URL: PODIUM_PUBLIC_URL → config.publicUrl → undefined.
 * The env layer is normalized to a bare origin and must be https unless the host
 * is loopback; the file layer is unchanged — see {@link parseEnvPublicUrl}.
 */
export function resolvePublicUrl(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): string | undefined {
  return resolveSetting('publicUrl', config, env).value
}

/**
 * The origin serving the web UI: PODIUM_APP_URL → config.appUrl → undefined.
 *
 * Undefined is the ordinary self-hosted answer and means "this server serves its
 * own UI"; nothing changes anywhere when it is absent.
 */
export function resolveAppUrl(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): string | undefined {
  return resolveSetting('appUrl', config, env).value
}

/**
 * A UI ON ANOTHER SITE HAS TO BE ONE THIS DEPLOYMENT VOUCHES FOR.
 *
 * Checked across three keys at once, which is why it is a separate assertion
 * rather than part of `appUrl`'s own layer reader: a per-key parser sees one
 * value and this question needs three.
 *
 * The session cookie is host-only on the API origin and `SameSite=Lax`, so a UI
 * on an unrelated site could not log in even if it were advertised — the failure
 * would be a redirect into a page that cannot authenticate, with nothing on
 * screen to explain it. Sharing a registrable domain with `publicUrl` is the
 * common case and needs no ceremony; anything else must appear in
 * `allowedOrigins`, which is where this deployment states cross-site trust
 * explicitly.
 *
 * Throws at boot, before the server listens.
 */
export function assertAppUrlCompatible(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): void {
  const appUrl = resolveAppUrl(config, env)
  if (appUrl === undefined) return
  const publicUrl = resolvePublicUrl(config, env)
  const appHost = new URL(appUrl).hostname
  if (
    publicUrl !== undefined &&
    registrableDomain(new URL(publicUrl).hostname) === registrableDomain(appHost)
  ) {
    return
  }
  if (resolveAllowedOrigins(config, env).includes(appUrl)) return
  throw new Error(
    `${LAYERED_ENV.appUrl} (${appUrl}) is on a different site from the public URL ` +
      `(${publicUrl ?? 'unset'}), so a browser there cannot hold this server's session cookie. ` +
      `List it in ${LAYERED_ENV.allowedOrigins} to say that is deliberate.`,
  )
}

/** Credentialed cross-site origins: PODIUM_ALLOWED_ORIGINS → config.allowedOrigins → [].
 *  A PRESENT but empty variable is a deliberate empty list, not "unset". */
export function resolveAllowedOrigins(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): string[] {
  return resolveSetting('allowedOrigins', config, env).value
}

/** Which machines this instance's updater may replace: PODIUM_UPDATE_SCOPE →
 *  config.updateScope → 'all'. */
export function resolveUpdateScope(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): UpdateScope {
  return resolveSetting('updateScope', config, env).value
}

/** Whether this server publishes its location to Podium Connect:
 *  PODIUM_CONNECT → config.connect.enabled → true. */
export function resolveConnectEnabled(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): boolean {
  return resolveSetting('connectEnabled', config, env).value
}

/** The Connect origin: PODIUM_CONNECT_URL → config.connect.baseUrl →
 *  https://connect.podium.do. */
export function resolveConnectBaseUrl(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): string {
  return resolveSetting('connectBaseUrl', config, env).value
}

/** Extra cloud probe keys `/.well-known/podium` answers, beyond the built-in
 *  Podium Cloud key: PODIUM_CONNECT_PROBE_KEYS → config.connect.trustedProbeKeys → []. */
export function resolveConnectProbeKeys(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): string[] {
  return resolveSetting('connectProbeKeys', config, env).value
}

/**
 * Transcript mirroring: PODIUM_TRANSCRIPT_LAKE → config.transcriptLake →
 * the Settings toggle → 'on'.
 *
 * FOUR LAYERS, and the extra one is the point: this is a choice a user makes in
 * Settings ("mirror transcripts to this server"), which a deployment may
 * override but does not otherwise own. `settings` is the stored toggle —
 * `undefined` when nobody has touched it, which is not the same as `false` and
 * resolves to the built-in `'on'`.
 *
 * The settings value is PASSED IN rather than read here because @podium/runtime
 * has no database; the server reads the row and hands it down.
 */
export function resolveTranscriptLake(
  settings: boolean | undefined,
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): TranscriptLakeMode {
  return resolveTranscriptLakeSetting(settings, config, env).value
}

/** {@link resolveTranscriptLake} with the layer that answered, for the toggle
 *  that has to render itself locked and say by what. */
export function resolveTranscriptLakeSetting(
  settings: boolean | undefined,
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): Resolved<TranscriptLakeMode> {
  return resolveSetting('transcriptLake', config, env, {
    transcriptLake: settings === undefined ? undefined : settings ? 'on' : 'off',
  })
}

/** Where user files live: the state directory, or one S3-compatible bucket. See `config.fileStorage`. */
export type FileStorageConfig =
  | { backend: 'local' }
  | {
      backend: 's3'
      /** A bare https origin (http only on loopback), e.g. `https://<account>.r2.cloudflarestorage.com`. */
      endpoint: string
      bucket: string
      /** `auto` on R2. */
      region: string
      accessKeyId: string
      secretAccessKey: string
    }

/** The file storage variables, by the field each one sets. */
export const FILE_STORAGE_ENV = {
  backend: 'PODIUM_FILE_STORAGE_BACKEND',
  endpoint: 'PODIUM_FILE_STORAGE_ENDPOINT',
  bucket: 'PODIUM_FILE_STORAGE_BUCKET',
  region: 'PODIUM_FILE_STORAGE_REGION',
  accessKeyId: 'PODIUM_FILE_STORAGE_ACCESS_KEY_ID',
  secretAccessKey: 'PODIUM_FILE_STORAGE_SECRET_ACCESS_KEY',
} as const

/** S3 bucket names: 3 to 63 lower-case letters, digits, dots and hyphens. */
const S3_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const S3_REGION = /^[a-z0-9-]+$/

function fileStorageError(detail: string): never {
  throw new Error(`file storage is misconfigured: ${detail}`)
}

function parseFileStorageEndpoint(raw: string, from: string): string {
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return fileStorageError(`${from} is not a valid URL: ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fileStorageError(`${from} must start with https:// (got ${trimmed})`)
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    fileStorageError(`${from} must use https:// unless the host is loopback (got ${trimmed})`)
  }
  if (url.username !== '' || url.password !== '') {
    fileStorageError(`${from} must not carry credentials; use ${FILE_STORAGE_ENV.accessKeyId}`)
  }
  // The bucket is appended as a path (path-style requests), so the endpoint is a bare origin.
  if (url.search !== '' || url.hash !== '' || (url.pathname !== '' && url.pathname !== '/')) {
    fileStorageError(
      `${from} must be a bare origin with no path, query or fragment (got ${trimmed})`,
    )
  }
  return url.origin
}

/**
 * Where user files live: `PODIUM_FILE_STORAGE_*` → `config.fileStorage` → `local`.
 *
 * Each location field (backend, endpoint, bucket, region) takes the variable
 * when it is set and the file otherwise. The key pair is environment-only.
 * Resolved once, at server boot, and every problem fails that boot with a
 * message naming what to set or unset; no secret value is ever quoted.
 *
 * A bucket field or key pair that is set while the backend resolves to `local`
 * is refused rather than ignored: it is a deployment that meant `s3` and would
 * otherwise keep its users' files on a disk it does not keep.
 */
export function resolveFileStorage(
  config: PodiumConfig = loadConfig(),
  env: EnvSource = process.env,
): FileStorageConfig {
  const file = config.fileStorage
  const fromEnv = (field: keyof typeof FILE_STORAGE_ENV): string | undefined => {
    const value = env[FILE_STORAGE_ENV[field]]
    return value === undefined || value.trim() === '' ? undefined : value.trim()
  }
  const rawBackend = fromEnv('backend')
  const backend =
    rawBackend !== undefined
      ? parseEnum(rawBackend, ['local', 's3'] as const, FILE_STORAGE_ENV.backend)
      : (file?.backend ?? 'local')
  const location = (field: 'endpoint' | 'bucket' | 'region') => {
    const value = fromEnv(field)
    if (value !== undefined) return { value, from: FILE_STORAGE_ENV[field] }
    const fileValue = file?.[field]?.trim()
    return fileValue === undefined || fileValue === ''
      ? undefined
      : { value: fileValue, from: `config.fileStorage.${field}` }
  }
  const endpoint = location('endpoint')
  const bucket = location('bucket')
  const region = location('region')
  const accessKeyId = fromEnv('accessKeyId')
  const secretAccessKey = fromEnv('secretAccessKey')
  if (backend === 'local') {
    const stray = [
      endpoint?.from,
      bucket?.from,
      region?.from,
      accessKeyId === undefined ? undefined : FILE_STORAGE_ENV.accessKeyId,
      secretAccessKey === undefined ? undefined : FILE_STORAGE_ENV.secretAccessKey,
    ].filter((name) => name !== undefined)
    if (stray.length > 0) {
      fileStorageError(
        `${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} set but the backend is local; set ${FILE_STORAGE_ENV.backend}=s3 (or config.fileStorage.backend) or unset ${stray.length === 1 ? 'it' : 'them'}`,
      )
    }
    return { backend: 'local' }
  }
  const required = (
    value: { value: string; from: string } | undefined,
    field: 'endpoint' | 'bucket' | 'region',
  ) =>
    value ??
    fileStorageError(
      `the s3 backend needs ${field}: set ${FILE_STORAGE_ENV[field]} or config.fileStorage.${field}`,
    )
  const endpointValue = required(endpoint, 'endpoint')
  const bucketValue = required(bucket, 'bucket')
  const regionValue = required(region, 'region')
  if (!S3_BUCKET.test(bucketValue.value)) {
    fileStorageError(
      `${bucketValue.from} is not an S3 bucket name (3-63 lower-case letters, digits, dots and hyphens): ${JSON.stringify(bucketValue.value)}`,
    )
  }
  if (!S3_REGION.test(regionValue.value)) {
    fileStorageError(
      `${regionValue.from} is not a region (lower-case letters, digits and hyphens, e.g. auto or us-east-1): ${JSON.stringify(regionValue.value)}`,
    )
  }
  const missingKeys = [
    accessKeyId === undefined ? FILE_STORAGE_ENV.accessKeyId : undefined,
    secretAccessKey === undefined ? FILE_STORAGE_ENV.secretAccessKey : undefined,
  ].filter((name) => name !== undefined)
  if (missingKeys.length > 0) {
    fileStorageError(
      `the s3 backend needs its key pair from the environment: set ${missingKeys.join(' and ')}`,
    )
  }
  return {
    backend: 's3',
    endpoint: parseFileStorageEndpoint(endpointValue.value, endpointValue.from),
    bucket: bucketValue.value,
    region: regionValue.value,
    accessKeyId: accessKeyId as string,
    secretAccessKey: secretAccessKey as string,
  }
}

/**
 * The origin a source server publishes for its authenticated development bundle route.
 *
 * The dedicated env override wins over the deployment's durable `publicUrl`. There is
 * deliberately no loopback fallback: one target is advertised to every managed machine, and a
 * loopback URL would send each remote daemon back to itself. Only a bare origin is accepted so
 * appending the tokenized artifact route cannot silently discard or reinterpret a configured path.
 *
 * What it validates is the address as written — see {@link namesThisMachine} for what that
 * settles and what it deliberately leaves to the operator.
 */
export function resolveDevArtifactOrigin(
  config: Pick<PodiumConfig, 'publicUrl'> = loadConfig(),
  env: EnvSource = process.env,
): string | undefined {
  const configured = env.PODIUM_DEV_ARTIFACT_BASE_URL ?? config.publicUrl
  if (configured === undefined) return undefined

  let url: URL
  try {
    url = new URL(configured.trim())
  } catch {
    throw new Error('development artifact origin must be a valid HTTP(S) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('development artifact origin must use http:// or https://')
  }
  if (url.username || url.password) {
    throw new Error('development artifact origin must not contain URL credentials')
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('development artifact origin must not contain a path, query, or fragment')
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (namesThisMachine(hostname)) {
    throw new Error(
      'development artifact origin must not be a loopback or unspecified address; ' +
        'it is published to other machines, which would fetch from themselves',
    )
  }

  return url.origin
}

/**
 * Does this host part name THIS machine wherever it is read — by what the
 * address IS, never by how it is spelled (POD-2229)?
 *
 * WHAT THIS CAN AND CANNOT DECIDE, stated because the previous version's
 * message promised what it never tested. It reads the address; it does not
 * resolve anything. So it is complete for address LITERALS — every way of
 * writing loopback or the unspecified address is caught, IPv4-mapped IPv6
 * included, which the old `startsWith('127.')` denylist could not see — and for
 * the one family of names where being loopback is part of what the name means
 * (RFC 6761's `localhost` and everything under it).
 *
 * It cannot decide an ordinary NAME, and a resolver would not fix that: this is
 * per-machine state, and the answer here is not the answer on the daemon's box.
 * Measured on the host that drove POD-2215: its own public FQDN maps to
 * 127.0.1.1 in `/etc/hosts` — the Debian convention — while being reachable
 * from anywhere else. Refusing on a server-side lookup would therefore reject a
 * correct configuration, which is why this guard says what it checked instead
 * of claiming reachability it has no way to test.
 *
 * The old test also had a false positive to go with its false negative:
 * `127.example.test` is an ordinary hostname that starts with three digits.
 */
function namesThisMachine(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return isLocalIpv6(hostname.slice(1, -1))
  }
  // WHATWG normalises every IPv4 form — `2130706433`, `0x7f000001`, `127.1` —
  // to a dotted quad, so an all-numeric dotted quad here IS an IPv4 literal.
  const octets = hostname.split('.')
  if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet))) return false
  return octets[0] === '127' || hostname === '0.0.0.0'
}

/** `::1`, `::`, and the IPv4-mapped forms of both, as the URL parser writes them. */
function isLocalIpv6(address: string): boolean {
  if (address === '::1' || address === '::') return true
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address)
  if (!mapped) return false
  const high = Number.parseInt(mapped[1] ?? '', 16)
  const low = Number.parseInt(mapped[2] ?? '', 16)
  // ::ffff:7f00:0/104 is 127.0.0.0/8; ::ffff:0:0 is 0.0.0.0.
  return high >> 8 === 0x7f || (high === 0 && low === 0)
}

/** Self-update platform target: PODIUM_UPDATE_TARGET → caller-supplied fallback
 *  (the CLI passes its host-derived os/arch mapping; default keeps the historical
 *  linux-x64 behavior for callers that don't). */
export function resolveUpdateTarget(
  env: EnvSource = process.env,
  fallback = 'linux-x86_64',
): string {
  return env.PODIUM_UPDATE_TARGET ?? fallback
}

/** The headless install dir: PODIUM_HOME (exported by the headless launcher) →
 *  the running binary's own directory. */
export function resolveInstallDir(
  env: EnvSource = process.env,
  execPath: string = process.execPath,
): string {
  return env.PODIUM_HOME ?? dirname(execPath)
}

/** Daemon-injected agent-relay endpoint for a constrained agent process (env-only —
 *  set by apps/daemon per session; never configured by the operator).
 *  PODIUM_NO_RELAY forces "act as operator / not this session" — the escape hatch used
 *  by nested subagent contexts and the hermetic test harness to shed an inherited relay
 *  (so they stop acting as the parent session).
 *  Reads the new name, falling back to the legacy PODIUM_ISSUE_RELAY for one release
 *  (in-flight sessions spawned before the cutover still carry it). */
export function resolveAgentRelay(env: EnvSource = process.env): string | undefined {
  if (env.PODIUM_NO_RELAY) return undefined
  return env.PODIUM_AGENT_RELAY ?? env.PODIUM_ISSUE_RELAY
}

/** Daemon-injected relay endpoint for THIS session, whatever drives it — bound for
 *  shells too, where `resolveAgentRelay()` deliberately reads undefined [POD-1375].
 *
 *  Use this ONLY for commands that are the session talking about ITSELF and carry no
 *  delegate authority (the browser shim's URL open, `podium worktree`). Anything whose
 *  answer depends on WHO is asking — issues, mail, locks, workflows, quota,
 *  offers, workspace claims — must keep reading `resolveAgentRelay()`, so a human in
 *  their own terminal gets the operator path instead of a constrained agent identity.
 *
 *  Falls back to the agent relay (and its legacy alias) so sessions spawned before the
 *  split — whose env carries only the old name — keep working for one release. */
export function resolveSessionRelay(env: EnvSource = process.env): string | undefined {
  if (env.PODIUM_NO_RELAY) return undefined
  return env.PODIUM_SESSION_RELAY ?? env.PODIUM_AGENT_RELAY ?? env.PODIUM_ISSUE_RELAY
}

/**
 * How this process is being supervised, for the run-registry record: NOTIFY_SOCKET ⇒
 * a systemd Type=notify unit; PODIUM_RUN_MODE=detached ⇒ the setup detached-spawn;
 * otherwise a plain foreground run (desktop sidecar, dev).
 */
export function resolveRunRecordMode(
  env: EnvSource = process.env,
): 'systemd' | 'detached' | 'foreground' {
  return env.NOTIFY_SOCKET
    ? 'systemd'
    : env.PODIUM_RUN_MODE === 'detached'
      ? 'detached'
      : 'foreground'
}

/**
 * Set by the parent on every child it spawns (see `spawnChild` in
 * ./parent-process): the logging mode the PARENT resolved for itself, stated
 * explicitly because the child cannot re-derive it.
 *
 * The child's environment has had `NOTIFY_SOCKET` deleted — only the parent may
 * pet the systemd watchdog — and that deletion used to answer a second, unrelated
 * question by accident: every child under systemd resolved `foreground` and wrote
 * pretty console text into journald, beside a parent writing NDJSON (POD-3177).
 * The child's stdio IS the parent's (`childStdio` returns `inherit` under
 * systemd), so its sink has to follow the parent's mode rather than the child's
 * own reading of an env the parent deliberately truncated.
 */
export const LOGGING_MODE_ENV = 'PODIUM_LOGGING_MODE'

/**
 * WHICH SINK this process's records go to, as opposed to how it is supervised.
 *
 * The two questions usually have one answer, and `resolveRunRecordMode` is it.
 * The desktop sidecar is the exception: the shell spawns `podium --takeover` as
 * a plain child and inherits stdio it never captures, so "foreground" is the
 * truth about its supervision and a lie about its console — a Finder-launched
 * .app's stdout goes nowhere, and the pretty sink wrote every record into it.
 * `PODIUM_DESKTOP_SUPERVISED` (set in apps/desktop/src-tauri/src/main.rs) is how
 * that process says so, and it takes the rotating file instead.
 *
 * NOTIFY_SOCKET still wins: a sidecar under systemd is journald's, and writing
 * a file as well is the double-writing @podium/runtime/logging exists to avoid.
 *
 * `PODIUM_LOGGING_MODE` wins over BOTH, because it is the only one of the three
 * that answers THIS question rather than being evidence about a different one: a
 * supervising parent states the mode outright for a child whose env it has
 * edited. Only a valid value is honoured — a typo falls through to the evidence
 * instead of silently pinning `foreground`.
 *
 * `honourParentDeclaration: false` is for a process that inherited the variable
 * without being the child it was set for. Env travels down the whole tree, and
 * an agent's `podium issue …` under the daemon is a grandchild whose stdout is
 * its OWN output: taking the systemd sink there would move the CLI's warnings
 * from the console onto the stdout a caller parses.
 */
export function resolveLoggingMode(
  env: EnvSource = process.env,
  options: { honourParentDeclaration?: boolean } = {},
): 'systemd' | 'detached' | 'foreground' {
  const declared = options.honourParentDeclaration === false ? undefined : env[LOGGING_MODE_ENV]
  if (declared === 'systemd' || declared === 'detached' || declared === 'foreground') {
    return declared
  }
  const supervised = resolveRunRecordMode(env)
  if (supervised === 'foreground' && env.PODIUM_DESKTOP_SUPERVISED === '1') return 'detached'
  return supervised
}

// ---------------------------------------------------------------------------
// SERVER PROCESS ROLES (POD-7332; POD-6954 design 4.1 and 4.12)
// ---------------------------------------------------------------------------

/**
 * The parts one server binary can run. `api` serves HTTP from the database and holds no
 * session object; `machine` holds the live traffic: the client request socket (`/client`)
 * and the daemon links (`/daemon`, `/machine`); `sync` is the Sync process, which only
 * pushes saved changes to client apps over `/feed` and never writes (POD-7766); `worker`
 * runs background jobs. No process runs `api` and `machine` together (POD-8168): a hosted
 * deployment runs pools that each name theirs, and a self-hosted server (named by no list)
 * runs `api` itself and the machine role, Sync and the background worker in child processes
 * of its own. Migrating the database is not a role: it is the `podium server migrate` deploy
 * step.
 *
 * Until POD-7766 `sync` named what `machine` names now. A list that still says `sync` with
 * another role is refused (see {@link parseServerProcessRoles}), so a deployment that kept
 * the old name cannot come up without its daemon links.
 */
export const SERVER_PROCESS_ROLES = ['api', 'sync', 'machine', 'worker'] as const
export type ServerProcessRole = (typeof SERVER_PROCESS_ROLES)[number]

/**
 * What a process named by no role list runs ITSELF: the self-hosted server's parent. It serves
 * the HTTP app (`api`) and supervises the background worker child (`worker`); the machine role
 * and Sync run in child processes of their own (POD-8168, POD-7767).
 */
export const DEFAULT_SERVER_PROCESS_ROLES: readonly ServerProcessRole[] = ['api', 'worker']

/**
 * The refusal of a list that names `api` and `machine` together (POD-8168): an api process
 * never holds a workspace's session objects, on hosted and on self-hosted alike.
 */
export function apiWithMachineRefusal(source: string): string {
  return (
    `${source}: the 'api' and 'machine' roles never run in one process. Run them in separate ` +
    `processes (a hosted deployment's pools), or name no role list: a self-hosted server runs ` +
    `'api' itself and the machine role in a child process of its own`
  )
}

/** The variable a process names its roles in: a comma-separated list. */
export const SERVER_ROLES_ENV = 'PODIUM_SERVER_ROLES'

/**
 * Parse a list of role names: `"api,machine"` or `['api', 'machine']`. An unknown name, an
 * empty list, or `sync` together with any other role throws, naming what is accepted: a
 * process that runs less than it was asked to must not boot.
 */
export function parseServerProcessRoles(
  raw: string | readonly string[],
  source = SERVER_ROLES_ENV,
): ReadonlySet<ServerProcessRole> {
  const names = (typeof raw === 'string' ? raw.split(',') : raw)
    .map((name) => name.trim())
    .filter((name) => name !== '')
  const accepted = SERVER_PROCESS_ROLES.join(', ')
  if (names.length === 0) throw new Error(`${source} names no server role; accepted: ${accepted}`)
  const roles = new Set<ServerProcessRole>()
  for (const name of names) {
    if (!(SERVER_PROCESS_ROLES as readonly string[]).includes(name)) {
      throw new Error(`${source}: unknown server role '${name}'; accepted: ${accepted}`)
    }
    roles.add(name as ServerProcessRole)
  }
  if (roles.has('sync') && roles.size > 1) {
    throw new Error(
      `${source}: the 'sync' role runs alone, as a process of its own (the Sync process); ` +
        `the client request socket and the daemon links it named before are the 'machine' ` +
        `role now: name 'machine' instead of 'sync' in this list, and run 'sync' by itself`,
    )
  }
  if (roles.has('api') && roles.has('machine')) throw new Error(apiWithMachineRefusal(source))
  return roles
}

/** Whether `roles` is the Sync process's: `sync`, alone (the parse refuses it with others). */
export function isSyncProcess(roles: ReadonlySet<ServerProcessRole>): boolean {
  return roles.has('sync')
}

/**
 * THE ROLES THIS SERVER PROCESS RUNS: the composition root's explicit list
 * (`startServer({ roles })`, which `podium server --roles` fills), else
 * PODIUM_SERVER_ROLES, else {@link DEFAULT_SERVER_PROCESS_ROLES}.
 *
 * Deliberately not a `config.json` key: a role belongs to a process, and every
 * process of an instance reads the same file. Self-hosted names nothing: its parent runs
 * `api` and `worker`, and starts the machine role as a child process (POD-8168).
 */
export function resolveServerProcessRoles(
  explicit: string | readonly string[] | undefined,
  env: EnvSource = process.env,
): ReadonlySet<ServerProcessRole> {
  if (explicit !== undefined) return parseServerProcessRoles(explicit, 'server roles')
  const fromEnv = env[SERVER_ROLES_ENV]
  if (fromEnv !== undefined && fromEnv.trim() !== '') return parseServerProcessRoles(fromEnv)
  return new Set(DEFAULT_SERVER_PROCESS_ROLES)
}
