import { readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  AcceptedCredential,
  AgentQuotaWire,
  AgentState,
  HarnessRef,
  ResumeRef,
  SandboxLoginWay,
  SessionId,
  TranscriptItem,
} from '@podium/model'
import type {
  AgentInstruction,
  AgentObservation,
  AgentObservationAck,
  BuiltinHarnessKind,
  ObservationProvider,
  PortableCredentialKind,
  ProviderCursor,
  ProviderRebindAck,
  QuotaHistorySampleWire,
  SessionObservationCheckpointV1,
} from '@podium/protocol'
import type { CausalEnvelope } from '@podium/protocol/daemon'
import type { HarnessContextSection } from './context-types.js'
import { canonicalDriverIdOf, RETIRED_DRIVER_IDS } from './driver-alias.js'
import type { HarnessContext } from './harness-context-types.js'
import type { PostureSection } from './posture-types.js'
import type {
  Declared,
  OpencodeMessagePartRow,
  SqliteTranscriptLocator,
  StatTick,
  TranscriptColorReader,
  TranscriptRecordMapper,
  TranscriptRuntimeReader,
} from './transcript-types.js'
import { supported, unsupported } from './transcript-types.js'

export type {
  Declared,
  SqliteTranscriptLocator,
} from './transcript-types.js'
export { declaredValue, supported, unsupported } from './transcript-types.js'

import type { StatusReducer } from './adapters/claude-code/status.js'
import type {
  AgentStateEventSource,
  AgentStateProvider,
  ProviderAgentStateEvent,
} from './agent-state/types.js'
import type { HarnessCatalogData, HarnessDescriptorData } from './descriptor-types.js'
import type { ConversationProvider } from './discovery/types.js'
import type { UsageFileScan, UsageScanCache } from './usage-records.js'

/** The harness kinds — every AgentKind except 'shell' (a shell is spawned by the
 *  daemon directly; it has no CLI conventions, transcript, or observers).
 *  @deprecated Prefer `BuiltinHarnessKind` (@podium/protocol) — same type, and
 *  the name says WHY it is closed: registry totality. Retained so POD-398/399
 *  can retire the last call sites without a wide rename in this leaf. */
export type HarnessKind = BuiltinHarnessKind

// ---------------------------------------------------------------------------
// Incremental completeness (POD-303).
// ---------------------------------------------------------------------------

// `Declared<T>` and its constructors live in the mechanism-free
// `transcript-types.js` leaf (re-exported above) so the Store and the adapters
// share one definition without either importing the other.

/**
 * Placeholder decline reasons the registry check refuses (POD-4474, spec §5:
 * "an empty reason fails the registry check"; §8: "invites declined('n/a')").
 *
 * Compared against the WHOLE reason after trim + lowercase — a reason that
 * merely MENTIONS one of these words ("no todo endpoint yet") is fine; a
 * reason that IS one of them is a placeholder, not a reason. Keep this list
 * short and exact: every entry must be something a reviewer would accept as
 * proof the author wrote nothing.
 */
export const DECLINED_REASON_DENYLIST: readonly string[] = ['n/a', 'na', 'todo', 'tbd', 'tba']

/** A decline reason the registry check accepts: non-empty and not a placeholder. */
export function declinedReasonIsValid(reason: string): boolean {
  const normalized = reason.trim().toLowerCase()
  return normalized.length > 0 && !DECLINED_REASON_DENYLIST.includes(normalized)
}

/**
 * The keys of `T` whose values are Declared sections (POD-4518).
 *
 * COMPUTED from the type, never hand-listed: a `Record<DeclaredKeys<T>, …>`
 * over a container is incomplete the moment a `Declared<…>` field is added to
 * that container, so the omission fails `tsc` at the definition site instead
 * of silently skipping the new section. Value shapes stay the containers'
 * own business — readers index `container[key]` as `Declared<unknown>` and
 * never constrain what a section declares.
 */
export type DeclaredKeys<T> = {
  // `-?` and `Exclude<…, undefined>` are load-bearing, not tidy: a homomorphic
  // mapped type keeps `?` from optional members (`serverAlternatives?`,
  // `secretEnvVar?`, …), so without `-?` each optional member contributes an
  // `undefined` to the union and the `Record` key constraint fails. `Exclude`
  // keeps an OPTIONAL `Declared<…>` member counted as declared rather than
  // dropped via its `| undefined`.
  [K in keyof T]-?: Exclude<T[K], undefined> extends Declared<unknown> ? K : never
}[keyof T]

// ---------------------------------------------------------------------------
// Launch (interactive PTY spawn) — the agentLaunchCommand axis.
// ---------------------------------------------------------------------------

export interface HarnessLaunchOptions {
  /** Working directory the agent runs in (a project or worktree path). */
  cwd: string
  /**
   * The session's harness context (POD-6536): the account home and the account
   * environment an adapter reads for per-session state selectors or inline
   * configuration. Required: an adapter never falls back to the daemon's own
   * `homedir()` or `process.env`.
   */
  harnessContext: HarnessContext
  /** Stable Podium row identity for this interactive launch. Harnesses may use
   *  it for runtime correlation or instance-scoped state selectors; it is not a native resume id. */
  podiumSessionId?: SessionId
  /** Present to resume an existing on-disk conversation; absent to start fresh. */
  resume?: ResumeRef
  /** A caller-chosen native id for a NEW conversation (capabilities.newSessionIdFlag).
   *  Mutually exclusive with `resume`: it names the session the CLI is about to
   *  create, so the host knows the native id — and its transcript path — from the
   *  spawn instead of discovering it after the first turn. [POD-386] */
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  newSessionId?: string
  /** Model override from settings; absent (or 'auto') = the CLI's own default. */
  model?: string
  /** Reasoning-effort override; absent (or 'auto') = the CLI's own default. */
  effort?: string
  /** A first prompt handed as a trailing positional argv token where the CLI
   *  supports it (capabilities.argvPrompt); ignored otherwise. Adapters MUST
   *  emit it through `promptArgv`, which guards the `--` boundary so an
   *  option-like prompt is not parsed as a flag. */
  initialPrompt?: string
  /** Attributed machine-authored context. The adapter must keep this out of the
   * visible user turn and use its harness-native instruction/rules channel. */
  instructions?: AgentInstruction[]
  /** The session's tool mounts (POD-7776) as MCP configuration JSON
   *  (`{ mcpServers: { <name>: { type: 'http', url, headers } } }`). Each adapter whose manifest
   *  takes MCP servers renders it its own way; the headers can hold a secret. */
  mcpConfig?: string
  /** Daemon-local directory available for adapters whose hidden channel is
   * file-backed (OpenCode inline config and Cursor rule plugins). */
  runtimeDir?: string
  /** The session env (`spec.env`), which the child gets above the context's
   * env, supplied so file/config transports can merge with an existing
   * harness-specific inline configuration. */
  env?: Record<string, string>
}

export interface LaunchFile {
  path: string
  contents: string
}

/**
 * What an adapter's launch declares: argv WITHOUT a command (POD-6536, design
 * §3.4). Which executable runs it is the harness context's answer, and only
 * `harnessCommand(context, argv)` pairs the two into a launchable
 * `BoundCommand`.
 */
export interface LaunchArgv {
  /** Never set: an adapter cannot name the binary (see above). */
  cmd?: never
  args: string[]
  cwd: string
  env?: Record<string, string>
  files?: LaunchFile[]
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

export interface HarnessExecOptions {
  runtimeDir?: string
  prompt: string
  model?: string
  /** Provider-specific reasoning/effort variant (OpenCode uses --variant). */
  effort?: string
  systemPrompt?: string
  /** Path to a written MCP config JSON (Claude `--mcp-config`). */
  mcpConfigPath?: string
  /** The raw MCP config JSON ({ mcpServers: { name: { url, headers } } }). */
  mcpConfig?: string
}

/** A one-shot exec's argv, without a command (see {@link LaunchArgv}). */
export interface HarnessExecArgv {
  files?: LaunchFile[]
  cmd?: never
  args: string[]
  /** Delivered on the child's stdin (then EOF) — Claude's headless prompt path. */
  stdin?: string
  /** Extra env for the child (merged over process.env). Codex passes the MCP
   *  bearer token here via `bearer_token_env_var` rather than argv (POD-1021). */
  env?: Record<string, string>
}

// ---------------------------------------------------------------------------
// Machine inventory — install and login discovery.
// ---------------------------------------------------------------------------

/** Best-effort native login state for one harness on one machine. `account` is
 * a safe, human-facing label only (never a token or raw credential). */
export interface LoginIdentity {
  fingerprint: string
  email?: string
  /** UNBRANDED BY DECISION: a provider account id, not a server-minted Podium AccountId. */
  providerAccountId?: string
}

export interface PortableCredential {
  files: readonly string[]
  compareFreshness(a: string, b: string): -1 | 0 | 1 | null
}

export interface HarnessLogin {
  state: 'in' | 'out' | 'unknown'
  account?: string
  identity?: LoginIdentity
  freshness?: number
}

export type HarnessEnvironment = Readonly<Record<string, string | undefined>>

/**
 * WHERE ONE HARNESS KEEPS ITS STATE for one (home, environment) pair
 * (POD-6532, docs/design/harness-access-contract.md §3.2). Absolute folders.
 *
 * `state` is the harness's own root; the optional folders are filled only
 * where the adapter reads or writes that kind of file today. Every folder is
 * derived by the adapter's {@link AgentManifest.roots} rule, never by a caller,
 * so launch, hooks, observation, usage and credentials cannot disagree.
 */
export interface HarnessRoots {
  /** The harness's own state root (`CODEX_HOME`, `~/.claude`, …). */
  state: string
  /** Configuration files the harness reads (`config.toml`, `settings.json`). */
  config?: string
  /** The folder holding its credential file (`auth.json`, `.credentials.json`). */
  credentials?: string
  /** Root of its native transcript store. */
  transcripts?: string
  /** Dedicated folder for tool output files when they live apart from the transcript. */
  toolOutput?: string
  /** Where its global hook declarations live. */
  hooks?: string
}

/**
 * THE ONE ROOT RULE (POD-6532): a non-blank selector wins, otherwise the
 * default folder under `home`. The same precedence the credential layouts'
 * `homeEnvVar` already uses ({@link resolveCredentialFilePath}), so a
 * credential file and its state root can never resolve to different folders.
 */
export function selectedRoot(
  env: HarnessEnvironment,
  selector: string,
  home: string,
  defaultDir: string,
): string {
  return env[selector]?.trim() || join(home, defaultDir)
}

/**
 * The way a harness gets signed in in a cloud sandbox when the session names no credential of
 * the vault (POD-9336):
 *
 * - `access-token`: the vendor's refresh token works once, so a second copy of it would sign one
 *   of the two machines out. The sandbox gets the login WITHOUT its refresh token: it can use the
 *   account until the access token ends and can never renew it. Podium brings the next one.
 * - `keys`: the login file holds API keys beside rotating logins; only the keys are copied.
 * - `sign-in`: nothing is copied. The person signs in inside the sandbox, which is a login of its
 *   own at the vendor.
 *
 * `access-token` and `keys` need the credentials section's `sandboxCopy`.
 */
export interface SandboxLoginRule {
  readonly way: SandboxLoginWay
  /** The evidence, for the reader of this declaration. */
  readonly why: string
  /** The harness also runs with no login at all, so a start never waits for a sign-in. */
  readonly runsWithoutLogin?: true
}

/** A login as a sandbox may hold it: never with a refresh token in it. */
export interface SandboxCopy {
  readonly contents: string
  /** When the access token in it ends (epoch ms); absent: it does not end. */
  readonly expiresAt?: number
}

/** How a login file becomes a sandbox's copy (POD-9336). Pure: contents in, contents out. */
export interface SandboxCopyDeclaration {
  /** The declared file it is made from and installed as. */
  readonly kind: PortableCredentialKind
  /**
   * The copy of `contents`, built from the fields it needs (never by deleting some), so a field a
   * vendor adds later stays behind. `undefined`: the file holds nothing a sandbox may have.
   */
  project(contents: string): SandboxCopy | undefined
  /** Whether `contents` is such a copy: it holds no refresh token, so Podium may replace it. */
  isCopy(contents: string): boolean
  /** Put a new copy into a file that exists; absent: the copy replaces another copy. */
  merge?(current: string, copy: string): string
  /** A second declared file that names the account; its projection is merged over the local one. */
  readonly account?: {
    readonly kind: PortableCredentialKind
    project(contents: string): Record<string, unknown> | undefined
  }
}

/** Complete, bounded output from a non-interactive native login probe. */
export interface LoginCommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
  readonly signal?: string
  readonly timedOut: boolean
  /** Bounded OS/runtime category such as ENOENT or ERR_CHILD_PROCESS_STDIO_MAXBUFFER. */
  readonly errorCode?: string
}

export type LoginCommandDecision =
  | { readonly kind: 'determined'; readonly login: HarnessLogin }
  | { readonly kind: 'fallback' }
  | { readonly kind: 'unknown'; readonly reason: string }

