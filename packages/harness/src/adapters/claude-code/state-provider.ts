/**
 * THE CLAUDE CODE STATE PROVIDER (POD-4520): the state section's live half
 * (spec §4.5: "screen and hook-derived agent state, causal fingerprints").
 *
 * The provider the manifest's `state` section serves, the boot classifier,
 * the provider-owned causal barrier (`ClaudeCausalObserver`), and the
 * transcript-tail capture boot classification reads through. Pure screen and
 * fingerprint rules live beside it in `./state.js`; the install layout and
 * payload codec in `./instrumentation.js`; the transcript location in
 * `./state-locate.js`. The event fold itself is generic (`observer.ts`) and
 * names no harness.
 */
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type {
  AgentObservation,
  ObservationInputOrigin,
  SessionObservationCheckpointV1,
} from '@podium/protocol'
import { deterministicStateToEvents } from '../../agent-state/deterministic.js'
import {
  type AgentInstrumentation,
  type AgentStateEvent,
  type AgentStateProvider,
  withStateChannel,
  withStateChannelEvent,
} from '../../agent-state/types.js'
import type { HarnessAccountScope } from '../../manifest.js'
import { carryAcrossRebuild, reduceAgentState } from '../../observer.js'
import {
  classifyClaudeTranscriptState,
  classifyIdleTranscript,
  claudeCodeInstrumentation,
  claudeHookClassifier,
  claudeHookSettings,
  configureClaudeTranscriptClassifier,
  idleClassificationFromState,
  translateClaudeHookPayload,
} from './instrumentation.js'
import {
  classifyClaudeScreen,
  claudePromptHookFingerprint,
  fingerprintPromptPayload,
  isInterruptMarker,
  promptText,
  stripInjectedContext,
} from './state.js'
import { locateClaudeSessionFile } from './state-locate.js'
import { isClaudeCompactSummaryRecord, isClaudeInterruptMarker } from './transcript.js'

