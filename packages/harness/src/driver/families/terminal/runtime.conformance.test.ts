import { AGENT_MANIFESTS, promptEchoCorrelation } from '@podium/harness'
import { instrumentationSupportsDriver, pageHistory } from '@podium/harness/driver/host'
import { testHarnessContext, testSessionTerms } from '../../testing/harness-context.js'
/**
 * THE TERMINAL DRIVER UNDER THE DRIVER CONFORMANCE CORPUS (POD-1761 W3).
 *
 * ---------------------------------------------------------------------------
 * THE REAL DRIVER, A FIXTURE WORLD
 * ---------------------------------------------------------------------------
 *
 * Every line of `terminal-driver.ts` and of the ported injection state machine
 * runs here. What is faked is the WORLD the driver's host port describes: a PTY
 * that records what was typed and can withhold or independently post echoes, a
 * durable host that is alive until something reaps it, and an observation stream
 * a test can post to. That is the same split the corpus's own header describes —
 * "the PROPERTIES stay identical; only the way the world is nudged differs".
 *
 * WHY NOT A REAL CLAUDE SESSION HERE. The plan is explicit about which lane
 * proves which receipt: the e2e harness (`tests/e2e/serve-harness.ts`) runs a
 * keyecho jig, not a real harness, so no hook ever fires there. Hook-anchored
 * acceptance is therefore proven at the FIXTURE level — by feeding the injected
 * hook port a real `UserPromptSubmit` payload (see the sibling
 * `terminal-driver.test.ts`) — and the flag-on e2e lane proves echo-based
 * acceptance and `unverified`. Running the corpus against a live agent would
 * make its timing assertions a flake generator and would prove less, not more.
 *
 * ---------------------------------------------------------------------------
 * TIME IS VIRTUAL, AND THAT IS A CORRECTNESS DECISION
 * ---------------------------------------------------------------------------
 *
 * The injection ladder waits real seconds by design (1.6s per verification tick,
 * a 4.8s window). A corpus that waited them out would take a minute and would
 * still be racing. So the fixture's clock advances to each timer as it fires:
 * ORDER is preserved exactly, durations are honoured exactly, and nothing is
 * skipped — only the wall-clock waiting is removed. A property that passed here
 * because a timer was dropped would fail the ordering assertions immediately.
 */

import type { PendingInteraction } from '@podium/harness/driver/host'
import { TERMINAL_PERMITTED_FAILURES } from '@podium/harness/driver/host'
import type {
  ConformanceControl,
  TerminalEvidenceControl,
  TerminalEvidenceTarget,
} from '@podium/harness/driver/testing'
import {
  assertArchiveHonoursItsDeclaration,
  defaultAskFor,
  describeTerminalEvidenceConformance,
  runConformance,
} from '@podium/harness/driver/testing'
import type {
  AgentKind,
  AgentRuntimeState,
  ResumeRef,
  SessionId,
  TranscriptItem,
} from '@podium/model'
import type { AgentObservation } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import {
  harnessInterrupt,
  harnessNeedsSubmitVerification,
  harnessUsesRawFirstTurn,
  manifestFor,
} from '../../../registry.js'
import { encodeCursor } from '../../../store/cursor-codec.js'
import { declaredValue } from '../../../transcript-types.js'
import { createMemoryDriverSlots } from '../../testing/driver-slots.js'
import type { TerminalHostPorts, TerminalTransport } from './host-ports.js'
import type { TerminalWriteRole } from './injection.js'
import {
  createTerminalRuntime,
  type TerminalHarnessProfile,
  type TerminalRuntime,
} from './runtime.js'

/**
 * Local mirror of the daemon's `terminalProfileFor`
 * (apps/daemon/src/runtime/registry.ts), resolved from the harness manifest so
 * this test does not reach back into apps/daemon.
 */
function testProfileFor(harness: AgentKind): TerminalHarnessProfile | undefined {
  const manifest = manifestFor(harness)
  if (!manifest) return undefined
  const terminal = manifest.runtime.terminal
  const instrumentation = declaredValue(manifest.instrumentation)
  const interrupt = harnessInterrupt(harness)
  return {
    driverId: terminal.driverId,
    instrumentationRequired:
      instrumentation !== undefined &&
      instrumentationSupportsDriver(instrumentation, terminal.driverId),
    sendProof: terminal.sendProof,
    composerReadiness: manifest.capabilities.composerReadiness,
    acceptCorrelation: terminal.acceptCorrelation,
    interactionsFromHooks: terminal.interactionsFromHooks === true,
    transcriptTimestamps: terminal.transcriptTimestamps,
    exitLosesUnrecorded: terminal.exitLosesUnrecorded === true,
    lifecycleFromState: terminal.lifecycleFromState === true,
    needsSubmitVerification: harnessNeedsSubmitVerification(harness),
    queuesBusyInput: terminal.queuesBusyInput === true,
    usesRawFirstTurn: harnessUsesRawFirstTurn(harness),
    archivable: declaredValue(manifest.handoffTranscript) !== undefined,
    reportsContextPercent: manifest.capabilities.observationProvider !== 'none',
    interruptBytes: interrupt.bytes,
    interruptQuitsWhenIdle: interrupt.quitsWhenIdle,
  }
}