export interface HarnessLoginCommandProbe {
  readonly args: readonly string[]
  readonly timeoutMs: number
  classify(result: LoginCommandResult): LoginCommandDecision
}

export interface HarnessExecutableDeclaration {
  /** Bare executable names in PATH precedence order. */
  names: readonly string[]
  /** Harness-owned locations outside generic command-environment fallbacks. */
  fallbackCandidates?: (machineHome: string) => readonly string[]
  versionArgs: readonly string[]
  /** Optional stronger identity probe for ambiguous executable names. */
  identityProbe?: {
    args: readonly string[]
    accepts(output: string): boolean
  }
}

export interface SandboxSetupRule {
  /** Relative to the account HOME. Managed installs can place this tree elsewhere. */
  readonly root: string
  readonly managedRoot?: string
  readonly instructions?: readonly string[]
  readonly markdown?: readonly string[]
  /** Only skills, commands and agents inside a plugin, never its entry point. */
  readonly plugins?: readonly string[]
  /** Custom agents with a standalone, filtered TOML definition. */
  readonly agentToml?: { directory: string; keys: readonly string[] }
  /** Files shared between harnesses, relative to HOME even with a managed install. */
  readonly shared?: readonly string[]
  readonly settings?: Readonly<
    Record<
      string,
      {
        readonly keys?: readonly string[]
        readonly mcp?: string
        readonly parse?: (text: string) => unknown
      }
    >
  >
}

export interface HarnessInventory {
  executable: HarnessExecutableDeclaration
  /** Read-only local credential/profile detection. Uneven support is explicit. */
  detectLogin(homeDir: string, env: HarnessEnvironment): HarnessLogin
  /** Authoritative native login probe. Local detection is only its compatibility fallback. */
  loginCommandProbe: Declared<HarnessLoginCommandProbe>
  /** Native interactive authentication entry point. The daemon launches this in
   * a PTY; the server and browser never encode provider OAuth behavior. */
  loginCommand: Declared<{ cmd?: never; args: readonly string[] }>
  loginIdentity: Declared<(homeDir: string, env?: HarnessEnvironment) => LoginIdentity | undefined>
  portableCredential: Declared<PortableCredential>
  /**
   * HOW THIS HARNESS GETS SIGNED IN IN A CLOUD SANDBOX (docs/design/cloud-sandboxes.md 3.7;
   * POD-9336). Every harness declares it: the rule that a sandbox never signs a person's own
   * machine out is decided here, per vendor, and nowhere else.
   */
  sandboxLogin: SandboxLoginRule
  /** Only the named parts of the person's home may travel to a sandbox. */
  sandboxSetup: SandboxSetupRule
  /**
   * Env vars that OVERRIDE this CLI's stored login — the ones a spawn must not
   * let the child inherit (POD-2296).
   *
   * Every harness reference in `docs/agent-harness-reference/` records the same
   * hazard in its own vocabulary: a provider credential in the environment wins
   * over the account `<cli> login` stored on disk. Inherited, that is invisible
   * — the session runs, answers, and bills an account the operator never chose,
   * while Podium's own login readout still names the one on disk. Measured on
   * Claude Code 2.1.224: the SAME home holding a `max` subscription credential
   * reports `subscriptionType: null, apiKeySource: ANTHROPIC_API_KEY` and prints
   * "API Usage Billing" once `ANTHROPIC_API_KEY` is in the environment.
   *
   * SCOPE — credentials that select a different ACCOUNT, nothing else. Not org
   * selectors (`OPENAI_ORGANIZATION`), not endpoint or provider redirects
   * (`CLAUDE_CODE_USE_BEDROCK`, `CODEX_API_BASE`): those change where a session
   * runs, which an operator may set deliberately for a whole machine, and
   * removing them would silently undo that choice. Not `CLAUDE_CODE_OAUTH_TOKEN`
   * either — it is a SUBSCRIPTION credential, the documented way to log a
   * headless box in at all, so stripping it would leave such a machine with no
   * login rather than the right one.
   *
   * Empty array = this harness has no such variable (declare it, don't omit it).
   */
  foreignCredentialEnv: readonly string[]
  /**
   * The credential types this harness accepts and how each one is delivered
   * (credential management spec §5). Whether a credential can be used for a
   * session is the match between its type and these lines; a pairing not
   * declared here cannot be selected.
   *
   * Only types this harness can already run on today. A harness's own login
   * that is none of the registry's types gets no line and stays "no
   * credential". Empty array = it accepts none (declare it, don't omit it).
   */
  accepts: readonly AcceptedCredential[]
  /**
   * What a launch sets so the commands the agent runs do not inherit the
   * delivered credential, where the harness documents such a switch. It
   * prevents accidents; it is not a barrier (spec §14). Absent: no switch.
   */
  hideFromCommands?: HideFromCommands
  /**
   * The harness's own answer to "which login are you on", read with a
   * session's exact environment after it started (credential management §9
   * "Launching"). Absent: the harness has no such command, and a session on it
   * reports `unknown`.
   */
  authStatusProbe?: HarnessAuthStatusProbe
  /**
   * The harness's own sign-out, run in a Podium home before the home is
   * deleted (credential management §8 "cleanup"). Never run in the harness's
   * own directory. Absent: the harness has no sign-out command.
   */
  signOutCommand?: { readonly args: readonly string[] }
}

/** What a harness says it authenticated with. Never a secret. */
export interface ReportedAuth {
  readonly method: 'api-key' | 'subscription' | 'token' | 'unknown'
  /** The environment variable the harness says it read the credential from. */
  readonly sourceVariable?: string
  /** A subscription login's account, and its login-identity fingerprint. */
  readonly email?: string
  readonly fingerprint?: string
}

export interface HarnessAuthStatusProbe {
  readonly args: readonly string[]
  readonly timeoutMs: number
  classify(result: LoginCommandResult): ReportedAuth
}

/** Environment and arguments a launch adds to keep credentials out of agent commands. */
export interface HideFromCommands {
  env?: Readonly<Record<string, string>>
  args?: readonly string[]
  /**
   * Programs the switch needs on the machine. Without one the harness refuses
   * to start at all, so a start that would set the switch is refused before
   * the process runs, with {@link HostPrerequisite.missing} (POD-7375).
   */
  requires?: readonly HostPrerequisite[]
}

/** A program a harness feature needs on the machine, found on the start's PATH. */
export interface HostPrerequisite {
  /** The executable looked for (`bwrap`). */
  readonly executable: string
  /** The package a person installs to get it (`bubblewrap`). */
  readonly package: string
  /** The platforms that need it. */
  readonly platforms: readonly NodeJS.Platform[]
  /**
   * What happens without it, for the person: the refusal and the inventory
   * row. Names the package and how to install it.
   */
  readonly missing: string
}

/** Prefer a recognizable name + email without duplicating equal values. */
export function accountIdentity(name: unknown, email: unknown): string | undefined {
  const cleanName = typeof name === 'string' ? name.trim() : ''
  const cleanEmail = typeof email === 'string' ? email.trim() : ''
  if (cleanName && cleanEmail && cleanName !== cleanEmail) return `${cleanName} · ${cleanEmail}`
  return cleanEmail || cleanName || undefined
}

/**
 * Resolve a declared credential file to an absolute path. Shared neutrally
 * (not a mechanism): the inventory mechanism and the adapters' own identity
 * readers resolve the same declaration the same way, so the two can never
 * disagree about where a harness keeps a credential.
 */
export function resolveCredentialFilePath(
  file: Pick<CredentialFileLayout, 'dirName' | 'fileName' | 'homeEnvVar'>,
  home: string,
  opts: { env?: HarnessEnvironment; realHome?: boolean } = {},
): string {
  const override =
    !opts.realHome && file.homeEnvVar ? opts.env?.[file.homeEnvVar]?.trim() : undefined
  return join(override ? override : join(home, file.dirName), file.fileName)
}

/**
 * Plain file reader over one credential home for identity resolution —
 * `section.identity`'s other half. Resolves through the section's own
 * declarations, so an adapter's login-identity reader and the inventory
 * mechanism can never disagree about where a credential lives.
 */
export function credentialFileReader(
  section: Pick<HarnessCredentials, 'files'>,
  homeDir: string,
  env?: HarnessEnvironment,
): CredentialFileReader {
  return (dirName, fileName) => {
    const declaration = section.files.find(
      (file) => file.dirName === dirName && file.fileName === fileName,
    )
    try {
      return readFileSync(
        resolveCredentialFilePath(
          {
            dirName,
            fileName,
            ...(declaration?.homeEnvVar ? { homeEnvVar: declaration.homeEnvVar } : {}),
          },
          homeDir,
          { ...(env !== undefined ? { env } : {}) },
        ),
        'utf8',
      )
    } catch {
      return undefined
    }
  }
}

// ---------------------------------------------------------------------------
// Credentials + quota/usage — the Inventory axis (POD-4414 §4.4, issue 3.3).
// ---------------------------------------------------------------------------

/**
 * ONE portable credential file this harness keeps under the credential home.
 *
 * The inventory mechanism (`inventory/credentials.ts`) resolves the absolute
 * path, reads and writes with the generic safeguards (0600 modes, guarded
 * writes) and never names a harness: kinds flow as values and file choice is a
 * lookup over these declarations. Everything vendor-specific — which files,
 * which env var redirects them, what counts as valid, what orders two copies —
 * is declared here, once, by the harness that owns it.
 */
export interface CredentialFileLayout {
  /** Which portable bundle this file backs. */
  kind: PortableCredentialKind
  /** Directory relative to the credential home (`.codex`; `''` = the home itself). */
  dirName: string
  /** File name inside that directory (`auth.json`). */
  fileName: string
  /**
   * Env var selecting an alternate directory (`CODEX_HOME`); ignored under a
   * real-home read, which always addresses the credential home itself — that is
   * what makes propagation reads immune to a managed redirect.
   */
  homeEnvVar?: string
  /** Guarded machine-to-machine propagation allowed for this file. */
  propagatable: boolean
  /**
   * Merge incoming keys over the local file instead of replacing it (Claude's
   * onboarding state: machine ids and project paths must never cross machines).
   */
  mergeInstall?: boolean
  /** Native-login validity — both halves of the refresh lineage present. */
  validate(contents: string): boolean
  /** Non-secret ordering marker, for propagation freshness. */
  freshness(contents: string): number | undefined
  /** `null` means ordering is unprovable and therefore must never overwrite. */
  compareFreshness(a: string, b: string): -1 | 0 | 1 | null
  /**
   * Project file contents down to the portable subset (Claude's onboarding
   * markers: machine ids and project paths must never cross machines). Required
   * exactly when `mergeInstall` is set; throwing rejects the payload.
   */
  sanitize?: (parsed: unknown) => Record<string, boolean | string>
}

/**
 * Read one declared file by `(dirName, fileName)`; `undefined` when absent or
 * unreadable. Plain file reads only — identity is a file fact and never
 * touches the keychain.
 */
export type CredentialFileReader = (dirName: string, fileName: string) => string | undefined

/**
 * THE PORT the credential stores implement (file backend in
 * `inventory/credential-store.ts`, harness-local strategies in
 * `adapters/<harness>/`). Declared beside the Adapter sections that reference
 * it so adapters implement it without importing the mechanism and the mechanism
 * consumes it without importing an adapter (spec §5).
 */
export const MAX_CREDENTIAL_BYTES = 1_000_000
export type CredentialStoreFailure =
  | 'keychain-unavailable'
  | 'locked-or-denied'
  | 'malformed-output'
  | 'output-overflow'
  | 'timeout'
  | 'tool-failure'
  | 'unreadable'

export type CredentialReadResult =
  | { readonly state: 'absent' }
  | { readonly state: 'present'; readonly contents: Buffer; readonly revision: string }
  | { readonly state: 'unavailable'; readonly reason: CredentialStoreFailure }

export interface GuardedCredentialPolicy {
  readonly valid: (contents: string) => boolean
  readonly compareFreshness?: (candidate: string, current: string) => number | null
}

export interface PortableCredentialStore {
  read(): Promise<CredentialReadResult>
  install(content: Buffer): Promise<boolean>
  guardedInstall(content: Buffer, policy: GuardedCredentialPolicy): Promise<boolean>
}

/**
 * Harness-local credential access that a file path cannot express (spec
 * principle 4): the macOS keychain branch for Claude. A small strategy behind
 * the section interface — the mechanism asks for a store and otherwise never
 * knows it exists.
 */
export interface CredentialTransferContext {
  readonly platform: NodeJS.Platform
  readonly home: string
  readonly env: HarnessEnvironment
  readonly osUsername?: string
  /**
   * Resolved CLI versions by harness kind. Keys flow as values — the strategy
   * names its own kind (it lives in the exempt home); the mechanism never does.
   */
  readonly versions: ReadonlyMap<string, string | undefined>
  /** The declared file this store is for, resolved to an absolute path. */
  readonly file: CredentialFileLayout
  readonly fileAbsolutePath: string
}

export interface HarnessCredentialTransfer {
  /** The harness-local store for this file, or `undefined` when the file backend applies. */
  createStore(ctx: CredentialTransferContext): PortableCredentialStore | undefined
}

