import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  claudeHookAcceptCorrelation,
  claudePromptTextMatches,
  promptEchoCorrelation,
} from '../../accept-correlation.js'
import { claudeMcpConfigFile } from '../../claude-mcp-config.js'
import { composeAgentInstructions } from '../../instructions.js'
import {
  type AgentManifest,
  credentialFileReader,
  type DriverId,
  type HarnessEnvironment,
  isSet,
  type LaunchFile,
  promptArgv,
  type SelectionContext,
  selectRuntimeDriver,
  supported,
  unsupported,
} from '../../manifest.js'
import { classifyClaudeAuthStatus } from '../../manifests/claude-auth-status.js'
import { claudeTranscriptClassifierRules } from '../../manifests/claude-code-classifier.js'
import { classifyClaudeLoginStatus } from '../../manifests/claude-login-status.js'
import { createTranscriptClassifier } from '../../observer.js'
import { claudeCodeCatalog } from './catalog.js'
import { claudeContext } from './context.js'
import { claudeConversationFile } from './conversation-file.js'
import { claudeCredentials, claudeSandboxCopy } from './credentials.js'
import { claudeCodeDescriptor } from './descriptor.js'
import { createClaudeCodeConversationProvider } from './discovery.js'
import { claudeCodeInstall, claudeCodeManagedInstall } from './install.js'
import {
  claudeCodeInstrumentation,
  configureClaudeTranscriptClassifier,
} from './instrumentation.js'
import { claudeCodePosture } from './posture.js'
import { claudeRoots } from './roots.js'
import { claudeProjectSlug, locateClaudeSessionFile } from './state-locate.js'
import { claudeCodeStateProvider } from './state-provider.js'
import { createClaudeStatusReducer } from './status.js'
import { claudeChainPaths, claudeCodeTranscript } from './transcript.js'
import { claudeUsage } from './usage.js'

configureClaudeTranscriptClassifier(createTranscriptClassifier(claudeTranscriptClassifierRules))

const CLAUDE_SDK_AUTH = new Set(['subscription', 'api-key', 'bedrock', 'vertex'])

function selectClaudeRuntime(ctx: SelectionContext): DriverId {
  if (ctx.preference === 'claude-pty' || ctx.preference === 'generic-pty') {
    return selectRuntimeDriver(ctx, ['generic-pty'])
  }
  if (ctx.available.includes('claude-sdk')) {
    if (ctx.preference === 'claude-sdk' || CLAUDE_SDK_AUTH.has(ctx.auth)) return 'claude-sdk'
  }
  return selectRuntimeDriver(ctx, ['generic-pty'])
}