function shippedProfile(harness: AgentKind): TerminalHarnessProfile {
  const profile = testProfileFor(harness)
  if (!profile) throw new Error(`missing manifest terminal profile for ${harness}`)
  return profile
}

/** Deliberately adversarial; this matches NO shipped harness. Retain the raw
 * first turn and verification ladder while disabling instrumentation and using
 * on-bind readiness. It proves unverified/refusal behavior, not Grok coverage. */
const ADVERSARIAL_PROFILE: TerminalHarnessProfile = {
  ...shippedProfile('grok'),
  composerReadiness: 'on-bind',
  instrumentationRequired: false,
  reportsContextPercent: false,
}

/** The bracketed-paste envelope, parsed without a regex: the escape bytes are
 *  literal control characters, which a `RegExp` literal cannot carry legibly. */
const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const pastedText = (text: string): string | undefined =>
  text.startsWith(PASTE_START) && text.endsWith(PASTE_END)
    ? text.slice(PASTE_START.length, text.length - PASTE_END.length)
    : undefined

interface VirtualTimer {
  at: number
  fn: () => void
  cancelled: boolean
}

/** One fixture world plus the real runtime. Harness identity is explicit and
 * independent of driverId: five shipped harnesses share generic-pty. */
interface WorldOptions {
  harness: AgentKind
  profile: TerminalHarnessProfile
  name?: string
  archivable?: boolean
}