export {
  classifyClaudeScreen,
  classifyClaudeTranscriptState,
  classifyIdleTranscript,
  claudeHookClassifier,
  claudeHookSettings,
  claudePromptHookFingerprint,
  configureClaudeTranscriptClassifier,
  idleClassificationFromState,
  translateClaudeHookPayload,
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

export const claudeCodeStateProvider: AgentStateProvider = {
  instrumentation({ endpointUrl, settingsPath, seedTheme }): AgentInstrumentation {
    return {
      args: ['--settings', settingsPath],
      file: {
        path: settingsPath,
        contents: claudeHookSettings(endpointUrl, seedTheme !== undefined ? { seedTheme } : {}),
      },
    }
  },
  translate: (payload, account) => claudeCodeInstrumentation.payloadCodec.decode(payload, account),
  screen: classifyClaudeScreen,
  drawsInputBox: true,
  bootEvents: async (opts) => withStateChannel(await claudeBootEvents(opts), 'classifier'),
}

// claudeProjectSlug moved beside the locator (state-locate.ts); the package
// index re-exports both, so external importers are unaffected.

export async function claudeBootEvents(opts: {
  cwd: string
  resumeValue?: string
  pathHint?: string
  account: HarnessAccountScope
}): Promise<AgentStateEvent[]> {
  if (opts.resumeValue) {
    // Locator, not derivation: after a worktree move the transcript lives in the
    // ORIGINAL cwd's bucket — deriving from the current cwd silently misclassified
    // moved sessions as bare session_started (restamping recency on reattach).
    const transcript = await locateClaudeSessionFile({
      cwd: opts.cwd,
      resumeValue: opts.resumeValue,
      ...(opts.pathHint ? { pathHint: opts.pathHint } : {}),
      homeDir: opts.account.home,
      env: opts.account.env,
    })
    if (!transcript) return [{ kind: 'session_started' }]
    try {
      return (await captureClaudeTranscript(transcript)).bootEvents
    } catch {
      // transcript missing or unreadable — fall through to the bare boot event
    }
  }
  return [{ kind: 'session_started' }]
}

export interface ClaudeCausalObserverOptions {
  podiumSessionId: SessionId
  observerGeneration: number
  bindingVersion: number
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  providerSessionId: string
  transcriptPath: string
  transcriptSegmentId?: string
  bootstrapState: AgentRuntimeState
  bootstrapOffset: number
  acceptedCheckpoint?: SessionObservationCheckpointV1
  bootstrapAdvanced?: boolean
  bootstrapPromptOrigin?: ObservationInputOrigin
  bootstrapPromptCount?: number
  now?: () => string
}

export interface ClaudePromptHookIdentity {
  recordBoundary: number
  payloadFingerprint: string
}

/**
 * Hooks a turn already in flight is the only thing that can produce. Receiving one
 * while no epoch is open proves the observer missed that turn's UserPromptSubmit —
 * a daemon restart mid-turn, a dropped hook, or a bootstrap whose transcript-tail
 * classification guessed idle. Without a way back in, the epoch gate below
 * discards every hook for the rest of the session's life and the session reports
 * the bootstrap's guess forever: working agents read idle, and questions never
 * surface because needs_user travels this same path. [POD-593]
 *
 * Terminal hooks are deliberately excluded. `epochOpen` is false immediately after
 * a legitimate Stop, so admitting one here would let a replayed or duplicated
 * terminal hook manufacture a turn that never existed and restamp the idle
 * timestamp. SubagentStop is excluded for the same reason (the `closing` path owns
 * it), and SubagentStart because its task_delta carries no phase — the PreToolUse
 * that necessarily precedes it is the honest opener.
 *
 * Membership here is necessary but not sufficient: the caller additionally
 * requires prompt-id proof that the hook belongs to some turn other than the one
 * terminal already closed, so this never weakens the absorbing terminal.
 *
 * That proof is also this path's limit, and the reason it is not the whole story.
 * When the epoch that was lost is the one STILL RUNNING, its hooks carry the very
 * prompt id the checkpoint holds, so none of them can clear the bar — the case
 * {@link ClaudeCausalObserver.inheritedTurnUnproven} settles at the constructor
 * instead, before the epoch is ever closed. Revival remains for the genuinely
 * unwitnessed NEXT turn. [POD-765]
 *
 * Compaction hooks are deliberately absent. Claude also compacts between turns
 * (idle auto-compaction, manual /compact), under the summary's fresh prompt id
 * and with no Stop to follow; reviving on that opened a turn nothing closed, so
 * the session read working forever. A compaction outside a turn leaves the
 * settled state alone, and a turn that really runs announces itself with its
 * own submit or tool hooks. [POD-2231]
 */
const EPOCH_REVIVING_HOOKS = new Set([
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'Notification',
])

/**
 * Claude's provider-owned causal barrier. Hook receipt is not itself a turn:
 * only an exact-binding UserPromptSubmit opens an epoch, and Stop/StopFailure
 * closes it absorbingly except for matching child-stop bookkeeping. An epoch the
 * observer never saw open is recovered from in-flight evidence — see
 * {@link EPOCH_REVIVING_HOOKS}.
 */
export class ClaudeCausalObserver {
  private segmentId: string
  /**
   * The transcript file this conversation is CURRENTLY written to — mutable,
   * because Claude re-buckets a conversation's JSONL into
   * `~/.claude/projects/<slug(cwd)>/` whenever the session's cwd changes, and
   * renames the existing file rather than starting a new one. This used to be
   * pinned to `options.transcriptPath` and compared for exact equality against
   * every hook's `transcript_path`; after such a move EVERY hook mismatched and
   * was dropped, freezing the session's phase at whatever it last was (POD-390:
   * one session reported 'working' for a day after it went quiet). The provider
   * session id is the identity that matters — the path is only where the file
   * happens to live right now, and the hook is Claude telling us it moved.
   */
  private transcriptPath: string
  private predecessorSegmentId: string | null = null
  private readonly now: () => string
  private state: AgentRuntimeState
  private turnEpoch = 0
  private providerPromptId: string | null = null
  private lastOffset: number
  private readonly bootstrapOffset: number
  private hookSequence = 0
  private bootstrapped = false
  private epochOpen = false
  /** Where the open epoch began in the transcript — the only proof an interrupt
   *  record belongs to it when its prompt hook carried no native prompt id. */
  private epochOpenedOffset: number
  private closing = false
  private currentOrigin: ObservationInputOrigin = 'unknown'
  private readonly pendingOrigins: ObservationInputOrigin[] = []
  private readonly seen = new Set<string>()
  private readonly seenOrder: string[] = []
  constructor(private readonly options: ClaudeCausalObserverOptions) {
    const checkpoint = options.acceptedCheckpoint
    const reconciledEpochs = checkpoint ? (options.bootstrapPromptCount ?? 0) : 0
    const reconciledNewEpoch = reconciledEpochs > 0
    const reconciledState =
      checkpoint &&
      options.bootstrapAdvanced &&
      (checkpoint.terminalFence === null || reconciledNewEpoch)
    // Reconciling means preferring the transcript's account of the turn, which
    // is the right call for what the transcript records and no account at all of
    // what it does not — live children, accumulated working time. Carry those
    // across rather than inheriting a state that reports them as zero. [POD-1130]
    this.state = reconciledState
      ? carryAcrossRebuild(options.bootstrapState, checkpoint?.turnState)
      : (checkpoint?.turnState ?? options.bootstrapState)
    this.turnEpoch = (checkpoint?.turnEpoch ?? 0) + reconciledEpochs
    this.providerPromptId = reconciledNewEpoch ? null : (checkpoint?.providerPromptId ?? null)
    if (options.bootstrapPromptOrigin !== undefined) {
      this.currentOrigin = options.bootstrapPromptOrigin
    }
    this.now = options.now ?? (() => new Date().toISOString())
    this.transcriptPath = options.transcriptPath
    this.segmentId =
      options.transcriptSegmentId ?? `claude:${options.providerSessionId}:${options.transcriptPath}`
    this.bootstrapOffset = options.bootstrapOffset
    this.lastOffset = options.bootstrapOffset
    this.epochOpenedOffset = options.bootstrapOffset
    const acceptedCursor = checkpoint?.providerCursor
    const acceptedHook = acceptedCursor?.components.hook
    if (Number.isSafeInteger(acceptedHook)) this.hookSequence = acceptedHook ?? 0
    if (acceptedCursor?.segmentId === this.segmentId) {
      const offset = acceptedCursor.components.transcript
      if (Number.isSafeInteger(offset)) {
        this.bootstrapOffset = Math.max(this.bootstrapOffset, offset ?? 0)
        this.lastOffset = this.bootstrapOffset
        this.epochOpenedOffset = offset ?? 0
      }
    } else if (acceptedCursor) {
      this.predecessorSegmentId = acceptedCursor.segmentId
    }
    // `&& liveChildCount` for the reason given over {@link liveChildCount}: only a
    // named child can be matched by the SubagentStop that clears this. Restoring
    // `closing` over a hold with no names (anonymous mode, or a turnState whose
    // optional list did not survive a version boundary) left the observer holding
    // an absorbing terminal nothing could ever end. [POD-1610]
    if (
      checkpoint?.terminalFence?.closing &&
      !reconciledNewEpoch &&
      this.state.awaitingSubagents &&
      this.liveChildCount > 0
    ) {
      this.closing = true
    } else if (
      checkpoint &&
      this.turnEpoch > 0 &&
      (this.state.phase === 'working' ||
        this.state.phase === 'compacting' ||
        this.state.phase === 'needs_user' ||
        this.inheritedTurnUnproven(checkpoint))
    ) {
      this.epochOpen = true
    }
  }

  /**
   * Whether the epoch we just inherited was left open — nothing ever proved it
   * ended — while the state we booted with claims idle anyway.
   *
   * Boot classification reads the transcript TAIL, and the tail lags a turn in
   * flight: mid-tool-loop the newest flushed record routinely looks like a
   * finished assistant message, so {@link bootEventsForClaudeRecords} resolves no
   * idle verdict and the state defaults to a bare `idle`. Reconciling that over
   * the checkpoint (see `reconciledState` above) used to close the epoch, and a
   * closed epoch is absorbing: every hook from the turn STILL RUNNING carries the
   * prompt id the checkpoint already names, so the revival below — which demands
   * a DIFFERENT prompt id — could not let any of them back in. The row then read
   * idle for the rest of the turn, and only the human's next prompt freed it.
   * One session reported idle for 65 minutes while it was committing (POD-765).
   *
   * Two facts have to agree before we override the boot guess. The terminal fence
   * is the server's own record of a turn ending, so no fence for the epoch we
   * inherited means that epoch was never proven closed; a fence for a LATER epoch
   * cannot speak for this one, hence the epoch equality. And a verdict-bearing
   * idle is a conclusion someone actually reached, whereas a bare idle is the
   * absence of evidence — only the latter yields.
   *
   * This deliberately does NOT relax the revival gate. A legitimate Stop leaves
   * both a fence and a verdict, so a replayed terminal still cannot manufacture a
   * turn that never existed. [POD-765]
   */
  private inheritedTurnUnproven(checkpoint: SessionObservationCheckpointV1): boolean {
    if (this.state.phase !== 'idle' || this.state.idle !== undefined) return false
    const fence = checkpoint.terminalFence
    return fence === null || fence.turnEpoch !== this.turnEpoch
  }

  /**
   * The children still outstanding, read from the reducer's own identity list
   * rather than from a second set kept beside it.
   *
   * There used to be a mirrored `activeChildren` set, and the mirror is what
   * broke. `reduceAgentState` deliberately carries `nativeSubagents` across turn
   * boundaries (subagents outlive a phase — see `base` in reducer.ts), while the
   * observer cleared its set on every `UserPromptSubmit`. The two then disagreed
   * for exactly the children that outlive the turn that spawned them — every
   * backgrounded fork — and the gates below are keyed on the set, so those
   * children's SubagentStop was dropped, `nativeSubagentCount` never reached 0,
   * and `turn_completed` rewrote every later Stop into `working`. One session
   * reported working for 7.5 hours after its turn ended [POD-1610]. One list, so
   * there is nothing left to diverge. (POD-1130's restart seeding is subsumed:
   * the inherited checkpoint state carries the list already.)
   */
  private tracksChild(agentId: string | undefined): boolean {
    if (!agentId) return false
    return (this.state.nativeSubagents ?? []).some((child) => child.id === agentId)
  }

  /** Identified live children. Anonymous providers (Grok, dead Claude
   *  TaskCreated) keep a count with no list and are deliberately excluded — a
   *  hold nothing can name is a hold no SubagentStop could ever settle, so
   *  `closing` must not absorb the turn for one. */
  private get liveChildCount(): number {
    return this.state.nativeSubagents?.length ?? 0
  }

  /** The epoch a turn is open in, or null when none is — what a caller records
   *  when it sends a Stop, so the evidence it later reads names that turn. */
  get openTurnEpoch(): number | null {
    return this.epochOpen && !this.closing ? this.turnEpoch : null
  }

  /** Where the open turn began in the transcript, or null when none is open —
   *  the range a caller reads for how that turn ended. */
  get openTurnStart(): number | null {
    return this.epochOpen && !this.closing ? this.epochOpenedOffset : null
  }

  get pendingInputOriginCount(): number {
    return this.pendingOrigins.length
  }

  /** Where this conversation's transcript lives now — see {@link transcriptPath}.
   *  The daemon reads it back so a reboot bootstraps from the moved file. */
  get currentTranscriptPath(): string {
    return this.transcriptPath
  }

  get seenRecordCount(): number {
    return this.seen.size
  }

  /** Rebase after the server's durable ack (including replay rejection, whose
   * acceptedCursor is the already-committed fence) before releasing hooks. */
  acknowledgeCursor(cursor: AgentObservation['providerCursor'] | null | undefined): void {
    if (!cursor) return
    const hook = cursor.components.hook
    if (Number.isSafeInteger(hook)) this.hookSequence = Math.max(this.hookSequence, hook ?? 0)
    if (cursor.segmentId !== this.segmentId) {
      this.predecessorSegmentId = cursor.segmentId
      this.lastOffset = 0
      return
    }
    const offset = cursor.components.transcript
    if (Number.isSafeInteger(offset)) this.lastOffset = Math.max(this.lastOffset, offset ?? 0)
  }

  /** Hooks sharing a transcript byte boundary still need distinct cursor
   * positions; the ack-rebased fence makes the local suffix restart-safe.
   *
   * `null` is the caller with no boundary to offer — the transcript could not be
   * read at all. Holding the last accepted position is what lets such a hook
   * still be folded: the hook plane of the cursor advances on its own, so the
   * observation is still strictly after the checkpoint. [POD-2810] */
  nextHookOffset(observedOffset: number | null): number {
    return observedOffset !== null && Number.isSafeInteger(observedOffset)
      ? observedOffset
      : this.lastOffset
  }
  recordInputOrigin(origin: ObservationInputOrigin): void {
    if (origin === 'provider' || origin === 'unknown') return
    if (this.pendingOrigins.length === MAX_PENDING_INPUT_ORIGINS) this.pendingOrigins.shift()
    this.pendingOrigins.push(origin)
  }

  bootstrap(): AgentObservation | null {
    if (this.bootstrapped) return null
    this.bootstrapped = true
    return this.observation({
      sourceEventKind: 'bootstrap',
      transitionKind: 'snapshot',
      provenance: 'bootstrap',
      inputOrigin: 'provider',
      priorPhase: 'unknown',
      state: this.state,
      offset: this.bootstrapOffset,
      identity: `bootstrap:${this.bootstrapOffset}`,
    })
  }

  async observeHook(
    payload: unknown,
    transcriptOffset: number,
    inputOrigin?: ObservationInputOrigin,
    transcriptSegmentId?: string,
    promptIdentity?: ClaudePromptHookIdentity,
  ): Promise<AgentObservation | null> {
    if (typeof payload !== 'object' || payload === null || !this.bootstrapped) return null
    const p = payload as Record<string, unknown>
    const hookPath = str(p.transcript_path)
    if (
      p.session_id !== this.options.providerSessionId ||
      !hookPath ||
      !Number.isSafeInteger(transcriptOffset) ||
      transcriptOffset < 0
    ) {
      return null
    }

    const hook = str(p.hook_event_name)
    if (!hook) return null

    // The hook is Claude reporting where THIS conversation's transcript lives
    // now. A different DIRECTORY means it re-bucketed the file (cwd move), not a
    // different conversation, so adopt the path — the segment block below then
    // mints the successor that keeps the cursor chain provable across the move,
    // instead of dropping every hook forever. The FILENAME still has to be this
    // conversation's native id: that is what stops a hook naming some other
    // transcript (a subagent's, say) from walking the binding onto the wrong
    // file, and anything else is rejected here exactly as every mismatching
    // path used to be.
    if (hookPath !== this.transcriptPath) {
      if (basename(hookPath) !== `${this.options.providerSessionId}.jsonl`) return null
      this.transcriptPath = hookPath
    }

    if (transcriptSegmentId) {
      const identity = parseClaudeTranscriptSegmentId(transcriptSegmentId)
      if (
        !identity ||
        identity.path !== this.transcriptPath ||
        !transcriptSegmentId.startsWith(`claude:${this.options.providerSessionId}:`)
      ) {
        return null
      }
      const compatible =
        this.segmentId === transcriptSegmentId ||
        this.segmentId.startsWith(`${transcriptSegmentId}:after:`)
      if (!compatible || transcriptOffset < this.lastOffset) {
        const predecessor = this.segmentId
        this.predecessorSegmentId = predecessor
        this.segmentId = compatible
          ? `${transcriptSegmentId}:after:${createHash('sha256')
              .update(`${predecessor}:${this.lastOffset}:${transcriptOffset}`)
              .digest('hex')}`
          : transcriptSegmentId
        this.lastOffset = 0
      }
    }
    if (transcriptOffset < this.lastOffset) return null

    const hookPromptId = str(p.prompt_id) ?? null
    // `prompt_id` names a TURN, not a prompt. A prompt typed while Claude is busy
    // fires its UserPromptSubmit at Enter carrying the RUNNING turn's id; Claude
    // then takes it into that turn or runs it as a later one under a new id,
    // which {@link observePromptTurn} opens. So a submit naming the turn already
    // open, or the one just closed, is never a turn of its own. It is still a
    // prompt submitted, and an input origin recorded for it is spent here, or the
    // next turn would be credited to it. Only the hook-identity dedupe used to
    // stop it, which a restart or 256 hooks of a long turn empties. [POD-4878]
    if (
      hook === 'UserPromptSubmit' &&
      hookPromptId !== null &&
      hookPromptId === this.providerPromptId
    ) {
      this.pendingOrigins.shift()
      return null
    }
    /**
     * The stop of a child we are still tracking. Bookkeeping about ONE named
     * child, not a claim about a turn — which is why it is exempt from both the
     * prompt-id fence and the epoch gate below.
     *
     * A backgrounded fork finishes whenever it finishes: under a later turn, or
     * under no turn at all. Its stop therefore carries the prompt id of the turn
     * that SPAWNED it, which by construction is not the parent's current one, and
     * it arrives long after the epoch that opened it closed. Both gates were
     * written for hooks that assert a turn is in flight, and both dropped the one
     * hook that can settle an `awaitingSubagents` hold [POD-1610].
     *
     * Naming a child the identity list still holds is what keeps this narrow: a
     * stray or replayed stop cannot invent a child, and once the stop lands the
     * list no longer holds it, so it cannot land twice.
     */
    const childStopForKnownChild = hook === 'SubagentStop' && this.tracksChild(str(p.agent_id))
    // A foreign prompt id only disproves a hook while THIS observer still holds a
    // live epoch. With no epoch open the remembered id belongs to a turn that is
    // already over, so a differing one is evidence of the turn we missed rather
    // than of a hook that belongs elsewhere — let it reach the revival below
    // instead of rejecting it against a stale fence. [POD-593]
    if (
      hook !== 'UserPromptSubmit' &&
      !childStopForKnownChild &&
      (this.epochOpen || (this.closing && !EPOCH_REVIVING_HOOKS.has(hook))) &&
      this.providerPromptId !== null &&
      hookPromptId &&
      hookPromptId !== this.providerPromptId
    ) {
      return null
    }
    const promptFingerprint =
      hook === 'UserPromptSubmit' ? claudePromptHookFingerprint(payload) : null
    const baseIdentity =
      hook === 'UserPromptSubmit' && !hookPromptId
        ? promptIdentity &&
          Number.isSafeInteger(promptIdentity.recordBoundary) &&
          promptIdentity.recordBoundary >= 0 &&
          promptIdentity.recordBoundary <= transcriptOffset
          ? `UserPromptSubmit:record:${promptIdentity.recordBoundary}:${promptIdentity.payloadFingerprint}`
          : promptFingerprint
            ? `UserPromptSubmit:hook:${transcriptOffset}:${promptFingerprint}`
            : null
        : this.hookIdentity(hook, p)
    if (!baseIdentity) return null
    const identity =
      hook === 'UserPromptSubmit' ? baseIdentity : `${this.turnEpoch}:${baseIdentity}`
    if (this.seen.has(identity)) return null
    // Cursor/segment/prompt validation must precede dedupe insertion: invalid
    // evidence cannot poison a later valid hook with the same native identity.
    this.seen.add(identity)
    this.seenOrder.push(identity)
    if (this.seenOrder.length > MAX_SEEN_HOOK_RECORDS) {
      const evictedIdentity = this.seenOrder.shift()
      if (evictedIdentity !== undefined) this.seen.delete(evictedIdentity)
    }
    this.lastOffset = Math.max(this.lastOffset, transcriptOffset)
    this.hookSequence += 1

    if (hook === 'SessionStart') return null
    if (hook === 'UserPromptSubmit') {
      this.turnEpoch += 1
      this.providerPromptId =
        str(p.prompt_id) ?? (promptFingerprint ? `fingerprint:${promptFingerprint}` : null)
      this.epochOpen = true
      this.epochOpenedOffset = transcriptOffset
      this.closing = false
      const origin =
        inputOrigin ??
        this.pendingOrigins.shift() ??
        (p.promptSource === 'system' || p.prompt_source === 'system' ? 'system' : 'unknown')
      this.currentOrigin = origin
      const prior = this.state
      this.state = reduceAgentState(
        prior,
        withStateChannelEvent({ kind: 'prompt_submitted' }, 'hook'),
        this.now(),
      )
      return this.observation({
        sourceEventKind: hook,
        transitionKind: 'turn_opened',
        provenance: 'live',
        inputOrigin: origin,
        priorPhase: prior.phase,
        state: this.state,
        offset: transcriptOffset,
        identity,
      })
    }

    // No open epoch: either this hook proves a turn we never saw the start of, or
    // it is a straggler from one that already closed. Terminal must stay absorbing
    // for the turn it ended, so revival needs positive proof of a DIFFERENT turn —
    // the hook has to name a prompt id, and one that is not the closed turn's. An
    // unlabelled hook cannot clear that bar and is still discarded, which is what
    // keeps an unattributable stray from manufacturing a turn.
    // Deciding here only SELECTS the revival — the observer's epoch state is not
    // touched until the transition is known to be emittable (below), so a hook that
    // reduces to nothing can never burn an epoch number the server would then
    // reject as non-causal.
    //
    // `closing` does NOT bar revival, and must not: it now lasts as long as a
    // child does, and a backgrounded fork outlives many turns. Barring it there
    // would discard every hook of every turn taken while the fork runs — the
    // question a permission prompt asks would never surface, which is the exact
    // failure POD-593 exists to prevent, merely relocated. Nothing is weakened
    // by allowing it: the bar is still a revive-listed (never terminal) hook
    // naming a DIFFERENT turn, so a replayed terminal still cannot manufacture
    // one, and the hold itself lives in the reducer's state rather than in this
    // flag — the child's stop still settles it either way. [POD-1610]
    const reviving =
      !this.epochOpen &&
      EPOCH_REVIVING_HOOKS.has(hook) &&
      hookPromptId !== null &&
      hookPromptId !== this.providerPromptId
    if (!this.epochOpen && !this.closing && !reviving && !childStopForKnownChild) return null
    if (this.closing && !reviving && !childStopForKnownChild) return null

    let events = await translateClaudeHookPayload(payload)
    const scheduledSelfWake =
      hook === 'Stop' &&
      (p.scheduled_self_wake === true || (events.length === 1 && events[0]?.kind === 'activity'))
    if (scheduledSelfWake) {
      events = [{ kind: 'turn_completed' }]
      this.pendingOrigins.unshift('auto_continue')
    }
    if (events.length !== 1) return null
    const event = events[0]!

    const prior = this.state
    let next = reduceAgentState(
      prior,
      withStateChannelEvent(this.compactionInOpenTurn(hook, prior) ?? event, 'hook'),
      this.now(),
    )
    if (hook === 'PreCompact' && next.compactingFrom) {
      // A compaction reaches here only inside an open epoch, which is a running
      // turn whatever the phase says: a restart rebuilds an unfenced turn as bare
      // idle (POD-765). It must resume working, so only a wait the turn itself
      // opened survives.
      const { compactingFrom, ...rest } = next
      if (compactingFrom.phase === 'idle' || compactingFrom.phase === 'errored') next = rest
    }
    if (next === prior) return null
    this.state = next
    if (reviving) {
      // Commit the implicit turn. The server fences a new epoch on exactly
      // +1 AND transitionKind 'turn_opened', so this must mirror the
      // UserPromptSubmit path rather than emit a bare activity edge.
      this.turnEpoch += 1
      this.providerPromptId = hookPromptId
      this.epochOpen = true
      this.epochOpenedOffset = transcriptOffset
      this.closing = false
      // No prompt record backs this turn, so the origin is genuinely unknown —
      // inheriting the previous turn's would misattribute it.
      this.currentOrigin = inputOrigin ?? 'unknown'
    }

    const terminal = hook === 'Stop' || hook === 'StopFailure' || hook === 'SessionEnd'
    let transitionKind: AgentObservation['transitionKind'] = reviving
      ? 'turn_opened'
      : hook === 'SubagentStop'
        ? 'subagent_bookkeeping'
        : 'activity'
    if (terminal) {
      transitionKind = 'turn_terminal'
      this.epochOpen = false
      this.closing = next.awaitingSubagents === true && this.liveChildCount > 0
    } else if (this.closing && this.liveChildCount === 0) {
      this.closing = false
    }

    return this.observation({
      sourceEventKind: hook,
      transitionKind,
      provenance: 'live',
      inputOrigin: this.currentOrigin,
      priorPhase: prior.phase,
      state: next,
      offset: transcriptOffset,
      identity,
      providerAt: str(p.timestamp) ?? null,
    })
  }

  /**
   * A TURN NO SUBMIT HOOK OPENED (POD-4878): a prompt Claude held in its queue
   * and ran as a turn of its own — queued behind streamed text, sent now during
   * text, or left queued when Escape stopped a tool. Claude 2.1.284 fires no
   * UserPromptSubmit naming such a turn (its hook fired at Enter, with the id of
   * the turn then running), and when it replaces a turn it fires no Stop for the
   * one it replaced. The first hook naming the new turn is often its Stop.
   *
   * A hook naming a turn other than the current one proves nothing by itself: a
   * straggler names a turn that is over. What proves the turn is Claude's own
   * record: the `user` record of a prompt taken from its queue (`promptSource:
   * "queued"`) carrying that id, written after the current turn began. Then that
   * turn is opened here, as a UserPromptSubmit would have opened it, and the
   * caller applies the hook to it next. Without the record nothing changes, and
   * the hook is judged as it always was.
   *
   * Returns the `turn_opened`, or null when the hook names no such turn.
   */
  async observePromptTurn(payload: unknown): Promise<AgentObservation | null> {
    const wanted = this.promptTurnWanted(payload)
    if (!wanted) return null
    let record: ClaudeQueuedPromptRecord | null
    try {
      record = await findClaudeQueuedPromptRecord(wanted.path, wanted.promptId, wanted.scanStart)
    } catch {
      return null
    }
    // The read yielded; a turn the hook named may have been opened meanwhile.
    if (!record || record.promptId === this.providerPromptId) return null
    const identity = `PromptRecord:${record.promptId}`
    if (this.seen.has(identity)) return null
    this.seen.add(identity)
    this.seenOrder.push(identity)
    if (this.seenOrder.length > MAX_SEEN_HOOK_RECORDS) {
      const evictedIdentity = this.seenOrder.shift()
      if (evictedIdentity !== undefined) this.seen.delete(evictedIdentity)
    }

    const prior = this.state
    const now = this.now()
    // The record's timestamp is when Claude took the prompt in, which is when the
    // turn began — often seconds before the hook that made us look.
    const takenIn = record.timestamp
    const takenInMs = takenIn === null ? Number.NaN : Date.parse(takenIn)
    const at =
      takenInMs > Date.parse(prior.since) && takenInMs < Date.parse(now) ? takenIn : undefined
    this.state = reduceAgentState(
      prior,
      withStateChannelEvent({ kind: 'prompt_submitted', ...(at ? { at } : {}) }, 'hook'),
      now,
    )
    this.turnEpoch += 1
    this.providerPromptId = record.promptId
    this.epochOpen = true
    this.epochOpenedOffset = record.offset
    this.closing = false
    this.currentOrigin = record.origin
    this.lastOffset = Math.max(this.lastOffset, record.recordBoundary)
    this.hookSequence += 1
    return this.observation({
      sourceEventKind: 'TranscriptPrompt',
      transitionKind: 'turn_opened',
      provenance: 'live',
      inputOrigin: record.origin,
      priorPhase: prior.phase,
      state: this.state,
      offset: this.lastOffset,
      identity,
      providerAt: takenIn,
    })
  }

  /** The turn a hook names that is not the current one, and where Claude's record
   *  of its prompt would lie — or null when the hook can name no new turn. */
  private promptTurnWanted(
    payload: unknown,
  ): { promptId: string; path: string; scanStart: number } | null {
    if (typeof payload !== 'object' || payload === null || !this.bootstrapped) return null
    const p = payload as Record<string, unknown>
    const hook = str(p.hook_event_name)
    const promptId = str(p.prompt_id)
    const path = str(p.transcript_path)
    if (
      p.session_id !== this.options.providerSessionId ||
      !hook ||
      !promptId ||
      !path ||
      basename(path) !== `${this.options.providerSessionId}.jsonl` ||
      promptId === this.providerPromptId ||
      // A submit opens its own turn; the rest carry no turn of the parent's.
      hook === 'UserPromptSubmit' ||
      hook === 'SessionStart' ||
      hook === 'SessionEnd' ||
      // A subagent's hooks name the turn that spawned it, however long ago.
      str(p.agent_id) !== undefined
    ) {
      return null
    }
    return { promptId, path, scanStart: this.epochOpenedOffset }
  }

  /**
   * A USER INTERRUPT, WHICH FIRES NO HOOK (POD-4633). Measured on Claude Code
   * 2.1.280: Esc mid-turn sends no Stop, so the epoch the Stop would have closed
   * stayed open, the session read Working, and every later message waited its
   * turn. Claude leaves the stop in one of two places, and each is proof only of
   * the turn it names:
   *
   * - `marker`: once it has started answering, Claude writes an interrupt record
   *   carrying the interrupted turn's own prompt id (~0.2 s after the Esc). The
   *   caller passes it only while it is the transcript's LAST conversational
   *   record — a later prompt or answer means the conversation moved on.
   * - `rewound`: Esc before any output writes nothing; Claude takes the turn
   *   back and returns the prompt to its input box. The caller reads that off
   *   the screen after a Stop Podium sent itself, and passes the epoch that was
   *   open when it sent it plus whether Claude wrote anything since the turn
   *   began ({@link openTurnStart}). A turn with output was not taken back, so
   *   it can never qualify: a normal turn always writes its answer before its Stop.
   *
   * The fence is the Stop's own shape — `turn_terminal`, verdict `interrupted` —
   * so it is exactly as absorbing: a late Stop for the same turn is discarded.
   */
  observeInterrupt(evidence: ClaudeInterruptEvidence): AgentObservation | null {
    if (!this.bootstrapped || !this.epochOpen || this.closing) return null
    const phase = this.state.phase
    if (evidence.kind === 'marker') {
      if (phase !== 'working' && phase !== 'compacting' && phase !== 'needs_user') return null
      if (!this.interruptNamesOpenTurn(evidence)) return null
    } else {
      if (phase !== 'working' || evidence.turnEpoch !== this.turnEpoch || evidence.answered) {
        return null
      }
    }

    const prior = this.state
    // Hook strength, not classifier: this is Claude's own account of the stop
    // standing in for the Stop it does not send, already matched to this turn.
    // At classifier confidence the reducer discards it as stale for 5 s after the
    // turn's last hook — which is exactly when a person presses Stop.
    const next = reduceAgentState(
      prior,
      withStateChannelEvent(
        {
          kind: 'turn_completed',
          verdict: { kind: 'interrupted', summary: 'request interrupted by user' },
        },
        'hook',
      ),
      this.now(),
    )
    if (next === prior) return null
    this.state = next
    this.epochOpen = false
    this.closing = next.awaitingSubagents === true && this.liveChildCount > 0
    // The record's boundary is the evidence's position; a hook read after Claude
    // had already flushed it may have carried the offset past it. The sequence
    // component advances either way, so the fence is strictly after the checkpoint.
    const offset =
      evidence.kind === 'marker'
        ? Math.max(this.lastOffset, evidence.recordBoundary)
        : this.lastOffset
    this.lastOffset = offset
    this.hookSequence += 1
    return this.observation({
      sourceEventKind: evidence.kind === 'marker' ? 'TranscriptInterrupt' : 'ScreenInterrupt',
      transitionKind: 'turn_terminal',
      provenance: 'live',
      inputOrigin: this.currentOrigin,
      priorPhase: prior.phase,
      state: next,
      offset,
      identity: `${this.turnEpoch}:interrupt:${evidence.kind}:${offset}`,
    })
  }

  private interruptNamesOpenTurn(record: ClaudeInterruptRecord): boolean {
    const current = this.providerPromptId
    if (current !== null && !current.startsWith('fingerprint:')) return record.promptId === current
    // The prompt hook carried no native id to match, so position is the proof:
    // only a record written after this epoch began can be its stop.
    return record.recordBoundary > this.epochOpenedOffset
  }

  /**
   * PostCompact inside a running turn resumes the turn, even when the state no
   * longer reads compacting: a restart mid-compaction rebuilds the turn as bare
   * idle while its epoch stays open (POD-765), and the reducer's end alone would
   * leave it idle — the resumed answer's Stop would then change no phase. Null
   * when the reducer's own compaction end applies.
   */
  private compactionInOpenTurn(hook: string, prior: AgentRuntimeState): AgentStateEvent | null {
    if (hook !== 'PostCompact' || !this.epochOpen || prior.phase === 'compacting') return null
    return { kind: 'activity' }
  }

  private hookIdentity(hook: string, p: Record<string, unknown>): string {
    const native =
      str(p.agent_id) ??
      str(p.tool_use_id) ??
      str(p.tool_use?.toString()) ??
      str(p.error_type) ??
      str(p.prompt_id) ??
      ''
    return [hook, native, str(p.tool_name) ?? '', str(p.stop_hook_active) ?? ''].join(':')
  }

  private observation(input: {
    sourceEventKind: string
    transitionKind: AgentObservation['transitionKind']
    provenance: AgentObservation['provenance']
    inputOrigin: ObservationInputOrigin
    priorPhase: AgentRuntimeState['phase']
    state: AgentRuntimeState
    offset: number
    identity: string
    providerAt?: string | null
  }): AgentObservation {
    const receivedAt = this.now()
    const transitionId = createHash('sha256')
      .update(
        [this.segmentId, this.turnEpoch, input.identity, input.priorPhase, input.state.phase].join(
          '|',
        ),
      )
      .digest('hex')
    return {
      podiumSessionId: this.options.podiumSessionId,
      provider: 'claude-code',
      providerSessionId: this.options.providerSessionId,
      bindingVersion: this.options.bindingVersion,
      providerTurnId: null,
      providerPromptId: this.providerPromptId,
      observerGeneration: this.options.observerGeneration,
      providerCursor: {
        segmentId: this.segmentId,
        components: { transcript: input.offset, hook: this.hookSequence },
        ...(this.predecessorSegmentId ? { predecessorSegmentId: this.predecessorSegmentId } : {}),
      },
      providerAt:
        input.providerAt && Number.isFinite(Date.parse(input.providerAt)) ? input.providerAt : null,
      receivedAt,
      sourceEventKind: input.sourceEventKind,
      transitionKind: input.transitionKind,
      provenance: input.provenance,
      inputOrigin: input.inputOrigin,
      turnEpoch: this.turnEpoch,
      priorPhase: input.priorPhase,
      nextPhase: input.state.phase,
      transitionId,
      state: input.state,
    }
  }
}

const TAIL_BYTES = 128 * 1024
const MAX_PENDING_INPUT_ORIGINS = 64
const MAX_SEEN_HOOK_RECORDS = 256

export interface ClaudePromptEvidence {
  offset: number
  recordBoundary: number
  payloadFingerprint: string
  /** The turn's native id, on the records of a Claude that stamps one. */
  promptId?: string
  origin: ObservationInputOrigin
  hasAssistantOutputAfter: boolean
}

/** Claude's record of a queued prompt it ran as a turn
 *  (see {@link ClaudeCausalObserver.observePromptTurn}). */
export interface ClaudeQueuedPromptRecord {
  /** The turn's native id, as Claude stamped the record. */
  promptId: string
  /** Where the record starts, and the byte boundary just past it. */
  offset: number
  recordBoundary: number
  /** Claude's own time on the record: when it took the prompt in. */
  timestamp: string | null
  origin: ObservationInputOrigin
}

/**
 * The record of a prompt Claude took from its queue as turn `promptId`, at or
 * after `start`, or null: a main-conversation `user` record with
 * `promptSource: "queued"` holding the prompt's text. It is how Claude 2.1.284
 * starts every turn no UserPromptSubmit names (after streamed text, send-now
 * during text, Escape with a prompt queued). Tool results and interrupt markers
 * written into the same turn carry its id too, but are not the prompt.
 */
export async function findClaudeQueuedPromptRecord(
  path: string,
  promptId: string,
  start: number,
): Promise<ClaudeQueuedPromptRecord | null> {
  const handle = await open(path, 'r')
  try {
    const size = Number((await handle.stat()).size)
    if (!Number.isSafeInteger(start) || start < 0 || start > size) return null
    let found: ClaudeQueuedPromptRecord | null = null
    await scanDescriptorRange(handle, start, size, false, ({ record, offset, boundary }) => {
      if (
        found ||
        record.promptId !== promptId ||
        record.promptSource !== 'queued' ||
        record.isSidechain === true
      ) {
        return
      }
      const prompt = promptPayload(record)
      if (!prompt) return
      found = {
        promptId,
        offset,
        recordBoundary: boundary,
        timestamp:
          typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp))
            ? record.timestamp
            : null,
        origin: prompt.origin,
      }
    })
    return found
  } finally {
    await handle.close()
  }
}