export const claudeCodeManifest: AgentManifest = {
  kind: 'claude-code',
  descriptor: claudeCodeDescriptor,
  catalog: claudeCodeCatalog,
  capabilities: {
    argvPrompt: true,
    effortFlag: 'effort',
    systemPromptFlag: true,
    newSessionIdFlag: false,
    quota: true,
    oscTitle: true,
    subagentModelEnv: true,
    // Claude 4+ models return a summary; with display omitted, a redacted block. (POD-9052)
    thinking: 'summary',
    promptModeHints: true,
    handoff: true,
    mcp: 'full',
    hookInstall: 'settings-args',
    observationProvider: 'claude-code',
    observationProtocol: 'claude-causal',
    submitVerification: true,
    composerReadiness: 'confirmed-turn',
    rawFirstTurn: false,
    exclusiveInteractiveResume: false,
    promptTitleFallback: true,
    mcpConfigTransport: 'path',
    // Measured (2.x, POD-1214): one Esc mid-turn prints "Interrupted" and
    // recalls the prompt into the composer; at an idle prompt it only clears the
    // composer. Background Task subagents keep running — the harness owns those,
    // and no keystroke reaches them.
    interruptKey: 'esc',
    interruptQuitsWhenIdle: false,
  },
  resumeKind: 'claude-session',
  // CLAUDE_CONFIG_DIR relocates settings, credentials and the projects store
  // (the credential layout's homeEnvVar). No global hook folder: Claude's
  // hooks ride per-session settings args.
  roots: claudeRoots,
  environment: {
    // A daemon started inside Claude carries another conversation's identity.
    // Passing it on makes the child subordinate itself to that session and
    // disables transcript saving — also Podium's state/history channel.
    // `CLAUDE_CODE_REMOTE` likewise: with it set, Claude Code writes a key or
    // token it read from a pipe to a file for its commands (measured in
    // 2.1.330, POD-7378), which is exactly what the pipe keeps from happening.
    removeInherited: [
      'CLAUDE_CODE_CHILD_SESSION',
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_EXECPATH',
      'CLAUDE_CODE_REMOTE',
    ],
    // Not an `instanceHome`: SETTING `CLAUDE_CONFIG_DIR` moves `.claude.json`
    // (identity, onboarding) out of the home root, where Podium's credential
    // layout keeps it, and re-keys the macOS keychain item to a hash of the
    // folder. So a named account drops the operator's values instead (POD-6604)
    // and runs on the defaults under its HOME: `<home>/.claude` and the
    // unscoped `Claude Code-credentials` item, as it does with no selector set.
    // The XDG base dirs move Claude too (measured on 2.1.319, POD-6613): an
    // interactive start installs its own version under
    // `$XDG_DATA_HOME/claude/versions` and its URL handler under
    // `$XDG_DATA_HOME/applications`, stages updates in `$XDG_CACHE_HOME/claude`,
    // locks in `$XDG_STATE_HOME/claude` and reads `$XDG_CONFIG_HOME/anthropic`.
    operatorSelectors: [
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_SECURESTORAGE_CONFIG_DIR',
      'XDG_DATA_HOME',
      'XDG_CONFIG_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
    ],
  },

  inventory: {
    executable: { names: ['claude'], versionArgs: ['--version'] },
    loginCommandProbe: supported({
      args: ['auth', 'status'],
      timeoutMs: 12_000,
      classify: classifyClaudeLoginStatus,
    }),
    // `claude auth login`, NOT `claude login`: the CLI has no `login` subcommand, so a
    // bare `login` argument is parsed as the PROMPT — the login terminal came up with
    // Claude answering the word "login" and no auth flow ever ran. `claude auth login`
    // is the real sign-in entry point [POD-1307].
    loginCommand: supported({ args: ['auth', 'login'] }),
    signOutCommand: { args: ['auth', 'logout'] },
    loginIdentity: supported((homeDir, env?: HarnessEnvironment) =>
      claudeCredentials.identity(credentialFileReader(claudeCredentials, homeDir, env)),
    ),
    portableCredential: supported({
      // Read off the credentials section: one file layout, two readers would
      // drift the way the daemon's two Codex credential lists did.
      files: claudeCredentials.files.map((file) => join(file.dirName, file.fileName)),
      compareFreshness: (a, b) =>
        claudeCredentials.files.find((file) => file.propagatable)?.compareFreshness(a, b) ?? null,
    }),
    sandboxSetup: {
      root: '.claude',
      shared: ['CLAUDE.md'],
      instructions: ['CLAUDE.md'],
      markdown: ['skills', 'agents', 'commands', 'rules'],
      plugins: ['plugins'],
      settings: {
        'settings.json': {
          keys: [
            'model',
            'language',
            'outputStyle',
            'effortLevel',
            'alwaysThinkingEnabled',
            'includeCoAuthoredBy',
          ],
        },
        '~/.claude.json': { mcp: 'mcpServers' },
      },
    },
    sandboxLogin: {
      way: 'access-token',
      why: 'Anthropic: "A refresh token works once, because the exchange replaces it" (Claude Code environment variables, CLAUDE_CODE_OAUTH_REFRESH_TOKEN). An access token lasts 8 hours and is used without being spent.',
    },
    // Either one flips Claude Code off the home's OAuth login and onto API-usage
    // billing; an interactive session first stops at a "Detected a custom API key
    // in your environment" modal, whose one-time approval is then remembered per
    // key in `.claude.json` — after which the switch is permanently silent.
    foreignCredentialEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    // A passed-in key or token goes in on an inherited pipe on Linux
    // (POD-7378, measured on 2.1.323 and 2.1.330): Claude Code reads the
    // descriptor the variable names to its end, once, at start, and removes
    // the variable from the commands it runs. It reads it through
    // `/proc/self/fd`, so only on Linux; elsewhere the secret goes in the
    // variable, with the scrub switch below. An EMPTY token on the pipe makes
    // Claude Code fall back to a login stored in its home, so the start
    // refuses an empty secret.
    accepts: [
      {
        type: 'anthropic.api-key',
        deliver: { kind: 'env', variable: 'ANTHROPIC_API_KEY' },
        pipe: { variable: 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', platforms: ['linux'] },
      },
      {
        type: 'anthropic.claude-token',
        deliver: { kind: 'env', variable: 'CLAUDE_CODE_OAUTH_TOKEN' },
        pipe: { variable: 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', platforms: ['linux'] },
      },
      { type: 'anthropic.claude-login', deliver: { kind: 'home' } },
    ],
    // Claude Code's documented switch: scrub Anthropic and cloud-provider
    // credentials from the environment of the commands it runs. Set only for
    // a secret delivered in a variable, so not on Linux, where both lines
    // use the pipe (POD-7378).
    //
    // On Linux the switch also runs every command in a bubblewrap sandbox, and
    // Claude exits at start when it finds no `bwrap` ("bubblewrap is required
    // for subprocess env scrubbing and isolation", measured on 2.1.311 and
    // 2.1.329, POD-7375). With bwrap found it creates empty mount points on
    // every start: dotfiles in HOME, package and `.env` files in the working
    // directory, and a block appended to `.git/info/exclude`. No vendor setting
    // keeps the scrub and skips them. Both lines use the pipe on Linux, so the
    // bubblewrap requirement below is never checked there today; it stays
    // declared for a Linux start that delivers in a variable again.
    hideFromCommands: {
      env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' },
      requires: [
        {
          executable: 'bwrap',
          package: 'bubblewrap',
          platforms: ['linux'],
          missing:
            'Claude Code needs bubblewrap (bwrap) on this machine to keep a credential Podium passes in out of the commands it runs, and none was found on PATH. Install the bubblewrap package (for example: sudo apt-get install bubblewrap), then start the session again.',
        },
      ],
    },
    // What a started session is on, in Claude Code's own words (credential
    // management §9 "Launching"): the same command as the login probe.
    authStatusProbe: {
      args: ['auth', 'status'],
      timeoutMs: 12_000,
      classify: classifyClaudeAuthStatus,
    },
    detectLogin(homeDir, env: HarnessEnvironment) {
      // The account env (POD-6536): its selector, never the daemon's own.
      const configDir = claudeRoots(homeDir, env).state
      let contents: string
      try {
        contents = readFileSync(join(configDir, '.credentials.json'), 'utf8')
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined
        return { state: code === 'ENOENT' ? 'out' : 'unknown' }
      }
      if (!contents.trim()) return { state: 'out' }
      let credentials: unknown
      try {
        credentials = JSON.parse(contents)
      } catch {
        return { state: 'unknown' }
      }
      if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
        return { state: 'unknown' }
      }
      if (Object.keys(credentials).length === 0) return { state: 'out' }
      // A sandbox's copy cannot renew itself (POD-9336): once its token ended it is no login.
      if (claudeSandboxCopy.isCopy(contents)) {
        const end = claudeSandboxCopy.project(contents)?.expiresAt
        if (end !== undefined && end <= Date.now()) return { state: 'out' }
      }
      const identity = claudeCredentials.identity(
        credentialFileReader(claudeCredentials, homeDir, env),
      )
      return identity?.email
        ? { state: 'in', account: identity.email, identity }
        : { state: 'in', account: 'Claude login' }
    },
  },

  credentials: supported(claudeCredentials),
  usage: supported(claudeUsage),
  install: supported(claudeCodeInstall),
  managedInstall: supported(claudeCodeManagedInstall),

  posture: claudeCodePosture,
  launch(opts) {
    const instructions = composeAgentInstructions(opts.instructions)
    const mcp = claudeMcpMount(opts.mcpConfig, opts.runtimeDir)
    return {
      args: [
        ...(opts.resume ? ['--resume', opts.resume.value] : []),
        ...(isSet(opts.model) ? ['--model', opts.model] : []),
        ...(isSet(opts.effort) ? ['--effort', opts.effort] : []),
        ...(instructions ? ['--append-system-prompt', instructions] : []),
        // The session's tool mounts (POD-7776). The posture section allows each mounted
        // server by name (`mcp__<name>`), so its tools run without a question.
        ...mcp.args,
        // `--` LAST, immediately before the prompt: it ends option parsing so a
        // prompt starting with `-` reaches Claude as the prompt, not as an unknown
        // option [POD-1317]. Nothing may be appended after it.
        ...promptArgv(opts.initialPrompt),
      ],
      ...(mcp.files.length ? { files: mcp.files } : {}),
      cwd: opts.cwd,
    }
  },

  exec: supported((opts) => {
    const model = opts.model && opts.model !== 'auto' ? opts.model : undefined
    const sys = opts.systemPrompt?.trim() ? opts.systemPrompt.trim() : undefined
    return {
      args: [
        '-p',
        ...(sys ? ['--append-system-prompt', sys] : []),
        ...(model ? ['--model', model] : []),
        // MCP gives the orchestrator Podium's own tools (list/start/steer
        // agents). The posture section pre-approves them, by server, so they
        // run without a permission prompt in headless print mode.
        ...(opts.mcpConfigPath ? ['--mcp-config', opts.mcpConfigPath] : []),
      ],
      // NO trailing prompt positional: the posture section's --allowedTools is
      // variadic and would swallow it as a tool rule, leaving claude
      // promptless ("Input must be provided either through stdin or as a
      // prompt argument"). `-p` with stdin is the documented headless mode and
      // dodges ARG_MAX too.
      stdin: opts.prompt,
    }
  }),

  // §2's load-bearing selection: subscription / API-key / Bedrock / Vertex can
  // run the Agent SDK in a runtime-owned worker child when that driver is
  // explicitly requested. On unknown/logged-out auth, the interactive PTY
  // remains the total fallback.
  runtime: {
    context: claudeContext,
    server: unsupported(
      'Claude Code ships no server mode — the Agent SDK is in-process and `claude -p` is one-shot',
    ),
    embedded: supported({
      driverId: 'claude-sdk',
      module: 'claude-agent-sdk',
      auth: ['subscription', 'api-key', 'bedrock', 'vertex'],
    }),
    terminal: {
      driverId: 'generic-pty',
      interactionsFromHooks: true,
      acceptCorrelation: {
        // Read for Claude's own prompt id only: never a receipt (POD-4905).
        hook: claudeHookAcceptCorrelation,
        'transcript-echo': promptEchoCorrelation(claudePromptTextMatches),
      },
      // Every record carries an ISO `timestamp` at millisecond resolution
      // (checked against real transcripts, 2026-09-29).
      transcriptTimestamps: { resolutionMs: 1 },
      // N4 (POD-4887): a queued prompt and an unwritten idle record are gone
      // after SIGTERM/SIGKILL, and a resume does not bring them back (2.1.284,
      // POD-4862 point 8).
      exitLosesUnrecorded: true,
      // The history alone proves a send (spec §3.3): `UserPromptSubmit` fired
      // for a prompt a SIGKILL then left out of the transcript (POD-4862), so
      // the hook serves turn tracking, and `unverified` is the honest answer
      // when no record comes.
      sendProof: ['transcript-echo'],
      // Enter while busy writes `queue-operation enqueue` (a held receipt) and
      // Claude takes the prompt in at the next tool boundary, or as the next
      // turn after streamed text; several queued prompts stay separate
      // entries in submit order (2.1.284, POD-4862 S2, S3, S9).
      queuesBusyInput: true,
    },
    // An explicit terminal preference still opts out; a machine-wide SDK
    // default is stripped before this function runs, so unknown auth cannot
    // silently move every Claude session off the PTY path.
    select: selectClaudeRuntime,
  },
  headless: supported({
    // One turn through the Claude Agent SDK; the first turn mints the session id
    // via the SDK's `sessionId` (a server-minted UUID) so the thread ↔ transcript
    // binding is deterministic.
    driver: 'claude-sdk',
    outputFormat: 'claude-stream-json',
    resumeIdAllocation: 'sdk-session-uuid',
    noTools: 'enforced',
    buildExec: unsupported('the Claude Agent SDK builds its own invocation in-process'),
  }),

  state: supported(claudeCodeStateProvider),
  statusReducer: createClaudeStatusReducer,
  instrumentation: supported(claudeCodeInstrumentation),
  stateChannels: [
    {
      source: 'hook',
      confidence: 1,
      mechanism: 'Claude Code lifecycle hooks (Stop is the turn boundary)',
    },
    {
      source: 'classifier',
      confidence: 0.3,
      mechanism: 'Claude transcript and terminal-screen rules classify otherwise untyped state',
      fallbackWhen: 'the hook has no structured needs-human verdict',
    },
  ],

  // Claude Code needs no polling state observer — state arrives on the hook
  // channel. Observation here is the transcript-tail bootstrap: eagerly tail
  // the session's resume transcript (the JSONL the harness is already writing)
  // so the chat view has history before the first hook fires. Essential on
  // reattach: a fresh daemon's tail registry is empty and an idle survivor
  // fires no hook to register one, so chat would stay blank while the PTY
  // scrollback (native view) still shows the whole conversation. Hooks remain
  // a fast-path: when one lands, its transcript_path re-points the tail at the
  // live file.
  observer: supported((input, host) => {
    // The session's account (POD-6536): the live tail reads the SAME folders
    // the on-demand read source does, and the ones the session child writes.
    const { account } = input
    const resumeValue = input.resumeValue
    if (resumeValue) {
      void (async () => {
        // Locate, don't derive: after a worktree move the file lives in the
        // ORIGINAL cwd's bucket (docs/spec/conversation-registry.md §3.3). Fall
        // back to the derived path when nothing exists yet — a fresh resume
        // creates the file a moment later and the tailer waits on it. Reattach
        // carries the server's recorded segment path (pathHint) — evidence
        // beats cwd derivation.
        const located = await locateClaudeSessionFile({
          cwd: input.cwd,
          resumeValue,
          ...(input.pathHint ? { pathHint: input.pathHint } : {}),
          homeDir: account.home,
          env: account.env,
        })
        host.tailFile(
          located ??
            join(
              account.roots.transcripts ?? account.roots.state,
              claudeProjectSlug(input.cwd),
              `${resumeValue}.jsonl`,
            ),
        )
      })()
    } else {
      // No resume ref (a fresh spawn that hasn't yet reported a session id, or
      // a reattach where the server never learned the resume value): fall back
      // to the cwd bucket's chain. NOTE: chainPaths resolves the SPECIFIC
      // conversation by resume value, so without one this resolves nothing
      // today — the first hook's transcript_path binds the tail instead.
      void (async () => {
        const paths = await claudeChainPaths({ cwd: input.cwd, account })
        const newest = paths.at(-1)
        if (newest) host.tailFile(newest)
      })()
    }
    // Nothing to stop — the host owns the tail registry, and hooks (not a
    // poller) drive state.
    return { stop() {} }
  }),

  discovery: createClaudeCodeConversationProvider(),

  transcript: claudeCodeTranscript,

  composer: unsupported('claude-code needs no composer readiness heuristic'),

  handoffTranscript: supported({
    transcriptPlacement: ({ cwd, homeDir, resumeValue }) =>
      join(homeDir, '.claude', 'projects', claudeProjectSlug(cwd), `${resumeValue}.jsonl`),
    async transcriptForExport({ cwd, homeDir, resumeValue, located }) {
      if (located) return { path: located.path }
      const path = await locateClaudeSessionFile({
        cwd,
        resumeValue,
        homeDir,
      })
      if (!path) throw new Error('Claude transcript not found')
      return { path }
    },
  }),
  conversationFile: supported(claudeConversationFile),

  // Claude Code's own domains: only the OAuth authorize path is a login; every
  // other claude.ai/console.anthropic.com URL the CLI opens (artifacts, docs,
  // usage pages) is a plain link. Unknown hosts fall to the generic heuristic.
  classifyBrowserOpen: supported((url) => {
    const host = url.hostname.toLowerCase()
    if (host !== 'claude.ai' && host !== 'console.anthropic.com') return undefined
    return { intent: url.pathname.startsWith('/oauth/') ? 'login' : 'link' }
  }),
}

/**
 * A session's tool mounts for Claude's terminal launch (POD-7776): `--mcp-config` with a file in
 * the session's runtime directory, written owner-only by the launch's file step, so a mount's
 * headers (the session tool token) stay out of the process list and out of the env every command
 * of Claude's Bash tool inherits (POD-7896). A launch with no runtime directory has nowhere private
 * to put them and is refused. Adds to the person's own servers; it never replaces them (no
 * `--strict-mcp-config`).
 */
export function claudeMcpMount(
  mcpConfig: string | undefined,
  runtimeDir: string | undefined,
): { args: string[]; files: LaunchFile[] } {
  if (!mcpConfig) return { args: [], files: [] }
  if (!runtimeDir) {
    throw new Error(
      'claude-code tool mounts need the session runtime folder: their headers go in an owner-only file there, never in the argv or the env',
    )
  }
  const { path, file } = claudeMcpConfigFile(runtimeDir, 'terminal', mcpConfig)
  return { args: ['--mcp-config', path], files: [file] }
}