function makeWorld(options: WorldOptions): {
  target: TerminalEvidenceTarget
  profile: TerminalHarnessProfile
} {
  const { harness, profile: baseProfile } = options
  const profile: TerminalHarnessProfile = {
    ...baseProfile,
    archivable: options.archivable ?? baseProfile.archivable,
  }
  let runtime: TerminalRuntime | undefined
  let clock = Date.UTC(2026, 7, 14)
  let timers: VirtualTimer[] = []
  let draining = false
  let nextId = 0

  const alive = new Map<string, boolean>()
  const phases = new Map<SessionId, AgentRuntimeState>()
  const suppressEcho = new Set<SessionId>()
  const heldEcho = new Set<SessionId>()
  const submitted = new Map<SessionId, string[]>()
  const submissionWaiters = new Set<() => void>()
  const turnEpochs = new Map<SessionId, number>()
  const completedEpochs = new Map<SessionId, number>()
  const bridgeOf = new Map<SessionId, TerminalTransport>()
  const pendingPaste = new Map<SessionId, string>()
  /** Deliveries of the caller's TEXT, counted at the PTY. A bracketed paste is
   *  one delivery; the CR and the bounded verification nudges that follow it are
   *  the same delivery finishing, not new ones. */
  const deliveries = new Map<SessionId, number>()
  /**
   * THE HARNESS'S OWN SESSION STORE, AS FAR AS THIS FIXTURE MODELS IT (POD-2703).
   *
   * `resumeRefTiming: 'first-turn'` is the terminal family's declared floor, and
   * the driver learns the ref from ONE place: a `sessionResumeRef` observation,
   * which a real harness produces once it has written its transcript file. This
   * fixture posted none, so every session it ran was permanently unresumable —
   * `binding.resume` stayed `null`, `hibernate()` refused forever, and
   * `export()` threw before it ever reached the archivable check.
   *
   * That was invisible while the corpus only reached the post-restart world
   * through `adopt()`, which needs no ref at all. It is not a detail the corpus
   * can be relaxed around: the declaration is a PROMISE that a ref arrives, so a
   * fixture that never delivers one is describing a different harness.
   *
   * WHEN IT ARRIVES, and the two cases are genuinely different worlds:
   *   - a FRESH launch has no store until the first turn is written, so the ref
   *     lands with the first echoed user turn — which is what `first-turn` means;
   *   - a RESUMED launch is handed the ref it is resuming; that store already
   *     exists on disk, so the harness reports it as soon as it is up.
   */
  const resumeRefs = new Map<SessionId, ResumeRef>()
  const storeWritten = new Set<SessionId>()
  /**
   * THE HARNESS'S TRANSCRIPT FILES, KEYED BY RESUME REF (POD-2703, review 1).
   *
   * `readTranscript` returned `[]` and `readFileBytes` returned a constant, so
   * this fixture had no conversation at all: a resumed session's history was
   * empty, its archive carried a fixed string, and both were identical to a
   * fresh session's. Every corpus property that asked only about the REF was
   * satisfied by that, which is exactly the hole the review found — a mutant
   * whose `resume()` took the fresh-create path passed all four resume tests.
   *
   * KEYED BY RESUME VALUE, not by session id, and that is the point: the file
   * is what outlives the process. `resume()` mints a NEW podium session id and
   * points the relaunched CLI at the same store, so a fixture keyed by session
   * id would lose the conversation at exactly the moment it is meant to prove it
   * survived.
   */
  const transcripts = new Map<string, TranscriptItem[]>()

  /**
   * WHICH FILE THIS CLI IS ACTUALLY READING — decided at LAUNCH, never by what
   * the driver claims (POD-2703, review 1 follow-up).
   *
   * I WAS STILL TRUSTING A CLAIM INSTEAD OF THE THING. That is the whole rule,
   * and this is the second time in one issue it caught me. The review's finding
   * was that the corpus asserted on the resume REF rather than on the
   * conversation the ref addresses; the first repair fixed the properties and
   * then keyed THIS lookup on `session.resume` — the ref the DRIVER reports.
   * Same mistake, one level down, and it kept the review's own mutant alive on
   * this family: a `resume()` that relaunches the CLI FRESH, with no `--resume`,
   * while still reporting the requested ref was handed back the old
   * conversation, because the fixture answered the ref rather than the process.
   * Green suite, and an agent with no context at all.
   *
   * A CLI READS THE STORE IT WAS POINTED AT when it started. `resumeRefs` is
   * exactly that record: the ref a resuming launch carried, or the fresh id a
   * plain launch minted for itself. Keyed here, a fixture cannot hand back a
   * conversation the process it models never opened — which is the entire
   * difference between "the session came back" and "a new session is wearing
   * its name".
   *
   * DO NOT KEY THIS ON `session.resume`. It will look equivalent, every test
   * will pass, and the one property this fixture exists to make falsifiable
   * will stop being able to fail.
   */
  const transcriptFor = (sessionId: SessionId): TranscriptItem[] => {
    const launched = resumeRefs.get(sessionId)
    return launched ? (transcripts.get(launched.value) ?? []) : []
  }

  const postResumeRef = (sessionId: SessionId): void => {
    if (storeWritten.has(sessionId)) return
    const resume = resumeRefs.get(sessionId)
    if (!resume) return
    storeWritten.add(sessionId)
    runtime?.observe({ type: 'sessionResumeRef', sessionId, resume, confidence: 'exact' })
  }

  const iso = (): string => new Date(clock).toISOString()

  /**
   * Fire timers one at a time, advancing the clock to each.
   *
   * ONE PER TASK, earliest first: the injection machine interleaves awaits with
   * timers, so firing a batch synchronously would run a later timer before the
   * promise the earlier one resolved had a chance to continue.
   *
   * A MACROTASK RATHER THAN A MICROTASK, and the difference is the whole reason
   * the queue drain was untestable here (POD-2085). On `queueMicrotask` the
   * virtual clock ran to exhaustion inside one turn of the event loop, so
   * anything the WORLD scheduled in real time — the `bind` frame below is the
   * one that matters — was infinitely late: the drain burned its entire 25s
   * virtual deadline and abandoned the queue before the session was ever live.
   * Yielding to the macrotask queue lets real-time fixture events interleave
   * with virtual ones while keeping the ordering guarantee above, and it made
   * this file FASTER (838ms of test time against 3s), because the properties
   * that were waiting out a doomed 25s drain now stop waiting.
   */
  const pump = (): void => {
    if (draining) return
    draining = true
    setTimeout(() => {
      draining = false
      timers = timers.filter((timer) => !timer.cancelled)
      if (timers.length === 0) return
      timers.sort((a, b) => a.at - b.at)
      const next = timers.shift()
      if (next) {
        clock = Math.max(clock, next.at)
        next.fn()
      }
      if (timers.length > 0) pump()
    }, 0)
  }

  /** The world's own view of a session's transcript, fed back the way a CLI's
   *  native store would produce it. */
  const echoUserTurn = (sessionId: SessionId, text: string): void => {
    const item: TranscriptItem = {
      id: `item-${++nextId}`,
      // A REAL CURSOR, as the tailer stamps it: the segment and an offset
      // that grows as the file does. The echo proof places each record by it
      // (POD-4838), so an opaque token here would prove nothing about position.
      cursor: encodeCursor({
        fileId: `transcript-${sessionId}`,
        offset: nextId,
        uuid: null,
        sub: 0,
      }),
      role: 'user',
      ts: iso(),
      text,
    }
    // THE CLI WROTE ITS TRANSCRIPT FILE. Same moment the turn is echoed on the
    // screen, because that is when a real harness appends — which is why a
    // session killed mid-conversation is still resumable.
    const resume = resumeRefs.get(sessionId)
    if (resume) {
      const file = transcripts.get(resume.value) ?? []
      file.push(item)
      transcripts.set(resume.value, file)
    }
    runtime?.observe({ type: 'transcriptDelta', sessionId, items: [item] })
    if (profile.lifecycleFromState) {
      const working: AgentRuntimeState = {
        phase: 'working',
        since: iso(),
        nativeSubagentCount: 0,
        stateSource: 'poll',
      }
      phases.set(sessionId, working)
      // POLL-STATE TRANSPORT (POD-4294): `agentState` is legacy and the driver
      // ignores it; poll lifecycles arrive via `observeState` (`terminalState`).
      // The fixture's `observation()` already pins generation/binding to 1, so
      // the poll arm does the same — fresh sessions never rebind here.
      runtime?.observeState({ sessionId, state: working, observerGeneration: 1, bindingVersion: 1 })
    }
    // The harness has now written its store. `first-turn` is that moment.
    postResumeRef(sessionId)
  }

  const observation = (
    sessionId: SessionId,
    transitionKind: AgentObservation['transitionKind'],
    nextPhase: AgentRuntimeState['phase'],
  ): AgentObservation => {
    const turnEpoch = turnEpochs.get(sessionId) ?? 0
    return {
      podiumSessionId: sessionId,
      provider: harness as AgentObservation['provider'],
      providerSessionId: `native-${sessionId}`,
      bindingVersion: 1,
      providerTurnId: null,
      providerPromptId: null,
      observerGeneration: 1,
      providerCursor: { segmentId: `seg-${sessionId}`, components: { transcript: ++nextId } },
      providerAt: iso(),
      receivedAt: iso(),
      sourceEventKind: 'fixture',
      transitionKind,
      provenance: 'live',
      inputOrigin: 'human',
      turnEpoch,
      priorPhase: phases.get(sessionId)?.phase ?? 'unknown',
      nextPhase,
      transitionId: `t-${++nextId}`,
      state: { phase: nextPhase, since: iso(), nativeSubagentCount: 0 },
    }
  }

  // The daemon's per-session foreign-write counter (POD-4888), as the host
  // port hands it: writes not tagged `message` count; this surface holds the
  // writer lease (podium-host), so an unchanged count is believed (POD-4905).
  const foreignCounts = new Map<SessionId, number>()
  const typingMarks = new Map<string, number>()
  const host: TerminalHostPorts = {
    reportDiagnostic: () => {},
    foreignWrites: {
      count: (sessionId) => foreignCounts.get(sessionId) ?? 0,
      orderTrustworthy: () => true,
      markTyping: (sessionId, turnId) =>
        typingMarks.set(`${sessionId}:${turnId}`, foreignCounts.get(sessionId) ?? 0),
      typingMark: (sessionId, turnId) => typingMarks.get(`${sessionId}:${turnId}`),
    },
    installInstrumentation: async () => ({ args: [] }),
    stageAttachment: async ({ source }) => {
      const id = 'attachment-' + ++nextId
      return {
        id,
        path: '/tmp/' + id + '-' + source.filename,
        filename: source.filename,
        mediaType: source.mediaType,
        kind: source.mediaType.startsWith('image/') ? 'image' : 'file',
      }
    },
    send: () => {
      // The frames a real daemon would forward. Nothing in the corpus reads them:
      // every property is stated against the CONTRACT surface, which is the whole
      // reason one corpus can run against every family.
    },
    trackedState: (sessionId) => phases.get(sessionId),
    observationLease: () => undefined,
    // The attach is the proof the process lives: no survivor, no recovery.
    recover: async ({ sessionId, workdir, agentKind }) => {
      if (!alive.get(sessionId)) throw new Error('session not found')
      return {
        terminal: bridgeOf.get(sessionId),
        announce: () =>
          runtime?.observe({ type: 'bind', sessionId, cmd: 'fixture', cwd: workdir, agentKind }),
      }
    },
    stopSession: async ({ sessionId }) => {
      alive.set(sessionId, false)
      bridgeOf.delete(sessionId)
      return true
    },
    launch: async ({ sessionId, spec, resume }) => {
      const msg = { sessionId, cwd: spec.workdir, agentKind: spec.harness as AgentKind, resume }
      alive.set(msg.sessionId, true)
      // A RESUMED launch is handed the conversation it is reopening; a fresh one
      // will mint its own when the first turn is written. Either way the ref the
      // harness reports later is THIS one — a fixture that invented a new value
      // on resume would be modelling a harness that forked the conversation.
      resumeRefs.set(
        msg.sessionId,
        msg.resume ?? { kind: 'fixture-transcript', value: `native-${msg.sessionId}` },
      )
      phases.set(msg.sessionId, { phase: 'idle', since: iso(), nativeSubagentCount: 0 })
      turnEpochs.set(msg.sessionId, 0)
      const write = (dataBase64: string, role?: TerminalWriteRole) => {
        if (role !== 'message') {
          foreignCounts.set(msg.sessionId, (foreignCounts.get(msg.sessionId) ?? 0) + 1)
        }
        const text = Buffer.from(dataBase64, 'base64').toString('utf8')
        const paste = pastedText(text)
        if (paste !== undefined) {
          pendingPaste.set(msg.sessionId, paste)
          deliveries.set(msg.sessionId, (deliveries.get(msg.sessionId) ?? 0) + 1)
          return
        }
        if (text !== '\r') {
          // Grok's first prompt is raw text followed by CR. Model that path
          // without mistaking ESC (interrupt) for user text; later turns use
          // bracketed paste once the transcript records the first user turn.
          if ((turnEpochs.get(msg.sessionId) ?? 0) === 0 && text !== '\u001b') {
            pendingPaste.set(msg.sessionId, text)
            deliveries.set(msg.sessionId, (deliveries.get(msg.sessionId) ?? 0) + 1)
          }
          return
        }
        const pasted = pendingPaste.get(msg.sessionId)
        if (pasted === undefined) return
        pendingPaste.delete(msg.sessionId)
        const turns = submitted.get(msg.sessionId) ?? []
        turns.push(pasted)
        submitted.set(msg.sessionId, turns)
        for (const notify of [...submissionWaiters]) notify()
        if (heldEcho.has(msg.sessionId)) return
        // A CLI that is NOT going to accept this turn simply records nothing —
        // which is exactly what an unprovable send looks like from outside.
        if (suppressEcho.delete(msg.sessionId)) return
        // A PROMPT SUBMITTED INTO A RUNNING TURN JOINS IT (POD-5855): the CLI
        // records it and opens no turn of its own. One submitted to an idle
        // CLI opens a turn, as a real CLI does — so the corpus's steer
        // properties find the turn their first send opened.
        const running = phases.get(msg.sessionId)?.phase === 'working'
        if (!running) turnEpochs.set(msg.sessionId, (turnEpochs.get(msg.sessionId) ?? 0) + 1)
        echoUserTurn(msg.sessionId, pasted)
        if (!running && !profile.lifecycleFromState) {
          runtime?.observe({
            type: 'terminalObservation',
            observation: observation(msg.sessionId, 'turn_opened', 'working'),
          })
          phases.set(msg.sessionId, { phase: 'working', since: iso(), nativeSubagentCount: 0 })
        }
      }
      // The fake surface the host hands at bind (POD-4785): the write logic
      // above is verbatim the old `attachment.write`, now as `writeBase64`.
      bridgeOf.set(msg.sessionId, { live: true, writeBase64: write })
      return {
        // THE CLI CAME UP, and the host says so with the `bind` frame its
        // announcement sends — the same one `Session.markLive` flips the
        // server's status on — and the queue drain waits for it, because typing
        // into a session that is still painting is the POD-549 no-op. The driver
        // announces only once it has registered the session (POD-5814), so the
        // frame names a session it already holds: the POD-2085 drop cannot occur.
        announce: () => {
          runtime?.observe({
            type: 'bind',
            sessionId: msg.sessionId,
            cmd: 'fixture',
            cwd: msg.cwd,
            agentKind: msg.agentKind,
            geometry: { cols: 120, rows: 40 },
          })
          // The store this launch was pointed at already exists on disk, so the
          // harness reports it as soon as it is up rather than at a first turn
          // it is not going to be the author of.
          if (msg.resume) postResumeRef(msg.sessionId)
        },
      }
    },
    readHistory: async (session, range) =>
      pageHistory(transcriptFor(session.sessionId), session.sessionId, range),
    archiveTranscript: async ({ resumeValue }) => {
      // A HARNESS WITH NO LOCATOR CANNOT BE ASKED, and the driver is required to
      // stop at its own capability check before it gets here — this throw is the
      // fixture refusing to be the reason the refusal arm passes.
      if (!profile.archivable) throw new Error('fixture harness declares no handoff transcript')
      return {
        // ABSOLUTE, as a real locator is: it names a file on THIS machine. What
        // the archive carries is the driver's own archive-relative rendering of
        // it, which is the distinction the corpus's path assertions turn on.
        path: `/home/agent/.fixture/sessions/${resumeValue}.jsonl`,
        relativeDir: 'fixture/sessions',
      }
    },
    readArchiveBytes: async (path) => {
      /**
       * THE SESSION'S OWN TRANSCRIPT, byte for byte — not a constant naming the
       * path (POD-2703, review 1). The constant made every export assertion
       * above it metadata-only: the reviewer swapped each driver's payload for
       * one garbage byte and the suite stayed green, and here the payload
       * already was one.
       */
      const value = /\/([^/]+)\.jsonl$/.exec(path)?.[1] ?? ''
      const items = transcripts.get(value) ?? []
      return new TextEncoder().encode(items.map((item) => JSON.stringify(item)).join('\n') + '\n')
    },
    resources: () => undefined,
    now: () => clock,
    setTimer: (fn, delayMs) => {
      const timer: VirtualTimer = { at: clock + delayMs, fn, cancelled: false }
      timers.push(timer)
      pump()
      return timer
    },
    clearTimer: (handle) => {
      ;(handle as VirtualTimer).cancelled = true
    },
  }

  const control: ConformanceControl = {
    askInteraction(sessionId, spec) {
      const id = `ask-${++nextId}`
      phases.set(sessionId, { phase: 'needs_user', since: iso(), nativeSubagentCount: 0 })
      const interaction: PendingInteraction = {
        id,
        sessionId,
        ...(typeof spec === 'string' ? defaultAskFor(spec) : spec),
        askedAt: iso(),
        // Match the profile's declared source so hook-backed drivers actually
        // receive the injected ask (POD-3741 Finding 4).
        source: profile.interactionsFromHooks ? 'hook' : 'screen-classifier',
        answerable: 'keystroke-emulated',
      }
      runtime?.control.askInteraction(sessionId, interaction)
      return id
    },
    reaskInteraction(sessionId, id) {
      // A RE-RENDERED MENU MINTS A SECOND ID FOR THE SAME LOGICAL ASK. That is
      // the at-least-once weakness the permitted-failures table names, produced
      // here rather than described.
      void id
      return control.askInteraction(sessionId, 'permission')
    },
    completeTurn(sessionId) {
      phases.set(sessionId, { phase: 'idle', since: iso(), nativeSubagentCount: 0 })
      if (profile.lifecycleFromState) {
        const epoch = turnEpochs.get(sessionId) ?? 0
        if (completedEpochs.get(sessionId) === epoch) return
        completedEpochs.set(sessionId, epoch)
        const idle: AgentRuntimeState = {
          phase: 'idle',
          since: iso(),
          nativeSubagentCount: 0,
          idle: { kind: 'done' },
          stateSource: 'poll',
        }
        phases.set(sessionId, idle)
        // See `echoUserTurn`: poll lifecycle owns opencode turns via `terminalState`.
        runtime?.observeState({ sessionId, state: idle, observerGeneration: 1, bindingVersion: 1 })
        return
      }
      runtime?.observe({
        type: 'terminalObservation',
        observation: observation(sessionId, 'turn_terminal', 'idle'),
      })
    },
    processEvent(sessionId, ev) {
      if (ev.ev !== 'exited') return
      runtime?.observe({ type: 'agentExit', sessionId, code: ev.code ?? 0 })
    },
    textDeliveries(sessionId) {
      // Counted at the PTY paste, which is where this family's words reach the
      // agent: the queue drain types, so a queued turn counts when it drains and
      // not when it was accepted into the queue (rule 3).
      return deliveries.get(sessionId) ?? 0
    },
    failNextVerification(sessionId) {
      // THE WORLD STOPS ECHOING, AND THAT IS ALL. The driver has no switch that
      // makes a send answer `unverified`; it reaches that outcome by running its
      // real ladder — bracketed paste, CR, two bounded retries, a 4.8s window —
      // and finding no proof at the end of it. This is the same thing the flag-on
      // e2e lane does, and it is why this property means something.
      suppressEcho.add(sessionId)
    },
    restartSupervisor() {
      // Handles die; the durable hosts in `alive` do not. That is a daemon
      // restart, and it is what `adopt()` then has to find.
      runtime?.control.restartSupervisor()
    },
    connectWithoutSecret() {
      // A terminal session exposes no network endpoint, so there is nothing to
      // authenticate. Stated rather than skipped.
      return { refused: false }
    },
  }

  const evidence: TerminalEvidenceControl = {
    hold: (sessionId) => {
      heldEcho.add(sessionId)
    },
    submitted: (sessionId, count) =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          submissionWaiters.delete(check)
          reject(
            new Error(
              `expected ${count} submitted turns, saw ${submitted.get(sessionId)?.length ?? 0}`,
            ),
          )
        }, 2000)
        const check = () => {
          const turns = submitted.get(sessionId) ?? []
          if (turns.length < count) return
          clearTimeout(timeout)
          submissionWaiters.delete(check)
          resolve([...turns])
        }
        submissionWaiters.add(check)
        check()
      }),
    userTurn: echoUserTurn,
    foreignWrite: (sessionId) => {
      bridgeOf.get(sessionId)?.writeBase64(Buffer.from('x', 'utf8').toString('base64'))
    },
    hook: (sessionId, text) =>
      runtime?.onHookPayload(sessionId, {
        hook_event_name: 'UserPromptSubmit',
        prompt: text,
      }),
    boundary: (sessionId, phase, order) => {
      if (phase === 'working') turnEpochs.set(sessionId, (turnEpochs.get(sessionId) ?? 0) + 1)
      const event = observation(
        sessionId,
        phase === 'working' ? 'turn_opened' : 'turn_terminal',
        phase,
      )
      const state: AgentRuntimeState = {
        phase,
        since: iso(),
        nativeSubagentCount: 0,
        stateSource: 'poll',
      }
      const postState = () =>
        runtime?.observeState({ sessionId, state, observerGeneration: 1, bindingVersion: 1 })
      const postObservation = () =>
        runtime?.observe({ type: 'terminalObservation', observation: event })
      if (order === 'state-first') {
        postState()
        postObservation()
      } else {
        postObservation()
        postState()
      }
      phases.set(sessionId, state)
    },
  }

  return {
    profile,
    target: {
      name: options.name ?? `${harness} (${profile.driverId})`,
      family: 'terminal',
      createDriver: () => {
        // A fresh registry per driver: the corpus rebuilds the runtime across
        // cases the way a restarted daemon rebuilds its entries (POD-4512).
        const slots = createMemoryDriverSlots()
        runtime = createTerminalRuntime(host, undefined, slots)
        // The daemon wires a fresh Terminal at bind; this fixture hands the
        // launch-created surface the same way, on every bind path.
        const slotsSet = slots.set.bind(slots)
        slots.set = (sessionId, handle) => {
          slotsSet(sessionId, handle)
          const transport = bridgeOf.get(sessionId)
          if (transport !== undefined) runtime?.setTerminal(sessionId, transport)
        }
        return { driver: runtime.driverFor(harness, profile), control, evidence }
      },
      reset: () => {
        runtime?.dispose()
        runtime = undefined
        clock = Date.UTC(2026, 7, 14)
        timers = []
        nextId = 0
        alive.clear()
        phases.clear()
        suppressEcho.clear()
        heldEcho.clear()
        submitted.clear()
        submissionWaiters.clear()
        turnEpochs.clear()
        completedEpochs.clear()
        bridgeOf.clear()
        pendingPaste.clear()
        deliveries.clear()
        resumeRefs.clear()
        storeWritten.clear()
        transcripts.clear()
      },
      spec: () => ({
        harness,
        ...testSessionTerms(),
        harnessContext: testHarnessContext({ kind: 'codex' }),
        selection: { auth: 'subscription', platform: 'linux', available: [profile.driverId] },
        workdir: '/tmp/conformance',
        instrumentation: { endpointUrl: 'http://localhost:1/hooks/test' },
        model: {},
        instructions: { supported: false, reason: 'fixture' },
        mcpServers: { supported: false, reason: 'fixture' },
      }),
    },
  }
}

