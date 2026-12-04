/**
 * Containment brakes 1 and 2 — extracted from
 * `MessageDeliveryService` (POD-1397).
 *
 * Two brakes, one owner, because they answer the same question with different
 * clocks: how much agent work may a message cause? Brake 1 rate-limits WAKES
 * (one per sender+target-issue per ten minutes); brake 2 caps message-triggered
 * SPAWNS (per issue, per UTC day). Without both, a pair of agents replying to
 * each other forks PTY sessions until the host dies.
 *
 * WHAT THIS OWNS, and what it deliberately does not:
 *
 *  - It owns `wakeCooldownTimers` and `spawnCount` outright. No
 *    other module holds a reference to any of them; the timers in particular
 *    never leave, which is why {@link DeliveryBrakes.dispose} can promise the
 *    process is clear of them.
 *  - It does NOT derive brake keys. A wake key is `sender|target-issue`, and
 *    resolving a session target to its issue is the delivery service's job —
 *    it holds the session→issue map. Re-deriving the key here would let the
 *    key the cooldown WRITES drift from the key the send path CHECKS, and the
 *    two are compared: an asymmetric key silently disables the brake instead of
 *    failing. Keys arrive as parameters.
 *  - It does NOT queue deliveries. When a cooldown elapses the targets that
 *    were waiting on it are handed back through `onCooldownElapsed`, and the
 *    scheduler decides what to do with them.
 */

import type { IssueId } from '@podium/model'
import type { EventsRepository } from '../../store/events'
import type { MessagesRepository } from '../../store/messages'
import { type DeliveryTarget, deliveryTargetKey } from './targets'

/** One wake per (sender, target-issue) per this window (brake 1). */
export const WAKE_COOLDOWN_MS = 10 * 60_000
/** Message-triggered spawns per issue per UTC day (brake 2). */
export const SPAWN_BUDGET_PER_DAY = 10

/**
 * Ports, all narrowed from the real collaborators rather than restated, so a
 * signature here cannot drift from the repository it stands for.
 */
export interface DeliveryBrakeDeps {
  messages: Pick<MessagesRepository, 'getWakeCooldown' | 'getWakeCooldowns' | 'claimWakeCooldown'>
  events: Pick<EventsRepository, 'listSpawnEventsOfDay'>
  now(): string
  /** A cooldown expired: these targets were waiting on it and may be retried
   *  now. Called from a timer, so it must not throw. */
  onCooldownElapsed(targets: readonly DeliveryTarget[]): void
}

export class DeliveryBrakes {
  /** One restart-recoverable wake-cooldown timer per sender+target brake key. */
  private readonly wakeCooldownTimers = new Map<
    string,
    {
      deadline: number
      timer: ReturnType<typeof setTimeout>
      targets: Map<string, DeliveryTarget>
    }
  >()
  /** message-triggered spawns per issue for the current UTC day (brake 2) — a
   *  cache over the `message.spawned` event ledger (restart-proof). */
  private readonly spawnCount = new Map<string, { day: string; count: number }>()

  constructor(private readonly deps: DeliveryBrakeDeps) {}

  private nowMs(): number {
    return Date.parse(this.deps.now())
  }

  // ---- brake 1: wake cooldown ----------------------------------------------

  /** Read the row unless this delivery pass already read it in its batch. */
  async isWakeHot(key: string, primed?: ReadonlyMap<string, number>): Promise<boolean> {
    const last = primed
      ? (primed.get(key) ?? 0)
      : Date.parse((await this.deps.messages.getWakeCooldown(key)) ?? '')
    return last > this.nowMs() - WAKE_COOLDOWN_MS
  }

  /** One snapshot, owned by ONE delivery pass, never by this brake. Reading
   *  the whole batch keeps cooldown checks bounded [POD-6174]; the guarded
   *  write still decides a wake if another process writes after this read. */
  async primeWakeCooldowns(keys: Iterable<string>): Promise<Map<string, number>> {
    const unique = [...new Set(keys)]
    const found = await this.deps.messages.getWakeCooldowns(unique)
    const primed = new Map<string, number>()
    for (const key of unique) {
      const parsed = Date.parse(found.get(key) ?? '')
      primed.set(key, Number.isFinite(parsed) ? parsed : 0)
    }
    return primed
  }

