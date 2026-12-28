import { join } from 'node:path'
import { transcriptEchoAcceptCorrelation } from '../../accept-correlation.js'
import { withStateChannel } from '../../agent-state/types.js'
import { cursorRoot, cursorSessionPaths } from '../../cursor/paths.js'
import { composeAgentInstructions } from '../../instructions.js'
import {
  type AgentManifest,
  isSet,
  selectRuntimeDriver,
  supported,
  unsupported,
} from '../../manifest.js'
import { cursorCatalog } from './catalog.js'
import { cursorContext } from './context.js'
import { cursorCredentials } from './credentials.js'
import { cursorDescriptor } from './descriptor.js'
import { createCursorConversationProvider } from './discovery.js'
import { cursorInstall, cursorManagedInstall } from './install.js'
import { cursorLoginRoots, detectCursorLogin } from './login.js'
import { cursorSelectedModel } from './model-variants.js'
import { cursorPosture } from './posture.js'
import { resolveCursorSelection } from './selection.js'
import { cursorStateProvider, observeCursorState } from './state.js'
import { cursorTranscript } from './transcript.js'
import { cursorUsage } from './usage.js'

/** Cursor's headless chat allocation, surfaced on the adapter's own index for the supervisor's headless machinery (reached through the registry — POD-4530). */
export { cursorCreateChatInvocation, parseCursorChatId } from './chat.js'

