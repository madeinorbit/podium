import { TerminalInputReceipts } from '@podium/protocol'
/**
 * THE DAEMON-SIDE SESSION MIRROR (POD-4434, layers §1b/§2): one object per
 * session that OWNS its durable process label(s), its Terminal if any, its
 * screen — replacing the per-session
 * maps on DaemonContext (bridges, durableLabels, pendingResizes, the screen
 * registry).
 *
 * OWNERSHIP (layers page §1b): the Session owns every process, the Terminal
 * and the Driver; the Terminal is over a process; the Driver uses a Terminal
 * (headed) or an address (headless). Nothing changes owner in park, resume,
 * upgrade or native attach.
 *
 * SCOPE NOTES, stated so the next lane does not re-litigate them:
 * - The Driver handle lives ON the entry (`driver` below), for every driver:
 *   the terminal and headless drivers (POD-4512) and the server families —
 *   codex, opencode, grok, claude-sdk — (POD-4610) bind into it and keep no
 *   handle index of their own. Each writer reads and releases the slot through
 *   its own view (`session/driver-slots.ts`), so one never answers for or
 *   clears another's handle.
 * - The session holds no size (POD-4723): the kernel's size lives on the host
 *   connection its Terminal reads (`terminal.size()`), and an ask for a session
 *   with no terminal is dropped, not held — the next bind re-drives it.
 * - The screen lives here (created on first use, surviving park/reattach,
 *   dropped when the terminal goes away) and the Terminal holds it while
 *   attached — so Draft Sync and the observers keep reading the ONE
 *   TerminalScreen, and no second emulator is created anywhere.
 */

import { randomUUID } from 'node:crypto'
import type { HarnessContext } from '@podium/harness'
import type {
  AbandonedQueuedTurn,
  AgentSessionHandle,
  EngineBindUnrecoverable,
} from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import type { AgentRuntimeState, SessionId } from '@podium/model'
import { TerminalScreen } from '@podium/process/screen'
import type {
  ControlMessage,
  DaemonMessage,
  QueueDrainAbandonedReason,
} from '@podium/protocol/daemon'
import { ForeignWriteCounter } from '../terminal/foreign-writes.js'
import type { Terminal } from '../terminal/terminal.js'

const log = createLogger('daemon:session')

/** The session's engine binding, as the session layer holds it (see
 *  {@link DaemonSession.engine}). */
export interface SessionEngineBinding {
  /** The engine's durable label, once the session layer started or
   *  re-attached it in this daemon's life. */
  readonly label?: string
  /** The listener the session layer minted for the engine, when it has one. */
  readonly address?: string
  /** The binding-journal namespace of the family that reported `facts`. */
  readonly namespace?: string
  /** The family's last reported binding facts. */
  readonly facts?: { readonly sessionId: SessionId }
}

/** The size a screen is born at when nothing applied one yet. */
const DEFAULT_MODEL_SIZE = { cols: 80, rows: 24 } as const

export interface DaemonSessionInit {
  sessionId: SessionId
  /** The primary durable label, when an authoritative source set one. */
  label?: string
}

/**
 * Client-terminal policy for a server-family session (POD-4505): what the
 * native-client relay remembers between calls. Lives ON the entry so the
 * relay holds no per-session map; `watched`/`clientLabel` alongside it are
 * the pre-existing shared fields. `kind` stays a string so this layer takes
 * no harness dependency; the relay narrows it at its one use.
 */
export interface ClientTerminalPolicy {
  /** Durable label of this session's client master. Mirrored onto the entry's
   *  `clientLabel`; read here so teardown still names the master after the
   *  policy is retired. */
  label: string
  kind: string
  /** In-flight start, so two concurrent attaches produce ONE client. */
  starting?: Promise<Terminal>
  /** The one Native generation allowed to accept input, plus what arrived
   *  while its process was starting. Replaced on every start. */
  generation?: { acceptingInput: boolean; pendingInput: Uint8Array[]; pendingBytes: number }
  /** Old-server compatibility: the parked master owes a ring repaint on return. */
  replayRequired?: boolean
  /** The next client continues the same surface: no scrollback-clear anchor. */
  preserveReplayOnRelaunch?: boolean
}