export interface HarnessCredentials {
  /**
   * Portable bundles this section serves. The inventory mechanism finds the
   * section whose `kinds` includes the requested bundle — a lookup, never a
   * comparison, per the harness axiom.
   */
  kinds: readonly PortableCredentialKind[]
  files: readonly CredentialFileLayout[]
  /** Best-effort login identity from already-read file contents. */
  identity(read: CredentialFileReader): LoginIdentity | undefined
  /** Harness-local access (keychain); unsupported means files only. */
  transfer: Declared<HarnessCredentialTransfer>
  /** The login as a cloud sandbox may hold it; present unless the rule is `sign-in` (POD-9336). */
  sandboxCopy?: SandboxCopyDeclaration
}

/**
 * THE ACCOUNT HALF OF A HARNESS CONTEXT (POD-6534, design §3.3 "account
 * scope"): the account HOME, the environment the child gets for that account,
 * and the folders the adapter's {@link AgentManifest.roots} rule resolves from
 * them. A {@link HarnessContext} satisfies it; `harnessAccount()` builds one
 * for a harness that need not be installed (quota, usage history, credential
 * files and transcripts outlive an uninstall).
 *
 * Account reads take this and read `roots`, never `homedir()` or the daemon's
 * own `process.env`.
 */
export interface HarnessAccountScope {
  /** The account HOME (the daemon's credential home). */
  readonly home: string
  /** The account environment: what the child gets for this account. */
  readonly env: HarnessEnvironment
  /** Resolved once from the adapter's `roots` declaration. */
  readonly roots: Readonly<HarnessRoots>
}

/** Options for a live quota probe — the same seam the daemon tests pin. */
export interface QuotaProbeOptions {
  /** The account whose credential the probe reads. */
  account: HarnessAccountScope
  now?: number
  fetchImpl?: typeof fetch
  /** A bounded native read-only command, pinned to this account's installed
   * harness. Absent when the CLI is not installed; never resolve it by name. */
  runCommand?: (request: {
    /** A builder can bind native directory flags to the private workspace. */
    args: readonly string[] | ((directory: string) => readonly string[])
    timeoutMs: number
    /** References to native state; credentials are never copied to the workspace. */
    linkedDirectories?: Readonly<Record<string, string>>
  }) => Promise<LoginCommandResult>
}

/**
 * The live vendor usage endpoint behind this harness's quota panel: which
 * credential it reads, which endpoint it asks, how it parses the answer. A
 * small harness-local strategy (spec principle 4) — the endpoint shape, header
 * auth and expiry policy are vendor behaviour, and declaring them would build
 * an HTTP interpreter. The TTL memo around it is the generic mechanism
 * (`inventory/usage.ts`) and stays harness-free.
 */
export interface HarnessQuotaProbe {
  fetchQuota(opts: QuotaProbeOptions): Promise<AgentQuotaWire>
}

/** File-based recovery of past quota windows on this machine (POD-1571). */
export interface HarnessQuotaHistory {
  scan(opts: {
    sinceMs: number
    machineId: string
    account: HarnessAccountScope
  }): Promise<QuotaHistorySampleWire[]>
}

/** Token-usage harvest from this harness's session store (ccusage-style). */
export interface HarnessUsageTranscripts {
  scan(opts: {
    sinceMs: number
    account: HarnessAccountScope
    cache?: UsageScanCache
  }): Promise<UsageFileScan[]>
  /**
   * Sibling paths the server resolves alongside a harvested path — Grok's
   * session snapshot reads `signals.json` while the registry indexes its
   * sibling `summary.json`. Absent means the path resolves alone.
   */
  siblingPaths?(path: string): string[]
}

export interface HarnessUsage {
  /** Live quota endpoint probe. */
  quota: Declared<HarnessQuotaProbe>
  /** File-based quota-history recovery. */
  history: Declared<HarnessQuotaHistory>
  /** Token-usage harvest layout. */
  transcripts: Declared<HarnessUsageTranscripts>
}

// ---------------------------------------------------------------------------
// Install — the Inventory install axis (POD-4414 §4.4, issue 4.4).
// ---------------------------------------------------------------------------

/**
 * The host operations an install strategy may use. Injected so the mechanism
 * — and the CLI through it — runs installs against fakes in tests and never
 * shells out by accident.
 */
export interface HarnessInstallScriptPorts {
  /** Download a URL to a path. Never forwards a GitHub auth token — these are vendor hosts. */
  fetch(url: string, out: string): void
  /** Run a program by ABSOLUTE path (the installed binary's `--version`),
   *  returning its combined output; throws with that output on failure. */
  run(cmd: string, args: string[], env: NodeJS.ProcessEnv): string
  /** Run an OS tool (an installer's shell) through the OS-tool port: resolved
   *  to an absolute path in `env`, never a name on the daemon's PATH
   *  (POD-6536). */
  runTool(tool: 'sh' | 'bash', args: string[], env: NodeJS.ProcessEnv): string
  env: NodeJS.ProcessEnv
  arch: string
  /** Whether this box's libc is musl — Claude ships a separate build for it. */
  isMusl(): boolean
  /**
   * Operator-visible progress note. The CLI maps it onto its spinner; the
   * mechanism never prints. Absent in tests that assert silence.
   */
  note?(message: string): void
}

/**
 * How to install this harness's CLI on a fresh machine.
 *
 * A small harness-local strategy (spec principle 4): the installer URL, the
 * shell and env it needs, and the binary it produces are vendor behaviour,
 * and declaring them as data would build a shell interpreter. The temp-dir
 * lifecycle, the fetch, and the `--version` verification around it are the
 * generic mechanism (`inventory/install.ts`) and stay harness-free.
 *
 * Today's `--agents` path: it writes into `~/.local/bin` and forgets. Replaced
 * by {@link HarnessInstall} (`managedInstall`); the requests task moves the CLI
 * onto that and deletes this section (docs/design/harness-managed-installs.md §11).
 */
export interface HarnessInstallScript {
  /** Binary this install produces directly under the target bin dir. */
  binary: string
  /** Vendor installer URL — after this harness's own env override. */
  url(env: NodeJS.ProcessEnv): string
  /** Vendor-owned manual steps. Never present a shell-script URL as a download page. */
  manualInstall?: {
    command: string
    windowsCommand?: string
    downloadUrl: string
  }
  /**
   * Run the fetched installer script. Must leave `binary` behind under
   * `binDir`; throw with the vendor's own output on failure.
   */
  runInstaller(scriptPath: string, binDir: string, ports: HarnessInstallScriptPorts): void
}

// ---------------------------------------------------------------------------
// Managed install — one release into a folder Podium picks (POD-6865,
// docs/design/harness-managed-installs.md §5.3).
// ---------------------------------------------------------------------------

/** One vendor release, as the vendor names it. */
export interface HarnessRelease {
  version: string
}

/** What proved a download. */
export type ReleaseIntegrityProof =
  | { kind: 'sha256'; digest: string; publishedAt?: string }
  | { kind: 'sha512'; digest: string; publishedAt?: string }
  | { kind: 'none'; reason: string }

/** What an adapter's `install` put into its folder. */
export interface InstalledRelease {
  /** The executable, relative to the folder `install` was given. */
  executable: string
  /** What proved the download. */
  integrity: ReleaseIntegrityProof
  /** The vendor URL the release came from, as the vendor names it (before any test redirect). */
  source: string
  /** The vendor updater cannot be stopped: install once and leave updates to the vendor. */
  updater?: 'cannot-stop'
}

/**
 * The host operations a managed install may use. All asynchronous: a daemon
 * must not freeze for the length of a 360 MB download.
 *
 * VENDOR HOSTS ARE MOVABLE. An adapter names its vendor's real URLs and fetches
 * them through `fetch`/`fetchText`, which apply the mechanism's vendor-origin
 * map; a URL handed to a vendor tool goes through `vendorUrl` first. Tests point
 * the map at a local fake vendor host and the acceptance run at a stand-in
 * vendor host (`PODIUM_HARNESS_VENDOR_ORIGINS`). An adapter never reads a base
 * URL from `env`: that is the machine's environment, not Podium's.
 */
export interface HarnessCheckPorts {
  /** Download a vendor URL to a path. No auth header is ever sent. Throws on a non-2xx answer. */
  fetch(url: string, out: string): Promise<void>
  /** A small vendor document (a version pointer, a manifest) as text. */
  fetchText(url: string): Promise<string>
  /** `url` as this run reaches it: the vendor-origin map applied. */
  vendorUrl(url: string): string
  /** Run a program by ABSOLUTE path; resolves with stdout, rejects with its output. */
  run(cmd: string, args: readonly string[], env: Readonly<Record<string, string>>): Promise<string>
  /** Run an OS tool (an installer's shell) resolved in `env`, never on the daemon's PATH. */
  runTool(
    tool: 'sh' | 'bash',
    args: readonly string[],
    env: Readonly<Record<string, string>>,
  ): Promise<string>
  platform: NodeJS.Platform
  arch: string
  /** Whether this box's libc is musl. */
  isMusl(): Promise<boolean>
  /**
   * The machine command environment with every variable any manifest names in
   * `foreignCredentialEnv` removed. Never the daemon's own `process.env`.
   */
  env: Readonly<Record<string, string>>
  /** Operator-visible progress note. The mechanism never prints. */
  note?(message: string): void
}

export interface HarnessInstallPorts extends HarnessCheckPorts {
  /**
   * An empty folder inside the release folder. A vendor installer runs with
   * `installerEnv`, whose `HOME` is this folder, so its profile edits and
   * config writes land inside the release and nowhere else.
   */
  home: string
  /**
   * `env` with `HOME` (and `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` on Windows)
   * set to `home`, and every harness folder variable and XDG folder variable
   * removed so they all derive from that `HOME`.
   */
  installerEnv: Readonly<Record<string, string>>
  /** Extract one named regular member into a fixed executable name. */
  extractReleaseFile(
    archive: string,
    format: 'tar.gz' | 'zip',
    member: string,
    dir: string,
    executable: string,
  ): Promise<void>
  /** Extract one named directory keeping its contents together. */
  extractReleaseDirectory(
    archive: string,
    format: 'tar.gz' | 'zip',
    member: string,
    dir: string,
  ): Promise<void>
  /** Extract every root entry of an archive together in one fresh bundle. */
  extractReleaseBundle(
    archive: string,
    format: 'tar.gz' | 'zip',
    dir: string,
    bundle: string,
  ): Promise<void>
}

/**
 * How Podium installs and updates this harness itself (§5.3). The mechanism
 * (`inventory/managed-install.ts`) runs the same steps for every harness: lock,
 * staging folder, this `install`, outside checks, receipt, rename, publish.
 *
 * Declared `supported` when a release can be placed completely inside a folder
 * Podium picks and `--version` prints the release's version. The adapter stops
 * the vendor updater, or reports `updater: 'cannot-stop'` for that release:
 * Podium installs it once and leaves future updates to the vendor (§12, decision 13).
 */
export interface HarnessInstall {
  /** Explain vendor update behavior that can change a managed session's executable. */
  readonly updateNotice?: string
  /**
   * The newest release on the vendor's stable channel for this platform.
   * One small request. Never a pre-release.
   */
  latest(ports: HarnessCheckPorts): Promise<HarnessRelease>
  /**
   * Put `release` into the empty folder `dir`, and write nowhere else.
   * Throws with the vendor's own output on failure.
   */
  install(
    release: HarnessRelease,
    dir: string,
    ports: HarnessInstallPorts,
  ): Promise<InstalledRelease>
}

// ---------------------------------------------------------------------------
// Headless sessions (persistent, process-per-turn) — the headless-drivers axis.
// ---------------------------------------------------------------------------

export interface HeadlessExecOptions {
  /** Names of explicitly delivered credential variables; never their values. */
  credentialVariables?: readonly string[]
  /** Session-owned folder for native instruction and MCP configuration files. */
  runtimeDir?: string
  prompt: string
  /** Machine-authored seed/delta/focus context. Adapters with a native
   * instruction channel keep this out of the visible user message. */
  contextPrompt?: string
  model?: string
  effort?: string
  systemPrompt?: string
  mcpConfig?: string
  /** Fail-closed capability request. `none` means the adapter must remove every
   * built-in, MCP, web, subagent and shell tool. */
  toolPolicy?: 'none'
  /** Harness session id to resume; absent = first turn. */
  resumeValue?: string
  /** The pinned harness session id (pre-minted for grok/cursor). */
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  sessionId?: string
}

