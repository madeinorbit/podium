import { join } from 'node:path'
import { transcriptEchoAcceptCorrelation } from '../../accept-correlation.js'
import { withStateChannel } from '../../agent-state/types.js'
import { composeAgentInstructions } from '../../instructions.js'
import {
  type AgentManifest,
  credentialFileReader,
  type HarnessEnvironment,
  isSet,
  promptArgv,
  selectedRoot,
  selectRuntimeDriver,
  supported,
  unsupported,
} from '../../manifest.js'
import { piCatalog } from './catalog.js'
import { piContext } from './context.js'
import { piConversationFile } from './conversation-file.js'
import {
  credentialedPiProviders,
  PI_AGENT_DIR,
  parsePiAuth,
  piCredentials,
  piIdentityOf,
} from './credentials.js'
import { piDescriptor } from './descriptor.js'
import { createPiConversationProvider } from './discovery.js'
import { piInstall, piManagedInstall } from './install.js'
import { piInstrumentation } from './instrumentation.js'
import { piPosture } from './posture.js'
import { resolvePiSelection } from './selection.js'
import { observePiState, piStateProvider } from './state.js'
import { piTranscript } from './transcript.js'
import { piUsage } from './usage.js'

/** Pi's turn-output fold, surfaced on the adapter's own index for the supervisor's headless machinery (reached through the registry — POD-4530). */
export {
  createPiStreamReducer,
  type PiStreamEffect,
  type PiStreamReducer,
  type PiStreamResult,
} from './stream.js'

/**
 * Pi (`pi`, @earendil-works/pi-coding-agent). Base launch/stream grammar was
 * verified against pi 0.84.4 driven by a fake OpenAI-compatible provider — see
 * docs/superpowers/specs/2026-09-02-pi-headless-driver-design.md and
 * docs/agent-harness-reference/pi.md.
 *
 * The context extension separately admits measured Pi 1.5.0 (context.ts).
 * Pi's thinking levels double as Podium's effort: `--thinking` accepts these.
 */
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function thinkingArgs(effort: string | undefined): string[] {
  return isSet(effort) && THINKING_LEVELS.has(effort) ? ['--thinking', effort] : []
}

function modelArgs(model: string | undefined): string[] {
  return isSet(model) ? ['--model', model] : []
}

function systemPromptArgs(...parts: (string | undefined)[]): string[] {
  return parts.flatMap((part) => {
    const text = part?.trim()
    return text ? ['--append-system-prompt', text] : []
  })
}

/** The flags that leave NOTHING but the model: no built-in or extension tools,
 *  no extensions, skills, prompt templates or AGENTS.md context. Verified: with
 *  `--no-tools` a model-emitted tool call is refused ("Tool bash not found"). */
const NO_TOOLS_ARGS = [
  '--no-tools',
  '--no-extensions',
  '--no-skills',
  '--no-context-files',
  '--no-prompt-templates',
  '--no-approve',
]

/** Pi's `auth.json`, read through the credentials section's own declaration
 *  (so `PI_CODING_AGENT_DIR` moves it exactly as it moves the home). */
function piAuthReader(homeDir: string, env?: HarnessEnvironment) {
  return credentialFileReader(piCredentials, homeDir, env)
}

function readPiAuth(homeDir: string, env?: HarnessEnvironment) {
  const raw = piAuthReader(homeDir, env)(PI_AGENT_DIR, 'auth.json')
  return raw ? parsePiAuth(raw) : undefined
}

function piIdentity(homeDir: string, env?: HarnessEnvironment) {
  return piIdentityOf(piAuthReader(homeDir, env))
}