/** New axes relative to the original Claude + synthetic arms:
 * codex: required instrumentation WITHOUT hook acceptance, with on-bind readiness
 *   and archive/context support;
 * grok: process-settle readiness, required instrumentation WITHOUT hook acceptance,
 *   raw first turn, submit nudges and context reporting together;
 * opencode: poll-state lifecycle alongside the observation lifecycle;
 * cursor/pi: separate instrumentation profiles with bracketed first turns;
 * antigravity: confirmed-turn readiness and native transcript correlation.
 * Every shape runs the same ordinary AND adversarial contract properties. */
const SHIPPED_ARMS = [
  'claude-code',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'pi',
  'antigravity',
] as const
/** Cursor, Pi and Antigravity have no measured raw-text echo tolerance here.
 * The generic corpus sends raw text, so give each its own shipped
 * profile with a synthetic exact-text tolerance. Preserve their independent
 * instrumentation and timestamp behavior. */
function textEchoCorpusProfile(harness: 'cursor' | 'pi' | 'antigravity'): TerminalHarnessProfile {
  return {
    ...shippedProfile(harness),
    acceptCorrelation: {
      'transcript-echo': promptEchoCorrelation((submitted, recorded) => submitted === recorded),
    },
  }
}
const worlds = [
  makeWorld({
    harness: 'grok',
    profile: ADVERSARIAL_PROFILE,
    name: 'adversarial-pty (synthetic, no shipped harness)',
  }),
  ...SHIPPED_ARMS.map((harness) =>
    makeWorld({
      harness,
      profile:
        harness === 'cursor' || harness === 'pi' || harness === 'antigravity'
          ? textEchoCorpusProfile(harness)
          : shippedProfile(harness),
      ...(harness === 'cursor' || harness === 'pi' || harness === 'antigravity'
        ? { name: `${harness} (generic-pty, exact-text tolerance)` }
        : {}),
    }),
  ),
]
for (const { target } of worlds) {
  runConformance(target.createDriver, {
    name: target.name,
    family: target.family,
    reset: target.reset,
    spec: target.spec,
    exemptions: TERMINAL_PERMITTED_FAILURES,
  })
  describeTerminalEvidenceConformance(target)
}

