import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { createLogger } from '@podium/logger'
import type { AcceptedCredential } from '@podium/model'
import { promptEchoCorrelation, submitHookCorrelation } from '../../accept-correlation.js'
import { withStateChannel } from '../../agent-state/types.js'
import { hostTools } from '../../host-tools.js'
import { composeAgentInstructions } from '../../instructions.js'
import {
  type AgentManifest,
  accountIdentity,
  credentialFileReader,
  type HarnessEnvironment,
  type HarnessObservationLease,
  isSet,
  promptArgv,
  selectRuntimeDriver,
  supported,
  unsupported,
} from '../../manifest.js'
import { classifyCodexLoginStatus } from '../../manifests/codex-login-status.js'
import { MCP_HEADER_ENV_PREFIX, mcpHeaderEnvVariable } from '../../mcp-header-env.js'
import { scheduleStatPoll } from '../../transcript-types.js'
import { CODEX_VERSION_POLICY, harnessVersionFloor } from '../../version-policy.js'
import { readFreshnessFromAuthContents, readIdentityFromAuthContents } from './auth-identity.js'
import { codexCatalog } from './catalog.js'
import { codexComposer } from './composer.js'
import { codexContext } from './context.js'
import { codexInvocationPublisher } from './context-invocation.js'
import { codexConversationFile } from './conversation-file.js'
import { CodexCredentialAbsenceGrace } from './credential-absence-grace.js'
import { codexCredentials, codexSandboxCopyEnd } from './credentials.js'
import { codexDescriptor } from './descriptor.js'
import { createCodexConversationProvider } from './discovery.js'
import { codexInstall, codexManagedInstall } from './install.js'
import { codexInstrumentation } from './instrumentation.js'
import { createOwnedCodexRolloutResolver, hostProcessInspection } from './owned-rollout.js'
import {
  CHATGPT_PLAN_TOKEN_VARIABLE,
  codexApiKeyProviderArgs,
  codexPlanProviderArgs,
  OPENAI_API_KEY_VARIABLE,
} from './plan-provider.js'
import { codexMcpServerKey, codexPosture } from './posture.js'
import { codexRoots, codexRootsFor } from './roots.js'
import {
  codexStateProvider,
  observeCodexState,
  resolvePinnedCodexRollout,
} from './state-provider.js'
import { codexPromptTextMatches, codexTranscript } from './transcript.js'
import { codexUsage } from './usage.js'

const log = createLogger('harness:codex')

interface CodexAuthFile {
  tokens?: {
    access_token?: string
    refresh_token?: string
    id_token?: string
    /** UNBRANDED BY DECISION: a provider account id, not a server-minted Podium AccountId. */
    account_id?: string
  }
}

function codexAuthPath(homeDir: string, env: HarnessEnvironment): string {
  return join(codexRoots(homeDir, env).credentials, 'auth.json')
}

function codexProfile(idToken: string | undefined): string | undefined {
  const payload = idToken?.split('.')[1]
  if (!payload) return undefined
  try {
    // Display metadata only: authentication still uses the original credential
    // and never trusts these unverified claims for authorization decisions.
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      email?: unknown
      name?: unknown
    }
    return accountIdentity(claims.name, claims.email)
  } catch {
    return undefined
  }
}

/** UNBRANDED BY DECISION: a provider account id, not a server-minted Podium AccountId. */
function maskedAccountId(accountId: string): string {
  return accountId.length <= 8 ? '••••' : `${accountId.slice(0, 4)}…${accountId.slice(-4)}`
}

/** Header names Podium uses to carry the MCP auth bearer. codex 0.144.5's rmcp
 *  Streamable-HTTP client must receive this as a FIRST-CLASS `bearer_token_env_var`
 *  (see below) — a raw `http_headers` bearer makes it attempt OAuth and die. */
const CODEX_AUTH_HEADERS = new Set(['x-podium-mcp-token', 'authorization'])

const codexCredentialAbsenceGrace = new CodexCredentialAbsenceGrace()

/** The credential types Codex accepts and how each is delivered (credential management §5). */
const CODEX_ACCEPTS: readonly AcceptedCredential[] = [
  {
    type: 'openai.api-key',
    deliver: { kind: 'env', variable: OPENAI_API_KEY_VARIABLE },
    // In the Podium home there is no login file for the built-in provider to
    // read (managed installs §4.3, POD-7267).
    homeStartArgs: codexApiKeyProviderArgs(),
  },
  { type: 'openai.chatgpt-login', deliver: { kind: 'home' } },
  // A ChatGPT plan signed in to Podium reaches Codex as the token of a
  // model provider the server driver is started with (plan Task 15); the
  // terminal driver has no such start, so the line is limited to it.
  {
    type: 'openai.chatgpt-plan',
    deliver: { kind: 'env', variable: CHATGPT_PLAN_TOKEN_VARIABLE },
    drivers: ['codex-app-server'],
    startArgs: codexPlanProviderArgs(),
  },
]

/**
 * The environment variables these lines deliver: the credentials Codex's
 * `shell_environment_policy.exclude` must keep out of the commands the agent
 * runs (with the MCP header variables, `CODEX_COMMAND_ENV_EXCLUDE`), and no
 * other credential. Read off the lines so the names are stated once.
 * (Its `ignore_default_excludes=false` would also strip every other *KEY*,
 * *SECRET* and *TOKEN* variable, such as GH_TOKEN, which agents rely on.)
 */
