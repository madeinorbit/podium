/**
 * THE HIBERNATION DECIDER (POD-7681; ADR 15 D1, D4). The daemon decides by itself which idle
 * sessions on its machine to park or retire, from the workspace's policy (the `hibernation`
 * setting), each session's slow facts (the `hibernation-session` setting) and what the daemon
 * itself knows (activity, agent state, readiness, viewers).
 *
 * The rules are the server's sweep, moved unchanged (`HostsService.maybeAutoHibernate` before
 * POD-7681), one pass per local sample:
 *
 * - R1 memory: host memory over the policy's line, or the sessions stalling on memory. Client
 *   terminals nobody watches are reclaimed INSTEAD of a park when there are any; otherwise the
 *   best candidate is parked. One park per cooldown window.
 * - R2 load: load per core over the policy's line; the best candidate is parked, once per window.
 * - R3 shells: every running shell goes through the shell lifetime table (rows 1–9), one action
 *   per pass, the longest quiet first.
 * - R4 attach TUIs: the table's warm-park row closes an unwatched client terminal; the session
 *   itself is untouched.
 * - R5 backstop: a session quiet past the policy's backstop is parked (an idle agent, even with
 *   work left after its turn) or goes through the table's last-resort row (a shell). A session an
 *   automation wakes later is spared.
 * - R6 count: while more idle sessions run than the policy's target, the best candidate is parked,
 *   rate-limited by a token bucket (4 at once, then 4 a minute). What cannot be met is the
 *   sample's `idleCapUnmet`.
 * - R7–R13 the candidate rules: idle with no work left (or unknown and fully quiet past
 *   max(idleMinutes, 4 h)), idle past `idleMinutes`, output quiet a minute for a terminal-backed
 *   session, a resume reference, ready to park (`readiness.ts`, which replaces the server's
 *   terminal proof), ordered closed issue first, then no issue, then open, then the longest idle.
 *
 * What moved with them: `issue` orders the candidates only; `wakeAt` spares a session from the
 * backstop only; `heldByDevice` feeds only the shell table (rows 5, 6 and 8). A session with
 * `childrenRunning` is never parked or retired.
 *
 * MEMORY. The cooldown, the token bucket and the one-shot logs and orders: lost on a restart,
 * which starts with a fresh window, as a server restart did.
 */

import type { DriverFamily } from '@podium/harness'
import { createLogger } from '@podium/logger'
import {
  type AgentState,
  buildShellLifetimeInputs,
  decideShellLifetime,
  type HibernationPolicy,
  type SessionId,
  type ShellLifetimeDecision,
  shellQuietMs,
  stillAtWork,
} from '@podium/model'
import { ATTACH_TUI_WARM_TTL_MS } from '@podium/protocol'
import type { ParkReason } from '@podium/protocol/daemon'

const log = createLogger('daemon:hibernation')

export const MEMORY_HIBERNATE_COOLDOWN_MS = 60_000
export const OUTPUT_QUIET_MS = 60_000
// Four immediately, then four/minute: conservative enough to avoid a kill
// cascade, but a 49-session overage converges in about 12 minutes rather than an hour.
export const COUNT_HIBERNATE_BURST = 4
export const COUNT_HIBERNATE_REFILL_MS = 15_000
/** Floor on the quiet window before an unobserved session counts toward the
 *  idle-live cap and may become parkable (POD-565). 4 h is long on purpose:
 *  absence of a phase signal means we genuinely do not know, and the cost of
 *  being wrong is killing a working agent. */
export const UNKNOWN_PHASE_MIN_QUIET_MS = 4 * 60 * 60_000
/**
 * How much stall time makes the sessions slice "the pressure" (POD-2413).
 *
 * PSI `full avg10` in percent: every runnable session task blocked on memory at
 * once, a tenth of the time. `some` was measured stalling 40 of 114 samples
 * during an ordinary typecheck — that is a busy build, not a shortage — so the
 * signal is `full`, where a tenth is already a workload that cannot proceed.
 */
export const SESSIONS_STALL_PCT = 10