/** An interrupt record that ends the transcript (see {@link ClaudeCausalObserver.observeInterrupt}). */
export interface ClaudeInterruptRecord {
  /** The byte boundary just past the record. */
  recordBoundary: number
  /** The interrupted turn's native prompt id, as Claude stamped the record. */
  promptId: string | null
}

export type ClaudeInterruptEvidence =
  | ({ kind: 'marker' } & ClaudeInterruptRecord)
  | {
      kind: 'rewound'
      turnEpoch: number
      /** Whether Claude wrote any output since {@link ClaudeCausalObserver.openTurnStart}. */
      answered: boolean
    }

export interface ClaudeTranscriptCapture {
  boundary: number
  capturedSize: number
  path: string
  device: string
  inode: string
  fileIdentity: string
  bootEvents: AgentStateEvent[]
  /** What the newest records say of the turn they belong to, activity and errors included: for a
   *  process that lived through it. {@link bootEvents} leaves those out, because a new process
   *  that resumes the conversation does not work on it. */
  turnEvents: AgentStateEvent[]
  prompts: ClaudePromptEvidence[]
  promptCount: number
  firstPrompt: ClaudePromptEvidence | null
  latestPrompt: ClaudePromptEvidence | null
  /** The interrupt record the prompt-scan range ENDS with (its last
   *  conversational record), or null. Without a scan start, the classification
   *  tail is the range. */
  terminalInterrupt: ClaudeInterruptRecord | null
  /** Whether Claude wrote any output record in that same range. */
  assistantOutputInRange: boolean
  /** Whether the scanned range includes compaction context. */
  compactedInRange: boolean
}