describe('shipped terminal profile coverage', () => {
  it('covers every manifest with its own terminal profile', () => {
    expect(Object.keys(AGENT_MANIFESTS).sort()).toEqual([...SHIPPED_ARMS].sort())
    expect(shippedProfile('pi').instrumentationRequired).toBe(true)
    expect(shippedProfile('cursor').instrumentationRequired).toBe(false)
    expect(testProfileFor('shell')).toBeUndefined()
  })
  it('keeps the adversarial shape distinct from every shipped profile', () => {
    for (const harness of SHIPPED_ARMS) {
      expect(ADVERSARIAL_PROFILE).not.toEqual(shippedProfile(harness))
    }
  })
})

/** Vary only the synthetic profile's archive declaration, keeping both sides
 * of the shared archive judgement exercised independently of shipped policy. */
describe('adversarial-pty with a synthetic archive locator', () => {
  it('produces a portable archive rather than refusing', async () => {
    const world = makeWorld({ harness: 'grok', profile: ADVERSARIAL_PROFILE, archivable: true })
    world.target.reset()
    const { driver, control } = world.target.createDriver()
    const spec = world.target.spec()
    const session = await driver.create(spec)

    // `resumeRefTiming: 'first-turn'` for this family, and `export()` refuses
    // without a ref — so the archive arm is only reachable through a real turn.
    // THE TURN'S TEXT IS THE WITNESS the archive must carry: metadata alone
    // stayed green against a payload replaced by one garbage byte (POD-2703
    // review 1), so this world plants a string and looks for it in the bytes.
    const witness = 'podium-witness-terminal-archivable'
    await session.send({ text: witness }, { origin: 'human', delivery: 'when-ready' })
    await control.completeTurn(session.binding.sessionId)
    for (let i = 0; i < 200 && !session.binding.resume; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(session.binding.resume).not.toBeNull()

    await assertArchiveHonoursItsDeclaration(session, driver, witness)
    world.target.reset()
  })

  it('still refuses before the harness has written its store', async () => {
    const world = makeWorld({ harness: 'grok', profile: ADVERSARIAL_PROFILE, archivable: true })
    world.target.reset()
    const { driver } = world.target.createDriver()
    const session = await driver.create(world.target.spec())

    // DECLARING A LOCATOR IS NOT THE SAME AS HAVING A FILE. This family's ref
    // arrives at the first turn, so before one there is nothing an archive
    // could name — and this is the one world where that is reachable at all:
    // the run above declares no archive, so it refuses one screen earlier for a
    // different reason and cannot tell a fabricated ref from an absent one.
    expect(driver.capabilities().archive.supported).toBe(true)
    expect(session.binding.resume).toBeNull()
    // No conversation yet, so no witness to look for — only the refusal arm is
    // reachable here, and it does not read one.
    await assertArchiveHonoursItsDeclaration(session, driver, null)
    world.target.reset()
  })
})

describe('terminal conformance interaction sources', () => {
  it.each([
    'grok',
    'codex',
    'claude-code',
  ] as const)('injects the %s interaction source independently of its submit hook', async (harness) => {
    const world = makeWorld({ harness, profile: shippedProfile(harness) })
    try {
      const { driver, control } = world.target.createDriver()
      const session = await driver.create(world.target.spec())
      const id = control.askInteraction(session.binding.sessionId, 'permission')
      expect(await session.interactions()).toEqual([
        expect.objectContaining({
          id,
          source: harness === 'claude-code' ? 'hook' : 'screen-classifier',
        }),
      ])
    } finally {
      world.target.reset()
    }
  })
})