/** One running session as the decider reads it: what the daemon knows and the server's facts. */
export interface DeciderSession {
  sessionId: SessionId
  /** Distinguishes shells (no observer, no resume) from harness agents. */
  agentKind: string
  /** Whether a person ever typed into the session. */
  hasInput: boolean
  /** The parking fact `heldByDevice`: a device shows or is attached to it. */
  heldByTab: boolean
  /** Whether a viewer renders it in native mode right now (`sessionPriority.nativeView`). */
  watched: boolean
  /** Login panes are kept until exit; a bound server-family session is an attach TUI. */
  purpose: 'shell' | 'login' | 'attach-tui'
  /** When a device last held it; undefined = never seen held here (disables row 6). */
  lastHeldAtMs: number | undefined
  /** When native view last went away; undefined disables the attach-TUI warm-park row. */
  lastUnwatchedAtMs?: number | undefined
  resume?: { kind: string; value: string } | undefined
  agentState?: AgentState | undefined
  /** ISO: the last start or wake, or the last agent-state change. */
  lastActiveAt: string
  lastResumedAtMs: number
  lastInputAtMs: number
  lastOutputAtMs: number
  /** The bound driver's family; absent reads as "assume a terminal". */
  driverFamily?: DriverFamily | undefined
  /** The session's issue is closed (finished or deleted); absent when it has none. ORDERING ONLY. */
  issueClosed?: boolean | undefined
  /** When an automation next wakes the session (ms), or undefined. Spares it from the backstop. */
  wakeAtMs?: number | undefined
  /** A session this one started runs: never parked or retired. */
  childrenRunning: boolean
}

/** The host numbers one pass reads. */
export interface DeciderSample {
  readonly hostname: string
  readonly memory: { readonly totalBytes: number; readonly availableBytes: number }
  readonly load?: { readonly one: number; readonly cpuCount: number } | undefined
  readonly sessionsMemory?: { readonly stalledPct?: number | undefined } | undefined
  /** Client terminals nobody watches, which can be given back without parking anything. */
  readonly reclaimableAttachments: number
}

export interface DeciderPorts {
  /** The running sessions on this machine. Read again after every action. */
  sessions(): readonly DeciderSession[]
  /** The sessions among these that are ready to park now (`readiness.ts`). */
  readyToPark(sessionIds: readonly SessionId[], backstop: boolean): ReadonlySet<SessionId>
  /** Park the session: end its process, keep its row and conversation. */
  park(sessionId: SessionId, because: ParkReason, detail?: string): Promise<boolean>
  /** Retire a shell: end its process and remove its row. */
  retire(sessionId: SessionId, because: ParkReason, detail?: string): Promise<boolean>
  /** Close one session's client terminal (the warm-park row). */
  closeClientTerminal(sessionId: SessionId): void
  /** Close every client terminal nobody watches (memory pressure). */
  reclaimUnwatched(): void
}

interface CountHibernateBudget {
  tokens: number
  lastRefillMs: number
}

export class HibernationDecider {
  private lastAutoHibernateMs = 0
  private countBudget: CountHibernateBudget | undefined
  private lastCapUnmet: string | undefined
  /** Attach-TUI sessions already ordered closed: one close per unwatched window. */
  private readonly attachTuiParkOrdered = new Set<SessionId>()
  /** Dedup key for the unobserved-quiet log line (POD-565 step 1). */
  private lastUnobservedCount: number | undefined
  private waitingLogged = new Set<SessionId>()
  private readonly notReadyLogged = new Set<string>()

  constructor(private readonly ports: DeciderPorts) {}