export interface HarnessHeadless {
  /** Resolve native model variants and Auto picks before resuming a CLI.
   * This is metadata only, never a turn. */
  resolveSelection?(input: {
    model?: string
    effort?: string
    cwd: string
    toolPolicy?: 'none'
    installation: HarnessContext['installation']
    env: Readonly<Record<string, string>>
  }): Promise<{ model?: string; effort?: string }>
  /**
   * Which daemon driver runs a turn:
   *   'claude-sdk'  — the Claude Agent SDK (in-process query, partial events);
   *   'codex-json'  — `codex exec --json` child with a typed event stream;
   *   'resume-exec' — session-pinned one-shot child (grok/opencode/cursor).
   */
  driver: 'claude-sdk' | 'codex-json' | 'resume-exec'
  /** The stdout protocol emitted by one headless turn. The daemon parses this
   * transport shape without branching on which harness selected it. */
  outputFormat:
    | 'claude-stream-json'
    | 'codex-jsonl'
    | 'opencode-jsonl'
    | 'pi-jsonl'
    | 'antigravity-jsonl'
    | 'text'
  /**
   * How the persistent session id is allocated on the FIRST turn:
   *   'sdk-session-uuid' — server-minted UUID passed via the SDK's sessionId;
   *   'stream-captured'  — the harness mints it; captured from its JSON stream;
   *   'daemon-minted-uuid' — daemon mints a UUID (grok -s is create-or-resume);
   *   'create-chat'      — pre-allocated via a CLI call (cursor create-chat).
   */
  resumeIdAllocation: 'sdk-session-uuid' | 'stream-captured' | 'daemon-minted-uuid' | 'create-chat'
  /** A native, tested all-tools-off mechanism, or an explicit refusal. */
  noTools: 'enforced' | 'unsupported'
  /** Pure argv builder for the child-process drivers. Unsupported for
   *  'claude-sdk' (the SDK builds its own invocation). `env` (when present) is
   *  merged over the child's environment — codex passes its MCP bearer token here
   *  (POD-1021). */
  buildExec: Declared<
    (opts: HeadlessExecOptions) => {
      cmd?: never
      args: string[]
      env?: Record<string, string>
      /** Delivered on the child's stdin (then EOF) — pi reads its prompt there. */
      stdin?: string
      files?: LaunchFile[]
    }
  >
}

// ---------------------------------------------------------------------------
// Per-session native-store observation — the session-observers axis (#249).
// ---------------------------------------------------------------------------

/** Exact durable lease handed to a causal provider observer. Optional on the
 * outer input only for mixed-version controls and non-causal adapters. */
export interface HarnessObservationLease {
  provider: ObservationProvider
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  providerSessionId: string | null
  bindingVersion: number
  observerGeneration: number
  acceptedCheckpoint: SessionObservationCheckpointV1 | null
}

/** Provider-confirmed native-session replacement. The host fences this request
 * against the current lease and returns the resulting +1/+1 lease by ack. */
export interface HarnessProviderRebind {
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  nextProviderSessionId: string
  resumeKind: string
  rebindId: string
}

export interface HarnessObserveInput {
  cwd: string
  /** Local PTY ownership, available only while this attachment is live. Never
   * serialized; the generation changes when the host attachment is replaced. */
  ownedProcess?: () => { pid: number; generation: object } | undefined
  /**
   * The session-pinned harness context (POD-6533): the folders this session's
   * child reads and writes are `harnessContext.roots`, resolved once at spawn.
   * The host passes it for every session it holds one for; absent only when
   * none could be built (a survivor whose harness has since left the
   * inventory), where an observer keeps its home-based default.
   */
  harnessContext?: HarnessContext
  /**
   * The account the session runs under (POD-6536): its HOME, its environment
   * and the folders the adapter's `roots` rule resolves from them. Required:
   * an observer reads these folders, never `homedir()` or the daemon's own
   * `process.env`. With a {@link harnessContext} it is that context; a
   * survivor whose harness has left the inventory still has an account.
   */
  account: HarnessAccountScope
  /** Daemon-owned shared cadence for transcript and native-state stat polls. */
  statTick?: StatTick
  /**
   * SQLite-backed harnesses only (today: opencode): loads the Store's
   * host-only source implementation for live transcript deltas, so the
   * adapter names nothing under store/ (spec §5). Supplied by the daemon
   * host; runs lazily on first stamp need, never at import. Structural type
   * only — naming the module would name the mechanism.
   */
  loadOpencodeSource?: () => Promise<{
    stampOpencodeItems(rows: OpencodeMessagePartRow[], sessionId: string): TranscriptItem[]
  }>
  /** Stable Podium row identity whose native session this observer must find. */
  podiumSessionId?: SessionId
  /** The known harness conversation id (resume / reattach / headless bind);
   *  absent on a fresh spawn — the observer discovers the session the CLI
   *  creates. */
  resumeValue?: string
  /** Product-owned native transcript root, separate from the harness account home. */
  transcriptRoot?: string
  /** Freshness floor for spawn-time session discovery, so a new pane can't
   *  latch onto an older sibling session in the same cwd. Omitted on reattach
   *  so discovery has no floor. */
  startedAtMs?: number
  /** The session's ORIGINAL spawn time, persisted by the server (reattach
   *  only). Codex uses it as the discovery floor: rollout files are created
   *  lazily (often at the first prompt), so the file can first appear only
   *  after a daemon restart — without a floor the reattached observer could
   *  never bind it and the session would stay status-blind forever. */
  createdAtMs?: number
  /** Recorded segment evidence (reattach): absolute transcript path, checked
   *  before any cwd-derived location (conversation registry §3.3). */
  pathHint?: string
  /** Durable causal observer lease and last accepted checkpoint. */
  observationLease?: HarnessObservationLease
}

/**
 * The daemon services an observation drives. The host owns the wire and the
 * per-session tail registry; the adapter owns WHAT to watch and WHEN to call
 * back. Every callback is per-session — the host closes over the session id.
 */
export interface HarnessObserverHost {
  /** Current driver causal identity, absent until this observer owns a binding. */
  contextIdentity?(): Pick<CausalEnvelope, 'observerGeneration' | 'turnEpoch'> | undefined
  /** Opaque native context input with its original admitted causal identity.
   * Adapters select main-session records; the host never restamps replay. */
  onContextPayload?(payload: unknown, causal: CausalEnvelope): void
  /** (Re)point the session's live transcript tail at this file. The host maps
   *  records with THIS adapter's record→items mapper; re-pointing at the same
   *  path is a no-op. */
  tailFile(path: string): void
  /** The harness conversation id is known — the host records the resume ref,
   *  stamped with this adapter's `resumeKind`. Recording a resume ref marks
   *  the session resumable (→ hibernate button); the first transcript frame
   *  marks it chat-capable (→ chat switcher). */
  onResumeValue(value: string, confidence?: 'exact' | 'heuristic'): void
  /** A derived human-readable title (codex: its OSC terminal title is just the
   *  cwd basename and is suppressed — the observer-derived title replaces it). */
  onTitle(title: string): void
  /** Normalized state events for the session's reducer. */
  onStateEvents(events: ProviderAgentStateEvent[]): void
  /** Provider-normalized causal evidence. The host validates the exact session,
   * provider, generation and binding before putting it on the wire. */
  onObservation(observation: AgentObservation): void
  /** The provider poll itself completed and found the accepted complete cursor unchanged. */
  onLiveObservationCycle?(providerCursor: ProviderCursor): void
  /** Request an atomic exact-provider native-session replacement. Merely
   * rebinding never changes phase or emits downstream state effects. */
  onExactProviderRebind(rebind: HarnessProviderRebind): void
  /** Live transcript items pushed by the observer itself (opencode: SQLite
   *  store, no file to tail; items arrive already cursor-stamped). */
  onTranscriptItems(items: TranscriptItem[], reset: boolean): void
  /** The provider reports the model/effort it actually used. */
  onModel?(model: string, effort?: string): void
}

export interface HarnessObservation {
  /** Stop watching (session exit/kill, daemon dispose). Does NOT stop the
   *  transcript tail — the host owns that registry. */
  stop(): void
  /** Hook-channel binding (codex native hooks): the hook payload names the
   *  thread this pane REALLY runs, ending any discovery ambiguity (lazy rollout
   *  creation, cwd siblings, a mid-session /new rolling to a fresh thread).
   *  Re-pins the observation only when its current binding disagrees — every
   *  later POST is a cheap comparison. Absent for harnesses without a hook
   *  re-pin policy. */
  /** UNBRANDED BY DECISION: a provider/harness-native thread id, not a Podium messaging ThreadId. */
  bindHookThread?(threadId: string): void
  /** The daemon's verdict on one of this observation's observations, after the accepted
   *  checkpoint is stored (POD-7682: no longer a server round trip). Routed only to the exact
   *  live lease. */
  onObservationAck?(ack: AgentObservationAck): void
  /** Result of an exact native-session replacement request, decided by the daemon. */
  onProviderRebindAck?(ack: ProviderRebindAck): void
  /** HTTP hook payload. Return true when the adapter handled it on the causal
   *  path so the host does not emit a legacy unfenced agentState. */
  onHookPayload?(payload: unknown): boolean
  /** Podium sent this session its Stop key. Adapters whose turn end is a
   *  delayed file flush (grok) arm their hook fast path so the provider's own
   *  Stop report can close the open epoch instead of waiting for the tail. */
  onInterruptRequested?(): void
}

/** Start this harness's per-session native-store observation: the state
 *  observer polling its session store (grok/codex/opencode/cursor) and/or the
 *  live transcript tail bootstrap (claude-code, whose state instead arrives on
 *  the hook channel). */
export type HarnessObserver = (
  input: HarnessObserveInput,
  host: HarnessObserverHost,
) => HarnessObservation

// ---------------------------------------------------------------------------
// Transcript reads.
// ---------------------------------------------------------------------------

export interface TranscriptSourceInput {
  cwd: string
  resumeValue?: string
  /** Recorded segment evidence: absolute transcript path, checked before any
   *  cwd-derived location (conversation registry §3.3). */
  pathHint?: string
  /** Stable Podium row identity used by providers with a shared native store. */
  podiumSessionId?: SessionId
  /**
   * The account whose transcripts these are (POD-6534, POD-6536): its home,
   * env and the folders the adapter's `roots` rule resolves. Required: a
   * transcript read never falls back to `homedir()` or the daemon's own
   * `process.env`.
   */
  account: HarnessAccountScope
  /** Product-owned native transcript root, separate from the harness account home. */
  transcriptRoot?: string
}

export interface HarnessTranscript {
  /** Which at-rest store this harness's transcript lives in. `file` is the
   *  JSONL chain, `sqlite` the opencode database (host-only until mirrored),
   *  `stream` a live-only event stream with no at-rest file (no declarer yet;
   *  the tailer already reads every file grammar as a stream). */
  storage: 'file' | 'sqlite' | 'stream'
  /** Pure native-record parser selected by this manifest. SQLite-backed
   *  transcripts declare this unsupported because their adapter maps typed rows
   *  before applying the storage-neutral slice contract. */
  recordToItems: Declared<TranscriptRecordMapper>
  /** Pure native-record reader for RUNTIME facts — the model, effort and context
   *  use this harness actually reports. Separate from `recordToItems` because it
   *  answers a different question about the same record: that one produces the
   *  conversation, this one produces what the agent is running as. Unsupported ⇒
   *  no observed model/effort/context for this harness; the transcript still
   *  reads. */
  recordRuntime: Declared<TranscriptRuntimeReader>
  /** Pure native-record reader for the agent identity colour (`/color`).
   *  Unsupported ⇒ no colour is ever observed for this harness; the transcript
   *  tail still reads. The tailer takes this as an explicit parameter — it
   *  carries no harness default of its own. */
  recordColor: Declared<TranscriptColorReader>
  /** Ordered oldest→newest JSONL files for a session ('file' storage only;
   *  unsupported for 'sqlite', which has no files to chain). Every file-based
   *  harness resolves the SPECIFIC conversation by its resume value — a cwd
   *  bucket holds many DISTINCT conversations, so globbing the bucket would merge
   *  unrelated sessions; no resume value ⇒ []. */
  chainPaths: Declared<(input: TranscriptSourceInput) => Promise<string[]>>
  /** The sqlite address of this session ('sqlite' storage only; unsupported
   *  for 'file', which chains JSONL instead). A pure locator — the adapter's
   *  db-path rule resolved for this input — never a source: the Store builds
   *  the host-only source from it (`transcriptSourceFromGrammar`), so the
   *  section stays data plus pure functions and the dependency points one way
   *  (Store → grammar, spec §5). `undefined` when no resume value names a
   *  session. */
  sqliteLocator: Declared<(input: TranscriptSourceInput) => SqliteTranscriptLocator | undefined>
  /**
   * PROOF-ONLY RECORDS for the terminal driver's receipts (POD-4905): items
   * marked `queued` for a prompt the program holds in its queue (Claude's
   * `queue-operation enqueue`). Only the daemon's live tail reads them, and
   * the daemon strips them before anything is shown. Absent: none.
   */
  recordReceipts?: TranscriptRecordMapper
}

/** Build the common file-backed transcript declaration without restating its
 *  parser. The parser implementation lives in the harness's own
 *  `adapters/<h>/transcript.ts`; the per-CLI manifest owns the choice of which
 *  parser applies. Pure data: no source is constructed here — the Store builds
 *  the file-chain source from `chainPaths` + `recordToItems`
 *  (`transcriptSourceFromGrammar`), so this helper imports nothing from the
 *  Store and the section never takes it as a dependency. */
