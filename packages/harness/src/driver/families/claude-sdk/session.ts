import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { createLogger } from '@podium/logger'
import type { AgentRuntimeState, ResumeRef, SessionId } from '@podium/model'
import { DEFAULT_SESSION_POSTURE } from '@podium/protocol'
import {
  type DaemonMessage,
  isRuntimeFineEvent,
  type RuntimeHistoryPage,
  type RuntimeHistoryRange,
} from '@podium/protocol/daemon'
import { claudeRecordToItems } from '../../../adapters/claude-code/transcript.js'
import type { HarnessContext } from '../../../harness-context-types.js'
import type { PodiumGrants } from '../../../posture-types.js'
import { searchIsDue } from '../../../search-backoff.js'
import type { TranscriptAnnotation, TranscriptAnnotationStore } from '../../../store/annotations.js'
import { tailTranscript } from '../../../store/tailer.js'
import { attachKindsForDriver, configureFieldsForDriver } from '../../configure-catalog.js'
import type { AgentSessionHandle } from '../../driver.js'
import type { RuntimeEvent } from '../../events.js'
import type { PendingInteraction } from '../../interactions.js'
import type { AttachmentStager } from '../../turns.js'
import { reportQueueAbandonment } from '../queue-report.js'
import type {
  ServerFamilyJournalEntry,
  ServerFamilyLaunch,
  ServerFamilyRuntime,
  ServerSessionFramePorts,
} from '../server-family.js'
import type { SessionDriverSlots } from '../session-slots.js'
import { type ClaudeEngineFacts, claudeEngineProcessKey } from './engine-facts.js'
import type { ClaudeEngineHost } from './engine-host.js'
import {
  type ClaudeSdkRuntime,
  type ClaudeSdkRuntimeHost,
  createClaudeSdkRuntime,
} from './runtime.js'

const log = createLogger('harness:claude-sdk-session')

/**
 * THE FAMILY'S KEY. The harness this session adapter serves — the one value
 * the adapter selects on. Centralized here (never restated per call site) so
 * the supervisor's wiring can read it as a value rather than naming it.
 */
export const claudeSdkHarnessKind = 'claude-code' as const
const publishedClaudeBindings = new WeakSet<AgentSessionHandle>()

export interface ClaudeSdkSessionLaunch extends ServerFamilyLaunch {
  resume?: ResumeRef
}

export async function emitClaudeBinding(
  ports: Pick<ServerSessionFramePorts, 'send' | 'emitBind'>,
  input: {
    sessionId: SessionId
    cwd: string
    agentKind: typeof claudeSdkHarnessKind
  },
  handle: AgentSessionHandle,
): Promise<void> {
  publishedClaudeBindings.add(handle)
  ports.emitBind({
    sessionId: input.sessionId,
    cmd: 'Claude stream engine',
    cwd: input.cwd,
    agentKind: input.agentKind,
    driverId: handle.binding.driver,
    // POD-3087: what this driver's configure() can change, read off its own
    // declaration so no consumer has to keep a second copy of it.
    configureFields: [...configureFieldsForDriver(handle.binding.driver)],
    attachKinds: [...attachKindsForDriver(handle.binding.driver)],
  })
  if (handle.binding.resume) {
    ports.send({
      type: 'sessionResumeRef',
      sessionId: input.sessionId,
      resume: handle.binding.resume,
      confidence: 'exact',
    })
  }
}

/** Publish a newly resumed handle only when its adapter did not already do so. */
export async function ensureClaudeBindingPublished(
  ports: Parameters<typeof emitClaudeBinding>[0],
  input: Parameters<typeof emitClaudeBinding>[1],
  handle: AgentSessionHandle,
): Promise<void> {
  if (publishedClaudeBindings.has(handle)) return
  await emitClaudeBinding(ports, input, handle)
}

/**
 * A SERVER FAMILY LIKE THE OTHERS (POD-4612). The supervisor composes this in
 * its server list beside codex, opencode and grok: one engine child under
 * podium-host per session, journalled, adopted and reaped through the same
 * generic arms. What it adds is {@link ServerFamilyRuntime.launchResumed} —
 * the Claude conversation outlives any engine, so a resume ref alone is enough
 * to continue it.
 */