/**
 * THE ENGINE §4.8 KEPT ALIVE (POD-4490): a driver family reported
 * `EngineBindUnrecoverable` — the engine process is up, its protocol channel
 * is dead, and the family deliberately kept the process (never silently
 * orphaned, never quietly reaped) with the journal untouched.
 *
 * What is recorded here is the ERROR'S IDENTITY — the session, the address the
 * engine answers on, and the loopback credential where the transport has one —
 * so a later adopt-or-reap pass can find the survivor without guessing. The
 * secret rides the record, never the message and never the log: the surfaced
 * failure names the address, the credential stays in this field.
 */
export interface KeptEngineRecord {
  /** Where the live-but-undriveable engine answers (the error's address). */
  readonly address: string
  /** Fresh bind or adopt rebind: which surface went out with this record. */
  readonly during: 'launch' | 'adopt'
  /** Loopback credential, when the transport has one. Never logged. */
  readonly secret?: string
  /** When the lifecycle owner recorded it. */
  readonly at: string
}

/** What `DaemonSession.bindFailed` needs beyond the error itself. */
export interface BindFailureInput {
  /**
   * A PRIOR DRIVER'S queue, when one exists to drain — the `OnQueueAbandoned`
   * input minus the session id, reported through the same durable frame the
   * families' own `reportQueueAbandonment` emits.
   *
   * ABSENT IS THE COMMON CASE, and absent is correct, not a gap. Custody of a
   * turn lives exactly one place at a time: an unbound send is REFUSED, never
   * queued (`sendRuntimeTurn` answers `not_running` with no
   * handle), so a session no driver ever held has nothing to invalidate — and
   * reporting abandonment there would manufacture dead-letter rows for turns
   * the server still legitimately owns and may still deliver. Where a prior
   * driver holds queued turns its own teardown/displacement reports them
   * through the same port; this daemon never takes custody by inventing ids.
   */
  readonly abandoned?: {
    readonly turns: readonly AbandonedQueuedTurn[]
    readonly reason: QueueDrainAbandonedReason
  }
  /** Harness name for the abandonment log line (the `family` queue-report.ts logs). */
  readonly family: string
}

/** The wire the bind-failure report leaves on. */
export interface BindFailurePorts {
  send(msg: DaemonMessage): void
}

/** What `DaemonSession.bindFailed` did, stated so callers skip their own fallbacks. */
export interface BindFailureReport {
  /** `spawnError` (fresh) or `reattachFailed` (adopt) went out. Always true. */
  readonly surfaced: true
  /** A `runtimeQueueDrainAbandoned` frame went out: false when no turn id existed. */
  readonly abandonmentReported: boolean
  /** The kept engine was recorded from the error identity: false with no address. */
  readonly engineRecorded: boolean
}

export class DaemonSession {
  readonly sessionId: SessionId
  /**
   * Primary durable label — the process identity, set only from authoritative
   * sources (spawn/reattach/steal frames, wireBridge). NEVER a default: a
   * stamped default would trip the reattach identity guard for a session this
   * daemon never owned. Readers fall back to the daemon's label function.
   */
  label: string | undefined
  /**
   * Client-TUI label (`podium-<token>-attach-<id>`), once a native client was
   * opened for a server-family session. Never contains the session's own
   * label: memory attribution walks `/proc` by label substring, so a suffix
   * shape would bill the whole client TUI as the agent's memory.
   */
  clientLabel: string | undefined = undefined
  /**
   * Bumped every time the terminal is parked or dropped. Lets in-flight async
   * work (a spawn racing a close, a reattach racing a reattach) detect it lost.
   */
  epoch = 0
  /**
   * Whether a viewer currently renders this session. Drives the warm-TTL
   * policy: watched is not idle, and a watched terminal is never reclaimed
   * under pressure.
   */
  watched = false
  /**
   * The §4.8 survivor, when a bind failure kept one: the error's identity
   * (address, credential, phase), recorded so a later adopt-or-reap pass can
   * find the engine the family deliberately left running. Set only by
   * {@link DaemonSession.bindFailed}; `undefined` is the common case (bound
   * sessions, and failures that name no address, record nothing).
   */
  keptEngine: KeptEngineRecord | undefined = undefined