export function fileTranscript(
  chainPaths: (input: TranscriptSourceInput) => Promise<string[]>,
  recordToItems: TranscriptRecordMapper,
  recordRuntime?: TranscriptRuntimeReader,
  recordColor?: TranscriptColorReader,
): HarnessTranscript {
  return {
    storage: 'file',
    recordToItems: supported(recordToItems),
    recordRuntime: recordRuntime
      ? supported(recordRuntime)
      : unsupported('this harness does not report model, effort or context use in its records'),
    recordColor: recordColor
      ? supported(recordColor)
      : unsupported('this harness does not report an identity colour in its records'),
    chainPaths: supported(chainPaths),
    sqliteLocator: unsupported(
      'this harness stores transcripts in files — there is no database to locate',
    ),
  }
}

// ---------------------------------------------------------------------------
// Hook instrumentation: install layout, payload codec, transport (POD-4472).
//
// One authoritative definition per harness (spec §4): how Podium's state hooks
// reach the CLI (install), how a hook POST body reads back (payloadCodec), and
// which transport carries it (hookTransport). The terminal family's install +
// ingest mechanism (`driver/families/terminal/instrumentation.ts`) receives
// this section as a narrow typed SUBSET of the adapter, never the whole
// Adapter — the same reader-takes-grammar shape as the transcript Store
// (POD-4471).
// ---------------------------------------------------------------------------

/** Where an instrumentation install lands: the per-session loopback callback
 *  plus the filesystem homes the harness reads. */
export interface InstrumentationDestination {
  /** Bound session cwd for adapter-owned inherited project configuration. */
  workdir?: string
  /** Stable Podium row identity — names the per-session settings file. */
  sessionId: SessionId
  /** Per-session loopback callback the harness posts hook payloads to. */
  endpointUrl: string
  /** Instance-scoped stable socket, when the harness's hook command posts over one. */
  socketPath?: string
  /** Seed the harness theme to follow terminal colors. */
  seedTheme?: boolean
  /** Directory holding the per-session settings file the install writes. */
  settingsDir: string
  /** Effective extension policy for this invocation. Headless callers must
   * supply the decision; absence preserves existing terminal behavior. */
  extensionsAllowed?: boolean
  /**
   * The session-pinned harness context (POD-6533). The ONLY source of the
   * install's facts: the harness's state folders are `roots` (a global-home
   * install writes under them; settings-args installs touch none), and the
   * version to gate on is `installation.version`, read when the inventory
   * verified the very executable this session launches.
   */
  harnessContext: HarnessContext
  /** Host telemetry plumbing: report one harness `--version` probe's raw output.
   *  Best-effort observations only, never an admission requirement. */
  reportVersionProbe?: (harness: string, output: string) => void
  /**
   * Trust for hooks a harness takes at launch, in a home Podium created
   * (credential management §10): the harness's own hash per hook key for
   * exactly these launch flags, read from the harness and cached by the host.
   * Undefined when it cannot be had; the install then degrades as untrusted.
   * Codex only today.
   */
  launchHookTrust?: (
    installation: HarnessContext['installation'],
    flags: readonly string[],
  ) => Promise<Readonly<Record<string, string>> | undefined>
}

/** What an install produced: CLI wiring plus how degraded the global part is.
 *  A required install that fails is a spawn REFUSAL, not a warning — the
 *  family gate (`prepareTerminalInstrumentation`) owns that meaning. */
export interface InstalledInstrumentation {
  /** Extra argv appended to the agent CLI. */
  args: string[]
  /** Per-session environment for globally-installed, env-gated hooks. */
  env?: Record<string, string>
  /** File the host must write before spawning (hook/settings config). */
  file?: { path: string; contents: string }
  /**
   * The shared hook file this install keeps Podium's handlers in, whenever
   * they are there after it ran. The host records it in the install ledger
   * when the file is in the person's own folder, so "Remove Podium's changes"
   * can take the handlers out again (POD-7388).
   */
  hookFile?: InstrumentationHookFile
  /** Invocation-owned resources. Call after the native process actually exits,
   * not when a durable attachment is detached for adoption. */
  cleanup?(): void | Promise<void>
  degradedReason?: string
  degradedKind?: InstrumentationDegradedKind
}

/** Podium's handlers in a hook file the harness reads (`hooks.<Event>[].hooks[]`). */
export interface InstrumentationHookFile {
  /** The file, as the install wrote it. */
  file: string
  /** Text in every Podium handler's `command`, and in no other handler's. */
  marker: string
  /** The hook events Podium handles. */
  events: readonly string[]
  /**
   * What the file held before THIS install wrote it, with the outermost
   * folder it created for a new file. Absent when it wrote nothing.
   */
  prior?: { absent: true; createdFolder?: string } | { contents: string }
}

export type InstrumentationDegradedKind =
  | 'no-home'
  | 'unreadable-hooks-json'
  | 'not-an-object'
  | 'unsupported-version'
  | 'untrusted'
  | 'error'

/**
 * One harness's wire spelling + event semantics for hook payloads.
 *
 * The shape knowledge: which field spelling this harness posts (`session_id`
 * vs `sessionId`, …) and what its events mean (the moved translate). Daemon
 * services that must handle ANY harness without naming one keep the
 * spelling-union readers in `adapters/shared/hook-fields.ts`; session-scoped
 * routing with the adapter in hand reads through here.
 */
export interface HookPayloadCodec {
  /** This harness's spelling of the hook event name. */
  eventName(raw: unknown): string | undefined
  /** This harness's spelling of the harness-native session id. */
  sessionId(raw: unknown): string | undefined
  /** This harness's spelling of the transcript path. */
  transcriptPath(raw: unknown): string | undefined
  /** The moved translate, verbatim: raw payload → normalized events. */
  decode(raw: unknown, account: HarnessAccountScope): Promise<ProviderAgentStateEvent[]>
}

/**
 * Where an instrumentation install serializes.
 *
 * Declared by the adapter, never branched on by the family (spec §3
 * "Mechanism varies how we use it"): the terminal family's install mechanism
 * looks one strategy up by `kind`. `session` installs directly — the wiring
 * touches no shared home. `home` installs share one harness home across every
 * session in it, so the mechanism serializes by the home the adapter computed
 * and leaves the result in place on spawn failure (spec §4.8 step 2).
 */
export type InstrumentationInstallScope =
  | { kind: 'session' }
  | { kind: 'home'; homeOf(destination: InstrumentationDestination): string }

export interface HarnessInstrumentation {
  /** Explicit opt-in for additional driver families. Absent means the
   * existing terminal-only installation lifecycle. */
  driverIds?: readonly string[]
  /** Install the hook wiring for one session: global layout (where the
   *  harness has one) plus the per-session callback wiring. */
  install(destination: InstrumentationDestination): Promise<InstalledInstrumentation>
  payloadCodec: HookPayloadCodec
  /** How hook payloads reach the daemon. `none` ⇒ this harness posts nothing;
   *  the family starts no per-session wiring for it. */
  hookTransport: 'loopback-http' | 'none'
  /** The install scope the family's strategy table reads — no harness flag. */
  scope: InstrumentationInstallScope
}

// ---------------------------------------------------------------------------
// Composer readiness: a pure per-harness check over screen text (POD-4477).
//
// Some harnesses paint their composer before it is safe to type into. Where a
// harness needs it, this section declares the empty-composer heuristic the
// browser client gates synthetic input on, and whether the screen must be read
// with dim cells blanked first. Nothing here reads, clears or types a draft:
// the chat composer and the CLI composer are never synced (POD-7417).
//
// PURE functions over screen lines, no I/O. The browser entry bundles them for
// the harnesses the client build knows (CODE, never served — the wire
// descriptor carries DATA only, spec §5 rule 6).
// ---------------------------------------------------------------------------

/** The rendered terminal grid as one string per visible row, top→bottom. */
export type ComposerScreenLines = readonly string[]

export interface HarnessComposer {
  /** Whether the screen must be read with dim cells blanked before the check.
   *  Codex renders its rotating placeholder + hints DIM, so they must be
   *  stripped or a suggestion reads as typed text. */
  dimStripped: boolean
  /** Empty-composer heuristic over (dim-stripped when declared) screen lines,
   *  for harnesses whose composer can paint before input is safe. */
  inputReady(screen: ComposerScreenLines): boolean
}

// ---------------------------------------------------------------------------
// The runtime axis — how this CLI can be DRIVEN (POD-1761 W1).
// docs/2026-08-07-agent-runtime-architecture.html §2, §3 "Manifest integration".
// ---------------------------------------------------------------------------

/**
 * ONE AXIS INSTEAD OF MORE FLAGS.
 *
 * The manifest already answers "how do I launch this CLI interactively"
 * (`launch`), "how do I run one shot" (`exec`) and "does it have a persistent
 * headless mode" (`headless`). Those three grew independently and each carries
 * its own launch shape. `runtime` is the axis they fold INTO: it says which
 * DRIVER FAMILIES this harness supports and how to reach each one, so that
 * codex-terminal → codex-server becomes a `select()` result rather than a new
 * flag every consumer has to learn.
 *
 * DECLARATIONS ONLY IN W1. Nothing reads this yet — W3 wires the terminal
 * driver behind it and W5 the opencode server driver. It lands now, ahead of
 * both, because a manifest field that arrives WITH its first consumer gets
 * shaped by that consumer's convenience; one that arrives first has to be
 * argued from the harnesses.
 *
 * WHY `terminal` IS REQUIRED AND THE OTHER TWO ARE NOT. Every harness Podium
 * ships can be driven by emulating a user at a TUI — that is the current stack,
 * and §2's decision is that it is a PERMANENT tier, not a deprecation path: it
 * is the fallback when an embedded/server driver is not admitted, and the only
 * way to run harnesses that never grow a protocol. A `server` or `embedded` spec
 * is a capability a vendor either shipped or did not, so both are `Declared<T>`
 * and say WHY when absent.
 */
export interface AgentRuntimeAxis {
  /** Native context strategy by harness × driver; no inference from usage(). */
  context: HarnessContextSection
  /**
   * The harness's own server, and how to launch and address it. Unsupported ⇒
   * this CLI has no server mode, so the server family is simply unavailable and
   * `select()` must never return one of its ids.
   */
  server: Declared<ServerRuntimeSpec>
  /** Additional server mechanisms shipped by the same harness. */
  serverAlternatives?: readonly ServerRuntimeSpec[]
  /**
   * The harness ships no server mode, and Podium hosts the vendor CLI's own
   * engine child for it (Claude's stream-json engine, ADR 11). Unsupported ⇒
   * nothing to host. The NAME is historical: the driver declared here has the
   * `server` family — one engine child under podium-host, like the vendor
   * servers above — and is routed exactly as they are (POD-4612).
   */
  embedded: Declared<EmbeddedRuntimeSpec>
  /** ALWAYS PRESENT: today's `launch()` + composer + state providers, named as a
   *  driver family rather than as "the way sessions work". */
  terminal: TerminalRuntimeSpec
  /**
   * Which driver to use for one session. A PURE function of the selection
   * context — no clock, no filesystem, no network — because the server plans a
   * spawn with it and the machine performs one with it, and the two must agree.
   *
   * TOTAL: it always returns an id, because a caller planning a spawn has no
   * sensible branch for "no answer". When `ctx.available` contains any candidate
   * the policy ranks, the answer is one of those. When it contains NONE — an
   * unusable or not-yet-probed machine — the answer is this harness's TERMINAL
   * driver id, which the caller must treat as a diagnostic ("this machine
   * reports it cannot run this harness") rather than as a green light.
   *
   * The alternative — returning `undefined` and making every caller invent a
   * fallback — pushes the same decision to N call sites and guarantees they
   * disagree. See {@link selectRuntimeDriver}, which is where the rule is
   * implemented once.
   */
  select(ctx: SelectionContext): DriverId
}

/**
 * THE DRIVER TAXONOMY IS DEFINED HERE, and `@podium/harness/driver` re-exports it.
 *
 * The direction is forced: the driver tree imports these modules, never the
 * reverse, and a cycle would be rejected by turbo, `declared-deps` and the layer
 * manifest alike. So the names the MANIFEST needs — the families, the driver
 * ids, the three `*RuntimeSpec` shapes and the selection context — live beside
 * the manifest that declares them, and the driver tree aliases them rather
 * than keeping a second copy reconciled by a test.
 *
 * CLOSED on purpose: a driver lands as code in `driver/families/`, so a
 * new id is a deliberate edit here rather than a string that typos silently.
 */
/**
 * The two shapes a driven session takes (spec §2; layers page principle 6).
 * A harness may support several drivers; `select()` picks one per session at
 * spawn, and each driver's binding says which shape it has.
 *
 * `server` is one long-lived engine child under podium-host `--no-pty`, spoken
 * to over a protocol. The vendor server engines (codex, opencode, grok) are
 * this shape, and since POD-4612 so is the Claude stream engine that the
 * manifest still declares on its `runtime.embedded` axis: that axis says the
 * harness ships no server mode of its own, not that the driver has a third
 * shape. There is no `embedded` family any more — older peers that still
 * report one are normalized to `server` where the value enters the wire
 * (`DriverFamilyWire` in `@podium/model`).
 *
 * `terminal` IS A PERMANENT TIER, NOT A DEPRECATION PATH: it is the fallback
 * for Claude when the SDK is not admitted, the interactive login path, and the
 * only way to run a harness that never grows a protocol. What changes is its
 * RANK — it stops being the definition of a session and becomes one driver
 * behind one contract.
 */