  /**
   * One pass over the machine's sessions. Returns the idle sessions over the policy's target that
   * no rule can park (the sample's `idleCapUnmet`), or undefined.
   */
  async pass(
    cfg: HibernationPolicy,
    sample: DeciderSample,
    now: number,
  ): Promise<number | undefined> {
    if (!cfg.enabled) {
      this.lastCapUnmet = undefined
      this.lastUnobservedCount = undefined
      this.waitingLogged.clear()
      return undefined
    }
    const failed = new Set<string>()
    const m = sample.memory
    const usedPct =
      m.totalBytes > 0 ? ((m.totalBytes - m.availableBytes) / m.totalBytes) * 100 : undefined
    // SESSION PRESSURE, WHICH THE HOST NUMBER CANNOT SEE (POD-2413): stall time, not bytes. An
    // OR, not a replacement: a host genuinely out of memory still reclaims.
    const sessions = sample.sessionsMemory
    const sessionsStalling =
      sessions?.stalledPct !== undefined && sessions.stalledPct >= SESSIONS_STALL_PCT
    const memoryReady =
      ((usedPct !== undefined && usedPct >= cfg.memoryPct) || sessionsStalling) &&
      now - this.lastAutoHibernateMs >= MEMORY_HIBERNATE_COOLDOWN_MS

    if (memoryReady) {
      // ATTACHMENTS FIRST, AND NOT AS A PREFERENCE (spec §5): a warm terminal nobody watches is
      // given back INSTEAD of a park; the next pass re-reads real memory. It spends the cooldown.
      if (sample.reclaimableAttachments > 0) {
        this.ports.reclaimUnwatched()
        this.lastAutoHibernateMs = now
        log.info('memory pressure — reclaiming client terminals before parking anything', {
          hostname: sample.hostname,
          usedPct,
          thresholdPct: cfg.memoryPct,
          sessionsStallPct: sessions?.stalledPct,
          attachments: sample.reclaimableAttachments,
        })
      } else {
        while (true) {
          const target = this.eligibleCandidates(
            cfg.idleMinutes,
            now,
            failed,
            cfg.idleShellMinutes,
          )[0]
          if (!target) break
          if (!(await this.tryHibernateCandidate(target, 'memory', failed))) continue
          this.lastAutoHibernateMs = now
          log.info('memory pressure — hibernating an idle session', {
            hostname: sample.hostname,
            usedPct,
            thresholdPct: cfg.memoryPct,
            sessionId: target.sessionId,
          })
          break
        }
      }
    }

    // Load uses load1 (not load5): a day-long pin leaves load5 high long after the fleet
    // drains. loadPerCore null = off. Re-read the shared cooldown so dual pressure parks once.
    const load = sample.load
    const loadPerCore = load && load.cpuCount > 0 ? load.one / load.cpuCount : undefined
    const loadReady =
      cfg.loadPerCore !== null &&
      loadPerCore !== undefined &&
      loadPerCore >= cfg.loadPerCore &&
      now - this.lastAutoHibernateMs >= MEMORY_HIBERNATE_COOLDOWN_MS

    if (loadReady) {
      while (true) {
        const target = this.eligibleCandidates(
          cfg.idleMinutes,
          now,
          failed,
          cfg.idleShellMinutes,
        )[0]
        if (!target) break
        if (!(await this.tryHibernateCandidate(target, 'load', failed))) continue
        this.lastAutoHibernateMs = now
        log.info('load pressure — hibernating an idle session', {
          hostname: sample.hostname,
          loadPerCore,
          thresholdPerCore: cfg.loadPerCore,
          sessionId: target.sessionId,
        })
        break
      }
    }

    await this.applyShellIdlePressure(cfg.idleShellMinutes, cfg.backstopMinutes, now, failed)
    this.applyAttachTuiPressure(now)
    if (cfg.backstopMinutes !== null) {
      await this.applyIdleBackstop(cfg.backstopMinutes, cfg.idleShellMinutes, now, failed)
    }
    this.reportQuietSessions(cfg.idleMinutes, now, cfg.idleShellMinutes)

    if (cfg.maxIdleSessions === null) {
      this.lastCapUnmet = undefined
      return undefined
    }
    return await this.applyCountPressure(
      cfg.idleMinutes,
      cfg.maxIdleSessions,
      now,
      failed,
      cfg.idleShellMinutes,
    )
  }

  private live(): DeciderSession[] {
    return [...this.ports.sessions()]
  }

  /** Every automatic agent park needs a resume reference and readiness, checked again here. */
  private async tryHibernateCandidate(
    target: DeciderSession,
    because: ParkReason,
    failed: Set<string>,
  ): Promise<boolean> {
    if (!target.resume || target.childrenRunning) {
      failed.add(target.sessionId)
      return false
    }
    if (!this.ports.readyToPark([target.sessionId], because === 'backstop').has(target.sessionId)) {
      failed.add(target.sessionId)
      return false
    }
    if (!(await this.ports.park(target.sessionId, because))) {
      failed.add(target.sessionId)
      return false
    }
    return true
  }