  /** The client-terminal policy, while a native client is attached, parked
   *  warm, or starting. Undefined otherwise. */
  client: ClientTerminalPolicy | undefined = undefined
  /** Whether Native is requested (admission: a stream descriptor alone grants no input). */
  nativeRequested = false
  /** Survives server socket changes, and dies with this native session. */
  readonly inputReceipts = new TerminalInputReceipts()
  /** In-flight attach/release transition, so concurrent reconciles produce ONE. */
  nativeTransition: Promise<void> | undefined = undefined
  /** Transient refusals spent (POD-2489); undefined = nothing owed. */
  nativeRetryCount: number | undefined = undefined
  /**
   * The agent state this daemon folded from the session's runtime stream, with
   * its turn marker (POD-6397): what a turn-scoped interrupt is checked
   * against. Undefined until the first state event.
   */
  turnState: AgentRuntimeState | undefined = undefined

  /**
   * THE SESSION'S DRIVER (POD-4512, layers §1b / spec §4.6): the ONE live
   * driver handle for this session, replacing the machine runtime's
   * per-session handle index. Set when the session binds (terminal register,
   * headless register, server-family launch/resume/adopt — the family writes
   * it through `session/driver-slots.ts`); undefined while unbound or after
   * teardown.
   * Never shared between two entries — one handle, one slot — which is the
   * ownership fact the keyed map used to carry.
   */
  driver: AgentSessionHandle | undefined = undefined

  /**
   * THE SESSION-PINNED HARNESS CONTEXT (POD-6533): the installation, account
   * environment and folders this session's harness runs under, built once when
   * the session was spawned (`session-harness-context.ts`). Daemon memory only:
   * a restarted daemon rebuilds it on reattach from the installation the
   * session's row in the install ledger records (managed installs §6.2).
   * Undefined for a plain shell or login pane.
   */
  harnessContext: HarnessContext | undefined = undefined

  /**
   * THE ORDER THIS DAEMON IS CARRYING OUT (POD-5814, POD-5841): the server's
   * spawn or reattach frame, held from its arrival until the session is
   * announced. The driver launches from the SessionSpec a spawn became, or
   * adopts from the binding a reattach names, and never sees this; the HOST
   * reads its own facts here — the PTY's size, the observation lease, draft
   * sync, a degraded driver request — so none of them has to ride the contract.
   */
  order:
    | {
        frame: Extract<ControlMessage, { type: 'spawn' | 'reattach' }>
        requestedDriverId?: string
      }
    | undefined = undefined

  /**
   * THE SESSION'S ENGINE BINDING (spec §4.8, layers §1b): the address the
   * session layer minted for its engine, and the binding facts the family
   * last reported. Written only by `SessionEngineScope` (`session/engines.ts`)
   * — the family reports through its owner view and never holds this. The
   * durable copy under the state dir is what a restarted daemon adopts from;
   * this is the live one.
   */
  engine: SessionEngineBinding | undefined = undefined

  /**
   * THE §4.8 ENGINE POLICY (spec §4.8 steps 2–6): the per-session half of
   * engine ownership lives here — the kept-engine record and `bindFailed`
   * below. The process acts themselves (spawn, re-attach, probe, reap) live
   * on the session layer's daemon-wide `SessionEngineScope`
   * (`session/engines.ts`), handed to the families directly by the
   * composition root. The entry holds no scope and exposes no engine verb:
   * a forwarding delegate would add a hop and no decision.
   */

  /**
   * THE FOREIGN-WRITE COUNTER (POD-4888, spec §5.3): every write into this
   * session's terminal that is not a typing message's own, and every moment
   * this daemon was not its only writer. Lives here, not on the Terminal, so it
   * survives park and reattach; each Terminal attached for this entry feeds it
   * from its write call. Dies with the entry (and the daemon): a message whose
   * typing mark is gone gets no order credit.
   */
  readonly foreignWrites = new ForeignWriteCounter()