export type DriverFamily = 'server' | 'terminal'

export const DRIVER_IDS = [
  /** `codex app-server` over JSON-RPC on a per-session unix socket (W6). */
  'codex-app-server',
  /** `opencode serve` over HTTP + SSE on a secret-guarded loopback port (W5). */
  'opencode-server',
  /** OpenCode 2 preview server over its experimental API contract. */
  'opencode2-server',
  /** `grok agent stdio` over ACP JSON-RPC (W7). */
  'grok-acp',
  /** The Claude Agent SDK loop, hosted in a runtime-owned worker child. */
  'claude-sdk',
  /** The same terminal mechanism for harnesses with no protocol (grok, cursor). */
  'generic-pty',
  /** The in-memory reference driver the conformance corpus runs against. */
  'fake',

  'headless',
] as const

export { RETIRED_DRIVER_IDS }
export type RetiredDriverId = (typeof RETIRED_DRIVER_IDS)[number]
/** Known input ids during rollout; declarations and emitted selections stay DriverId. */
export type AcceptedDriverId = DriverId | RetiredDriverId
export function canonicalDriverId(driverId: AcceptedDriverId): DriverId
export function canonicalDriverId(driverId: string): string
export function canonicalDriverId(driverId: string): string {
  return canonicalDriverIdOf(driverId)
}

/** A CONST ARRAY rather than a bare union, so the set exists at RUN time too:
 *  the conformance corpus checks that every manifest names a driver this build
 *  knows, and a type-only union cannot be iterated to do that. */
export type DriverId = (typeof DRIVER_IDS)[number]

/** What `select()` is allowed to decide on. `auth` is the load-bearing axis:
 *  Claude on subscription/API-key/Bedrock/Vertex can select the embedded SDK
 *  when that driver is explicitly requested; otherwise it stays on terminal. */
export interface SelectionContext {
  auth: 'subscription' | 'api-key' | 'bedrock' | 'vertex' | 'logged-out' | 'unknown'
  platform: NodeJS.Platform
  /** Driver ids this machine can actually run right now: binary present,
   *  version in the pinned range. May be EMPTY on a machine that has not been
   *  probed or cannot run this harness at all — see `select()` for what that
   *  answers. */
  available: readonly AcceptedDriverId[]
  /** The operator's explicit choice, honoured over the policy's own preference —
   *  but still only if it is available. */
  preference?: AcceptedDriverId
  role?: 'interactive' | 'executor'
}

/**
 * How to launch and address the harness's own server.
 *
 * `transport` is not decoration: it is the security posture. A unix socket at
 * mode 0600 authenticates by filesystem permission; a loopback TCP port
 * authenticates by NOTHING unless a secret is required, and an unauthenticated
 * per-session HTTP server holding a credentialed agent is not acceptable even on
 * loopback — every local process and user can reach it (spec §6). Hence
 * `requiresPerSessionSecret`, which the opencode driver must honour and the
 * conformance suite tests.
 */
export interface ServerRuntimeSpec {
  driverId: DriverId
  kind: 'jsonrpc' | 'http-sse'
  /** argv that starts the server. The port/socket is chosen per session by the
   *  driver, so this is the STEM, not a complete command line. */
  spawn: readonly string[]
  /**
   * Binary this driver resolves and probes as (POD-4737 D1). Primaries whose
   * admission passes a generation-resolved executable state their CLI binary;
   * alternatives with a second binary state that one. Absent means
   * family-default resolution — the driver is admitted without an explicit
   * executable, exactly as before. Stated (never parsed out of `spawn`) so
   * the probe target is a declaration the daemon reads, not argv surgery.
   */
  executable?: string
  /**
   * `stdio` IS THE CHILD'S OWN PIPE PAIR, added by W6 after measuring codex.
   *
   * The plan expected a per-session unix socket there and codex does create one
   * — but it is a daemon CONTROL socket that closes the connection on a JSON-RPC
   * `initialize`, including through codex's own proxy bridge. An inherited pipe
   * is the actual client channel, and for spec section 6's purposes it is the
   * strongest of the three: no filesystem object, no port, nothing for another
   * local process to reach by name. Hence `requiresPerSessionSecret: false` for
   * a reason rather than as an omission.
   */
  transport: 'unix-socket' | 'loopback-tcp' | 'stdio'
  /**
   * MANDATORY for loopback TCP: an unauthenticated per-session HTTP server
   * holding a credentialed agent is reachable by every local process and user,
   * which is not acceptable even on loopback. This is the POLICY, declared in
   * W1 because it is an architectural commitment rather than a protocol detail.
   */
  requiresPerSessionSecret: boolean
  /**
   * The env var the secret rides in — SPAWN ENV, NEVER ARGV (the hook-port
   * discipline, unchanged), and named here so a driver cannot invent one.
   *
   * ABSENT UNTIL THE DRIVER VERIFIES IT. The exact variable is a fact about a
   * vendor's pre-1.0 CLI, and W1 has no client with which to check it; writing a
   * plausible name here would be a guess that reads as a citation.
   */
  secretEnvVar?: string
  /** Where the OpenAPI document lives, for the drivers that generate a client. */
  openapiPath?: string
  /** Minimum harness version required for admission (preview channels may pin builds). */
  versionRange: Declared<string>
  /** A CLI can remain usable in a terminal after a breaking change to its server API. */
  supportsServerApi?(version: string): boolean
  /** Newest fixture-verified version; never limits admission. */
  verifiedThrough?: string
  /**
   * THE HARNESS'S OWN TUI, POINTED AT A SESSION THIS SERVER IS ALREADY RUNNING
   * (POD-2823).
   *
   * A server-family session has no PTY, so the daemon PRODUCES one on demand by
   * running the vendor's stock client beside the engine — `opencode attach`,
   * `codex resume --remote`, `grok --resume`. Until POD-2823 the daemon decided
   * what to run by asking WHICH HARNESS THIS IS, in nine places, which is the
   * defect this epic exists to remove: the policy layer knew three names and a
   * fourth driver meant editing a branch nobody remembers exists.
   *
   * `Declared<T>` because a stock client is a thing a vendor either ships or
   * does not. UNSUPPORTED is a real answer — a server-family harness with no
   * attachable TUI simply has no Native view, and the daemon refuses the attach
   * with the reason declared here rather than spawning something that opens the
   * wrong conversation.
   */
  clientTerminal: Declared<ClientTerminalSpec>
}

/**
 * WHERE THE RUNNING ENGINE IS, in the shape this harness's `transport` implies.
 *
 * The three server harnesses differ here in exactly the way `transport` already
 * says they do, which is why this is one field and not three payload shapes:
 *
 * - `loopback-tcp` (opencode) — `address` is the loopback URL, and because
 *   `requiresPerSessionSecret` is true the credentials come with it.
 * - `unix-socket` (codex) — `address` is the 0600 socket path the stock TUI
 *   dials directly. Filesystem permission is the authentication, so no secret.
 * - `stdio` (grok) — there is NOTHING to address. The engine's channel is a
 *   private pipe pair, and the client reopens the conversation from the native
 *   store instead. `address` absent is that fact, not an omission.
 */
export interface ClientTerminalEndpoint {
  address?: string
  /** Set only where {@link ServerRuntimeSpec.requiresPerSessionSecret} is. */
  username?: string
  secret?: string
}

export interface ClientTerminalLaunchOptions {
  /** The session's working directory. */
  cwd: string
  /**
   * THE CONVERSATION TO REOPEN — the resume ref's VALUE, whatever this harness
   * calls it (an opencode session id, a codex thread id, a grok session id).
   *
   * Required, and there is no "just open the client" mode: a client terminal
   * that lands in a DIFFERENT conversation is worse than a refusal, because it
   * looks like the session's screen. Callers that have no conversation yet
   * refuse before they get here.
   */
  conversation: string
  endpoint: ClientTerminalEndpoint
  /** The session's harness context: the client runs under the session's
   *  account, and its argv is bound to the session's installation. */
  harnessContext: HarnessContext
}

/**
 * What a harness declares about its own client terminal, so the daemon's
 * attach path never learns a harness name.
 */
export interface ClientTerminalSpec {
  /**
   * THIS HARNESS'S SLOT IN THE DURABLE LABEL `podium-<token>-attach-<sessionId>`.
   *
   * Podium owns the shape; the harness owns its token, because the token is
   * what keeps three parked podium-host masters for one session distinguishable. It
   * is also the reason this is a declaration rather than a derivation from the
   * harness id: the label is DURABLE — a master outlives the daemon — so
   * changing it orphans a live client, and a value that can be recomputed from
   * a name is a value that silently changes when the name does.
   *
   * Short on purpose. The session's own scope label must never be a SUBSTRING
   * of this one (memory attribution is a substring test), which the
   * `-attach-` infix guarantees regardless of token.
   */
  labelToken: string
  /**
   * The argv that reopens `conversation` in this harness's stock TUI.
   *
   * This is the whole of what used to be four separate name checks in the
   * daemon: which command to run, which resume-ref shape to put the
   * conversation in, whether an out-of-band engine address rides on argv, and
   * whether per-session server credentials ride in the env.
   */
  launch(opts: ClientTerminalLaunchOptions): LaunchArgv
  /**
   * MAY THIS CLIENT KEEP RUNNING WHILE THE VIEWER IS IN CHAT?
   *
   * A server-family session shows its CLI through a separate stock TUI that the
   * daemon starts on the switch INTO Native. What happens on the switch back out
   * is the question this answers, and it is a fact about the harness's client
   * rather than a policy this layer gets to pick:
   *
   *   `false` — the client must be torn down, because it holds a writer to the
   *     engine that would outlive the control lease. Codex's TUI dials the
   *     per-session Unix listener directly; leaving it warm would let queued
   *     keystrokes bypass the daemon's lease gate.
   *   `true` — the client may be PARKED: the daemon's attachment is dropped, its
   *     master and TUI keep running, and the next switch back in RECONNECTS to
   *     the same generation. Nothing can type into a parked client, because the
   *     only writer is the daemon's own handle and that is exactly what the park
   *     drops — so the lease obligation is met by having no writer at all,
   *     rather than by killing the process.
   *
   * REQUIRED, so a fourth harness has to answer it. The alternative — an
   * optional flag defaulting to "tear it down" — is how the safe-looking answer
   * becomes the one nobody chose. Spec §5 asks for parking; this is the per
   * harness fact that says where it is allowed.
   */
  parkOnRelease: boolean
}

/** The harness ships a library; the runtime hosts the loop in a worker child it
 *  owns — deliberately NOT in the supervisor's heap, so a runaway embedded
 *  session cannot OOM the daemon (spec §6). */
export interface EmbeddedRuntimeSpec {
  driverId: DriverId
  module: string
  /** Auth modes the SDK actually supports headlessly. Claude lists subscription
   *  here so a ToS-admitted machine can select `claude-sdk` for OAuth as well as
   *  API-key / Bedrock / Vertex; without that admission, select() stays on
   *  terminal. */
  auth: readonly ('subscription' | 'api-key' | 'bedrock' | 'vertex')[]
}

/** Content correlation for a hook payload. `accepts` identifies an
 * accept-shaped observation even when its content cannot be attributed. Both
 * fingerprints must be non-null and equal to attribute it to a send.
 * Implementations own harness payload shapes and their normalization policy.
 * A hook is never a receipt for a terminal agent (spec §3.3, POD-4905): the
 * driver reads it only for the program's own ids. */
export interface TerminalAcceptCorrelation<Observation> {
  accepts(observation: Observation): boolean
  fingerprint(observation: Observation): string | null
  fingerprintText(text: string): string | null
  /**
   * The program's own ids the observation carries for the prompt it is about
   * (POD-4841) — Claude's `prompt_id` on `UserPromptSubmit`. Read only from an
   * observation that credited a send; absent where the channel names none.
   */
  harnessRef?(observation: Observation): HarnessRef | undefined
  /** Exact equality within this program's measured terminal text tolerance. */
  textMatches?(submitted: string, observation: Observation): boolean
}

/**
 * HOW A PROGRAM'S HISTORY PROVES A TERMINAL SEND (spec §5.1, §5.3, POD-4905).
 * A wrapped message is confirmed by the frame id of a prompt entry; a person's
 * own words by order plus text, where the program's tolerance was measured.
 */
export interface TerminalEchoCorrelation {
  /** A prompt entry: an item holding a message somebody sent. Entries nobody
   *  typed (compaction summaries, slash-command records, interrupt markers,
   *  hook feedback) and proof-only queue records are not. */
  accepts(item: TranscriptItem): boolean
  /** The entry's text as it was typed (a recorder may have lifted parts out). */
  typedText(item: TranscriptItem): string
  /** Whether a recorded text is the submitted one, within the program's
   *  measured tolerance. Absent: no order credit for this program. */
  textMatches?(submitted: string, recorded: string): boolean
  /** Whether a recorded entry is the submitted text with every attachment
   *  accounted for, where the program moved typed image paths out of the
   *  text (POD-5923). Present with `textMatches`; where absent, the entry's
   *  `typedText` is held to `textMatches`. */
  entryMatches?(submitted: string, item: TranscriptItem): boolean
}

