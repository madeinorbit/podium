import { join } from 'node:path'
import { promptEchoCorrelation } from '../../accept-correlation.js'
import { withStateChannel } from '../../agent-state/types.js'
import { composeAgentInstructions } from '../../instructions.js'
import {
  type AgentManifest,
  isSet,
  type LaunchFile,
  selectedRoot,
  selectRuntimeDriver,
  supported,
  unsupported,
} from '../../manifest.js'
import { harnessVersionFloor, OPENCODE_VERSION_POLICY } from '../../version-policy.js'
import { detectOpencodeLogin } from './auth.js'
import { opencodeCatalog } from './catalog.js'
import { opencodeContext } from './context.js'
import { opencodeCredentials } from './credentials.js'
import { opencodeDescriptor } from './descriptor.js'
import { createOpencodeConversationProvider } from './discovery.js'
import { opencodeHomeFolders, parseJsonc } from './home.js'
import { opencodeInstall, opencodeManagedInstall } from './install.js'
import { opencodeDataRoot, opencodeDbPathForSession } from './paths.js'
import { opencodePosture } from './posture.js'
import { observeOpencodeState, opencodeStateProvider } from './state.js'
import { opencodePromptTextMatches, opencodeTranscript } from './transcript.js'
import { opencodeUsage } from './usage.js'
import { opencodeV2 } from './version.js'