  private screenState: TerminalScreen | undefined = undefined

  /**
   * THE ONE LIVE SURFACE (layers §1b): exactly one Terminal per session at a
   * time, because the terminal stream is keyed by session id. Private so the
   * rule is the entry's, not each caller's: a Terminal enters only through
   * {@link DaemonSession.replaceTerminal}, which parks any predecessor, and
   * leaves only through {@link DaemonSession.park} or
   * {@link DaemonSession.dropTerminal}, which park what they remove.
   */
  private terminalSlot: Terminal | undefined = undefined

  constructor(init: DaemonSessionInit) {
    this.sessionId = init.sessionId
    this.label = init.label
  }

  /** The process identity: the owned label, else the daemon's default for the id. */
  labeled(labelFor: (sessionId: SessionId) => string): string {
    return this.label ?? labelFor(this.sessionId)
  }

  /** The ONE live surface. Set while attached; undefined while parked. */
  get terminal(): Terminal | undefined {
    return this.terminalSlot
  }

  /** Whether a live surface is attached right now. */
  get attached(): boolean {
    return this.terminalSlot !== undefined
  }

  /**
   * Hold `next` as this session's one Terminal. A predecessor still in the
   * slot is PARKED here — detached and unwired — so two surfaces never both
   * feed the session's frames or take its input, whichever caller lost a
   * race (a reattach and an adopting spawn both wiring the same label).
   * Returns the parked predecessor, if there was one.
   */
  replaceTerminal(next: Terminal): Terminal | undefined {
    const previous = this.terminalSlot
    if (previous === next) return undefined
    if (previous) {
      log.warn('a second Terminal replaced the live one; parking the old one', {
        sessionId: this.sessionId,
        replaced: previous.kind,
        by: next.kind,
      })
      this.park()
    }
    this.terminalSlot = next
    return previous
  }

  /**
   * The Terminal's own attachment ended (its exit path). It is parked either
   * way — unwired and settled — and it leaves the slot only if it still holds
   * it: a Terminal that already lost the slot must not clear its successor.
   * Returns whether it held the slot.
   */
  dropTerminal(gone: Terminal): boolean {
    if (this.terminalSlot !== gone) {
      gone.park()
      return false
    }
    this.park()
    return true
  }

  /** This session's screen, creating it at the default size on first use. */
  screen(): TerminalScreen {
    let screen = this.screenState
    if (!screen) {
      screen = new TerminalScreen({ cols: DEFAULT_MODEL_SIZE.cols, rows: DEFAULT_MODEL_SIZE.rows })
      this.screenState = screen
    }
    return screen
  }

  /** The screen when one was already created, without creating it. */
  peekScreen(): TerminalScreen | undefined {
    return this.screenState
  }

  /**
   * PARK: drop the Terminal, keep the process. The attachment detaches (the
   * master and its program survive), while the labels, the screen, the held
   * resize stay — resume rebuilds a Terminal over the
   * same process. Returns the dropped Terminal, if there was one.
   */
  park(): Terminal | undefined {
    const live = this.terminalSlot
    this.terminalSlot = undefined
    this.epoch += 1
    live?.park()
    return live
  }

  /**
   * The terminal went away with the program (bridge-exit path): the screen
   * died with it. A restart rebuilds approximately. Parked sessions keep
   * theirs — only the terminal-going-away path calls this.
   */
  dropScreen(): void {
    try {
      this.screenState?.dispose()
    } catch {
      // Disposal is best-effort bookkeeping on a teardown path.
    }
    this.screenState = undefined
  }

  /**
   * Take the screen out of the session without disposing it: the caller owns
   * it from here (POD-7760: the last screen of an end is read from it once the
   * end is known to be real, then disposed).
   */
  takeScreen(): TerminalScreen | undefined {
    const screen = this.screenState
    this.screenState = undefined
    return screen
  }