export interface TerminalAcceptCorrelations {
  hook?: TerminalAcceptCorrelation<unknown>
  'transcript-echo'?: TerminalEchoCorrelation
}

/**
 * WHETHER A HARNESS'S TRANSCRIPT ENTRIES SAY WHEN THEY WERE WRITTEN (POD-4838).
 *
 * The echo proof matches by content, and short prompts repeat, so a record
 * counts toward a send only if the harness wrote it after the send started.
 * The entry's timestamp is the floor, including across daemon restarts.
 * Programs without timestamps can only use a live comparable position.
 *
 * `resolutionMs` is how finely the harness records that time; it is the only
 * slack the comparison allows, since the harness and the daemon share a clock.
 * `'absent'` means the entries carry no usable time: the proof then rests on
 * position alone, and a record in a segment the send never saw proves nothing.
 */
export type TranscriptTimestampFidelity = { resolutionMs: number } | 'absent'

/** Today's stack, named. There is no new mechanism here — `launch()` above is
 *  still the spawn — but the family needs an id and needs to say what it can
 *  prove about a send. */
export interface TerminalRuntimeSpec {
  driverId: DriverId
  /**
   * How this harness's terminal driver proves a send. Only `transcript-echo`:
   * a terminal receipt comes from the program's own history (spec §3.3,
   * POD-4905), and `unverified` is the honest outcome when it does not come.
   */
  sendProof: readonly 'transcript-echo'[]
  /** Omitted matchers cannot prove an accept; the driver never guesses one. */
  acceptCorrelation?: TerminalAcceptCorrelations
  /** Permission and question observations come from native interaction hooks.
   * A submit hook used for receipt correlation does not imply this. */
  interactionsFromHooks?: boolean
  /** Whether the transcript the echo proof reads says when each entry was
   *  written. REQUIRED: every harness answers from its real files, not its
   *  reader, because a reader that accepts a `timestamp` field proves nothing
   *  about a CLI that never writes one. See {@link TranscriptTimestampFidelity}. */
  transcriptTimestamps: TranscriptTimestampFidelity
  /** Provider-poll state transitions are this terminal driver's lifecycle source. */
  lifecycleFromState?: boolean
  /**
   * NOTHING THE PROGRAM HOLDS SURVIVES ITS EXIT (POD-4887; POD-4819 §6.1 N4),
   * *run* on this program: a prompt typed into it that its history, read to
   * the end after the process exited, does not hold is not in its
   * conversation — `failed`/`agent-exited`, safe to resend. Absent: an exit
   * proves nothing, and such a prompt ends `unknown`.
   */
  exitLosesUnrecorded?: true
  /**
   * A PROMPT ENTERED DURING A RUNNING TURN GOES INTO THE PROGRAM'S OWN QUEUE
   * (POD-5855), *run* on this program (docs/measurements/pod-4834-receipt-proof
   * grid §2): Enter on the busy TUI does not cut the turn, and the program takes
   * the prompt in itself, at its next step or as the next turn, one entry per
   * prompt in submit order. Declared, a person's chat is typed at once instead
   * of waiting for the turn to end (`steer`). Absent: never measured, so it
   * waits for the boundary.
   */
  queuesBusyInput?: true
}

/**
 * The shared body of every `select()`: honour an available preference that is
 * valid for this harness (plus either terminal sibling), else take the first
 * available driver in the harness's own ranked order.
 *
 * `ranked` MUST end with this harness's terminal driver id, and that is not a
 * convention — it is what makes the function total. The terminal family is
 * always present (§2), so it is always a legal answer, and a selection policy
 * that could return "nothing" would push a fallback decision into every caller.
 * The last entry is returned even when `available` does not list it: a machine
 * reporting no runnable driver at all is an inventory problem, and answering it
 * with a driver id that then fails to start is a better diagnostic than
 * answering it with silence.
 *
 * Five one-line `select()` implementations rather than five copies of this
 * logic — the per-harness variance is the ORDER, which is the thing worth
 * reading in each manifest.
 */
export function selectRuntimeDriver(
  ctx: SelectionContext,
  ranked: readonly [...DriverId[], DriverId],
): DriverId {
  const available = new Set(ctx.available.map(canonicalDriverId))
  const preference = ctx.preference ? canonicalDriverId(ctx.preference) : undefined
  // An explicit operator choice wins over the policy — but only if the machine
  // can actually run it AND this harness declares it. Without the second half,
  // a machine-wide preference for one harness's healthy server can route a
  // different harness into that server family. Terminal ids are interchangeable
  // at the launch seam, so either terminal preference still explicitly opts out
  // of a harness's preferred server driver.
  if (preference && available.has(preference) && ranked.includes(preference)) {
    return preference
  }
  for (const id of ranked) if (available.has(id)) return id
  return ranked[ranked.length - 1] as DriverId
}

// ---------------------------------------------------------------------------
// Browser-open classification — harness-specific intent, ahead of the daemon's
// generic redirect_uri fallback.
// ---------------------------------------------------------------------------

/** An adapter's verdict on a forwarded browser-open URL: 'login' keeps the
 * pending-login affordance (callback paste-back when a loopback target is
 * derivable); 'link' is a plain open — confirm toast only, no login card and
 * no callback capability. `undefined` = the adapter doesn't recognize the URL
 * and the generic heuristic decides. */
export interface BrowserOpenClassification {
  intent: 'login' | 'link'
}

export interface HarnessHandoffTranscript {
  transcriptPlacement(input: {
    cwd: string
    homeDir: string
    resumeValue: string
    filename: string
    relativeDir?: string
  }): string
  transcriptForExport(input: {
    cwd: string
    homeDir: string
    resumeValue: string
    /** The daemon found a copy in a registered home. Keep its native layout on export. */
    located?: { stateDir: string; path: string }
  }): Promise<{ path: string; relativeDir?: string }>
}

/**
 * A HARNESS'S CONVERSATION AS A FILE IN ONE OF ITS HOMES (credential
 * management §9 "Switching", §10 "Homes"; managed installs §4.6 item 4). The
 * daemon reads it to put a conversation where a resume in another home of the
 * same machine finds it. Separate from cross-machine handoff
 * ({@link HarnessHandoffTranscript}): a harness can move a conversation
 * between its homes without being packaged for another machine.
 */
/**
 * A PODIUM HOME AS SEVERAL FOLDER VARIABLES (managed installs §4.7). Each
 * variable is pointed at its own folder inside the home, so the harness keeps
 * nothing in the person's folders. Variables like XDG's are read by every
 * program, not only the harness, so the harness hands the person's own
 * folders back to the commands its agent runs: the person's value of each
 * variable rides in `<personEnvPrefix><variable>`, and the adapter's own hook
 * (OpenCode's `shell.env` plugin) restores it for those commands.
 */
export interface HarnessHomeFolders {
  /** Each variable, and the folder inside the home it points at. */
  readonly variables: Readonly<
    Record<
      string,
      {
        /** The folder inside the home. */
        readonly dir: string
        /** Where the variable points when unset, relative to the account HOME. */
        readonly personDefault: string
      }
    >
  >
  /** The prefix of the variables that carry the person's own values. */
  readonly personEnvPrefix: string
  /**
   * Variables a launch may point at a folder of its own session instead of the
   * home's: OpenCode seeds a session's effort in a state folder of its own. The
   * home's value applies whenever the launch sets none.
   */
  readonly sessionMayMove?: readonly string[]
}

export interface HarnessConversationFile {
  /**
   * The harness keeps its conversations outside every one of its homes
   * (OpenCode's per-session store under Podium's own data folder), so a
   * resume in any home finds them where they are and placing one moves
   * nothing. `locateInHome` is then never asked.
   */
  readonly outsideHomes?: true
  /**
   * WHERE THE CONVERSATION IS IN ONE CONFIGURATION DIRECTORY (credential
   * management §9 "Switching", §10 "Homes"; epic Task 11). `stateDir` is the
   * harness's state root for a home (`roots(home, { VAR: dir }).state`). The
   * answer is a file inside `stateDir`, or undefined: never a path elsewhere
   * that an index there points at.
   */
  locateInHome(input: {
    stateDir: string
    cwd: string
    resumeValue: string
  }): Promise<string | undefined>
  /**
   * What a person reads when the conversation is in no home, so the harness cannot go on with it:
   * the start, restart or model change that needs it is refused with these words. Declared only
   * by a harness whose program was seen to refuse such a resume. Absent: the resume is tried.
   */
  readonly whenGone?: string
  /** Other files of the conversation to copy beside it (absolute, may not exist). */
  companions?(path: string): string[]
  /**
   * One record of a conversation that continues on another account or model
   * provider: undefined leaves it out, the same object keeps it as it was, a
   * new object replaces it. Codex leaves out encrypted reasoning when the
   * account changes (POD-6893 §3: a foreign one is refused with 400) and
   * records the provider the target runs on. `inPodiumHome`: the target is
   * the Podium home on a credential passed in there (managed installs §4.3),
   * which runs on no login file, so a record of a provider that needs one is
   * rewritten to the provider that does not. The machine's own login kept in
   * the Podium home (§4.2) is a login file, and is not this.
   * Absent: every record carries over.
   */
  carryRecord?(
    record: unknown,
    change: { accountChanged: boolean; modelProvider?: string; inPodiumHome?: boolean },
  ): unknown
  /** After the file was placed or rewritten: the harness's own bookkeeping. */
  afterPlace?(input: { stateDir: string; resumeValue: string; path: string }): Promise<void>
}

// ---------------------------------------------------------------------------
// The adapter — ONE object per harness; the registry is the only dispatch.
// ---------------------------------------------------------------------------

/**
 * Everything Podium needs to drive one coding-agent CLI (#158/#249) — ONE object
 * per CLI, and the single home for behavioral variance between them. A new
 * harness is ONE manifest file + a registry entry (the exhaustive
 * `Record<BuiltinHarnessKind, AgentManifest>` makes a missing kind a type error).
 * The daemon is a generic host
 * over this interface: launch, exec, headless turns, per-session observation and
 * transcript reads all dispatch through the registry — no per-agent tables and no
 * `if (kind === 'codex')` outside it.
 *
 * TOTALITY vs IMPLEMENTATION (POD-303). Every field below must be DECLARED — the
 * compiler enforces that. Fields typed `Declared<T>` need not be IMPLEMENTED: a
 * harness may land with launch and discovery only and say `unsupported('…')` for
 * the rest, then grow them in later PRs. The three always-required fields
 * (`launch`, `discovery`, `inventory`) are the irreducible minimum for a harness
 * Podium can spawn and find conversations for; anything less is not a harness.
 *

 * PRINCIPAL-FREE. A manifest describes SOFTWARE, never a person. It carries no
 * owner, no user id, no visibility class and no grant check — see `HarnessId` in
 * @podium/protocol for why that separation is load-bearing, and
 * docs/multi-user-readiness.md §3.1.1 for where authorization does live. The
 * per-machine RESOLVED fact ("claude-code is installed here, at this version") is
 * a different thing entirely: see `MachineHarnessInventory` in
 * ./inventory/build-inventory.ts.
 */