  private async applyCountPressure(
    idleMinutes: number,
    targetCount: number,
    now: number,
    failed: Set<string>,
    idleShellMinutes: number | null,
  ): Promise<number | undefined> {
    const budget = this.countBudgetFor(now)
    while (true) {
      // Re-read after every success: the target is convergence rather than a snapshot batch.
      const idleLive = this.idleLiveSessions(idleMinutes, now, idleShellMinutes)
      const overage = idleLive.length - targetCount
      if (overage <= 0) {
        this.lastCapUnmet = undefined
        return undefined
      }
      const candidates = this.eligibleCandidates(idleMinutes, now, failed, idleShellMinutes)
      if (candidates.length === 0) {
        this.reportCapUnmet(targetCount, overage)
        return overage
      }
      // Eligible work remains, so the target is merely rate-limited rather than blocked by
      // protected sessions. A later pass continues convergence.
      if (budget.tokens === 0) {
        this.lastCapUnmet = undefined
        return undefined
      }
      const target = candidates[0]
      if (!target) return undefined
      if (!(await this.tryHibernateCandidate(target, 'count', failed))) continue
      budget.tokens -= 1
      log.info('idle-session target exceeded — hibernating an idle session', {
        targetCount,
        sessionId: target.sessionId,
      })
    }
  }

  /**
   * THE SHELL POLICY'S REAPER TRIGGER (POD-4435): every running shell goes through the shell
   * lifetime table — ownership and use decide, not a quiet-time timer. One action per pass, the
   * longest quiet first. Failures are recorded and skipped within the pass.
   */
  private async applyShellIdlePressure(
    idleShellMinutes: number | null,
    backstopMinutes: number | null,
    now: number,
    failed: Set<string>,
  ): Promise<void> {
    const live = this.live()
      .filter((session) => session.agentKind === 'shell' && !failed.has(session.sessionId))
      .sort((a, b) => quietSinceMs(a) - quietSinceMs(b))
    for (const session of live) {
      const decision = this.decideForShell(session, idleShellMinutes, backstopMinutes, now)
      if (decision.verdict === 'keep') continue
      if (!(await this.actOnShell(session, decision, failed))) continue
      log.info(
        decision.verdict === 'kill'
          ? 'shell lifetime policy — retiring a shell session'
          : 'shell lifetime policy — parking a shell session',
        { sessionId: session.sessionId, reason: decision.reason },
      )
      return
    }
  }

  /** One shell's table inputs, shared by the reaper and the backstop so they cannot disagree. */
  private decideForShell(
    session: DeciderSession,
    idleShellMinutes: number | null,
    backstopMinutes: number | null,
    now: number,
  ): ShellLifetimeDecision {
    return decideShellLifetime(
      buildShellLifetimeInputs({
        purpose: session.purpose,
        hasInput: session.hasInput,
        heldByTab: session.heldByTab,
        watched: session.watched,
        lastTabReleased: false,
        issueClosed: session.issueClosed === true,
        // The reaper never sees a freed worktree: freeing goes through stop, which parks first.
        worktreeFreed: false,
        quietMs: shellQuietMs(now, {
          finalActivityAt: session.lastActiveAt,
          lastResumedAtMs: session.lastResumedAtMs,
          lastInputAtMs: session.lastInputAtMs,
          lastOutputAtMs: session.lastOutputAtMs,
        }),
        unheldMs:
          session.lastHeldAtMs === undefined ? undefined : Math.max(0, now - session.lastHeldAtMs),
        backstopMs: backstopMinutes === null ? undefined : backstopMinutes * 60_000,
        idleGraceMs: idleShellMinutes === null ? undefined : idleShellMinutes * 60_000,
      }),
    )
  }

  /** Park or retire one shell as the table said. */
  private async actOnShell(
    session: DeciderSession,
    decision: ShellLifetimeDecision,
    failed: Set<string>,
  ): Promise<boolean> {
    if (session.childrenRunning) {
      failed.add(session.sessionId)
      return false
    }
    const because = shellReason(decision)
    const ok =
      decision.verdict === 'kill'
        ? await this.ports.retire(session.sessionId, because, decision.reason)
        : await this.ports.park(session.sessionId, because, decision.reason)
    if (!ok) failed.add(session.sessionId)
    return ok
  }