export interface ClaudeTranscriptCaptureOptions {
  /** Scan prompt evidence only in the accepted checkpoint gap. The bounded
   * classification tail remains independent of this potentially large scan. */
  promptScanStart?: number
  promptScanIdentity?: ClaudeTranscriptFileIdentity
}

export interface ClaudeTranscriptFileIdentity {
  path: string
  device: string
  inode: string
}

export function claudeTranscriptSegmentId(
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  providerSessionId: string,
  identity: ClaudeTranscriptFileIdentity,
): string {
  const encoded = Buffer.from(
    JSON.stringify({
      path: identity.path,
      device: identity.device,
      inode: identity.inode,
    }),
  ).toString('base64url')
  return `claude:${providerSessionId}:${encoded}`
}

export function parseClaudeTranscriptSegmentId(
  segmentId: string | undefined,
): ClaudeTranscriptFileIdentity | null {
  if (!segmentId?.startsWith('claude:')) return null
  const encoded = segmentId.split(':', 3)[2]
  if (!encoded) return null
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as Record<string, unknown>
    return typeof record.path === 'string' &&
      typeof record.device === 'string' &&
      typeof record.inode === 'string'
      ? { path: record.path, device: record.device, inode: record.inode }
      : null
  } catch {
    return null
  }
}