export const opencodeManifest: AgentManifest = {
  kind: 'opencode',
  descriptor: opencodeDescriptor,
  catalog: opencodeCatalog,
  capabilities: {
    argvPrompt: true,
    effortFlag: 'variant',
    systemPromptFlag: false,
    newSessionIdFlag: false,
    quota: false,
    oscTitle: true,
    subagentModelEnv: false,
    // OpenAI and Anthropic return a summary; other providers the reasoning itself. (POD-9052)
    thinking: 'summary',
    promptModeHints: false,
    handoff: false,
    mcp: 'none',
    hookInstall: 'none',
    observationProvider: 'none',
    observationProtocol: 'generic',
    // 2.6.7 accepts paste before it has a model and ignores Enter in that
    // window. Retry only Enter until the native user message proves submission.
    submitVerification: true,
    composerReadiness: 'confirmed-turn',
    rawFirstTurn: false,
    exclusiveInteractiveResume: false,
    promptTitleFallback: false,
    mcpConfigTransport: 'none',
    // Measured (1.18.32, POD-4638): one Esc only turns the footer to "esc
    // again to interrupt" and re-arms after 5 s; the TUI calls session.abort
    // on the second press, and the turn ends as MessageAbortedError.
    interruptKey: 'esc-twice',
    interruptQuitsWhenIdle: false,
  },
  resumeKind: 'opencode-session',
  // XDG base directories, as OpenCode itself reads them: data (auth.json and
  // opencode.db) under XDG_DATA_HOME, config under XDG_CONFIG_HOME. The data
  // root is paths.ts's `opencodeDataRoot`, the one statement of that rule.
  roots: (home, env) => {
    const state = opencodeDataRoot(home, env)
    return {
      state,
      config: join(selectedRoot(env, 'XDG_CONFIG_HOME', home, '.config'), 'opencode'),
      credentials: state,
      transcripts: state,
      toolOutput: join(state, 'tool-output'),
    }
  },
  // The XDG base dirs OpenCode keeps its data, config, state and cache under.
  // A named account drops the operator's values (POD-6604), so its folders
  // derive from its HOME; XDG_RUNTIME_DIR and the system search paths stay.
  // Together they are OpenCode's Podium home (managed installs §4.7, home.ts).
  environment: {
    homeFolders: opencodeHomeFolders,
    removeInherited: [],
    operatorSelectors: ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'],
  },

  inventory: {
    executable: {
      names: ['opencode'],
      fallbackCandidates: (machineHome) => [join(machineHome, '.opencode', 'bin', 'opencode')],
      versionArgs: ['--version'],
    },
    // argv only, like every declaration here: the daemon binds it to the login
    // account's harness context (POD-2914, POD-6536).
    loginCommand: supported({ args: ['auth', 'login'] }),
    loginCommandProbe: unsupported(
      'OpenCode login detection still uses its local authentication database',
    ),
    loginIdentity: unsupported('OpenCode does not expose a stable local account identity yet'),
    portableCredential: unsupported('OpenCode credential portability is not supported yet'),
    sandboxSetup: {
      root: '.config/opencode',
      managedRoot: 'config/opencode',
      instructions: ['AGENTS.md'],
      markdown: ['agent', 'agents', 'command', 'commands', 'mode', 'modes', 'skill', 'skills'],
      settings: {
        'opencode.json': { keys: ['model', 'small_model', 'default_agent', 'theme'], mcp: 'mcp' },
        'opencode.jsonc': {
          keys: ['model', 'small_model', 'default_agent', 'theme'],
          mcp: 'mcp',
          parse: parseJsonc,
        },
        'tui.json': { keys: ['theme'] },
      },
    },
    sandboxLogin: {
      way: 'keys',
      why: 'auth.json holds API keys, which never change by use, beside OAuth logins of vendors whose refresh tokens work once (OpenAI, xAI). Only the keys are copied.',
      runsWithoutLogin: true,
    },
    // The longest list of the five because opencode is the multi-provider CLI:
    // its config's `{env:VAR}` substitution and per-provider defaults prefer any
    // inherited key over the credential `opencode auth login` stored. Hoisted
    // here from the daemon's opencode server host, which has stripped these
    // since POD-2059 and now reads them off the manifest like every other kind.
    foreignCredentialEnv: [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'OPENAI_API_KEY',
      'OPENROUTER_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      'GROQ_API_KEY',
      'XAI_API_KEY',
      'MISTRAL_API_KEY',
      'DEEPSEEK_API_KEY',
    ],
    // Provider keys it reads from the environment today (see the list above).
    accepts: [
      { type: 'anthropic.api-key', deliver: { kind: 'env', variable: 'ANTHROPIC_API_KEY' } },
      { type: 'openai.api-key', deliver: { kind: 'env', variable: 'OPENAI_API_KEY' } },
      { type: 'openrouter.api-key', deliver: { kind: 'env', variable: 'OPENROUTER_API_KEY' } },
    ],
    detectLogin: detectOpencodeLogin,
  },

  credentials: supported(opencodeCredentials),
  usage: opencodeUsage,
  install: opencodeInstall,
  managedInstall: supported(opencodeManagedInstall),

  posture: opencodePosture,
  launch(opts) {
    const v2 = opencodeV2(opts.harnessContext.installation.version)
    const databasePath = opencodeDbPathForSession({
      homeDir: opts.harnessContext.home,
      podiumSessionId: opts.podiumSessionId,
      resumeValue: opts.resume?.value,
    })
    // --variant belongs to `run`, not the persistent TUI. Seed the TUI's
    // native per-model selection in session-owned XDG state instead. Never
    // overwrite the operator's shared model.json or another session's effort.
    const variantFiles: LaunchFile[] = []
    let variantStateHome: string | undefined
    if (isSet(opts.effort)) {
      if (!isSet(opts.model)) throw new Error('opencode terminal effort requires an explicit model')
      if (!opts.runtimeDir)
        throw new Error('opencode terminal effort requires a session runtime directory')
      variantStateHome = join(opts.runtimeDir, 'opencode-state')
      variantFiles.push({
        path: join(variantStateHome, 'opencode', 'model.json'),
        contents: JSON.stringify({ variant: { [opts.model]: opts.effort } }),
      })
    }
    const base = {
      // The permission mode (`--auto` or ask rules) is the posture section's
      // (./posture.ts), chosen by the session's mode.
      args: [
        // 2.x otherwise connects to the account-wide service, outside the
        // session's OPENCODE_DB and possibly outside its selected home.
        ...(v2 ? ['--standalone'] : []),
        ...(opts.resume ? ['--session', opts.resume.value] : []),
        ...(!v2 && isSet(opts.model) ? ['-m', opts.model] : []),
        // The TUI submits this only after its model and composer are ready.
        // A named, equals-form argument also preserves option-looking text.
        ...(opts.initialPrompt?.trim() ? [`--prompt=${opts.initialPrompt}`] : []),
      ],
      cwd: opts.cwd,
      ...(databasePath || variantStateHome
        ? {
            env: {
              ...(databasePath ? { OPENCODE_DB: databasePath } : {}),
              ...(variantStateHome ? { XDG_STATE_HOME: variantStateHome } : {}),
            },
          }
        : {}),
      ...(variantFiles.length ? { files: variantFiles } : {}),
    }
    const instructions = composeAgentInstructions(opts.instructions)
    if (!instructions && !(v2 && isSet(opts.model))) return base
    let config: Record<string, unknown>
    try {
      config = JSON.parse(
        opts.env?.OPENCODE_CONFIG_CONTENT ??
          opts.harnessContext.env.OPENCODE_CONFIG_CONTENT ??
          '{}',
      ) as Record<string, unknown>
    } catch {
      throw new Error('malformed OPENCODE_CONFIG_CONTENT — refusing to discard existing config')
    }
    // 2.x only accepts -m on `run`. Its TUI reads the model from config.
    if (v2 && isSet(opts.model)) config.model = opts.model
    const files = [...variantFiles]
    if (instructions) {
      if (!opts.runtimeDir)
        throw new Error('opencode launch requires an instruction runtime directory')
      const instructionPath = join(opts.runtimeDir, 'podium-instructions.md')
      const configuredInstructions = Array.isArray(config.instructions)
        ? config.instructions.filter((item): item is string => typeof item === 'string')
        : []
      config.instructions = [...configuredInstructions, instructionPath]
      files.push({ path: instructionPath, contents: instructions })
    }
    return {
      ...base,
      env: {
        ...(base.env ?? {}),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      },
      ...(files.length ? { files } : {}),
    }
  },

  exec: supported((opts) => {
    const model = opts.model && opts.model !== 'auto' ? opts.model : undefined
    const sys = opts.systemPrompt?.trim() ? opts.systemPrompt.trim() : undefined
    const prompt = sys ? `${sys}\n\n---\n\n${opts.prompt}` : opts.prompt
    return {
      args: [
        'run',
        ...(model ? ['-m', model] : []),
        ...(opts.effort && opts.effort !== 'auto' ? ['--variant', opts.effort] : []),
        prompt,
      ],
    }
  }),

  // The PILOT server driver (W5): the simplest protocol to client — HTTP +
  // OpenAPI 3.1 + SSE — and the intended host for background executors on
  // non-Claude/non-Codex models.
  runtime: {
    context: opencodeContext,
    server: supported({
      driverId: 'opencode-server',
      kind: 'http-sse',
      // Admission resolves and probes this binary (POD-4737 D1).
      executable: 'opencode',
      // THE DAEMON PICKS THE PORT and substitutes it here. `--port 0` works, but
      // reading back which port opencode chose means scraping its stdout banner,
      // and a binding that depends on a log line breaks when the log line does.
      spawn: ['opencode', 'serve', '--port', '<daemon-picked>', '--hostname', '127.0.0.1'],
      // Loopback TCP, so a per-session secret is MANDATORY rather than advisory:
      // every local process and user can reach a loopback port, and this one
      // fronts a credentialed agent (spec §6). W5 verified the mechanism against
      // a live server: HTTP Basic from `OPENCODE_SERVER_USERNAME` /
      // `OPENCODE_SERVER_PASSWORD` in the child's ENV — never argv — and a
      // client without it gets 401 on every route, `/global/health` included.
      transport: 'loopback-tcp',
      requiresPerSessionSecret: true,
      openapiPath: '/doc',
      // Stable 2.x replaced this server API and its authentication variables.
      supportsServerApi: (version) => !opencodeV2(version),
      versionRange: supported(harnessVersionFloor(OPENCODE_VERSION_POLICY)),
      verifiedThrough: OPENCODE_VERSION_POLICY.verifiedThrough,
      /**
       * `opencode attach <url> --session <id>` — the stock TUI, pointed at the
       * loopback server this session is already running.
       *
       * NOT `launch()`. The interactive spawn STARTS a conversation; this JOINS
       * one that a headless server already owns, which is a different verb with
       * a different argv, and the only place either shape is written down.
       *
       * `--session` IS WHAT MAKES IT AN ATTACH. Without it the TUI opens a
       * different conversation on the same server — a screen showing someone
       * else's chat, which is worse than a refusal.
       *
       * THE SECRET RIDES IN THE ENV, NEVER ARGV, exactly as `spawn` above says
       * for the server half. `requiresPerSessionSecret` is true for this
       * transport, so the endpoint always carries credentials and a client
       * without them gets 401 on every route.
       */
      clientTerminal: supported({
        labelToken: 'oc',
        /**
         * PARKED ON A SWITCH BACK TO CHAT, NOT KILLED (POD-3045).
         *
         * `opencode attach` reaches its engine over the same authenticated
         * loopback HTTP the driver uses, and the only thing that can type into
         * it is the daemon's own client handle. Dropping that handle already
         * revokes the writer the control lease cares about, so the process does
         * not have to die for the lease to mean something — which is the
         * distinction codex's `parkOnRelease: false` is making right next door.
         *
         * KILLING IT COST THE CLI ITS KEYBOARD. Every switch into Native then
         * cold-started this TUI, and opencode's own startup DISCARDS whatever
         * arrives at stdin part-way through it: typed at ~1.2–1.5s after the
         * client PTY exists — which is exactly when a viewer who just switched
         * types — the bytes are swallowed and never echo, while the fresh
         * interface paints tens of KB and makes the terminal look alive. A
         * parked master is past that window, so the reconnect adopts a TUI that
         * is already listening, and it keeps its scrollback because an adopted
         * generation is not reset.
         */
        parkOnRelease: true,
        launch: ({ cwd, conversation, endpoint }) => ({
          args: ['attach', endpoint.address ?? '', '--session', conversation],
          cwd,
          env: {
            ...(endpoint.username ? { OPENCODE_SERVER_USERNAME: endpoint.username } : {}),
            ...(endpoint.secret ? { OPENCODE_SERVER_PASSWORD: endpoint.secret } : {}),
          },
        }),
      }),
    }),
    serverAlternatives: [
      {
        driverId: 'opencode2-server',
        kind: 'http-sse',
        // Second binary with its own probe (POD-4737 D1): the daemon
        // resolves this (not the harness CLI) and version-probes it before
        // admitting the alternative driver.
        executable: 'opencode2',
        spawn: ['opencode2', 'serve', '--port', '<daemon-picked>', '--hostname', '127.0.0.1'],
        transport: 'loopback-tcp',
        requiresPerSessionSecret: true,
        openapiPath: '/openapi.json',
        // These previews take { id, text, delivery }. Stable 1.18.x's /api
        // takes { id, prompt: { text }, delivery } and has different events;
        // it remains on opencode-server's v1 contract (POD-4864).
        versionRange: supported('=0.0.0-beta-18743 || =0.0.0-beta-18866'),
        clientTerminal: supported({
          labelToken: 'oc2',
          parkOnRelease: true,
          launch: ({ cwd, conversation, endpoint }) => ({
            args: ['mini', '--server', endpoint.address ?? '', '--session', conversation],
            cwd,

            env: {
              ...(endpoint.username ? { OPENCODE_SERVER_USERNAME: endpoint.username } : {}),
              ...(endpoint.secret ? { OPENCODE_SERVER_PASSWORD: endpoint.secret } : {}),
            },
          }),
        }),
      },
    ],
    embedded: unsupported('opencode ships a server, not a library to host in-process'),
    // Characterization: when the same turn arrives through agentObservation and
    // poll agentState, both lifecycle arms emit a started event. This known
    // duplicate is tracked in POD-4139; keep the fact visible until that fix lands.
    terminal: {
      driverId: 'generic-pty',
      sendProof: ['transcript-echo'],
      acceptCorrelation: { 'transcript-echo': promptEchoCorrelation(opencodePromptTextMatches) },
      // Parts carry epoch-ms `time_created`/`time_updated` columns; the
      // cursor offset is `time_created` itself.
      transcriptTimestamps: { resolutionMs: 1 },
      // N4 (POD-4887): a message is stored at once and survives a kill, so it
      // is in the history read after the exit; a kill before the text part
      // leaves a text-less row the reader drops (1.18.33, POD-4864).
      exitLosesUnrecorded: true,
      // SQLite polling calls onStateEvents, never onObservation; opencode is
      // not a causal ObservationProvider. Keep poll state as the sole lifecycle
      // and epoch authority until a causal observer replaces that producer.
      lifecycleFromState: true,
      // A prompt submitted while busy is stored at once (the screen says
      // QUEUED) and reaches the model at the running turn's next step, in
      // submit order, never merged (1.18.33, POD-4864 S2-S3). After an
      // interrupt it stays stored and unanswered until another prompt starts
      // a turn.
      queuesBusyInput: true,
    },
    // The server is the default whenever its version probe admits this machine
    // AND inventory says the harness is logged in. The PTY owns interactive
    // login, so a logged-out default must land there instead of starting a
    // headless server that has no login affordance.
    select: (ctx) =>
      selectRuntimeDriver(
        ctx,
        ctx.auth === 'logged-out'
          ? ['generic-pty']
          : ['opencode-server', 'opencode2-server', 'generic-pty'],
      ),
  },
  headless: supported({
    driver: 'resume-exec',
    outputFormat: 'opencode-jsonl',
    // First turn has no id (opencode mints ses_… internally; captured from the
    // --format json event stream); later turns pin with -s.
    resumeIdAllocation: 'stream-captured',
    noTools: 'unsupported',
    buildExec: supported((opts) => {
      const model = opts.model && opts.model !== 'auto' ? opts.model : undefined
      const sys = opts.systemPrompt?.trim()
      const context = opts.contextPrompt?.trim()
      const prompt = [sys, context, opts.prompt].filter(Boolean).join('\n\n---\n\n')
      return {
        args: [
          'run',
          '--format',
          'json',
          ...(opts.resumeValue ? ['-s', opts.resumeValue] : []),
          ...(model ? ['-m', model] : []),
          ...(opts.effort && opts.effort !== 'auto' ? ['--variant', opts.effort] : []),
          prompt,
        ],
      }
    }),
  }),

  state: supported(opencodeStateProvider),
  instrumentation: unsupported(
    'opencode posts no hook payloads; observation is poll-only over its event stream and store',
  ),
  stateChannels: [
    {
      source: 'poll',
      confidence: 0.7,
      mechanism: 'OpenCode SQLite session/message polling',
    },
  ],

  // No hook channel and no file to tail (SQLite store): the observer polls the
  // DB, discovers the session, and pushes live transcript items itself. Items
  // are already cursor-stamped (stampOpencodeItems), so the live delta carries
  // the same cursors the on-demand read produces.
  observer: supported((input, host) => {
    const obs = observeOpencodeState({
      cwd: input.cwd,
      ...(input.podiumSessionId ? { podiumSessionId: input.podiumSessionId } : {}),
      ...(input.statTick ? { statTick: input.statTick } : {}),
      ...(input.loadOpencodeSource ? { loadSource: input.loadOpencodeSource } : {}),
      ...(input.resumeValue ? { resumeValue: input.resumeValue } : {}),
      // This spawn-only input is paired with launch()'s --session argument.
      // Adoption/headless hints have no such proof and keep context withheld.
      ...(input.startedAtMs !== undefined && input.resumeValue
        ? { contextOwnedSessionId: input.resumeValue }
        : {}),
      homeDir: input.account.home,
      env: input.account.env,
      ...(input.startedAtMs !== undefined ? { startedAtMs: input.startedAtMs } : {}),
      onSession: (opencodeSessionId) => host.onResumeValue(opencodeSessionId),
      onModel: (model, effort) => host.onModel?.(model, effort),
      ...(host.contextIdentity && host.onContextPayload
        ? {
            contextIdentity: host.contextIdentity.bind(host),
            onContextPayload: host.onContextPayload.bind(host),
          }
        : {}),
      onEvents: (events) => host.onStateEvents(withStateChannel(events, 'poll')),
      onTranscriptItems: (items, reset) => host.onTranscriptItems(items, reset),
    })
    return { stop: () => obs.stop() }
  }),

  discovery: createOpencodeConversationProvider(),

  transcript: opencodeTranscript,

  composer: unsupported('OpenCode confirms terminal submission through the native user message'),

  handoffTranscript: unsupported('cross-machine handoff is not supported for opencode sessions'),
  // A Podium session's conversation is its own store outside both homes
  // (home.ts), so moving it between them copies nothing.
  conversationFile: supported({
    outsideHomes: true,
    locateInHome: async () => undefined,
  }),

  classifyBrowserOpen: unsupported(
    'no catalogued opencode login/link domains yet — the daemon generic redirect_uri heuristic decides (POD-738)',
  ),
}