export interface DaemonClaudeSdkRuntime extends ClaudeSdkRuntime, ServerFamilyRuntime {
  launch(input: ClaudeSdkSessionLaunch): Promise<AgentSessionHandle>
  launchResumed(input: ServerFamilyLaunch, resume: ResumeRef): Promise<AgentSessionHandle>
  /** Every session this runtime currently holds. */
  has(sessionId: SessionId): boolean
  /**
   * Re-bind a session, from the journal alone after a daemon restart. The
   * engine re-attach never holds it up (a survivor is attached beside it, and the first turn
   * spawns fresh with `--resume` when nothing survived), so adopt never fails
   * for a missing engine — only for a missing journal. A session this daemon
   * still holds re-adopts its own core instead: never a second one.
   */
  adoptFromJournal(sessionId: SessionId): Promise<AgentSessionHandle | undefined>
  /** Uniform server-family shape: the supervisor composes families without
   *  naming them. Satisfied by the members below (describe/journalEntry/
   *  clearJournal) plus the spread runtime above. */
  readonly describe: string
  journalEntry(sessionId: SessionId): ServerFamilyJournalEntry | undefined
  clearJournal(sessionId: SessionId): void
  reportOomKill(sessionId: SessionId, scopeUnit?: string): void
}

/**
 * What a Claude SDK session adapter needs from whoever supervises it.
 *
 * The engine (stream-json protocol over the supervisor-held child) arrives
 * as `engine`; the frame stream, bind emission, timing and mail continuation
 * arrive as narrow ports; harness-shaped values arrive through `facts`. The
 * supervisor owns processes, disks and the wire — this adapter owns the
 * translation between the contract and the frames.
 */
export interface ClaudeSdkSessionDeps extends ServerSessionFramePorts {
  /** The supervisor's per-session driver slots (POD-4610): the family binds
   *  each session's handle into its entry and keeps no handle index of its own. */
  driverSlots: SessionDriverSlots
  facts: ClaudeEngineFacts
  engine: ClaudeEngineHost
  /** The daemon's attachment stager (POD-6093): the same landing every family
   *  writes into, so the send-time ownership check covers this one too. */
  stageAttachment: AttachmentStager
  /** Is `path` a working tree of the session folder's repository? Lets an
   *  `EnterWorktree` ask pass without a person (POD-9028). */
  isSessionWorktree?(workdir: string, path: string): Promise<boolean>
  /** See `ClaudeSdkRuntimeHost.agentState`: the daemon's owner of it. */
  agentState?: ClaudeSdkRuntimeHost['agentState']
  agentDetail?: ClaudeSdkRuntimeHost['agentDetail']
  /** Podium's annotation log (POD-6258): where items the CLI never writes to
   *  its JSONL are kept, for the daemon's read layer to weave back in. */
  annotations?: Pick<TranscriptAnnotationStore, 'append'>
  /** See `ClaudeSdkRuntimeHost.conversationGone`. */
  conversationGone?: ClaudeSdkRuntimeHost['conversationGone']
  transcript: {
    readHistory(
      session: {
        sessionId: SessionId
        agentKind: typeof claudeSdkHarnessKind
        cwd: string
        resume?: ResumeRef
      },
      range: Omit<RuntimeHistoryRange, 'direction'> & {
        direction?: RuntimeHistoryRange['direction']
      },
    ): Promise<RuntimeHistoryPage>
    archiveTranscript(input: {
      agentKind: typeof claudeSdkHarnessKind
      cwd: string
      resumeValue: string
    }): Promise<{ path: string; relativeDir?: string }>
    /** Where the session's folder puts its file, whether it is there or not. */
    expectedPath(input: {
      agentKind: typeof claudeSdkHarnessKind
      cwd: string
      resumeValue: string
    }): string
    readFileBytes(path: string): Promise<Uint8Array>
  }
}

/**
 * LOOKING FOR A MISSING SESSION FILE (POD-9290). A new conversation's file is written by its first
 * turn, and Claude Code deletes one after 30 days (`cleanupPeriodDays`) while its chat stays open:
 * such a file comes back only when a turn writes it. So a watch looks while a turn runs, and when
 * the driver says one started or ended. An idle chat looks five times after it is taken up, within
 * eight seconds, for a turn that ran while no daemon did, and then no more.
 *
 * Answers the wait after the `misses`-th look, or undefined to wait for a turn.
 */
function nextLookMs(misses: number, turnOpen: boolean): number | undefined {
  if (turnOpen) return misses <= 20 ? 250 : 1_000
  return misses <= 4 ? 500 * 2 ** (misses - 1) : undefined
}