  /**
   * THE ATTACH-TUI WARM-PARK TRIGGER (POD-4524): row 4 of the table. A verdict closes the
   * session's client terminal, never the session: this trigger owns the viewer convenience.
   */
  private applyAttachTuiPressure(now: number): void {
    const live = this.live()
      .filter((session) => session.purpose === 'attach-tui')
      .sort(
        (a, b) =>
          (a.lastUnwatchedAtMs ?? Number.POSITIVE_INFINITY) -
          (b.lastUnwatchedAtMs ?? Number.POSITIVE_INFINITY),
      )
    const liveIds = new Set(live.map((session) => session.sessionId))
    for (const ordered of [...this.attachTuiParkOrdered]) {
      if (!liveIds.has(ordered)) this.attachTuiParkOrdered.delete(ordered)
    }
    for (const session of live) {
      // Watched again: a fresh warm window starts on the next unwatch.
      if (session.watched) {
        this.attachTuiParkOrdered.delete(session.sessionId)
        continue
      }
      if (this.attachTuiParkOrdered.has(session.sessionId)) continue
      const decision = decideForAttachTui(session, now)
      if (decision.verdict === 'keep') continue
      this.ports.closeClientTerminal(session.sessionId)
      this.attachTuiParkOrdered.add(session.sessionId)
      log.info('attach-TUI lifetime policy — closing an unwatched client terminal', {
        sessionId: session.sessionId,
        reason: decision.reason,
      })
    }
  }

  /** The backstop selects old sessions but cannot waive an agent's readiness. */
  private async applyIdleBackstop(
    backstopMinutes: number,
    idleShellMinutes: number | null,
    now: number,
    failed: Set<string>,
  ): Promise<void> {
    const cutoff = now - backstopMinutes * 60_000
    const gated = this.live().filter((session) => {
      if (failed.has(session.sessionId)) return false
      if (session.purpose === 'login') return false
      if (quietSinceMs(session) > cutoff) return false
      // An automation wakes it later: the backstop spares it.
      if (session.wakeAtMs !== undefined && session.wakeAtMs > now) return false
      if (session.agentKind === 'shell') return true
      if (!session.resume) return false
      if (session.agentState?.state !== 'idle' && !isUnobserved(session)) return false
      if (
        isUnobserved(session) &&
        !isFullyQuietFor(session, unknownQuietWindowMs(backstopMinutes), now)
      )
        return false
      return true
    })
    const ready = this.ports.readyToPark(
      gated.filter((session) => session.agentKind !== 'shell').map((s) => s.sessionId),
      true,
    )
    const targets = gated
      .filter((session) => session.agentKind === 'shell' || ready.has(session.sessionId))
      .sort((a, b) => quietSinceMs(a) - quietSinceMs(b))
    for (const target of targets) {
      if (target.agentKind === 'shell') {
        const decision = this.decideForShell(target, idleShellMinutes, backstopMinutes, now)
        if (decision.verdict === 'keep') return
        if (!(await this.actOnShell(target, decision, failed))) return
        log.info('idle backstop reached — retiring a shell session', {
          backstopMinutes,
          sessionId: target.sessionId,
          reason: decision.reason,
        })
        return
      }
      // One that must keep running does not hold back the next: it is the oldest at every pass.
      if (!(await this.tryHibernateCandidate(target, 'backstop', failed))) continue
      log.info('idle backstop reached — parking a session', {
        backstopMinutes,
        sessionId: target.sessionId,
      })
      return
    }
  }

  /**
   * Idle-live set for the `maxIdleSessions` target: idle with nothing running, blocked, and
   * unobserved sessions fully quiet past max(idleMinutes, 4 h) that some active policy could park.
   */
  private idleLiveSessions(
    idleMinutes: number,
    now: number,
    idleShellMinutes: number | null,
  ): DeciderSession[] {
    const unknownQuietMs = unknownQuietWindowMs(idleMinutes)
    return this.live().filter((session) => {
      const state = session.agentState
      if (state && stillAtWork(state)) return false
      // Blocked sessions count toward the cap but are protected from parking.
      if (state?.state === 'idle' || state?.state === 'blocked') return true
      if (!isUnobserved(session)) return false
      if (!isFullyQuietFor(session, unknownQuietMs, now)) return false
      return unobservedIsParkable(session, idleShellMinutes)
    })
  }