const READ_CHUNK_BYTES = 64 * 1024
const MAX_JSONL_RECORD_BYTES = 2 * 1024 * 1024

function parseRecord(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function promptPayload(record: Record<string, unknown>): {
  payload: unknown
  origin: ObservationInputOrigin
} | null {
  if (record.type !== 'user' || isClaudeCompactSummaryRecord(record)) return null
  const message = record.message
  if (typeof message !== 'object' || message === null) return null
  const m = message as Record<string, unknown>
  if (m.role !== 'user') return null
  const content = Array.isArray(m.content) ? m.content : [m.content]
  const rawTexts = content.map(promptText).filter((value): value is string => value !== null)
  if (rawTexts.length === 0 || rawTexts.every(isInterruptMarker)) return null
  const visibleTexts = rawTexts.map(stripInjectedContext).filter(Boolean)
  // Metadata/system-reminder turns are invisible in chat, but Claude still
  // executes them. Preserve a causal fingerprint so a daemon-gap bootstrap can
  // reconcile the epoch without replaying it as a live user edge.
  const payload: unknown = (visibleTexts.length > 0 ? visibleTexts : rawTexts).join('\n')
  const provablySystem =
    record.isMeta === true ||
    visibleTexts.length === 0 ||
    record.promptSource === 'system' ||
    record.prompt_source === 'system' ||
    record.source === 'system'
  return { payload, origin: provablySystem ? 'system' : 'unknown' }
}

interface ClaudePromptAccumulator {
  count: number
  first: ClaudePromptEvidence | null
  latest: ClaudePromptEvidence | null
  collected: ClaudePromptEvidence[]
  collectAll: boolean
}

function collectClaudePromptEvidence(
  record: Record<string, unknown>,
  offset: number,
  recordBoundary: number,
  accumulator: ClaudePromptAccumulator,
): void {
  const message = record.message
  if (typeof message === 'object' && message !== null) {
    const m = message as Record<string, unknown>
    if (record.type === 'assistant' && m.role === 'assistant') {
      if (accumulator.latest) accumulator.latest.hasAssistantOutputAfter = true
      return
    }
  }
  const prompt = promptPayload(record)
  if (!prompt) return
  const promptId = str(record.promptId)
  const evidence: ClaudePromptEvidence = {
    offset,
    recordBoundary,
    payloadFingerprint: fingerprintPromptPayload(prompt.payload),
    ...(promptId ? { promptId } : {}),
    origin: prompt.origin,
    hasAssistantOutputAfter: false,
  }
  accumulator.count += 1
  accumulator.first ??= evidence
  accumulator.latest = evidence
  if (accumulator.collectAll) accumulator.collected.push(evidence)
}

type ClaudeRecordRow = { record: Record<string, unknown>; offset: number; boundary: number }

async function scanDescriptorRange(
  handle: Awaited<ReturnType<typeof open>>,
  start: number,
  boundary: number,
  discardInitialPartial = false,
  onRecord: (row: ClaudeRecordRow) => void,
): Promise<void> {
  let position = start
  let lineOffset = start
  let carry = Buffer.alloc(0)
  let skipLine = discardInitialPartial
  let dropOversizedLine = false
  while (position < boundary) {
    const length = Math.min(READ_CHUNK_BYTES, boundary - position)
    const chunk = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(chunk, 0, length, position)
    if (bytesRead === 0) break
    position += bytesRead
    const data =
      carry.length === 0
        ? chunk.subarray(0, bytesRead)
        : Buffer.concat([carry, chunk.subarray(0, bytesRead)])
    let cursor = 0
    if (dropOversizedLine) {
      const newline = data.indexOf(0x0a)
      if (newline < 0) {
        lineOffset += data.length
        continue
      }
      cursor = newline + 1
      dropOversizedLine = false
    }
    for (;;) {
      const newline = data.indexOf(0x0a, cursor)
      if (newline < 0) break
      const recordBoundary = lineOffset + newline + 1
      if (skipLine) {
        skipLine = false
      } else {
        const record = parseRecord(data.subarray(cursor, newline).toString('utf8'))
        if (record) onRecord({ record, offset: lineOffset + cursor, boundary: recordBoundary })
      }
      cursor = newline + 1
    }
    const remainder = data.subarray(cursor)
    if (remainder.length > MAX_JSONL_RECORD_BYTES) {
      lineOffset += data.length
      carry = Buffer.alloc(0)
      dropOversizedLine = true
    } else {
      lineOffset += cursor
      carry = Buffer.from(remainder)
    }
  }
  if (carry.length > 0 && lineOffset < boundary) {
    const record = parseRecord(carry.toString('utf8'))
    if (record) onRecord({ record, offset: lineOffset, boundary })
  }
}

async function readDescriptorRange(
  handle: Awaited<ReturnType<typeof open>>,
  start: number,
  boundary: number,
  discardInitialPartial = false,
): Promise<ClaudeRecordRow[]> {
  const output: ClaudeRecordRow[] = []
  await scanDescriptorRange(handle, start, boundary, discardInitialPartial, (row) => {
    output.push(row)
  })
  return output
}

async function previousNewlineBoundary(
  handle: Awaited<ReturnType<typeof open>>,
  before: number,
): Promise<number> {
  let end = before
  while (end > 0) {
    const start = Math.max(0, end - READ_CHUNK_BYTES)
    const chunk = Buffer.allocUnsafe(end - start)
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, start)
    const newline = chunk.subarray(0, bytesRead).lastIndexOf(0x0a)
    if (newline >= 0) return start + newline + 1
    end = start
  }
  return 0
}