  /** The session is going away: drop the surface and forget per-session state. */
  clear(): void {
    this.park()
    this.dropScreen()
    this.clientLabel = undefined
    this.client = undefined
    this.keptEngine = undefined
    this.engine = undefined
    this.nativeRequested = false
    this.nativeRetryCount = undefined
    // LAST, in the §4.8 step 6 order: the handle's own teardown runs against a
    // caller-held reference (stopSessionProcessOnce reads it before parking),
    // so forgetting the slot here cannot strand a teardown — it only stops a
    // later lookup from reaching a dead handle.
    this.driver = undefined
  }

  /**
   * THE §4.8 BIND-FAILURE ARM (POD-4490, spec §4.8 step 4): a driver family
   * reported `EngineBindUnrecoverable` — engine up, protocol dead, process
   * KEPT with the journal untouched. The lifecycle owner does three things:
   *
   * (a) INVALIDATE PENDING TURNS, when a prior driver's queue exists to
   * drain. The entries go out as a `runtimeQueueDrainAbandoned` frame — the
   * same durable, at-least-once receipt correction the families' own
   * `reportQueueAbandonment` emits, through the same `send` (the daemon's
   * outbox fsyncs it before it returns), with the same rules: turns with no
   * caller-supplied id are logged but not framed (a report naming nothing
   * corrects nothing; a synthetic id would correct a row that does not
   * exist), and no entries means no frame at all. See `BindFailureInput`
   * for why absent is correct rather than a gap.
   *
   * (b) RECORD THE KEPT ENGINE from the error identity (address, credential,
   * phase) on {@link DaemonSession.keptEngine}, so a later in-daemon pass
   * can adopt-or-reap the survivor instead of rediscovering it. Failures that
   * name no address record nothing: there is no survivor to find. Survives
   * the daemon's life, not a restart — cross-restart adoption still relies on
   * whatever the family journalled at launch.
   *
   * (c) SURFACE THE FAILURE on the frame the UI already renders: `spawnError`
   * for a fresh bind, `reattachFailed` for an adopt rebind (the fresh/adopt
   * split `engine-supervision.ts` documents). The message is the error's own —
   * it names the session, the phase and the address, and never the secret.
   *
   * THE LOG COMES FIRST, AND THAT ORDER IS LOAD-BEARING (the rule
   * `queue-report.ts` pins): `send` can throw (ENOSPC, a reportId collision),
   * and the only thing that makes a lost report recoverable is that the
   * abandonment was already said out loud. Do not move it below `send`.
   */
  bindFailed(
    error: EngineBindUnrecoverable,
    input: BindFailureInput,
    ports: BindFailurePorts,
  ): BindFailureReport {
    const turns = input.abandoned ? [...input.abandoned.turns] : []
    const turnIds = turns.flatMap((turn) => (turn.input.id ? [turn.input.id] : []))
    if (input.abandoned) {
      log.warn('queued turns were never delivered', {
        family: input.family,
        sessionId: this.sessionId,
        reason: input.abandoned.reason,
        turns: turns.length,
        turnIds,
        ...(turnIds.length === turns.length ? {} : { unattributed: turns.length - turnIds.length }),
      })
    } else {
      log.warn('engine is up but its protocol did not bind; keeping the engine', {
        sessionId: this.sessionId,
        family: input.family,
        during: error.during,
        ...(error.address ? { address: error.address } : {}),
      })
    }
    let abandonmentReported = false
    if (input.abandoned && turnIds.length > 0) {
      ports.send({
        type: 'runtimeQueueDrainAbandoned',
        reportId: randomUUID(),
        sessionId: this.sessionId,
        turnIds,
        reason: input.abandoned.reason,
      })
      abandonmentReported = true
    }
    let engineRecorded = false
    if (error.address) {
      this.keptEngine = {
        address: error.address,
        during: error.during,
        ...(error.secret !== undefined ? { secret: error.secret } : {}),
        at: new Date().toISOString(),
      }
      engineRecorded = true
    }
    if (error.during === 'adopt') {
      ports.send({ type: 'reattachFailed', sessionId: this.sessionId, reason: error.message })
    } else {
      ports.send({ type: 'spawnError', sessionId: this.sessionId, message: error.message })
    }
    return { surfaced: true, abandonmentReported, engineRecorded }
  }
}