  /** The cheap gates first, then one readiness read for the survivors. */
  private eligibleCandidates(
    idleMinutes: number,
    now: number,
    excluded: ReadonlySet<string>,
    idleShellMinutes: number | null,
  ): DeciderSession[] {
    const idleCutoff = now - idleMinutes * 60_000
    const unknownQuietMs = unknownQuietWindowMs(idleMinutes)
    const gated: { session: DeciderSession; terminal: boolean }[] = []
    for (const session of this.idleLiveSessions(idleMinutes, now, idleShellMinutes)) {
      if (excluded.has(session.sessionId)) continue
      // Shells are the table's; an agent needs a resume reference.
      if (session.agentKind === 'shell') continue
      if (session.resume === undefined) continue
      if (session.childrenRunning) continue
      if (session.agentState?.state === 'idle') {
        // THE TERMINAL-QUIET OVERLAY IS A PTY-ONLY RULE: a contract-backed session has no PTY.
        const quiet =
          effectiveIdleSinceMs(session) <= idleCutoff &&
          (isContractBacked(session) || now - session.lastOutputAtMs >= OUTPUT_QUIET_MS)
        if (!quiet) continue
        gated.push({ session, terminal: true })
        continue
      }
      // The unknown-phase floor is additional policy, never a readiness substitute.
      if (isUnobserved(session) && isFullyQuietFor(session, unknownQuietMs, now)) {
        gated.push({ session, terminal: false })
      }
    }
    const ready = this.ports.readyToPark(
      gated.map(({ session }) => session.sessionId),
      false,
    )
    const eligible: DeciderSession[] = []
    for (const { session, terminal } of gated) {
      if (ready.has(session.sessionId)) {
        if (terminal) this.notReadyLogged.delete(session.sessionId)
        eligible.push(session)
        continue
      }
      if (terminal && !this.notReadyLogged.has(session.sessionId)) {
        this.notReadyLogged.add(session.sessionId)
        log.info('auto-hibernate skipped a terminal candidate — not ready to park yet', {
          sessionId: session.sessionId,
        })
      }
    }
    return eligible.sort(
      (a, b) =>
        lifecycleTier(a) - lifecycleTier(b) || effectiveIdleSinceMs(a) - effectiveIdleSinceMs(b),
    )
  }

  private countBudgetFor(now: number): CountHibernateBudget {
    if (!this.countBudget) {
      this.countBudget = { tokens: COUNT_HIBERNATE_BURST, lastRefillMs: now }
      return this.countBudget
    }
    const budget = this.countBudget
    const refillCount = Math.max(
      0,
      Math.floor((now - budget.lastRefillMs) / COUNT_HIBERNATE_REFILL_MS),
    )
    if (refillCount > 0) {
      budget.tokens = Math.min(COUNT_HIBERNATE_BURST, budget.tokens + refillCount)
      budget.lastRefillMs += refillCount * COUNT_HIBERNATE_REFILL_MS
    }
    return budget
  }

  private reportCapUnmet(targetCount: number, overage: number): void {
    const signature = `${targetCount}:${overage}`
    if (this.lastCapUnmet === signature) return
    this.lastCapUnmet = signature
    log.info('idle-session cap unmet — protected or ineligible sessions remain', {
      overage,
      targetCount,
    })
  }

  /** Explain quiet sessions spared for background work, and the unobserved ones the cap counts. */
  private reportQuietSessions(
    idleMinutes: number,
    now: number,
    idleShellMinutes: number | null,
  ): void {
    const unknownQuietMs = unknownQuietWindowMs(idleMinutes)
    const quiet: DeciderSession[] = []
    const waiting = new Set<SessionId>()
    for (const session of this.live()) {
      if (isUnobserved(session) && isFullyQuietFor(session, unknownQuietMs, now))
        quiet.push(session)
      const { sessionId, agentState } = session
      if (agentState?.state !== 'idle' || !stillAtWork(agentState)) continue
      if (effectiveIdleSinceMs(session) > now - idleMinutes * 60_000) continue
      waiting.add(sessionId)
      if (this.waitingLogged.has(sessionId)) continue
      log.info('not parking a session: work remains after the turn', {
        sessionId,
        agents: agentState.waitingOn?.agents,
        commands: agentState.waitingOn?.commands,
        timers: agentState.waitingOn?.timers,
      })
    }
    this.waitingLogged = waiting
    const counted = quiet.filter((session) =>
      unobservedIsParkable(session, idleShellMinutes),
    ).length
    if (this.lastUnobservedCount === quiet.length) return
    this.lastUnobservedCount = quiet.length
    if (quiet.length === 0) return
    const unparkable = quiet.length - counted
    log.info('idle-session cap is counting unobserved quiet sessions (phase unknown)', {
      counted,
      quiet: quiet.length,
      quietHours: unknownQuietMs / 3_600_000,
      ...(unparkable ? { unparkable } : {}),
    })
  }
}