export interface AgentManifest {
  kind: BuiltinHarnessKind
  /**
   * Browser-safe PRESENTATION + STATIC CATALOG (spec §4.1/§4.5, POD-4538):
   * the adapter's own `descriptor.ts`/`catalog.ts` rows, stated here so the
   * registry totality check covers them — a harness without presentation
   * cannot be offered, so these are plain required fields, never Declared
   * and never declined. The served builder (`descriptors.ts`) and the
   * bundled snapshot generator read them off the manifest; there is no
   * second enumeration to drift. `descriptor.shortLabel` is the ONE
   * human-facing short label (quota, install, menus) — no `displayName`.
   */
  descriptor: HarnessDescriptorData
  catalog: HarnessCatalogData
  /** Static SOFTWARE facts for this CLI. These are deliberately declared beside
   * transcript mapping and launch behavior rather than in a parallel table. */
  capabilities: HarnessCapabilities
  /** The resume.kind stamped on this harness's native conversations. */
  resumeKind: string
  /**
   * Environment isolation owned by this harness.
   *
   * `removeInherited` names controls that describe a parent invocation of the
   * same CLI, never machine configuration for the child Podium owns.
   * `instanceHome` names a CLI-specific home selector that must follow a named
   * instance's HOME; otherwise an ambient selector can redirect the child back
   * into the daemon operator's real harness state.
   *
   * Required (empty is a decision) so a newly added harness cannot silently
   * inherit its parent's identity.
   *
   * `set` names variables every child of this harness gets, whatever spawns
   * it (terminal, engine, headless turn, buffered exec, attach client). It is
   * applied by `harnessChildEnv` after the session env and the wiring env, so
   * neither can switch it off.
   *
   * `operatorSelectors` (POD-6604) names variables that move this harness's
   * folders away from their default under HOME, for a harness that is not
   * pinned by an `instanceHome` because SETTING the selector is not neutral
   * (Claude: `CLAUDE_CONFIG_DIR` also moves `.claude.json` and re-keys the
   * macOS keychain item). An operator who sets one chose it for their own
   * account, so a NAMED account (home ≠ the machine command env's HOME) drops
   * them: its context env, roots, every account read and its child all derive
   * the folders from the account HOME. The machine's own account keeps the
   * operator's value. A value a session layer chooses explicitly still wins.
   */
  environment: {
    /** Selector for an isolated managed login when it is not a propagatable file. */
    managedHomeVariable?: string
    /**
     * A Podium home made of several folder variables (managed installs §4.7),
     * for a harness whose state no single variable moves: OpenCode keeps its
     * config, data, state and cache under the four XDG base directories.
     * Declaring this gives the harness a Podium home just as a single home
     * variable does ({@link harnessHasPodiumHome}).
     */
    homeFolders?: HarnessHomeFolders
    /** Extra selectors for a named account, kept out of the machine's own account. */
    namedAccountEnv?: (home: string) => Readonly<Record<string, string>>
    /** Native account selectors for CLIs that take directory flags rather than
     * environment variables. Applied to agent launches and read-only commands alike. */
    command?: (account: HarnessAccountScope) => {
      args: readonly string[]
      env?: Readonly<Record<string, string>>
    }
    removeInherited: readonly string[]
    instanceHome?: {
      variable: string
      relativeDir: string
    }
    operatorSelectors?: readonly string[]
    set?: Readonly<Record<string, string>>
  }
  /**
   * Where this harness keeps its state for one (home, env) pair (POD-6532).
   * Required, never Declared: every harness has a state root, and a caller that
   * derives one itself is exactly the drift this rule exists to end. Pure path
   * arithmetic — never reads the process environment or the filesystem.
   */
  roots(home: string, env: HarnessEnvironment): HarnessRoots
  /** Machine-local installation and account discovery owned by this harness. */
  inventory: HarnessInventory
  /** Credential files, freshness, identity and harness-local transfer (keychain). */
  credentials: Declared<HarnessCredentials>
  /** Quota endpoint probe, quota-history recovery and token-usage harvest layouts. */
  usage: Declared<HarnessUsage>
  /**
   * How to install this harness's CLI on a fresh machine. Unsupported ⇒ no
   * verified unattended installer; the CLI refuses with the reason.
   */
  install: Declared<HarnessInstallScript>
  /**
   * How Podium installs a release of this harness into its own folder and keeps
   * it current (managed installs, §5.3). Unsupported ⇒ Podium uses only the
   * person's own install of this harness.
   */
  managedInstall: Declared<HarnessInstall>
  /** Interactive spawn command (fresh vs resume, model/effort flags, argv prompt). */
  launch(opts: HarnessLaunchOptions): LaunchArgv
  /**
   * The terms this harness runs on (POD-6858, docs/design/harness-session-posture.md
   * §4.5): a pure function that adds this harness's flags, env, generated files
   * and home edits to what the builders produced, for one launch mode, and
   * names what it cannot meet. Required, never Declared: every harness process
   * runs on some terms, and `applyTerms` checks the section only added.
   */
  posture: PostureSection
  /** Native-conversation discovery provider. */
  discovery: ConversationProvider

  exec: Declared<(opts: HarnessExecOptions) => HarnessExecArgv>

  headless: Declared<HarnessHeadless>
  /** WHICH DRIVER FAMILIES this CLI supports and how to reach each (POD-1761).
   *  Required, so a new harness cannot land without saying how it is driven —
   *  the same totality argument as every other field here. Declarations only in
   *  W1: W3 wires the terminal driver behind it, W5 the opencode server one. */
  runtime: AgentRuntimeAxis
  /** Hook/observer state provider. Unsupported ⇒ phase stays 'unknown' rather
   *  than being guessed from another harness's output conventions. */
  state: Declared<AgentStateProvider>
  /**
   * Turns what the agent itself reports in its terminal (OSC 7501), with its hooks, into its state
   * (POD-9458). Its terminal host then answers the agent's question whether status is supported.
   * Absent ⇒ the host does not answer, and {@link state} alone tells the state. `seed` is the
   * session's last known state.
   */
  statusReducer?: (seed?: AgentState) => StatusReducer
  /** Hook install layout, payload codec and transport (POD-4472). Unsupported ⇒
   *  this harness posts no hook payloads; observation is poll/classifier only
   *  and the family installs no per-session hook wiring. */
  instrumentation: Declared<HarnessInstrumentation>
  /** State channels in strict preference order; software provenance only. */
  stateChannels: readonly StateChannelDeclaration[]
  /** Per-session native-store observation (state observer + live tail setup).
   *  Unsupported ⇒ no native-store observation; transcript and status stay blind. */
  observer: Declared<HarnessObserver>
  /** Transcript relocation for cross-machine handoff. Unsupported means this
   * harness cannot be packaged even if it otherwise has readable history. */
  handoffTranscript: Declared<HarnessHandoffTranscript>
  /** Where a conversation is in one of this harness's homes, for a switch or
   *  a wake in another home on the same machine. Unsupported ⇒ a switch that
   *  changes the home hands off instead (`homes/conversation.ts`). */
  conversationFile: Declared<HarnessConversationFile>

  /** Transcript reads. Unsupported ⇒ this harness's conversations cannot be read
   *  back (no chat switcher, no BTW); the session still runs. POD-398 folds the
   *  per-CLI record→items mappers in behind this field. */
  transcript: Declared<HarnessTranscript>
  /** Pure composer readiness rule (POD-4477). Unsupported ⇒ the browser client
   *  runs no input-ready heuristic for this harness. */
  composer: Declared<HarnessComposer>
  /** Harness-specific browser-open classification (this harness's known login
   *  vs plain-link URLs), consulted BEFORE the daemon's generic redirect_uri
   *  heuristic. Unsupported (or returning undefined) ⇒ generic fallback decides.
   *  POD-738 owns making this a fully declared capability. */
  classifyBrowserOpen: Declared<(url: URL) => BrowserOpenClassification | undefined>
}

export interface StateChannelDeclaration {
  source: AgentStateEventSource
  confidence: number
  /** Concrete native mechanism and turn boundary for capability ledgers. */
  mechanism: string
  fallbackWhen?: string
}

/** Static per-CLI feature declarations. This is software metadata: it carries no
 * machine, owner, principal, grant, or visibility state. Resolved installation
 * availability is the separate machine-keyed `MachineHarnessInventory`. */
export interface HarnessCapabilities {
  /** Accepts the first prompt as a trailing positional argv token. */
  argvPrompt: boolean
  /** How a reasoning-effort override reaches the CLI. */
  effortFlag: 'effort' | 'codex-config' | 'variant' | 'none'
  /** Has a native extra-system-prompt flag. */
  systemPromptFlag: boolean
  /** An interactive launch accepts a caller-chosen id for a NEW conversation
   *  (HarnessLaunchOptions.newSessionId), and creating the session that way
   *  materializes its transcript at boot rather than at the first turn. Declaring
   *  it makes the daemon mint the id, so a session that is spawned and left idle
   *  is still bound and readable. [POD-386] */
  newSessionIdFlag: boolean
  /** The host can read local quota/rate-limit state. */
  quota: boolean
  /** The CLI's OSC terminal title is meaningful and should be forwarded. */
  oscTitle: boolean
  /** Reads a native subagent-model environment variable. */
  subagentModelEnv: boolean
  /** What this harness records of the agent's finished thinking under
   *  Podium's launch settings (POD-9052): the reasoning itself, a summary of
   *  it, or nothing a reader can show. Podium changes no reasoning setting;
   *  this states what the transcript holds, so a client app can say so. */
  thinking: 'full' | 'summary' | 'none'
  /** Native TUI honours Podium's prompt-mode hint keys. */
  promptModeHints: boolean
  /** Sessions can be packaged and moved to another machine. */
  handoff: boolean
  /** A one-shot invocation can mount Podium's HTTP MCP tool endpoint. */
  mcp: 'full' | 'none'
  /** How Podium state hooks reach the harness. */
  hookInstall: 'settings-args' | 'global-env' | 'none'
  /** Durable observation provider persisted on the server, when one exists. */
  observationProvider: ObservationProvider | 'none'
  /** Binding/ack protocol used by the daemon observer host. */
  observationProtocol: 'claude-causal' | 'codex-exact' | 'generic'
  /** A submitted CR needs transcript/state verification and bounded retry. */
  submitVerification: boolean
  /**
   * WHEN THIS HARNESS'S COMPOSER IS KNOWN TO ACCEPT TYPED INPUT (POD-2823).
   *
   * A PTY bind makes a session LIVE before the CLI has mounted its composer.
   * Bytes written into that window are accepted by the pty and dropped by the
   * app — a send that leaves no trace anywhere, which is the worst shape a lost
   * message can have. Every harness has the window; what varies is how Podium
   * can tell it has closed, and that is what this declares.
   *
   * - `on-bind` — no window worth guarding. The composer takes input as soon as
   *   the session is live.
   * - `process-settle` — the window is VISIBLE: the process reports `starting`
   *   until its TUI is up, so waiting for the status to settle is proof enough.
   *   Grok, whose first-turn no-op POD-549 measured.
   * - `confirmed-turn` — the window is INVISIBLE. `live` says nothing about the
   *   composer, so the only proof an input landed is the user turn appearing in
   *   the transcript. The first send after a bind is routed through the queue
   *   and confirmed; later sends type directly. Claude Code.
   *
   * IT REPLACED A HARNESS NAME, AND IT IS NOT `submitVerification`. The server
   * asked `agentKind === 'claude-code' && needsSubmitVerification(agentKind)`,
   * and the literal was there because the capability OVER-MATCHES: grok declares
   * `submitVerification: true` as well, so reading that field alone would have
   * put every post-first-turn grok send behind a readiness proof it does not
   * need. Two harnesses share the verification property and do NOT share this
   * one; conflating them is what made a name check look necessary.
   *
   * SINGLE-VALUED on purpose: a harness has one answer to "how do I know the
   * composer is up", and two booleans could say both or neither.
   */
  composerReadiness: 'on-bind' | 'process-settle' | 'confirmed-turn'
  /**
   * The first user turn cannot be started by bracketed-paste into a fresh TUI.
   * Chat send must type the prompt as raw keystrokes (the native-view path)
   * until a user turn exists; later turns keep paste. [POD-549, POD-901]
   */
  rawFirstTurn: boolean
  /** Interactive native resume ids must be exclusive to one Podium pane. */
  exclusiveInteractiveResume: boolean
  /** First user transcript item may replace the generic launch title. */
  promptTitleFallback: boolean
  /** How a one-shot invocation receives Podium's MCP configuration. */
  mcpConfigTransport: 'path' | 'inline' | 'none'
  /**
   * The keystroke that aborts a RUNNING turn in this CLI's interactive TUI.
   * There is no universal one, and providers can change it between releases.
   * Sending the wrong key is a silent no-op, so each built-in manifest records
   * the key verified against its current native TUI. `esc-twice` is a CLI
   * that aborts only on a second Esc (the first merely arms it).
   */
  interruptKey: 'esc' | 'esc-twice' | 'ctrl-c'
  /**
   * Pressing {@link interruptKey} while NO turn is running exits the CLI.
   * Declared per harness rather than derived from the key, because the same byte
   * can be harmless in one CLI and terminal in another.
   */
  interruptQuitsWhenIdle: boolean
}

/** @deprecated Renamed to `AgentManifest` (POD-303/POD-325 vocabulary: the object
 *  is a manifest, not an adapter). Alias kept so POD-398/399 can retire the last
 *  external call sites without widening this leaf's diff. */
export type HarnessAdapter = AgentManifest

/** 'auto' (or empty) is the sentinel for "no override" — the CLI decides. */
export function isSet(value: string | undefined): value is string {
  return !!value && value !== 'auto'
}

/**
 * The trailing argv tokens that hand an argv-capable CLI its initial prompt.
 *
 * The `--` is load-bearing: every CLI Podium launches parses argv with a
 * conventional parser (commander for claude, clap for codex/grok), and a prompt
 * whose first character is `-` — a bullet list, a diff hunk, a flag the user
 * quoted — is read as an option instead of the positional prompt. Claude 2.1.234
 * given a description starting `- remove` died in ~1s with
 * `error: unknown option '- remove …'`, before any conversation or transcript
 * existed; clap prints the same fix as its own tip ("to pass '- ' as a value,
 * use '-- - '"). `--` ends option parsing, so the prompt reaches the agent
 * verbatim whatever it contains [POD-1317].
 *
 * A blank or whitespace-only prompt yields no tokens at all — a bare launch
 * stays bare, and no stray `--` reaches the CLI. The prompt itself is passed
 * UNTRIMMED: only the emptiness test trims, so leading indentation the user
 * wrote survives.
 */
export function promptArgv(initialPrompt: string | undefined): string[] {
  return initialPrompt?.trim() ? ['--', initialPrompt] : []
}

/** Shared by the file-chain adapters' `chainPaths` existence checks. */
export async function transcriptFileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