function deliveredEnvVariables(lines: readonly AcceptedCredential[]): string[] {
  return lines.flatMap((line) => (line.deliver.kind === 'env' ? [line.deliver.variable] : []))
}

/** The prefix of the per-server variable carrying the bearer token to codex. */
const MCP_BEARER_ENV_PREFIX = 'PODIUM_MCP_BEARER_'

/** Deterministic per-server env var carrying the bearer token to codex. */
function bearerEnvVar(serverName: string): string {
  return `${MCP_BEARER_ENV_PREFIX}${serverName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
}

const CODEX_COMMAND_ENV_EXCLUDE = `shell_environment_policy.exclude=${JSON.stringify([
  ...deliveredEnvVariables(CODEX_ACCEPTS),
  `${MCP_BEARER_ENV_PREFIX}*`,
  `${MCP_HEADER_ENV_PREFIX}*`,
])}`

/**
 * A server name as Codex's `-c mcp_servers.<name>` takes it: a bare TOML key. Codex splits a
 * `-c` key on "." without reading it as TOML (every version since 0.2.0), so a quoted key keeps
 * its quotes: `mcp_servers."podium"` names a server `"podium"`. Since about 0.60 Codex skips a
 * server whose name fails `^[a-zA-Z0-9_-]+$` (0.160 widened it with `:@/.`), so that server
 * mounts no tools and nothing says so (measured on 0.169.0, POD-7893). This pattern is the
 * narrowest of those, and every character in it is a bare-key character.
 */
const CODEX_MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/

/**
 * Translate a Claude-shaped MCP config JSON into codex `-c` TOML overrides:
 * `mcp_servers.<name>.url="…"`, the auth bearer via `bearer_token_env_var`, and
 * any remaining identity headers via `env_http_headers={"k"="VAR"}`, each value
 * in the returned env: no header value is ever in the argv (POD-7887). JSON string
 * literals are valid TOML basic strings, so JSON.stringify quotes every value and
 * header name safely; the server name stays a bare key (`CODEX_MCP_SERVER_NAME`).
 * An unparseable config, or a server name Codex would skip, THROWS rather than
 * quietly yielding a tool-less run — the caller reports the failed turn, so the
 * tool loss is visible on the thread (never silent).
 *
 * AUTH TRANSPORT (POD-1021): codex 0.144.5's rmcp Streamable-HTTP client opens a
 * URL server by probing for OAuth. If the bearer is smuggled as a plain
 * `http_headers` entry, codex doesn't recognise the server as statically
 * authenticated, runs OAuth discovery, finds none, and the transport worker
 * quits with `Auth(AuthorizationRequired)` — killing the whole turn. Declaring
 * the token via the first-class `bearer_token_env_var` field makes codex send
 * `Authorization: Bearer <token>` over plain POST and skip OAuth entirely. The
 * token rides an env var (returned here) rather than argv, which also keeps it
 * out of process listings. Podium's MCP route accepts either `x-podium-mcp-token`
 * or `Authorization: Bearer`, so the switch is transparent server-side.
 */
/**
 * EXPORTED FOR THE APP-SERVER DRIVER (POD-1761 W6), not widened for it.
 *
 * The `-c` mechanism below is the one verified against codex 0.144.5, and the
 * app-server child mounts MCP servers exactly the same way an `exec` run does —
 * so the driver's daemon host calls THIS rather than growing a second
 * translation that would drift from it on the first field Codex renames. The
 * `context` argument is what distinguishes their error text and nothing else.
 */
export function codexMcpArgs(
  mcpConfig: string | undefined,
  context: 'harness' | 'headless' | 'app-server',
): { args: string[]; env: Record<string, string> } {
  if (!mcpConfig) return { args: [], env: {} }
  let servers: Record<string, { url?: string; headers?: Record<string, string> }>
  try {
    servers = (JSON.parse(mcpConfig) as { mcpServers?: typeof servers }).mcpServers ?? {}
  } catch {
    if (context === 'headless') {
      throw new Error('malformed MCP config for codex — refusing a tool-less headless turn')
    }
    log.warn('malformed MCP config for codex — refusing a tool-less run', { context })
    throw new Error(`malformed MCP config for codex — refusing a tool-less ${context} run`)
  }
  const args: string[] = []
  const env: Record<string, string> = {}
  for (const [name, srv] of Object.entries(servers)) {
    if (!srv.url) continue
    if (!CODEX_MCP_SERVER_NAME.test(name)) {
      // Codex would drop it without a word; a run without its tools must not look like one with.
      throw new Error(
        `MCP server name ${JSON.stringify(name)} is not one codex mounts (letters, digits, "_" and "-" only) — refusing a tool-less ${context} run`,
      )
    }
    // One spelling of the key, shared with the posture section, which reads
    // these args to approve the Podium servers a launch mounts.
    const key = codexMcpServerKey(name)
    args.push('-c', `${key}.url=${JSON.stringify(srv.url)}`)
    const headers = Object.entries(srv.headers ?? {})
    const auth = headers.find(([k]) => CODEX_AUTH_HEADERS.has(k.toLowerCase()))
    if (auth) {
      const envVar = bearerEnvVar(name)
      // codex prepends "Bearer " itself; strip any existing prefix.
      env[envVar] = auth[1].replace(/^Bearer\s+/i, '')
      args.push('-c', `${key}.bearer_token_env_var=${JSON.stringify(envVar)}`)
    }

    // token) rides an env variable too: `env_http_headers` maps the header to
    // the variable holding its value, so no value is in the argv, where any
    // user on the machine could read it (POD-7887; codex 0.169.0 parses it).
    const rest = headers.filter(([k]) => !CODEX_AUTH_HEADERS.has(k.toLowerCase()))
    if (rest.length > 0) {
      const toml = rest
        .map(([k, v]) => {
          const variable = mcpHeaderEnvVariable(env, name, k)
          env[variable] = v
          return `${JSON.stringify(k)}=${JSON.stringify(variable)}`
        })
        .join(',')
      args.push('-c', `${key}.env_http_headers={${toml}}`)
    }
  }
  // The values ride codex's env; the commands the agent runs must not inherit them (POD-7893).
  if (Object.keys(env).length > 0) args.push('-c', CODEX_COMMAND_ENV_EXCLUDE)
  return { args, env }
}
export function codexTranscriptPlacement(
  home: string,
  relativeDir: string | undefined,
  filename: string,
): string {
  const safeDir = (relativeDir ?? '').split(/[\\/]+/u).filter((part) => part && part !== '..')
  // A handoff places into the TARGET home's default store: the importing
  // daemon holds no environment for it yet.
  return join(codexRoots(home, {}).transcripts, ...safeDir, basename(filename))
}

/**
 * How codex is told which thread to reopen, shared by the terminal launch and
 * the server family's client terminal.
 *
 * Codex prompts when a resumed thread's recorded cwd differs from the
 * directory it was launched in. That is normal after a cross-machine handoff:
 * the repository was cloned under a different absolute path. -C is Codex's
 * supported, invocation-scoped choice of the CURRENT directory, so the
 * imported session resumes unattended without persisting a user-wide
 * resume_cwd preference.
 */
function codexResumeArgs(cwd: string, threadId: string): string[] {
  return ['resume', '-C', cwd, threadId]
}

export const codexManifest: AgentManifest = {
  kind: 'codex',
  descriptor: codexDescriptor,
  catalog: codexCatalog,
  capabilities: {
    argvPrompt: true,
    effortFlag: 'codex-config',
    systemPromptFlag: false,
    newSessionIdFlag: false,
    quota: true,
    oscTitle: false,
    subagentModelEnv: false,
    // The reasoning summary, when the model writes one; else encrypted only. (POD-9052)
    thinking: 'summary',
    promptModeHints: false,
    handoff: true,
    mcp: 'full',
    hookInstall: 'global-env',
    observationProvider: 'codex',
    observationProtocol: 'codex-exact',
    submitVerification: false,
    composerReadiness: 'on-bind',
    rawFirstTurn: false,
    exclusiveInteractiveResume: true,
    promptTitleFallback: false,
    mcpConfigTransport: 'inline',
    // Measured against the real 0.150.1 TUI (POD-1733): one Esc mid-turn prints
    // "Conversation interrupted". At an idle prompt it arms "esc again to edit
    // previous message" instead of exiting the process, so the server can send
    // it without the old Ctrl-C idle guard.
    interruptKey: 'esc',
    interruptQuitsWhenIdle: false,
  },
  resumeKind: 'codex-thread',
  roots: codexRoots,
  environment: {
    removeInherited: [],
    instanceHome: { variable: 'CODEX_HOME', relativeDir: '.codex' },
    // Terminal-protocol compatibility for codex's TUI, in the primary pane and
    // in an attach client alike. Inert for app-server and exec children.
    set: { CODEX_TUI_DISABLE_KEYBOARD_ENHANCEMENT: '1' },
  },

  inventory: {
    executable: { names: ['codex'], versionArgs: ['--version'] },
    loginCommandProbe: unsupported('Codex login detection still uses its guarded local auth file'),
    // `--device-auth`: the default sign-in starts a callback server on
    // localhost:1455 of the machine Codex runs on, which a browser on another
    // computer (the person's, looking at a Podium terminal) cannot reach. The
    // device flow prints a link and a one-time code instead (POD-6893 S1).
    loginCommand: supported({ args: ['login', '--device-auth'] }),
    signOutCommand: { args: ['logout'] },
    loginIdentity: supported((homeDir, env?: HarnessEnvironment) =>
      codexCredentials.identity(credentialFileReader(codexCredentials, homeDir, env)),
    ),
    portableCredential: supported({
      // Read off the credentials section: one file layout, two readers would
      // drift the way the daemon's two Codex credential lists did.
      files: codexCredentials.files.map((file) => join(file.dirName, file.fileName)),
      compareFreshness: (a, b) =>
        codexCredentials.files.find((file) => file.propagatable)?.compareFreshness(a, b) ?? null,
    }),
    sandboxSetup: {
      root: '.codex',
      shared: ['AGENTS.md', '.agents/skills'],
      instructions: ['AGENTS.md', 'AGENTS.override.md'],
      markdown: ['skills', 'prompts'],
      plugins: ['plugins'],
      agentToml: {
        directory: 'agents',
        keys: ['name', 'description', 'developer_instructions', 'model', 'model_reasoning_effort'],
      },
      settings: {
        'config.toml': {
          keys: [
            'model',
            'model_reasoning_effort',
            'model_reasoning_summary',
            'model_verbosity',
            'personality',
            'plan_mode_reasoning_effort',
          ],
          mcp: 'mcp_servers',
        },
      },
    },
    sandboxLogin: {
      way: 'access-token',
      why: 'OpenAI refresh tokens work once: a second use answers refresh_token_reused and needs a new sign-in (codex-rs/login/src/auth/manager.rs). An access token carries its own end and is used without being spent.',
    },
    // Codex's own precedence, in order: OPENAI_API_KEY, CODEX_API_KEY,
    // CODEX_ACCESS_TOKEN — each ahead of the ChatGPT login in `auth.json`.
    // The app-server host strips a WIDER set (`STRIPPED_CODEX_CREDENTIALS`,
    // `@podium/harness/driver/host`), reaching org and base-url as well; those redirect
    // a session rather than re-authenticate it, and this field is only about
    // which account answers.
    /**
     * WHY THE LIST EXISTS: codex PREFERS an inherited API key over the stored
     * ChatGPT login. A daemon carries whatever the operator's shell had, so
     * without the strip a session bills an API account while the operator
     * believes they are demonstrating subscription auth — invisibly, with a
     * working session as the evidence.
     *
     * `OPENAI_BASE_URL` is here though it is not a credential: it redirects the
     * session to a different provider entirely, which is the same silent
     * substitution wearing a different name.
     *
     * THE LAST THREE ARRIVED FROM `STRIPPED_CODEX_CREDENTIALS` (POD-2823). That
     * constant was declared beside the app-server version gate and this array
     * was declared here, and the two had already drifted: every codex spawn that
     * read the MANIFEST — the PTY path, the login probes — was leaving
     * `OPENAI_ORGANIZATION`, `OPENAI_ORG_ID` and `OPENAI_BASE_URL` in the child's
     * environment, while the app-server path stripped them. Same question, two
     * homes, different answers. This is now the only home; the constant reads it.
     *
     * THE STRIP IS THE MECHANISM, NOT THE PROOF. The app-server driver
     * separately asks the server which credential it actually chose
     * (`getAuthStatus`), because codex resolves them from several places and a
     * strip only proves what WE did.
     */
    foreignCredentialEnv: [
      'OPENAI_API_KEY',
      'CODEX_API_KEY',
      'CODEX_ACCESS_TOKEN',
      'OPENAI_ORGANIZATION',
      'OPENAI_ORG_ID',
      'OPENAI_BASE_URL',
    ],
    accepts: CODEX_ACCEPTS,
    hideFromCommands: { args: ['-c', CODEX_COMMAND_ENV_EXCLUDE] },
    // What a started session is on, in Codex's own words (credential
    // management §9 "Launching"). It reads the stored login, not the key in
    // the environment, which is exactly the disagreement worth reporting.
    authStatusProbe: {
      args: ['login', 'status'],
      timeoutMs: 12_000,
      classify: classifyCodexLoginStatus,
    },
    detectLogin(homeDir, env: HarnessEnvironment) {
      const path = codexAuthPath(homeDir, env)
      let contents: string
      try {
        contents = readFileSync(path, 'utf8')
      } catch {
        // auth.json is replaced in place. A missing file under an existing
        // .codex directory is a write in progress; a missing directory is a
        // settled structural absence and must be reported immediately.
        return codexCredentialAbsenceGrace.missing(path, existsSync(dirname(path)))
      }
      let file: CodexAuthFile
      try {
        file = JSON.parse(contents) as CodexAuthFile
      } catch {
        return codexCredentialAbsenceGrace.present(path, { state: 'out' })
      }
      const tokens = file.tokens
      // A sandbox's copy has no refresh token on purpose (POD-9336): it is a login until its
      // access token ends, and only in the shape Codex sends (POD-9360).
      const copyEnd = codexSandboxCopyEnd(contents)
      const liveCopy = copyEnd !== undefined && copyEnd > Date.now()
      if (!tokens?.access_token || (!tokens.refresh_token && !liveCopy)) {
        return codexCredentialAbsenceGrace.present(path, { state: 'out' })
      }
      const account =
        codexProfile(tokens.id_token) ??
        (tokens.account_id
          ? `ChatGPT · ${maskedAccountId(tokens.account_id)}`
          : 'ChatGPT subscription')
      const identity = readIdentityFromAuthContents(contents)
      const freshness = readFreshnessFromAuthContents(contents)
      return codexCredentialAbsenceGrace.present(path, {
        state: 'in',
        account,
        ...(identity ? { identity } : {}),
        ...(freshness !== undefined ? { freshness } : {}),
      })
    },
  },

  credentials: supported(codexCredentials),
  usage: supported(codexUsage),
  install: supported(codexInstall),
  managedInstall: supported(codexManagedInstall),

  posture: codexPosture,
  launch(opts) {
    // Session identity never enters model-visible instructions.
    // Official hooks bind the stable Podium pane id to Codex's native thread id.
    const instructions = composeAgentInstructions(opts.instructions ?? [])
    // The session's tool mounts (POD-7776), the way `exec` and the app-server mount them: the
    // bearer header through an env variable, the rest as `-c` overrides. The posture section
    // reads these args to approve each mounted server's tools.
    const mcp = codexMcpArgs(opts.mcpConfig, 'harness')
    return {
      args: [
        ...(opts.resume ? codexResumeArgs(opts.cwd, opts.resume.value) : []),
        ...(isSet(opts.model) ? ['--model', opts.model] : []),
        ...(isSet(opts.effort) ? ['-c', `model_reasoning_effort=${opts.effort}`] : []),
        ...(instructions ? ['-c', `developer_instructions=${JSON.stringify(instructions)}`] : []),
        ...mcp.args,
        // Trust, the sandbox's loopback, the update menu and the approval
        // mode are the posture section's (./posture.ts), placed before `--`.
        // `--` ends clap's option parsing; without it a prompt starting with `-`
        // dies as "unexpected argument" before the TUI ever opens [POD-1317].
        // Keep this last — a later arg would be parsed as another positional.
        ...promptArgv(opts.initialPrompt),
      ],
      ...(Object.keys(mcp.env).length > 0 ? { env: mcp.env } : {}),
      cwd: opts.cwd,
    }
  },

  exec: supported((opts) => {
    const model = opts.model && opts.model !== 'auto' ? opts.model : undefined
    const sys = opts.systemPrompt?.trim() ? opts.systemPrompt.trim() : undefined
    // No native extra-system-prompt flag — prepend it to the prompt.
    const prompt = sys ? `${sys}\n\n---\n\n${opts.prompt}` : opts.prompt
    const mcp = codexMcpArgs(opts.mcpConfig, 'harness')
    return {
      args: [
        'exec',
        '--skip-git-repo-check',
        ...(model ? ['--model', model] : []),
        // Podium's MCP servers as per-invocation config overrides: verified on
        // codex-cli 0.144.5 that `mcp_servers.<name>.url` + `.bearer_token_env_var`
        // (+ `.env_http_headers` for identity, POD-7887) mount a streamable HTTP server over
        // plain POST. Codex has no --allowedTools equivalent: the run rides
        // `codex exec`'s own default read-only sandbox, and MCP tool calls
        // need no approval flag in exec mode.
        // Prompt as positional is safe here: `-c` is single-value (clap
        // `<key=value>`), no variadic flag precedes the positional. The
        // daemon closes stdin immediately, else codex would block appending
        // a `<stdin>` block from the never-EOF pipe.
        ...mcp.args,
        prompt,
      ],
      ...(Object.keys(mcp.env).length > 0 ? { env: mcp.env } : {}),
    }
  }),

  // The one harness where the server family is the default for EVERY auth mode:
  // ChatGPT subscription auth works headless (`~/.codex/auth.json` serves `exec`
  // and `app-server` alike), so there is no auth mode that forces the terminal.
  runtime: {
    context: codexContext,
    server: supported({
      driverId: 'codex-app-server',
      kind: 'jsonrpc',
      spawn: ['codex', 'app-server'],
      /**
       * A PRIVATE PER-SESSION UNIX LISTENER, SHARED WITH THE STOCK TUI.
       *
       * The audit-era stdio host was a valid private engine path, but it could
       * not support `codex resume --remote`. The pinned 0.147.0 listener carries
       * JSON-RPC as WebSocket text frames over Unix and accepts multiple clients,
       * so Podium's driver and the stock TUI now share one app-server process.
       *
       * The socket lives below the instance state root in a 0700 directory and
       * is mode 0600. Those filesystem permissions are the local authentication
       * boundary, so a separate correlation secret is neither accepted by this
       * transport nor required.
       */
      transport: 'unix-socket',
      requiresPerSessionSecret: false,
      // Only the floor controls admission; fixture verification is informational.
      versionRange: supported(harnessVersionFloor(CODEX_VERSION_POLICY)),
      verifiedThrough: CODEX_VERSION_POLICY.verifiedThrough,
      /**
       * `codex resume --remote <socket>` — the stock TUI, joined to the
       * app-server this session is already running.
       *
       * SHARES `codexResumeArgs` WITH `launch()`, not restated. How codex is
       * told which thread to reopen (`resume -C <cwd> <threadId>`, and the
       * `-C` reason recorded there) is one fact, and a second copy of it here
       * would drift the way this epic keeps finding second copies drift. What
       * is genuinely extra is `--remote`: the address of the per-session Unix
       * listener the TUI dials DIRECTLY. The rest of `launch()`'s argv is NOT
       * carried over: the engine already holds model, effort and instructions,
       * and Codex rejects permission overrides on a remote resume.
       *
       * THAT DIRECT DIAL IS ALSO A TEARDOWN OBLIGATION. The stock TUI holds its
       * own writer to the listener, so a client left alive after the control
       * lease is released could push queued keystrokes past the lease gate. The
       * daemon closes every client terminal on release for exactly this reason
       * — unconditionally, so the obligation cannot be lost by asking which
       * harness this is.
       */
      clientTerminal: supported({
        labelToken: 'cx',
        /**
         * NEVER PARKED: the obligation the block above states. The stock TUI
         * holds its own writer to the per-session Unix listener, so a client
         * left warm after the control lease is released could push queued
         * keystrokes straight past the daemon's lease gate. Dropping the
         * daemon's handle would not revoke that writer; only ending the process
         * does.
         */
        parkOnRelease: false,
        launch: ({ cwd, conversation, endpoint }) => ({
          args: [
            ...codexResumeArgs(cwd, conversation),
            // NO PERMISSION OVERRIDES on a `--remote` resume. Codex (0.166.0
            // and 0.167.1 checked) refuses one, such as the loopback override
            // `-c sandbox_workspace_write.network_access=true`, with
            // "Permission overrides are not supported when resuming a remote
            // task." and exits, because any `--remote` socket other than
            // Codex's own default daemon socket counts as remote. The
            // app-server owns the thread's sandbox. The posture section adds
            // only the update-menu switch here.
            ...(endpoint.address ? ['--remote', endpoint.address] : []),
          ],
          cwd,
        }),
      }),
    }),
    embedded: unsupported('Codex ships a server, not a library to host in-process'),
    // The permanent fallback: a protocol break degrades Codex sessions to the
    // terminal driver instead of stranding them (spec §3, churn stance).
    // Deferred pending POD-4076: Codex hook trust determines whether poll is
    // primary or reconciliation, so lifecycleFromState remains unset for now.
    terminal: {
      driverId: 'generic-pty',
      sendProof: ['transcript-echo'],
      acceptCorrelation: {
        hook: submitHookCorrelation('codex-turn', codexPromptTextMatches),
        'transcript-echo': promptEchoCorrelation(codexPromptTextMatches),
      },
      // Rollout records carry an ISO `timestamp` at millisecond resolution
      // (checked against real rollouts, 2026-09-29).
      transcriptTimestamps: { resolutionMs: 1 },
      // N4 (POD-4887): Enter-held and Tab-queued messages are lost on a kill;
      // the rollout is the whole conversation (0.155.0, POD-4863).
      exitLosesUnrecorded: true,
      // Enter while busy holds the prompt in memory and Codex takes it into
      // the running turn after the tool or text, one rollout entry per prompt
      // in submit order; Escape re-submits held prompts as a new turn, nothing
      // lost (0.155.0, POD-4863 S2-S4). Only Enter is typed, never Tab, whose
      // queue breaks submit order (S9).
      queuesBusyInput: true,
    },
    // App-server is the default for every LOGGED-IN Codex auth mode when the
    // version probe admits it. A logged-out session needs the PTY's interactive
    // login affordance; the terminal driver also remains the permanent
    // protocol-churn fallback.
    select: (ctx) =>
      selectRuntimeDriver(
        ctx,
        ctx.auth === 'logged-out' ? ['generic-pty'] : ['codex-app-server', 'generic-pty'],
      ),
  },
  headless: supported({
    driver: 'codex-json',
    outputFormat: 'codex-jsonl',
    // First turn: codex mints the thread id, captured from the `--json` event
    // stream (`thread.started`); turns ≥2 thread on via `exec resume <id>`.
    resumeIdAllocation: 'stream-captured',
    noTools: 'unsupported',
    buildExec: supported((opts) => {
      const model = opts.model && opts.model !== 'auto' ? opts.model : undefined
      const instructions = [opts.systemPrompt, opts.contextPrompt]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join('\n\n')
      const mcp = codexMcpArgs(opts.mcpConfig, 'headless')
      return {
        args: [
          'exec',
          // Turns ≥2 thread onto the existing rollout; `resume` is a subcommand,
          // not a flag (verified codex-cli 0.144.5).
          ...(opts.resumeValue ? ['resume', opts.resumeValue] : []),
          '--json',
          '--skip-git-repo-check',
          ...(model ? ['--model', model] : []),
          ...(opts.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(opts.effort)}`] : []),
          // Codex exposes a native developer-instruction layer. Using it keeps
          // Podium's seed/focus blocks out of the transcript's user message.
          ...(instructions ? ['-c', `developer_instructions=${JSON.stringify(instructions)}`] : []),
          ...mcp.args,
          // Prompt as positional is safe: no variadic flag precedes it (same
          // reasoning as exec above). The caller closes stdin immediately.
          opts.prompt,
        ],
        ...(Object.keys(mcp.env).length > 0 ? { env: mcp.env } : {}),
      }
    }),
  }),

  state: supported(codexStateProvider),
  instrumentation: supported(codexInstrumentation),
  stateChannels: [
    {
      source: 'hook',
      confidence: 1,
      mechanism: 'Codex native lifecycle hooks (including PermissionRequest)',
    },
    {
      source: 'poll',
      confidence: 0.7,
      mechanism: 'Codex rollout JSONL tail, reconciled with hooks inside this manifest',
      fallbackWhen: 'hooks are absent or the rollout supplies the durable boundary',
    },
  ],

  // Codex state arrives on TWO channels: native hooks (codex ≥0.142, fast +
  // authoritative, the only source for PermissionRequest) via the daemon's
  // shared ingest, and this rollout observer (binding, titles, and the fallback
  // for codex builds/sessions without hooks). `bindHookThread` lets the hook
  // path pin the observer to the thread the hook payload names without
  // restarting a correctly-bound observer on every POST.
  observer: supported((input, host) => {
    // Codex creates its rollout lazily (often at the first prompt), so a
    // reattached observer must still be able to discover by cwd — floored at
    // the session's original spawn time so it can't latch onto an older
    // sibling's rollout. Spawn passes its own start; reattach the persisted one.
    const floor = input.startedAtMs ?? input.createdAtMs
    let stopped = false
    let observationLease = input.observationLease
    let boundThread = observationLease?.providerSessionId ?? input.resumeValue
    let invocationSession = boundThread
    const publishInvocation = codexInvocationPublisher(input, host)
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    let pendingRebind: { rebindId: string; providerSessionId: string; lastSentAt: number } | null =
      null
    const discovered = new Map<
      string,
      { path: string; confidence: 'exact' | 'heuristic' | undefined }
    >()
    const publishSession = (
      /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
      providerSessionId: string,
      path: string,
      confidence: 'exact' | 'heuristic' | undefined,
    ): void => {
      boundThread = providerSessionId
      invocationSession = confidence === 'heuristic' ? undefined : providerSessionId
      host.onResumeValue(providerSessionId, confidence)
      if (!stopped && invocationSession) publishInvocation(invocationSession)
      host.tailFile(path)
    }
    const requestExactRebind = (
      /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
      providerSessionId: string,
      lease: HarnessObservationLease,
    ): void => {
      if (pendingRebind) {
        if (
          pendingRebind.providerSessionId === providerSessionId &&
          Date.now() - pendingRebind.lastSentAt >= 2_000
        ) {
          pendingRebind.lastSentAt = Date.now()
          host.onExactProviderRebind({
            nextProviderSessionId: providerSessionId,
            resumeKind: 'codex-thread',
            rebindId: pendingRebind.rebindId,
          })
        }
        return
      }
      const rebindId = `codex:${lease.bindingVersion}:${lease.observerGeneration}:${providerSessionId}`
      pendingRebind = { rebindId, providerSessionId, lastSentAt: Date.now() }
      host.onExactProviderRebind({
        nextProviderSessionId: providerSessionId,
        resumeKind: 'codex-thread',
        rebindId,
      })
    }
    // THE SESSION'S FOLDERS (POD-6533, POD-6536): the account's roots, the
    // ones its child and its hooks use. A survivor whose Codex left the
    // inventory has no context but still has its account.
    const { account } = input
    const sessionsRoot = account.roots.transcripts ?? account.roots.state
    // pgrep/lsof/ps from the session's command environment (POD-6536).
    const tools = hostTools(account.env)
    const start = (
      resumeValue: string | undefined,
      startedAtMs: number | undefined,
    ): ReturnType<typeof observeCodexState> => {
      const lease = observationLease
      // Once the durable lease names a thread, resumeValue is the exact binding.
      // Process correlation remains useful only for legacy or initially-unbound
      // observers; allowing it to replace a leased thread would move the inner
      // observer before the exact rebind ack.
      const processBindingSessionId =
        !lease || lease.providerSessionId === null ? input.podiumSessionId : undefined
      return observeCodexState({
        cwd: input.cwd,
        allowCwdDiscovery: input.ownedProcess === undefined || process.platform !== 'darwin',
        ...(input.statTick ? { statTick: input.statTick } : {}),
        ...(processBindingSessionId ? { podiumSessionId: processBindingSessionId } : {}),
        ...(resumeValue ? { resumeValue } : {}),
        homeDir: account.home,
        hostTools: tools,
        codexHome: account.roots.state,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(lease && input.podiumSessionId
          ? {
              causal: {
                podiumSessionId: input.podiumSessionId,
                providerSessionId: lease.providerSessionId,
                observerGeneration: lease.observerGeneration,
                bindingVersion: lease.bindingVersion,
                acceptedCheckpoint: lease.acceptedCheckpoint,
                onObservation: (observation) => host.onObservation(observation),
                onLivePollComplete: (cursor) => host.onLiveObservationCycle?.(cursor),
                onRebindRequired: (providerSessionId) =>
                  requestExactRebind(providerSessionId, lease),
              },
            }
          : {}),
        onSession: (rolloutId, rolloutPath, confidence) => {
          discovered.set(rolloutId, { path: rolloutPath, confidence })
          const activeLease = observationLease
          if (activeLease && activeLease.providerSessionId !== rolloutId) {
            requestExactRebind(rolloutId, activeLease)
            return
          }
          // Only the accepted binding may move the durable resume ref and tail.
          publishSession(rolloutId, rolloutPath, confidence)
        },
        // Codex's OSC terminal title is just the cwd basename (suppressed by
        // the daemon); the observer derives a real title from the thread instead.
        onTitle: (title) => host.onTitle(title),
        onEvents: (events) => {
          if (!stopped && invocationSession) publishInvocation(invocationSession)
          host.onStateEvents(withStateChannel(events, 'poll'))
        },
      })
    }
    // A resume/reattach passes the session's known codex-thread id so the
    // observer pins its OWN rollout instead of re-discovering by cwd+mtime
    // (which collapses sibling sessions in the same repo onto the newest
    // rollout). A fresh spawn passes undefined → discovery scoped by the floor.
    let inner = start(input.resumeValue, floor)
    // Keep ownership discovery OUTSIDE the pinned inner observer: even after
    // first bind, /new without trusted hooks must request an acknowledged rebind.
    const resolveOwned = input.ownedProcess
      ? createOwnedCodexRolloutResolver({
          ownedProcess: input.ownedProcess,
          sessionsRoot,
          startedAtMs: floor,
          resumeValue: input.resumeValue,
          inspect: hostProcessInspection(tools),
        })
      : undefined
    let inspecting = false
    let nextOwnedPollAt = 0
    const pollOwned = async (): Promise<void> => {
      if (stopped || !resolveOwned || inspecting || Date.now() < nextOwnedPollAt) return
      nextOwnedPollAt = Date.now() + 10_000
      inspecting = true
      try {
        const found = await resolveOwned()
        if (stopped || !found || found.id === boundThread) return
        discovered.set(found.id, { path: found.path, confidence: 'exact' })
        const lease = observationLease
        if (lease && lease.providerSessionId !== found.id) {
          requestExactRebind(found.id, lease)
          return
        }
        inner.stop()
        inner = start(found.id, undefined)
        publishSession(found.id, found.path, 'exact')
      } finally {
        inspecting = false
      }
    }
    const stopOwnedPoll = resolveOwned
      ? scheduleStatPoll(() => void pollOwned(), { statTick: input.statTick, pollMs: 10_000 })
      : undefined
    void pollOwned()
    return {
      stop: () => {
        stopped = true
        stopOwnedPoll?.()
        inner.stop()
      },
      onObservationAck(ack) {
        inner.onObservationAck(ack)
      },
      onProviderRebindAck(ack) {
        const priorLease = observationLease
        const pending = pendingRebind
        if (
          !priorLease ||
          !pending ||
          ack.provider !== 'codex' ||
          (input.podiumSessionId !== undefined && ack.sessionId !== input.podiumSessionId) ||
          ack.priorObserverGeneration !== priorLease.observerGeneration ||
          ack.priorBindingVersion !== priorLease.bindingVersion ||
          ack.rebindId !== pending.rebindId ||
          ack.nextProviderSessionId !== pending.providerSessionId ||
          (ack.result === 'accepted' && ack.providerSessionId !== pending.providerSessionId)
        )
          return
        pendingRebind = null
        observationLease = {
          provider: 'codex',
          providerSessionId: ack.providerSessionId,
          observerGeneration: ack.observerGeneration,
          bindingVersion: ack.bindingVersion,
          acceptedCheckpoint: ack.checkpoint,
        }
        const leaseChanged =
          priorLease?.providerSessionId !== observationLease.providerSessionId ||
          priorLease.observerGeneration !== observationLease.observerGeneration ||
          priorLease.bindingVersion !== observationLease.bindingVersion
        if (!leaseChanged) {
          if (ack.result === 'rejected') {
            pendingRebind = { ...pending, lastSentAt: Date.now() }
            host.onExactProviderRebind({
              nextProviderSessionId: pending.providerSessionId,
              resumeKind: 'codex-thread',
              rebindId: pending.rebindId,
            })
          }
          return
        }
        inner.stop()
        boundThread = ack.providerSessionId ?? undefined
        inner = start(ack.providerSessionId ?? undefined, ack.providerSessionId ? undefined : floor)
        if (!ack.providerSessionId) return
        const accepted = discovered.get(ack.providerSessionId)
        if (accepted) {
          publishSession(ack.providerSessionId, accepted.path, accepted.confidence)
        }
      },
      bindHookThread(threadId) {
        // Deterministic binding: the hook names the thread this pane REALLY
        // runs, ending any discovery ambiguity (lazy rollout creation, cwd
        // siblings, a mid-session /new rolling to a fresh thread). Re-pin only
        // when the binding disagrees — every later POST is a cheap comparison.
        if (boundThread === threadId) return
        const activeLease = observationLease
        if (activeLease && activeLease.providerSessionId !== threadId) {
          requestExactRebind(threadId, activeLease)
          return
        }
        inner.stop()
        boundThread = threadId
        inner = start(threadId, undefined)
        const accepted = discovered.get(threadId)
        if (accepted) {
          publishSession(threadId, accepted.path, accepted.confidence)
        }
      },
    }
  }),

  discovery: createCodexConversationProvider(),

  handoffTranscript: supported({
    transcriptPlacement: ({ homeDir, filename, relativeDir }) =>
      codexTranscriptPlacement(homeDir, relativeDir, filename),
    async transcriptForExport({ homeDir, resumeValue, located }) {
      const found = located ?? (await resolvePinnedCodexRollout(resumeValue, homeDir))
      if (!found) throw new Error('Codex transcript not found')
      const rel = relative(
        codexRootsFor(homeDir, located?.stateDir).transcripts,
        dirname(found.path),
      )
      if (rel.startsWith('..')) throw new Error('Codex transcript is outside the sessions root')
      return { path: found.path, ...(rel ? { relativeDir: rel } : {}) }
    },
  }),
  conversationFile: supported(codexConversationFile),

  transcript: codexTranscript,

  composer: supported(codexComposer),

  // Codex login goes through auth.openai.com (loopback redirect to :1455);
  // chatgpt.com / platform.openai.com opens are plain links. Unknown hosts
  // fall to the generic heuristic.
  classifyBrowserOpen: supported((url) => {
    const host = url.hostname.toLowerCase()
    if (host === 'auth.openai.com') return { intent: 'login' }
    if (host === 'chatgpt.com' || host === 'platform.openai.com') return { intent: 'link' }
    return undefined
  }),
}
