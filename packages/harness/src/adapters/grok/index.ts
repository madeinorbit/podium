import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  grokPromptTextMatches,
  promptEchoCorrelation,
  submitHookCorrelation,
} from '../../accept-correlation.js'
import { withStateChannel } from '../../agent-state/types.js'
import { composeAgentInstructions } from '../../instructions.js'
import {
  type AgentManifest,
  accountIdentity,
  credentialFileReader,
  type HarnessEnvironment,
  isSet,
  promptArgv,
  selectedRoot,
  selectRuntimeDriver,
  supported,
  unsupported,
} from '../../manifest.js'
import { searchIsDue } from '../../search-backoff.js'
import { GROK_ACP_VERSION_POLICY, harnessVersionFloor } from '../../version-policy.js'
import { grokCatalog } from './catalog.js'
import { grokContext } from './context.js'
import { grokCredentials, hasValidGrokCredential } from './credentials.js'
import { grokDescriptor } from './descriptor.js'
import { createGrokConversationProvider } from './discovery.js'
import { grokInstall, grokManagedInstall } from './install.js'
import { grokInstrumentation, grokSessionPaths } from './instrumentation.js'
import { grokPosture } from './posture.js'
import { locateGrokTranscript } from './state-locate.js'
import { grokStateProvider, observeGrokState } from './state-provider.js'
import { grokTranscript } from './transcript.js'
import { grokUsage } from './usage.js'

interface GrokAuthRecord {
  key?: unknown
  refresh_token?: unknown
  create_time?: unknown
  email?: unknown
  first_name?: unknown
  last_name?: unknown
  account_id?: unknown
}

function grokHome(homeDir: string, env: HarnessEnvironment): string {
  return env.GROK_HOME?.trim() || join(homeDir, '.grok')
}

function grokProfile(path: string): string | undefined {
  try {
    const file = JSON.parse(readFileSync(join(path, 'auth.json'), 'utf8')) as Record<
      string,
      GrokAuthRecord
    >
    const records = Object.values(file)
      .filter((record) => record && (record.key || record.refresh_token))
      .sort((left, right) =>
        String(right.create_time ?? '').localeCompare(String(left.create_time ?? '')),
      )
    for (const record of records) {
      const name = [record.first_name, record.last_name]
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .map((part) => part.trim())
        .join(' ')
      const account = accountIdentity(name, record.email)
      if (account) return account
    }
  } catch {
    // Keep the historical presence-only fallback below.
  }
  return undefined
}