function bootEventsForClaudeRecords(
  records: unknown[],
  includeActivity = false,
): AgentStateEvent[] {
  const state = claudeHookClassifier().classify(records, 'default')
  const at = [...records].reverse().find((record) => {
    if (typeof record !== 'object' || record === null) return false
    if (!conversationalTexts(record as Record<string, unknown>)) return false
    const timestamp = (record as Record<string, unknown>).timestamp
    return typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))
  }) as Record<string, unknown> | undefined
  const timestamp = typeof at?.timestamp === 'string' ? at.timestamp : undefined
  if (
    state.status === 'resolved' &&
    (includeActivity || state.label === 'idle.needs_input.ask_user_tool')
  ) {
    return deterministicStateToEvents(state).map((event) =>
      timestamp ? { ...event, at: timestamp } : event,
    )
  }
  const verdict = idleClassificationFromState(state)
  if (verdict)
    return [
      {
        kind: 'turn_completed',
        verdict,
        ...(timestamp ? { at: timestamp } : {}),
      },
    ]
  return [{ kind: 'session_started', ...(timestamp ? { at: timestamp } : {}) }]
}

/** Whether a user/assistant record carries anything a reader would see: text, a
 *  tool call, or a tool result. The same bar the transcript classifier sets for
 *  its terminal record, so a thinking-only record or bookkeeping never counts. */