/** The park reason a shell table verdict reports. */
export function shellReason(decision: ShellLifetimeDecision): ParkReason {
  if (decision.reason === 'multi-day-backstop') return 'shell-backstop'
  if (decision.reason.endsWith('owner-gone')) return 'shell-owner-gone'
  return 'shell-idle'
}

/**
 * One attach TUI's table inputs: the real unwatched age against the warm TTL, and NOTHING else,
 * so only row 4 can fire.
 */
function decideForAttachTui(session: DeciderSession, now: number): ShellLifetimeDecision {
  return decideShellLifetime(
    buildShellLifetimeInputs({
      purpose: 'attach-tui',
      hasInput: true,
      heldByTab: session.heldByTab,
      watched: session.watched,
      lastTabReleased: false,
      issueClosed: false,
      worktreeFreed: false,
      quietMs: 0,
      unheldMs: undefined,
      backstopMs: undefined,
      idleGraceMs: undefined,
      unwatchedMs:
        session.lastUnwatchedAtMs === undefined
          ? undefined
          : Math.max(0, now - session.lastUnwatchedAtMs),
      warmTtlMs: ATTACH_TUI_WARM_TTL_MS,
    }),
  )
}

/** Whether some policy that is currently ON could park this unobserved session. */
function unobservedIsParkable(session: DeciderSession, idleShellMinutes: number | null): boolean {
  if (session.purpose === 'login') return false
  if (session.agentKind === 'shell') return idleShellMinutes !== null
  return session.resume !== undefined
}

/**
 * Reap finished work first (POD-568): 0 closed issue, 1 no issue, 2 open issue. STAGE ORDERS, IT
 * NEVER AUTHORIZES: it sorts sessions that already passed every gate.
 */
function lifecycleTier(session: DeciderSession): number {
  if (session.issueClosed === true) return 0
  if (session.issueClosed === undefined) return 1
  return 2
}

function effectiveIdleSinceMs(session: DeciderSession): number {
  // Any malformed timestamp is protected rather than treated as ancient.
  const timestamps = [
    Date.parse(session.lastActiveAt),
    session.lastResumedAtMs,
    session.lastInputAtMs,
  ]
  return timestamps.every(Number.isFinite) ? Math.max(...timestamps) : Number.POSITIVE_INFINITY
}

function isUnobserved(session: DeciderSession): boolean {
  const state = session.agentState?.state
  return state === undefined || state === 'unknown'
}

/** A session behind the driver contract with no PTY; unknown reads as PTY-backed. */
function isContractBacked(session: DeciderSession): boolean {
  return session.driverFamily === 'server'
}

function unknownQuietWindowMs(idleMinutes: number): number {
  return Math.max(idleMinutes * 60_000, UNKNOWN_PHASE_MIN_QUIET_MS)
}

function isFullyQuietFor(session: DeciderSession, windowMs: number, now: number): boolean {
  const since = quietSinceMs(session)
  return Number.isFinite(since) && now - since >= windowMs
}

/**
 * When the session last went quiet: PTY-backed, the max over event-time and terminal stamps;
 * contract-backed, event-time recency only (the terminal stamps never move without a PTY).
 */
function quietSinceMs(session: DeciderSession): number {
  if (!isContractBacked(session)) return fullyQuietSinceMs(session)
  const at = Date.parse(session.lastActiveAt)
  return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY
}

function fullyQuietSinceMs(session: DeciderSession): number {
  const stamps = [
    Date.parse(session.lastActiveAt),
    session.lastResumedAtMs,
    session.lastInputAtMs,
    session.lastOutputAtMs,
  ]
  return stamps.every(Number.isFinite) ? Math.max(...stamps) : Number.POSITIVE_INFINITY
}