export function createClaudeSdkSessionRuntime(deps: ClaudeSdkSessionDeps): DaemonClaudeSdkRuntime {
  let runtime!: DaemonClaudeSdkRuntime
  const engineProcessFor = deps.engine.processFor?.bind(deps.engine)
  /** Sessions whose missing transcript file was logged: once each, however often they reconnect. */
  const reportedMissing = new Set<SessionId>()
  const host: ClaudeSdkRuntimeHost = {
    mintSessionId: () => randomUUID() as SessionId,
    mintResumeValue: randomUUID,
    now: () => new Date().toISOString(),
    stageAttachment: deps.stageAttachment,
    ...(deps.annotations
      ? {
          recordAnnotation: (sessionId: SessionId, annotation: TranscriptAnnotation) =>
            deps.annotations!.append(sessionId, annotation),
        }
      : {}),
    startTurn: (input) => deps.engine.startTurn(input),
    rejoinTurn: async (input) => deps.engine.rejoinTurn?.(input),
    requestNative: (sessionId, operation, options) => {
      const engine = deps.engine as ClaudeEngineHost & Pick<ClaudeSdkRuntimeHost, 'requestNative'>
      return (
        engine.requestNative?.(sessionId, operation, options) ??
        Promise.reject(new Error('No existing native context transport'))
      )
    },
    observeNative: (sessionId, listener) => {
      const engine = deps.engine as ClaudeEngineHost & Pick<ClaudeSdkRuntimeHost, 'observeNative'>
      return engine.observeNative?.(sessionId, listener) ?? (() => {})
    },
    readTranscript: ({ sessionId, workdir, resumeValue, range }) =>
      deps.transcript.readHistory(
        {
          sessionId,
          agentKind: claudeSdkHarnessKind,
          cwd: workdir,
          resume: { kind: 'claude-session', value: resumeValue },
        },
        range,
      ),
    async readArchive({ workdir, resumeValue }) {
      try {
        const located = await deps.transcript.archiveTranscript({
          agentKind: claudeSdkHarnessKind,
          cwd: workdir,
          resumeValue,
        })
        return {
          path: basename(located.path),
          bytes: await deps.transcript.readFileBytes(located.path),
        }
      } catch {
        return undefined
      }
    },
    // Kept by the daemon as the `sessionModel` and `sessionMode` reports (POD-8002).
    reportObservedConfiguration: ({ sessionId, model, effort }) =>
      deps.sessionFacts?.model(sessionId, model, effort || undefined),
    reportObservedMode: ({ sessionId, mode }) => deps.sessionFacts?.mode(sessionId, mode),
    onQueueAbandoned: reportQueueAbandonment('claude-sdk', deps.send),
    ...(deps.askUserGate ? { askUserGate: deps.askUserGate } : {}),
    ...(deps.isSessionWorktree ? { isSessionWorktree: deps.isSessionWorktree } : {}),
    stopEngine: (sessionId, retire) => deps.engine.stopEngine(sessionId, retire),
    ...(deps.conversationGone ? { conversationGone: deps.conversationGone } : {}),
    recordModelPolicy(sessionId, policy) {
      const entry = deps.engine.bindings.recorded(sessionId)
      if (!entry) return
      deps.engine.bindings.bound({
        ...entry,
        model: policy.model,
        effort: policy.effort,
        engineConfiguration: entry.engineConfiguration ?? {
          ...(entry.model && entry.model !== 'auto' ? { model: entry.model } : {}),
          ...(entry.effort && entry.effort !== 'auto' ? { effort: entry.effort } : {}),
        },
      })
    },
    releaseEngines: () => deps.engine.releaseEngines(),
    ...(deps.agentState ? { agentState: deps.agentState } : {}),
    ...(deps.agentDetail ? { agentDetail: deps.agentDetail } : {}),
    observeEngine: (sessionId, listener) =>
      deps.engine.observeEngine?.(sessionId, listener) ?? (() => {}),
    ...(deps.engine.answerRequest ? { answerRequest: deps.engine.answerRequest } : {}),
    ...(deps.engine.interruptEngine ? { interruptEngine: deps.engine.interruptEngine } : {}),
    attachEngine: async (input) => await deps.engine.attachEngine?.(input),
    engineOutputSeq: (sessionId) => deps.engine.engineOutputSeq?.(sessionId),
    ...(engineProcessFor ? { processFor: engineProcessFor } : {}),
    // THE SESSION FILE IS THE CONVERSATION (POD-6280): the Store's tail of it,
    // through the mapper reads use, so live items and read items are one item.
    // The tail itself waits out a file that does not exist yet.
    watchTranscript(
      { sessionId, workdir, resumeValue, from, turnOpen },
      onItems,
      onContextPayload,
      onContextReset,
    ) {
      let stopped = false
      let misses = 0
      /** Ends the wait for the next look. */
      let wake: (() => void) | undefined
      const wait = (ms: number | undefined): Promise<void> =>
        new Promise((resolve) => {
          const timer = ms === undefined ? undefined : setTimeout(resolve, ms)
          wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      let tail: { stop(): void } | undefined
      const file = { agentKind: claudeSdkHarnessKind, cwd: workdir, resumeValue }
      const locate = async (): Promise<string | undefined> => {
        try {
          if (searchIsDue(misses)) return (await deps.transcript.archiveTranscript(file)).path
          const path = deps.transcript.expectedPath(file)
          await stat(path)
          return path
        } catch {
          return undefined
        }
      }
      void (async () => {
        /** A look found no file: whatever is in one that appears later was written since. */
        let absent = false
        while (!stopped) {
          const path = await locate()
          if (stopped) return
          if (path !== undefined) {
            tail = tailTranscript(path, (items) => onItems(items), {
              resumeValue,
              recordToItems: claudeRecordToItems,
              onRecord: onContextPayload,
              onReset: onContextReset,
              initialWindowBytes: from === 'end' && !absent ? 0 : Number.MAX_SAFE_INTEGER,
            })
            return
          }
          absent = true
          misses += 1
          const again = nextLookMs(misses, turnOpen())
          if (again === undefined && !reportedMissing.has(sessionId)) {
            reportedMissing.add(sessionId)
            log.info('session has no transcript file; looking again when a turn runs', {
              sessionId,
              resumeValue,
              workdir,
            })
          }
          await wait(again)
        }
      })()
      return {
        stop() {
          stopped = true
          wake?.()
          tail?.stop()
        },
        look() {
          misses = 0
          wake?.()
        },
      }
    },
    // The journal carries the stream position across a daemon restart
    // (POD-6280). Written only once the engine has named its session: before
    // that there is no entry to adopt from, so nothing to continue.
    streamPosition: {
      recorded: (sessionId) => deps.engine.bindings.recorded(sessionId)?.stream,
      record(sessionId, stream) {
        const entry = deps.engine.bindings.recorded(sessionId)
        if (!entry) return
        const { address: _address, ...facts } = entry
        deps.engine.bindings.bound({ ...facts, bindingVersion: stream.bindingVersion, stream })
      },
    },
  }

  const contractRuntime = createClaudeSdkRuntime(host, deps.driverSlots)

  /**
   * THE BADGE AT A LIVE TURN START (POD-7682). `deliver` folds the accepted prompt into
   * `working` before the turn edge, and no state change event says so until the harness
   * reports its next status. The driver's own folded state goes out as a state snapshot at the
   * turn edge's position, so it reaches the daemon's agent state owner like any other state.
   */
  function publishTurnStartState(
    sessionId: SessionId,
    event: Extract<RuntimeEvent, { t: 'turn' }>,
  ): void {
    const { t: _t, ev: _ev, ...envelope } = event
    void runtime
      .handleFor(sessionId)
      ?.state()
      .then((state: AgentRuntimeState) => {
        deps.send({
          type: 'runtimeEvent',
          sessionId,
          event: { ...envelope, t: 'state', change: { kind: 'state_snapshot', state } },
        })
      })
      .catch(() => {
        // A state read that fails leaves the last state in place, which is the last thing
        // we actually observed.
      })
  }

  function translate(sessionId: SessionId, event: RuntimeEvent): void {
    const timingHandle = runtime.handleFor(sessionId)
    if (timingHandle) deps.traceRuntimeEvent(timingHandle.binding, event)
    deps.send(
      isRuntimeFineEvent(event)
        ? { type: 'runtimeFineEvent', sessionId, event }
        : { type: 'runtimeEvent', sessionId, event },
    )
    switch (event.t) {
      // A finished item leaves as the runtime event above, and only so (POD-9055).
      case 'item':
        return
      // The state change events above reach the daemon's agent state owner (POD-7682); no
      // badge frame of their own.
      case 'turn':
        if (event.provenance === 'live' && event.ev.ev === 'started')
          publishTurnStartState(sessionId, event)
        return
      case 'interaction':
        if (event.ev.ev === 'asked') {
          const interaction: PendingInteraction = event.ev.interaction
          deps.send({ type: 'runtimeInteractionAsked', sessionId, interaction })
        }
        return
      case 'process':
        if (event.ev.ev === 'exited') {
          deps.send({ type: 'agentExit', sessionId, code: event.ev.code ?? 0 })
        }
        return
      default:
        return
    }
  }

  function pump(sessionId: SessionId): void {
    const handle = runtime.handleFor(sessionId)
    if (!handle) return
    void (async () => {
      try {
        const boundary = deps.startMailContinuation(
          handle,
          () => runtime.handleFor(sessionId) === handle,
        )
        for await (const event of handle.events('bootstrap')) {
          translate(sessionId, event)
          boundary(event)
        }
      } catch (error) {
        log.warn('Claude SDK runtime event stream ended', { error, sessionId })
      }
    })()
  }

  /** Tell the server the harness-native id this session resumes from, so a
   *  handoff or a later resume does not have to re-derive it. */
  function reportResumeRef(sessionId: SessionId, handle: AgentSessionHandle): void {
    const resume = handle.binding.resume
    if (!resume) return
    deps.send({ type: 'sessionResumeRef', sessionId, resume, confidence: 'exact' })
  }

  /** The spec a journal adopt runs under: only what the journal recorded. */
  function journalSpec(input: {
    cwd: string
    harnessContext: HarnessContext
    grants: PodiumGrants
    model?: string
    effort?: string
    env?: Readonly<Record<string, string>>
  }): Parameters<ClaudeSdkRuntime['createWithId']>[1] {
    return {
      harness: claudeSdkHarnessKind,
      harnessContext: input.harnessContext,
      // The journal records no posture: an adopted session runs on the default.
      posture: DEFAULT_SESSION_POSTURE,
      grants: input.grants,
      selection: {
        auth: 'unknown',
        platform: process.platform,
        available: ['claude-sdk'],
        preference: 'claude-sdk',
      },
      workdir: input.cwd,
      model: {
        ...(input.model && input.model !== 'auto' ? { model: input.model } : {}),
        ...(input.effort && input.effort !== 'auto' ? { effort: input.effort } : {}),
      },
      instructions: { supported: false, reason: 'spawn supplied no hidden instruction channel' },
      mcpServers: { supported: false, reason: 'spawn supplied no inline MCP configuration' },
      ...(input.env ? { env: input.env } : {}),
    }
  }

  runtime = {
    ...contractRuntime,
    describe: `${deps.facts.command} --input-format stream-json (streaming engine)`,
    journalEntry(sessionId) {
      const entry = deps.engine.bindings.recorded(sessionId)
      if (entry) {
        return {
          workdir: entry.workdir,
          process: entry.process,
          bindingVersion: entry.bindingVersion,
          resume: { kind: 'claude-session', value: entry.claudeSessionId },
        }
      }
      /**
       * HELD BUT NOT YET JOURNALLED. The engine starts lazily and the journal
       * is written once the CLI names its session, so a live session that has
       * not run a turn has no entry — and every generic arm asks this method
       * whether the session is ours. Answering from the live binding keeps a
       * zero-turn session reattachable on a server reconnect, which the
       * bespoke arm this replaced did from its handle (POD-4612).
       */
      const live = contractRuntime.handleFor(sessionId)
      if (!live) return undefined
      return {
        workdir: live.binding.workdir,
        process: live.binding.process,
        bindingVersion: live.binding.bindingVersion,
        ...(live.binding.resume ? { resume: live.binding.resume } : {}),
      }
    },
    clearJournal(sessionId) {
      deps.engine.bindings.released(sessionId)
    },
    reportOomKill(sessionId, scopeUnit) {
      contractRuntime.processEvent(sessionId, {
        ev: 'oomKilled',
        ...(scopeUnit ? { scopeUnit } : {}),
      })
    },

    /**
     * STRAIGHT FROM THE RUNTIME'S HANDLE MAP, never a parallel Set (POD-2249):
     * the Set this pattern replaced survived the lifecycle verbs, so a parked
     * session's bind fact kept routing verbs onto a contract path answering
     * `not_running`.
     */
    has: (sessionId) => contractRuntime.handleFor(sessionId) !== undefined,

    async adoptFromJournal(sessionId) {
      // SAME-DAEMON FIRST. A reconnect re-sends reattach for sessions this
      // daemon still holds; the exact identity is the live core, so adoption
      // bumps its binding rather than resuming a second core beside it.
      const live = contractRuntime.handleFor(sessionId)
      if (live) {
        const handle = await contractRuntime.adopt(live.binding)
        reportResumeRef(sessionId, handle)
        return handle
      }
      const entry = deps.engine.bindings.recorded(sessionId)
      // No entry is "not mine" — every terminal session reaches reattach paths
      // too, and answering anything else would hijack a PTY session's
      // reattach. The process key is derived independently (never trusted
      // from the journal) before a fresh channel may serve the native
      // session it names.
      if (!entry) return undefined
      if (entry.sessionId !== sessionId) return undefined
      if (entry.process.key !== claudeEngineProcessKey(deps.facts, sessionId)) return undefined
      // The engine re-attach stays LAZY: resume the contract core now (the
      // journal carries the facts the next turn's spawn needs), and the first
      // turn adopts the surviving engine — or spawns fresh with `--resume`
      // when nothing survived. Adopt therefore never fails for a missing
      // engine, only for a missing journal.
      const handle = await contractRuntime.resumeWithId(
        sessionId,
        { kind: 'claude-session', value: entry.claudeSessionId },
        {
          ...journalSpec({
            cwd: entry.workdir,
            // No spec survives a restart: the session's context comes from
            // the host, pinned or rebuilt from the inventory (POD-6546).
            harnessContext: await deps.engine.harnessContextFor(sessionId),
            grants: await deps.engine.podiumGrantsFor(sessionId),
            ...(entry.model ? { model: entry.model } : {}),
            ...(entry.effort ? { effort: entry.effort } : {}),
            ...(entry.env ? { env: entry.env } : {}),
          }),
          // The journal carries what the next turn's engine spawn reads: the
          // instruction text (one entry, attributed to the adopt) and the raw
          // MCP config. Absent = the launch-time unsupported, honestly so.
          instructions: entry.instructions
            ? {
                supported: true,
                value: {
                  instructions: [{ source: 'journal-adopt', content: entry.instructions }],
                  reprimeOnCompaction: false,
                },
              }
            : { supported: false, reason: 'adopt carries no instruction channel' },
          mcpServers: entry.mcpConfig
            ? { supported: true, value: { transport: 'inline', config: entry.mcpConfig } }
            : { supported: false, reason: 'adopt carries no inline MCP configuration' },
        },
      )
      pump(sessionId)
      reportResumeRef(sessionId, handle)
      // A turn the CLI kept running through the restart is still this session's.
      const openTurn = entry.stream?.openTurn
      if (openTurn) await contractRuntime.rejoinOpenTurn(sessionId, openTurn)
      // With no turn the engine is heard again, too: it may wait for a command. Not awaited, so
      // that a session is back at once, whatever its engine's host does.
      else void contractRuntime.attachEngine(sessionId)
      return handle
    },

    async launchResumed(input, resume) {
      return runtime.launch({ ...input, resume })
    },

    async launch(input) {
      // THE INITIAL PROMPT GOES OUT AFTER THE PUMP SUBSCRIBES (POD-4636).
      // Handed to `createWithId`, its turn opened before `events('bootstrap')`
      // was read, so the turn start went out relabelled as bootstrap — behind
      // the checkpoint `session_started` had already set, which the server's
      // event gate refuses along with the rest of that turn.
      const { initialPrompt, ...spec } = input.spec
      const handle = input.resume
        ? await contractRuntime.resumeWithId(input.sessionId, input.resume, spec)
        : await contractRuntime.createWithId(input.sessionId, spec)
      pump(input.sessionId)
      deps.sessionReady(handle.binding)
      // THE BIND IS BARE (POD-3290). A stream engine has no terminal of any
      // kind, so nothing here reports a size — instead of the `120x40` that
      // used to go out as a report, the server keeps W unknown until a
      // viewer asks.
      await emitClaudeBinding(
        deps,
        {
          sessionId: input.sessionId,
          cwd: spec.workdir,
          agentKind: claudeSdkHarnessKind,
        },
        handle,
      )
      if (initialPrompt && !input.resume) {
        await handle.send({ text: initialPrompt }, { origin: 'system', delivery: 'when-ready' })
      }
      return handle
    },
  }
  return runtime
}