function conversationalTexts(record: Record<string, unknown>): string[] | null {
  if (record.type !== 'user' && record.type !== 'assistant') return null
  if (isClaudeCompactSummaryRecord(record)) return null
  const message = record.message
  if (typeof message !== 'object' || message === null) return null
  const content = (message as Record<string, unknown>).content
  if (typeof content === 'string') return content.trim() ? [content.trim()] : null
  if (!Array.isArray(content)) return null
  let visible = false
  const texts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      texts.push(b.text.trim())
      visible = true
    } else if (b.type === 'tool_use' || b.type === 'tool_result') {
      visible = true
    }
  }
  return visible ? texts : null
}

/**
 * How a range of the transcript ends, for reading a user interrupt (POD-4633).
 * It walks the same range as the prompt scan — from where the open turn began —
 * and not the bounded classification tail: Claude 2.1.280 writes 130–160 KB of
 * attachment records (tool and skill listings, prompt snapshots) right after a
 * prompt, so a turn's own records routinely sit outside a 128 KB tail.
 */
function createTurnEndReader() {
  let last: ClaudeRecordRow | null = null
  let assistantOutput = false
  let compaction: ClaudeRecordRow | null = null
  return {
    add(row: ClaudeRecordRow): void {
      if (
        isClaudeCompactSummaryRecord(row.record) ||
        (row.record.type === 'system' && row.record.subtype === 'compact_boundary')
      ) {
        compaction = row
        return
      }
      if (row.record.type === 'assistant') assistantOutput = true
      if (conversationalTexts(row.record)) last = row
    },
    turnEvents(tail: Record<string, unknown>[]): AgentStateEvent[] {
      const seen = tail.some((record) => conversationalTexts(record))
      return bootEventsForClaudeRecords(last && !seen ? [last.record] : tail, true)
    },
    bootEvents(tail: Record<string, unknown>[]): AgentStateEvent[] {
      // A large summary can displace the turn's final answer or interrupt from
      // the byte-bounded tail. The gap scan already read that record, so retain
      // its evidence instead of turning an observed ending into an idle guess.
      const records =
        compaction && last && !tail.some((record) => conversationalTexts(record))
          ? [last.record]
          : tail
      const events =
        compaction && !last ? [] : bootEventsForClaudeRecords(records, compaction !== null)
      if (!compaction) return events
      const timestamp = str(compaction.record.timestamp)
      const end: AgentStateEvent = {
        kind: 'compaction',
        phase: 'end',
        ...(timestamp && Number.isFinite(Date.parse(timestamp)) ? { at: timestamp } : {}),
      }
      return last && last.offset > compaction.offset ? [end, ...events] : [...events, end]
    },
    result(): Pick<
      ClaudeTranscriptCapture,
      'terminalInterrupt' | 'assistantOutputInRange' | 'compactedInRange'
    > {
      const texts = last ? conversationalTexts(last.record) : null
      const interrupted =
        last !== null &&
        last.record.type === 'user' &&
        texts !== null &&
        texts.length > 0 &&
        texts.every(isClaudeInterruptMarker)
      return {
        terminalInterrupt:
          interrupted && last
            ? { recordBoundary: last.boundary, promptId: str(last.record.promptId) ?? null }
            : null,
        assistantOutputInRange: assistantOutput,
        compactedInRange: compaction !== null,
      }
    },
  }
}