  /** Arm one timer for every queued target sharing a sender+issue cooldown key.
   *  The caller passes the durable row's time, so reconcileQueued() restores
   *  the same deadline after restart. */
  scheduleWakeRetry(key: string, target: DeliveryTarget, attemptedAt: number): void {
    const deadline = attemptedAt + WAKE_COOLDOWN_MS
    const existing = this.wakeCooldownTimers.get(key)
    if (existing && existing.deadline === deadline) {
      existing.targets.set(deliveryTargetKey(target), target)
      return
    }
    if (existing) clearTimeout(existing.timer)
    const targets = existing?.targets ?? new Map<string, DeliveryTarget>()
    targets.set(deliveryTargetKey(target), target)
    const timer = setTimeout(
      () => {
        const pending = this.wakeCooldownTimers.get(key)
        if (!pending || pending.deadline !== deadline) return
        this.wakeCooldownTimers.delete(key)
        this.deps.onCooldownElapsed([...pending.targets.values()])
      },
      Math.max(1, deadline - this.nowMs()),
    )
    timer.unref?.()
    this.wakeCooldownTimers.set(key, { deadline, timer, targets })
  }

  /** Only the caller whose guarded write commits may queueText/spawn. The
   *  attempt remains charged if that later wake fails, as before. */
  async claimWake(key: string, primed?: Map<string, number>): Promise<boolean> {
    const attemptedAt = this.deps.now()
    const cutoff = new Date(Date.parse(attemptedAt) - WAKE_COOLDOWN_MS).toISOString()
    const won = await this.deps.messages.claimWakeCooldown(key, attemptedAt, cutoff)
    // Keep only this operation's memo current. A loser must read the winner's
    // timestamp before scheduling its retry; the cold snapshot cannot tell it.
    if (won) primed?.set(key, Date.parse(attemptedAt))
    else primed?.delete(key)
    return won
  }

  // ---- brake 2: spawn budget -----------------------------------------------

  /** Today's spawn count for an issue key — in-memory cache over the durable
   *  event ledger (`message.spawned` from the wake seam, plus `agent.spawned`
   *  rows that carry `budgetIssue` — the gate's budgeted agent spawns), so a
   *  restart never resets brake 2. The cold read takes only the day's spawn
   *  events, by kind: never the log (POD-7764). */
  async spawnCountFor(key: string, day: string): Promise<number> {
    const entry = this.spawnCount.get(key)
    if (entry?.day === day) return entry.count
    let count = 0
    try {
      for (const e of await this.deps.events.listSpawnEventsOfDay(day)) {
        const p = e.payload as { spawnIssue?: string; budgetIssue?: string } | null
        // agent.spawned rows only count when budgeted (operator spawns are free).
        const k = e.kind === 'agent.spawned' ? p?.budgetIssue : (p?.spawnIssue ?? 'no-issue')
        if (k !== undefined && e.ts.slice(0, 10) === day && k === key) count++
      }
    } catch {}
    this.spawnCount.set(key, { day, count })
    return count
  }

  /** Record one consumed spawn against today's budget for this key. */
  chargeSpawn(key: string, day: string, count: number): void {
    this.spawnCount.set(key, { day, count })
  }

  /** Brake 2 for DIRECT agent spawns (`podium agent spawn`) — the gate shares
   *  the same per-issue daily budget as the spawn-on-wake seam, or a looping
   *  agent could fork-bomb the host with full PTY sessions the wake budget
   *  never sees. Consumes one unit when available. */
  async takeSpawnBudget(issueId: IssueId | null): Promise<{ ok: boolean; count: number }> {
    const key = issueId ?? 'no-issue'
    const day = this.deps.now().slice(0, 10)
    const count = await this.spawnCountFor(key, day)
    if (count >= SPAWN_BUDGET_PER_DAY) return { ok: false, count }
    this.spawnCount.set(key, { day, count: count + 1 })
    return { ok: true, count: count + 1 }
  }

  /**
   * Every timer this owner armed, cleared. The service's `dispose()` calls
   * this; nothing else can, because nothing else holds the map. A brake timer
   * that outlives the service would call back into a disposed scheduler ten
   * minutes after shutdown — the shape POD-1390 found in session memory.
   */
  dispose(): void {
    for (const pending of this.wakeCooldownTimers.values()) clearTimeout(pending.timer)
    this.wakeCooldownTimers.clear()
  }
}