export const piManifest: AgentManifest = {
  kind: 'pi',
  descriptor: piDescriptor,
  catalog: piCatalog,
  capabilities: {
    argvPrompt: true,
    effortFlag: 'effort',
    systemPromptFlag: true,
    // `--session-id <id>` is create-or-resume, so a spawned-and-idle session is
    // already bound to the id Podium chose (same posture as Grok, POD-386).
    newSessionIdFlag: true,
    quota: false,
    // Pi emits no OSC title of its own; only an installed titlebar extension would.
    oscTitle: false,
    subagentModelEnv: false,
    // The reasoning itself on chat-completions providers (DeepSeek); a summary on Anthropic, OpenAI Responses and Gemini. (POD-9052)
    thinking: 'full',
    promptModeHints: false,
    handoff: false,
    mcp: 'none',
    hookInstall: 'settings-args',
    observationProvider: 'none',
    observationProtocol: 'generic',
    // UNMEASURED: the interactive TUI was not driven on the host this was written
    // on. Conservative defaults, matching Cursor's unverified posture.
    submitVerification: false,
    rawFirstTurn: false,
    // Pi documents "one writer per session JSONL" as a hard invariant.
    exclusiveInteractiveResume: true,
    // No native auto-title: the first user prompt is the best title available.
    promptTitleFallback: true,
    mcpConfigTransport: 'none',
    // Documented (keybindings.md): Escape cancels the running action; Ctrl+C
    // clears/quits. Esc at an idle prompt does not exit.
    interruptKey: 'esc',
    interruptQuitsWhenIdle: false,
    composerReadiness: 'on-bind',
  },
  resumeKind: 'pi-session',
  // PI_CODING_AGENT_DIR relocates the whole agent dir; PI_CODING_AGENT_SESSION_DIR
  // only the sessions tree (pi/paths.ts, which states the layout once).
  roots: (home, env) => {
    const state = selectedRoot(env, 'PI_CODING_AGENT_DIR', home, join('.pi', 'agent'))
    return {
      state,
      config: state,
      credentials: state,
      transcripts: selectedRoot(env, 'PI_CODING_AGENT_SESSION_DIR', state, 'sessions'),
    }
  },
  // PI_CODING_AGENT_DIR relocates the whole config/session/auth root, so an
  // instance-owned agent home keeps one Podium instance's Pi state to itself.
  environment: {
    removeInherited: [],
    instanceHome: { variable: 'PI_CODING_AGENT_DIR', relativeDir: '.pi/agent' },
  },

  inventory: {
    executable: {
      names: ['pi'],
      versionArgs: ['--version'],
      // `pi` is a tiny name; refuse anything that is not the coding agent.
      identityProbe: {
        args: ['--help'],
        accepts: (output) => /\bpi - AI coding assistant\b/.test(output),
      },
    },
    // Sign-in is the in-TUI `/login` flow; `pi auth` only prints/checks.
    loginCommand: unsupported('Pi signs in through its interactive /login command'),
    loginCommandProbe: unsupported('Pi login detection reads its local auth.json'),
    loginIdentity: supported((homeDir, env) => piIdentity(homeDir, env)),
    // The login file is declared (credentials.ts) for the home variable, but a
    // Pi login is never copied to another machine.
    portableCredential: unsupported('Pi logins are never copied between machines'),
    sandboxSetup: {
      root: '.pi/agent',
      shared: ['.agents/skills'],
      instructions: ['AGENTS.md', 'SYSTEM.md', 'APPEND_SYSTEM.md'],
      markdown: ['skills', 'prompts'],
      settings: {
        'settings.json': {
          keys: ['theme', 'defaultThinkingLevel', 'hideThinkingBlock', 'defaultModel'],
        },
        'mcp.json': { mcp: 'mcpServers' },
      },
    },
    sandboxLogin: {
      way: 'keys',
      why: 'auth.json holds API keys, which never change by use, beside OAuth logins of vendors whose refresh tokens work once (Anthropic, OpenAI). Only the keys are copied.',
    },
    // Provider API keys pi reads from the environment (providers.md). auth.json
    // beats them, but with no stored entry they select the account.
    foreignCredentialEnv: [
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'XAI_API_KEY',
      'OPENROUTER_API_KEY',
      'GROQ_API_KEY',
      'MISTRAL_API_KEY',
      'DEEPSEEK_API_KEY',
    ],
    // Provider keys it reads from the environment today (see the list above).
    // Where Podium manages Pi, a session on one of them runs in Pi's Podium
    // home (`PI_CODING_AGENT_DIR`, managed installs §4.3). No home line, so no
    // Pi sign-in folder: no command opens Pi's sign-in (`/login` exists only
    // inside the TUI; `pi /login` is sent as a prompt), and Pi's login
    // identity hashes its OAuth tokens, so it changes at every refresh and
    // would name a new account each time (POD-7372).
    accepts: [
      { type: 'anthropic.api-key', deliver: { kind: 'env', variable: 'ANTHROPIC_API_KEY' } },
      { type: 'openai.api-key', deliver: { kind: 'env', variable: 'OPENAI_API_KEY' } },
      { type: 'openrouter.api-key', deliver: { kind: 'env', variable: 'OPENROUTER_API_KEY' } },
    ],
    detectLogin(homeDir, env: HarnessEnvironment) {
      const auth = readPiAuth(homeDir, env)
      // No file, or nothing in it: Pi may still authenticate from provider env
      // vars, which a file probe cannot see — so this is unknown, not out.
      if (!auth) return { state: 'unknown' }
      const providers = credentialedPiProviders(auth)
      if (providers.length === 0) return { state: 'unknown' }
      const identity = piIdentity(homeDir, env)
      return {
        state: 'in',
        account: providers.join(', '),
        ...(identity ? { identity } : {}),
      }
    },
  },

  credentials: supported(piCredentials),
  usage: piUsage,
  install: piInstall,
  managedInstall: supported(piManagedInstall),

  posture: piPosture,
  launch(opts) {
    const instructions = composeAgentInstructions(opts.instructions)
    return {
      args: [
        ...(opts.resume
          ? ['--session', opts.resume.value]
          : opts.newSessionId
            ? ['--session-id', opts.newSessionId]
            : []),
        ...modelArgs(opts.model),
        ...thinkingArgs(opts.effort),
        ...systemPromptArgs(instructions),
        // `--` ends option parsing (documented: `pi -p -- "- Summarize…"`).
        ...promptArgv(opts.initialPrompt),
      ],
      cwd: opts.cwd,
    }
  },

  // One-shot full-harness turn: print the final answer, keep no session. The
  // prompt rides stdin (merged verbatim into the user message), so its length
  // is never an argv concern.
  exec: supported((opts) => ({
    args: [
      '-p',
      '--no-session',
      ...modelArgs(opts.model),
      ...thinkingArgs(opts.effort),
      ...systemPromptArgs(opts.systemPrompt),
    ],
    stdin: opts.prompt,
  })),

  headless: supported({
    resolveSelection: resolvePiSelection,
    driver: 'resume-exec',
    outputFormat: 'pi-jsonl',
    // The server pre-mints a UUID; `--session-id` creates it on the first turn
    // and resumes it on every later one — the same id both ways.
    resumeIdAllocation: 'daemon-minted-uuid',
    noTools: 'enforced',
    buildExec: supported((opts) => {
      const sessionId = opts.resumeValue ?? opts.sessionId ?? ''
      const toolLess = opts.toolPolicy === 'none'
      return {
        args: [
          '-p',
          '--mode',
          'json',
          '--session-id',
          sessionId,
          ...modelArgs(opts.model),
          ...thinkingArgs(opts.effort),
          ...systemPromptArgs(opts.systemPrompt, opts.contextPrompt),
          // Project trust (`--approve`) is the posture section's (POD-6858).
          // A tool-less turn runs on no-agent terms and refuses it itself.
          ...(toolLess ? NO_TOOLS_ARGS : []),
        ],
        stdin: opts.prompt,
      }
    }),
  }),

  state: supported(piStateProvider),
  instrumentation: supported(piInstrumentation),
  stateChannels: [
    {
      source: 'poll',
      confidence: 0.7,
      mechanism:
        'Pi session JSONL tail; an assistant entry with stopReason stop/error/aborted is the turn boundary',
    },
  ],

  // No lifecycle hook channel — locate the session file (cwd bucket + `*_<id>.jsonl`)
  // and tail it for both state and transcript.
  observer: supported((input, host) => {
    const obs = observePiState({
      cwd: input.cwd,
      ...(input.statTick ? { statTick: input.statTick } : {}),
      ...(input.resumeValue ? { resumeValue: input.resumeValue } : {}),
      homeDir: input.account.home,
      ...(input.pathHint ? { pathHint: input.pathHint } : {}),
      ...(input.startedAtMs !== undefined ? { startedAtMs: input.startedAtMs } : {}),
      onSession: (sessionId, path) => {
        host.onResumeValue(sessionId)
        host.tailFile(path)
      },
      onEvents: (events) => host.onStateEvents(withStateChannel(events, 'poll')),
    })
    return { stop: () => obs.stop() }
  }),

  runtime: {
    context: piContext,
    server: unsupported(
      'pi --mode rpc is a real JSONL-over-stdio server mode, but Podium has not driven it yet — verify before turning it into a spec',
    ),
    embedded: unsupported('pi ships an SDK, but it is not hosted in-process yet'),
    // Pi's poll observer reports assistant stop/error/aborted boundaries through
    // the shared observation path; do not add a second lifecycle source.
    terminal: {
      driverId: 'generic-pty',
      sendProof: ['transcript-echo'],
      acceptCorrelation: { 'transcript-echo': transcriptEchoAcceptCorrelation },
      // Session entries carry an ISO `timestamp` at millisecond resolution,
      // with the message's epoch-ms `timestamp` behind it. Taken from the
      // reader and its fixtures; no real Pi session was on hand to check.
      transcriptTimestamps: { resolutionMs: 1 },
    },
    select: (ctx) => selectRuntimeDriver(ctx, ['generic-pty']),
  },

  discovery: createPiConversationProvider(),

  transcript: piTranscript,

  composer: unsupported('pi needs no composer readiness heuristic'),

  handoffTranscript: unsupported('cross-machine handoff is not supported for pi sessions'),
  // A Pi conversation is one file, so it moves between the homes of one
  // machine (the person's folder and the Podium home) though not to another
  // machine.
  conversationFile: supported(piConversationFile),

  classifyBrowserOpen: unsupported(
    'no catalogued pi login/link domains yet — the daemon generic redirect_uri heuristic decides',
  ),
}