/** Capture classification, prompt evidence, exact file identity, and the last
 * complete JSONL boundary from one descriptor/fstat snapshot. */
export async function captureClaudeTranscript(
  path: string,
  options: ClaudeTranscriptCaptureOptions = {},
): Promise<ClaudeTranscriptCapture> {
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat({ bigint: true })
    if (info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Claude transcript is too large to address safely: ${path}`)
    }
    const capturedSize = Number(info.size)
    const tailStart = Math.max(0, capturedSize - TAIL_BYTES)
    const tail = Buffer.allocUnsafe(capturedSize - tailStart)
    const { bytesRead } = await handle.read(tail, 0, tail.length, tailStart)
    const capturedTail = tail.subarray(0, bytesRead)
    const lastNewline = capturedTail.lastIndexOf(0x0a)
    let boundary =
      lastNewline < 0
        ? await previousNewlineBoundary(handle, tailStart)
        : tailStart + lastNewline + 1
    const trailing = capturedTail.subarray(lastNewline + 1).toString('utf8')
    if ((lastNewline >= 0 || tailStart === 0) && parseRecord(trailing)) {
      boundary = tailStart + bytesRead
    }

    const classificationStart = Math.max(0, boundary - TAIL_BYTES)
    const classificationRows = await readDescriptorRange(
      handle,
      classificationStart,
      boundary,
      classificationStart > 0,
    )
    const records = classificationRows.map(({ record }) => record)
    const promptAccumulator: ClaudePromptAccumulator = {
      count: 0,
      first: null,
      latest: null,
      collected: [],
      collectAll: options.promptScanStart === undefined,
    }
    const turnEnd = createTurnEndReader()
    const device = String(info.dev)
    const inode = String(info.ino)
    const samePromptScanIdentity =
      options.promptScanIdentity === undefined ||
      (options.promptScanIdentity.path === path &&
        options.promptScanIdentity.device === device &&
        options.promptScanIdentity.inode === inode)
    const promptStart = samePromptScanIdentity ? options.promptScanStart : 0
    if (
      promptStart !== undefined &&
      Number.isSafeInteger(promptStart) &&
      promptStart >= 0 &&
      promptStart <= boundary
    ) {
      await scanDescriptorRange(handle, promptStart, boundary, false, (row) => {
        collectClaudePromptEvidence(row.record, row.offset, row.boundary, promptAccumulator)
        turnEnd.add(row)
      })
    } else {
      for (const row of classificationRows) {
        collectClaudePromptEvidence(row.record, row.offset, row.boundary, promptAccumulator)
        turnEnd.add(row)
      }
    }
    return {
      boundary,
      capturedSize,
      path,
      device,
      inode,
      fileIdentity: `${device}:${inode}`,
      bootEvents: withStateChannel(turnEnd.bootEvents(records), 'classifier'),
      turnEvents: withStateChannel(turnEnd.turnEvents(records), 'classifier'),
      prompts: promptAccumulator.collected,
      promptCount: promptAccumulator.count,
      firstPrompt: promptAccumulator.first,
      latestPrompt: promptAccumulator.latest,
      ...turnEnd.result(),
    }
  } finally {
    await handle.close()
  }
}

/** Last `maxBytes` of a JSONL file as parsed records (first partial line dropped). */

// agentStateProviderFor moved to the harness adapter registry (harness/registry.ts,
// #158) — each adapter carries its own state provider.