export const cursorManifest: AgentManifest = {
  kind: 'cursor',
  descriptor: cursorDescriptor,
  catalog: cursorCatalog,
  capabilities: {
    argvPrompt: false,
    effortFlag: 'variant',
    systemPromptFlag: false,
    newSessionIdFlag: false,
    quota: false,
    oscTitle: true,
    subagentModelEnv: false,
    // No recorded agent-transcripts file holds a thinking block. (POD-9052)
    thinking: 'none',
    promptModeHints: false,
    handoff: false,
    mcp: 'none',
    hookInstall: 'none',
    observationProvider: 'none',
    observationProtocol: 'generic',
    submitVerification: false,
    composerReadiness: 'on-bind',
    rawFirstTurn: false,
    exclusiveInteractiveResume: false,
    promptTitleFallback: false,
    mcpConfigTransport: 'none',
    // UNMEASURED (POD-1214): cursor-agent is not installed on the host this was
    // written on. Esc keeps the pre-POD-1214 behaviour, so nothing regresses
    // while it stays unverified.
    interruptKey: 'esc',
    interruptQuitsWhenIdle: false,
  },
  resumeKind: 'cursor-chat',
  roots: (home, env) => {
    const state = cursorRoot(home)
    return { state, transcripts: join(state, 'projects'), ...cursorLoginRoots(home, env) }
  },
  environment: {
    removeInherited: [],
    operatorSelectors: ['CURSOR_CONFIG_DIR', 'XDG_CONFIG_HOME', 'APPDATA'],
  },

  inventory: {
    executable: {
      names: ['agent', 'cursor-agent'],
      versionArgs: ['--version'],
      identityProbe: {
        args: ['--help'],
        accepts: (output) => output.includes('Cursor Agent'),
      },
    },
    loginCommand: unsupported('Cursor does not expose a supported native login command yet'),
    loginCommandProbe: unsupported(
      'Cursor status/whoami fetches account details over the network; inventory reads the local auth.json token pair',
    ),
    loginIdentity: supported((home, env = {}) => detectCursorLogin(home, env).identity),
    portableCredential: unsupported('Cursor credential portability is not supported yet'),
    sandboxSetup: {
      root: '.cursor',
      markdown: ['skills', 'agents', 'commands', 'rules'],
      settings: {
        'cli-config.json': { keys: ['model', 'editor', 'vimMode'] },
        'mcp.json': { mcp: 'mcpServers' },
      },
    },
    sandboxLogin: {
      way: 'sign-in',
      why: 'Cursor documents neither its login file nor what a refresh does to the old token, so no copy can be shown to be safe.',
    },
    // Wins over the file-stored account in ~/.config/cursor/auth.json.
    foreignCredentialEnv: ['CURSOR_API_KEY'],
    // A Cursor key or login is none of the registry's credential types.
    accepts: [],
    detectLogin: detectCursorLogin,
  },

  credentials: cursorCredentials,
  usage: cursorUsage,
  install: cursorInstall,
  managedInstall: supported(cursorManagedInstall),

  posture: cursorPosture,
  launch(opts) {
    const args = [
      ...(opts.resume ? ['--resume', opts.resume.value] : []),
      ...(isSet(opts.model) ? ['--model', cursorSelectedModel(opts.model, opts.effort)] : []),
    ]
    const instructions = composeAgentInstructions(opts.instructions)
    if (!instructions) return { args, cwd: opts.cwd }
    if (!opts.runtimeDir) throw new Error('cursor launch requires an instruction runtime directory')
    const manifestPath = join(opts.runtimeDir, '.cursor-plugin', 'plugin.json')
    const rulePath = join(opts.runtimeDir, 'rules', 'podium-session-context.mdc')
    const manifest = `${JSON.stringify(
      {
        name: 'podium-session-context',
        displayName: 'Podium Session Context',
        version: '1.0.0',
        description: 'Machine-authored instructions supplied by Podium for this session.',
        author: { name: 'Podium' },
        license: 'MIT',
      },
      null,
      2,
    )}\n`
    const rule = `---\ndescription: Podium session context\nalwaysApply: true\n---\n\n${instructions}\n`
    // Effort is encoded in the selected native model id; no argv prompt.
    return {
      args: [...args, '--plugin-dir', opts.runtimeDir],
      cwd: opts.cwd,
      files: [
        { path: manifestPath, contents: manifest },
        { path: rulePath, contents: rule },
      ],
    }
  },

  exec: supported((opts) => {
    // Cursor can persist a named CLI default that the current account cannot use;
    // pin Podium's absent/auto selection to Cursor's real Auto model.
    const model = cursorSelectedModel(opts.model, opts.effort)
    const sys = opts.systemPrompt?.trim() ? opts.systemPrompt.trim() : undefined
    const prompt = sys ? `${sys}\n\n---\n\n${opts.prompt}` : opts.prompt
    return { args: ['-p', '--model', model, prompt] }
  }),

  // TERMINAL TODAY, and unlike grok the reason is IGNORANCE rather than a
  // deferred driver: nobody has probed cursor-agent for an ACP mode. Recorded as
  // an open question in the reason below rather than asserted as an absence,
  // because POD-2025 has just shown how easily that assertion turns out wrong.
  runtime: {
    context: cursorContext,
    server: unsupported(
      'no verified server mode: the public ACP registry lists Cursor as an agent, but nobody has probed cursor-agent the way POD-2025 probed grok — verify before turning this into a spec',
    ),
    embedded: unsupported('cursor-agent ships no library to host in-process'),
    // Cursor's poll observer reports turn_ended through the shared observation
    // path; leave lifecycleFromState unset to avoid duplicate turn events.
    terminal: {
      driverId: 'generic-pty',
      sendProof: ['transcript-echo'],
      acceptCorrelation: { 'transcript-echo': transcriptEchoAcceptCorrelation },
      // Cursor's agent-transcripts records are bare `{role, message}` — no
      // time field at all (checked against real files, 2026-09-29). The echo
      // proof rests on position alone (POD-4838).
      transcriptTimestamps: 'absent',
    },
    select: (ctx) => selectRuntimeDriver(ctx, ['generic-pty']),
  },
  headless: supported({
    resolveSelection: resolveCursorSelection,
    driver: 'resume-exec',
    outputFormat: 'text',
    // --resume creates an absent chat at this UUID as well as resuming it.
    // Pin the first turn directly: create-chat can linger after printing its id.
    resumeIdAllocation: 'daemon-minted-uuid',
    noTools: 'unsupported',
    buildExec: supported((opts) => {
      // A preallocated chat otherwise inherits Cursor's persisted named model.
      // Pin Auto explicitly when Podium supplied no model override.
      const model = cursorSelectedModel(opts.model, opts.effort)
      const sys = opts.systemPrompt?.trim()
      const context = opts.contextPrompt?.trim()
      const prompt = [sys, context, opts.prompt].filter(Boolean).join('\n\n---\n\n')
      return {
        args: [
          '-p',
          '--resume',
          opts.sessionId ?? '',
          '--model',
          model,
          // Trust and the mode are the posture section's (POD-6858).
          prompt,
        ],
      }
    }),
  }),

  state: supported(cursorStateProvider),
  instrumentation: unsupported(
    'Cursor posts no hook payloads; observation is poll-only over its transcript',
  ),
  stateChannels: [
    {
      source: 'poll',
      confidence: 0.7,
      mechanism: 'Cursor per-chat transcript tail; turn_ended is the turn boundary',
    },
  ],

  // No hook channel — a polling observer discovers/pins the chat and tails its
  // per-chat transcript file.
  observer: supported((input, host) => {
    const transcriptPathFor = (chatId: string): string =>
      cursorSessionPaths({
        cwd: input.cwd,
        chatId,
        homeDir: input.account.home,
      }).transcriptPath
    // With a known chat id the transcript path is derivable — tail immediately
    // so reattached chat has history before new activity.
    if (input.resumeValue) host.tailFile(transcriptPathFor(input.resumeValue))
    const obs = observeCursorState({
      cwd: input.cwd,
      ...(input.statTick ? { statTick: input.statTick } : {}),
      ...(input.resumeValue ? { resumeValue: input.resumeValue } : {}),
      homeDir: input.account.home,
      ...(input.startedAtMs !== undefined ? { startedAtMs: input.startedAtMs } : {}),
      onSession: (chatId) => {
        host.onResumeValue(chatId)
        host.tailFile(transcriptPathFor(chatId))
      },
      onEvents: (events) => host.onStateEvents(withStateChannel(events, 'poll')),
    })
    return { stop: () => obs.stop() }
  }),

  discovery: createCursorConversationProvider(),

  transcript: cursorTranscript,

  composer: unsupported('Cursor needs no composer readiness heuristic'),

  handoffTranscript: unsupported('cross-machine handoff is not supported for cursor sessions'),
  conversationFile: unsupported('cursor declares no conversation file to move between its homes'),

  classifyBrowserOpen: unsupported(
    'no catalogued cursor login/link domains yet — the daemon generic redirect_uri heuristic decides (POD-738)',
  ),
}