export const grokManifest: AgentManifest = {
  kind: 'grok',
  descriptor: grokDescriptor,
  catalog: grokCatalog,
  capabilities: {
    argvPrompt: true,
    effortFlag: 'effort',
    systemPromptFlag: false,
    newSessionIdFlag: true,
    quota: false,
    oscTitle: true,
    subagentModelEnv: false,
    // `agent_thought_chunk`: a summary; the reasoning is encrypted at rest. (POD-9052)
    thinking: 'summary',
    promptModeHints: false,
    handoff: false,
    mcp: 'none',
    hookInstall: 'global-env',
    observationProvider: 'grok',
    observationProtocol: 'generic',
    // Bracketed-paste + one CR can leave Grok's paste chip unsubmitted; retry
    // Enter until a user turn appears or the phase leaves idle (POD-552).
    submitVerification: true,
    composerReadiness: 'process-settle',
    // A fresh Grok TUI does not start a turn from bracketed paste (POD-549).
    // Chat-view first send must type like the native composer; later turns
    // keep paste + submitVerification (POD-901).
    rawFirstTurn: true,
    exclusiveInteractiveResume: false,
    promptTitleFallback: false,
    mcpConfigTransport: 'none',
    // Measured (1.0.40, POD-4638): the working footer advertises
    // "Ctrl+c:cancel"; Esc mid-turn only shows a toast pointing at Ctrl+C, and
    // one Ctrl+C yields "Turn cancelled by user". Ctrl+C on an idle, empty
    // prompt does nothing. (1.0.3 cancelled on Esc — POD-1214.)
    interruptKey: 'ctrl-c',
    interruptQuitsWhenIdle: false,
  },
  resumeKind: 'grok-session',
  // GROK_HOME relocates auth, personal hooks and the sessions store.
  roots: (home, env) => {
    const state = selectedRoot(env, 'GROK_HOME', home, '.grok')
    return {
      state,
      credentials: state,
      transcripts: join(state, 'sessions'),
      hooks: join(state, 'hooks'),
    }
  },
  environment: {
    removeInherited: [],
    instanceHome: { variable: 'GROK_HOME', relativeDir: '.grok' },
  },

  inventory: {
    executable: {
      names: ['grok'],
      versionArgs: ['--version'],
      fallbackCandidates: (machineHome) => [join(machineHome, '.grok', 'bin', 'grok')],
    },
    loginCommandProbe: unsupported('Grok login detection still uses its local credential file'),
    loginCommand: supported({ args: ['login'] }),
    signOutCommand: { args: ['logout'] },
    loginIdentity: supported((homeDir, env?: HarnessEnvironment) =>
      grokCredentials.identity(credentialFileReader(grokCredentials, homeDir, env)),
    ),
    portableCredential: supported({
      files: grokCredentials.files.map((file) => join(file.dirName, file.fileName)),
      compareFreshness: () => null,
    }),
    sandboxSetup: {
      root: '.grok',
      instructions: ['AGENTS.md', 'GROK.md'],
      markdown: ['skills', 'agents', 'commands'],
      plugins: ['plugins'],
      settings: {
        'config.toml': { keys: ['model', 'reasoning_effort', 'theme'], mcp: 'mcp_servers' },
      },
    },
    sandboxLogin: {
      way: 'access-token',
      why: 'Grok renews its key with an OIDC refresh token and rewrites auth.json; xAI does not document whether the old refresh token survives, so a second copy counts as unsafe. The key lasts about 6 hours and is used without being spent.',
    },
    // Its presence flips grok from the OIDC session in `auth.json` to
    // API-key/custom-endpoint auth.
    foreignCredentialEnv: ['XAI_API_KEY'],
    // A Grok login lives in `auth.json` under `GROK_HOME`, so a sign-in
    // folder holds it (managed installs §4.7, POD-7370). No passed-in line:
    // an `XAI_API_KEY` start in a home was not measured.
    accepts: [{ type: 'xai.grok-login', deliver: { kind: 'home' } }],
    detectLogin(homeDir, env: HarnessEnvironment) {
      const path = grokHome(homeDir, env)
      try {
        // ONE readiness rule (POD-4803): the same expiry-aware check as the
        // portable-credential `validate` above. An expired key with no refresh
        // token is "out" here, so the picker and Settings → Agents read it.
        if (!hasValidGrokCredential(readFileSync(join(path, 'auth.json'), 'utf8'))) {
          return { state: 'out' }
        }
        const identity = grokCredentials.identity(
          credentialFileReader(grokCredentials, homeDir, env),
        )
        return {
          state: 'in',
          account: grokProfile(path) ?? 'Grok login',
          ...(identity ? { identity } : {}),
        }
      } catch {
        return { state: 'out' }
      }
    },
  },

  credentials: supported(grokCredentials),
  usage: supported(grokUsage),
  install: supported(grokInstall),
  managedInstall: supported(grokManagedInstall),

  posture: grokPosture,
  launch(opts) {
    const instructions = composeAgentInstructions(opts.instructions)
    return {
      args: [
        ...(opts.resume ? ['--resume', opts.resume.value] : []),
        // A bare `grok` creates no session state at all until the first turn —
        // no ~/.grok/sessions/<cwd>/<id>/ directory, not even a SessionStart
        // hook — so a spawned-but-unused session has nothing to discover and no
        // transcript. Naming the new session up front materializes its directory
        // (chat_history/summary/updates) at boot. `--session-id` is new-session
        // only: with --resume it is an error unless --fork-session. [POD-386]
        ...(!opts.resume && opts.newSessionId ? ['--session-id', opts.newSessionId] : []),
        ...(isSet(opts.model) ? ['--model', opts.model] : []),
        ...(isSet(opts.effort) ? ['--effort', opts.effort] : []),
        ...(instructions ? ['--rules', instructions] : []),
        // `--` ends clap's option parsing; without it a prompt starting with `-`
        // dies as "unexpected argument" before the TUI ever opens [POD-1317].
        // Keep this last — a later arg would be parsed as another positional.
        ...promptArgv(opts.initialPrompt),
      ],
      cwd: opts.cwd,
      // Grok imports compatible Claude hooks and validates their referenced env vars.
      // Give those hooks the same stable per-session identity Podium uses.
      ...(opts.podiumSessionId
        ? {
            env: {
              HARNESS_TERMINAL_ID: opts.podiumSessionId,
              CLAUDE_HARNESS_ID: opts.podiumSessionId,
            },
          }
        : {}),
    }
  },

  exec: supported((opts) => {
    const model = opts.model && opts.model !== 'auto' ? opts.model : undefined
    const sys = opts.systemPrompt?.trim() ? opts.systemPrompt.trim() : undefined
    const prompt = sys ? `${sys}\n\n---\n\n${opts.prompt}` : opts.prompt
    return { args: [...(model ? ['--model', model] : []), '--single', prompt] }
  }),

  runtime: {
    context: grokContext,
    server: supported({
      driverId: 'grok-acp',
      kind: 'jsonrpc',
      spawn: ['grok', 'agent', 'stdio'],
      transport: 'stdio',
      requiresPerSessionSecret: false,
      // 0.2.23 is the first build with the complete agent operator set. The
      // protocol shapes are fixture-pinned separately against the W7 captures.
      versionRange: supported(harnessVersionFloor(GROK_ACP_VERSION_POLICY)),
      verifiedThrough: GROK_ACP_VERSION_POLICY.verifiedThrough,
      /**
       * `grok --resume <id>` — the stock TUI, reopening the same conversation
       * the ACP engine is running.
       *
       * NOTHING TO ADDRESS, and that is a fact about `transport: 'stdio'` rather
       * than a gap. The engine's channel is a private pipe pair the daemon owns;
       * there is no socket or port for a second client to dial, so the TUI comes
       * back through grok's own native store instead. An `endpoint.address`
       * would have nowhere to go, which is why it is absent rather than empty.
       *
       * BUILT FROM THIS MANIFEST'S OWN `launch()`: the resume flag and the
       * new-session rules that go with it are declared once, above.
       */
      clientTerminal: supported({
        labelToken: 'gk',
        /**
         * NOT PARKED, and deliberately as today's behaviour rather than as a
         * claim. Grok's TUI reaches its conversation through the native store
         * rather than through a writer to the running engine, so parking it may
         * well be safe — but nothing has driven it, and a harness whose client
         * has never been left running unattended is not one to grant that on
         * the strength of an argument. POD-3045 changed opencode, which is
         * where the defect and the evidence are.
         */
        parkOnRelease: false,
        launch: ({ cwd, conversation, harnessContext }) =>
          grokManifest.launch({
            cwd,
            harnessContext,
            resume: { kind: 'grok-session', value: conversation },
          }),
      }),
    }),
    embedded: unsupported('grok ships no library to host in-process'),
    // Poll is Grok's only terminal state channel, but its turn boundary is
    // already translated by the shared observation path. Keep the optional
    // state lifecycle path off so it cannot emit a duplicate boundary.
    terminal: {
      driverId: 'generic-pty',
      sendProof: ['transcript-echo'],
      acceptCorrelation: {
        hook: submitHookCorrelation('grok-prompt', grokPromptTextMatches),
        'transcript-echo': promptEchoCorrelation(grokPromptTextMatches),
      },
      // The reader dates each `updates.jsonl` entry by `_meta.agentTimestampMs`,
      // Grok's event time in ms (a prompt's: its dispatch, never before the
      // send). Measured on 1.0.44 (POD-4865); POD-4875 moved the reader here
      // from `chat_history.jsonl`, which has no time field at all.
      transcriptTimestamps: { resolutionMs: 1 },
      // N4 (POD-4887): a queued prompt is lost on exit; resume writes only
      // `turn_completed interrupted` for it, which the reader never makes a
      // prompt entry (1.0.44, POD-4865).
      exitLosesUnrecorded: true,
      // Enter while busy holds the prompt on screen ("Queued · Enter to send
      // now") and Grok runs it as a new turn when the running one ends
      // (1.0.44, POD-4865). Nothing is recorded until then, so the next
      // prompt waits for that record; a steer never gets a blind Enter, which
      // would send the held one now and cancel the turn.
      queuesBusyInput: true,
    },
    // ACP is the preferred Grok mechanism for a logged-in harness: it preserves
    // subscription auth while providing receipts, permission asks, interrupt,
    // resume and durable cursors. Logged-out sessions stay on the PTY because
    // that path owns the interactive login affordance.
    select: (ctx) =>
      selectRuntimeDriver(
        ctx,
        ctx.auth === 'logged-out' ? ['generic-pty'] : ['grok-acp', 'generic-pty'],
      ),
  },
  headless: supported({
    driver: 'resume-exec',
    outputFormat: 'text',
    // The daemon mints a UUID for --session-id on the first turn; later turns
    // use --resume with that same id.
    resumeIdAllocation: 'daemon-minted-uuid',
    // The CLI can hide its built-in tools, but it has no proven equivalent of
    // Claude's settings-source isolation for user hooks/configuration.
    noTools: 'unsupported',
    buildExec: supported((opts) => {
      const model = opts.model && opts.model !== 'auto' ? opts.model : undefined
      const rules = [opts.systemPrompt, opts.contextPrompt]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join('\n\n')
      return {
        args: [
          ...(opts.resumeValue
            ? ['--resume', opts.resumeValue]
            : ['--session-id', opts.sessionId ?? '']),
          ...(model ? ['--model', model] : []),
          // The mode and the allow rules are the posture section's
          // (POD-6858). A tool-less turn runs on no-agent terms, so its own
          // `dontAsk` below is the only mode it carries.
          ...(opts.toolPolicy === 'none'
            ? [
                '--tools',
                '',
                '--no-subagents',
                '--disable-web-search',
                '--permission-mode',
                'dontAsk',
              ]
            : []),
          ...(rules ? ['--rules', rules] : []),
          '--single',
          opts.prompt,
        ],
      }
    }),
  }),

  state: supported(grokStateProvider),
  instrumentation: supported(grokInstrumentation),
  stateChannels: [
    {
      source: 'poll',
      confidence: 0.7,
      mechanism: 'Grok updates.jsonl tail; session/update turn_completed is the turn boundary',
    },
  ],

  // Grok's native hooks carry lifecycle/state, but the payload names only the
  // session id — not its on-disk transcript — so the observer still tails the
  // session dir's update stream. A Podium spawn names that session itself
  // (newSessionIdFlag → `--session-id`), so `resumeValue` is set from the start
  // and no discovery poll is involved. Discovery remains for the paths that
  // don't know the id: reattach without a recorded resume ref, and sessions the
  // user started outside Podium. On a fresh spawn `startedAtMs` is the spawn
  // time, so discovery skips older sibling sessions in the same cwd. On reattach
  // it's absent → observeGrokState defaults watermarkMs to 0 (no floor), so the
  // latest-by-activity session is found even if it predates this daemon process
  // start.
  observer: supported((input, host) => {
    let lease = input.observationLease
    let active: ReturnType<typeof observeGrokState> | undefined
    let stopAuthorityPoll: (() => void) | undefined
    let authorityGeneration = 0
    let stopped = false
    let pendingRebind:
      | {
          /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
          sessionId: string
          rebindId: string
          observerGeneration: number
          bindingVersion: number
          lastSentAt: number
        }
      | undefined

    const start = (resumeValue: string | undefined): void => {
      if (stopped) return
      authorityGeneration += 1
      active?.stop()
      stopAuthorityPoll?.()
      stopAuthorityPoll = undefined
      const causal =
        lease?.provider === 'grok' && lease.providerSessionId && input.podiumSessionId
          ? {
              podiumSessionId: input.podiumSessionId,
              providerSessionId: lease.providerSessionId,
              bindingVersion: lease.bindingVersion,
              observerGeneration: lease.observerGeneration,
              acceptedCheckpoint: lease.acceptedCheckpoint,
              onObservation: (observation: Parameters<typeof host.onObservation>[0]) =>
                host.onObservation(observation),
            }
          : undefined
      active = observeGrokState({
        cwd: input.cwd,
        ...(input.statTick ? { statTick: input.statTick } : {}),
        ...(resumeValue ? { resumeValue } : {}),
        ...(input.pathHint ? { pathHint: input.pathHint } : {}),
        homeDir: input.account.home,
        ...(input.startedAtMs !== undefined ? { startedAtMs: input.startedAtMs } : {}),
        onLivePollComplete: (cursor) => host.onLiveObservationCycle?.(cursor),
        onSessionCandidate: (grokSessionId) => {
          if (!lease) return true
          if (lease.provider !== 'grok' || !input.podiumSessionId) return false
          if (lease.providerSessionId === grokSessionId) return true
          if (pendingRebind) {
            if (
              pendingRebind.sessionId === grokSessionId &&
              Date.now() - pendingRebind.lastSentAt >= 2_000
            ) {
              pendingRebind.lastSentAt = Date.now()
              host.onExactProviderRebind({
                nextProviderSessionId: grokSessionId,
                resumeKind: 'grok-session',
                rebindId: pendingRebind.rebindId,
              })
            }
          } else {
            const rebindId = [
              'grok',
              input.podiumSessionId,
              lease.observerGeneration,
              lease.bindingVersion,
              grokSessionId,
            ].join(':')
            pendingRebind = {
              sessionId: grokSessionId,
              rebindId,
              observerGeneration: lease.observerGeneration,
              bindingVersion: lease.bindingVersion,
              lastSentAt: Date.now(),
            }
            host.onExactProviderRebind({
              nextProviderSessionId: grokSessionId,
              resumeKind: 'grok-session',
              rebindId,
            })
          }
          return false
        },
        onSession: (grokSessionId) => {
          host.onResumeValue(grokSessionId)
          const derived = grokSessionPaths({
            cwd: input.cwd,
            sessionId: grokSessionId,
            homeDir: input.account.home,
          })
          host.tailFile(derived.updatesPath)
          const generation = ++authorityGeneration
          let lookupInFlight = false
          let lookupRequested = false
          let authorityResolved = false
          let tailedPath = derived.updatesPath
          let looks = 0
          const locateAuthority = (): void => {
            if (stopped || generation !== authorityGeneration || authorityResolved) return
            if (lookupInFlight) {
              lookupRequested = true
              return
            }
            // Its folder is not known, so every look is a search; a Grok that never writes there
            // would be searched for as long as it runs.
            if (!searchIsDue(looks++)) return
            lookupInFlight = true
            void locateGrokTranscript({
              cwd: input.cwd,
              sessionId: grokSessionId,
              ...(input.pathHint ? { pathHint: input.pathHint } : {}),
              homeDir: input.account.home,
              ...(input.transcriptRoot ? { transcriptRoot: input.transcriptRoot } : {}),
            })
              .then((path) => {
                if (stopped || generation !== authorityGeneration || !path || path === tailedPath) {
                  return
                }
                host.tailFile(path)
                tailedPath = path
                if (basename(path) === grokSessionId + '.jsonl') {
                  authorityResolved = true
                  stopAuthorityPoll?.()
                  stopAuthorityPoll = undefined
                }
              })
              .finally(() => {
                lookupInFlight = false
                if (lookupRequested) {
                  lookupRequested = false
                  locateAuthority()
                }
              })
          }
          locateAuthority()
          stopAuthorityPoll = input.transcriptRoot
            ? input.statTick?.subscribe(locateAuthority)
            : undefined
        },
        ...(causal
          ? { causal }
          : lease
            ? {}
            : {
                onEvents: (events) => host.onStateEvents(withStateChannel(events, 'poll')),
              }),
      })
    }

    start(input.resumeValue)
    return {
      stop() {
        stopped = true
        authorityGeneration += 1
        stopAuthorityPoll?.()
        active?.stop()
      },
      onObservationAck: (ack) => active?.onObservationAck?.(ack),
      onHookPayload: (payload) => active?.onHookPayload?.(payload) ?? false,
      onInterruptRequested: () => active?.onInterruptRequested?.(),
      onProviderRebindAck(ack) {
        const pending = pendingRebind
        const priorLease = lease
        if (
          !pending ||
          ack.provider !== 'grok' ||
          ack.rebindId !== pending.rebindId ||
          ack.priorObserverGeneration !== pending.observerGeneration ||
          ack.priorBindingVersion !== pending.bindingVersion ||
          ack.nextProviderSessionId !== pending.sessionId
        ) {
          return
        }
        const acceptedCandidate =
          ack.result === 'accepted' && ack.providerSessionId === pending.sessionId
        lease = {
          provider: 'grok',
          providerSessionId: ack.providerSessionId,
          bindingVersion: ack.bindingVersion,
          observerGeneration: ack.observerGeneration,
          acceptedCheckpoint: ack.checkpoint,
        }
        const authoritativeChanged =
          priorLease?.providerSessionId !== ack.providerSessionId ||
          priorLease?.observerGeneration !== ack.observerGeneration ||
          priorLease?.bindingVersion !== ack.bindingVersion
        active?.stop()
        active = undefined
        if (acceptedCandidate) {
          pendingRebind = undefined
          start(pending.sessionId)
          return
        }
        if (authoritativeChanged) {
          pendingRebind = undefined
          start(ack.providerSessionId ?? undefined)
          return
        }
        pendingRebind = { ...pending, lastSentAt: Date.now() }
        start(ack.providerSessionId ?? undefined)
        host.onExactProviderRebind({
          nextProviderSessionId: pending.sessionId,
          resumeKind: 'grok-session',
          rebindId: pending.rebindId,
        })
      },
    }
  }),

  discovery: createGrokConversationProvider(),

  transcript: grokTranscript,

  composer: unsupported('grok needs no composer readiness heuristic'),

  handoffTranscript: unsupported('cross-machine handoff is not supported for grok sessions'),
  conversationFile: unsupported('grok declares no conversation file to move between its homes'),

  classifyBrowserOpen: unsupported(
    'no catalogued grok login/link domains yet — the daemon generic redirect_uri heuristic decides (POD-738)',
  ),
}
