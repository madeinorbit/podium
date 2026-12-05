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
 *  - It holds no state: the cooldown is a row per key (`message_wake_cooldowns`,
 *    claimed by a guarded write, POD-7914) and the budget a counter row per
 *    issue and day (POD-7915).
 *  - It does NOT derive brake keys. A wake key is `sender|target-issue`, and
 *    resolving a session target to its issue is the delivery service's job —
 *    it holds the session→issue map. Re-deriving the key here would let the
 *    key the cooldown WRITES drift from the key the send path CHECKS, and the
 *    two are compared: an asymmetric key silently disables the brake instead of
 *    failing. Keys arrive as parameters.
 *  - It does NOT decide when a held row is tried again. The delivery job of
 *    the row's target is due again at the end of the window (POD-7917).
 */

import type { IssueId } from '@podium/model'
import type { MessagesRepository } from '../../store/messages'

/** One wake per (sender, target-issue) per this window (brake 1). */
export const WAKE_COOLDOWN_MS = 10 * 60_000
/** Message-triggered spawns per issue per UTC day (brake 2). */
export const SPAWN_BUDGET_PER_DAY = 10

/**
 * Ports, all narrowed from the real collaborators rather than restated, so a
 * signature here cannot drift from the repository it stands for.
 */
export interface DeliveryBrakeDeps {
  messages: Pick<
    MessagesRepository,
    'getWakeCooldown' | 'getWakeCooldowns' | 'claimWakeCooldown' | 'takeSpawnBudget'
  >
  now(): string
}

export class DeliveryBrakes {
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

  /** Brake 2 for DIRECT agent spawns (`podium agent spawn`) — the gate shares
   *  the same per-issue daily budget as the spawn-on-wake seam, or a looping
   *  agent could fork-bomb the host with full PTY sessions the wake budget
   *  never sees. Consumes one unit when available. */
  async takeSpawnBudget(issueId: IssueId | null): Promise<{ ok: boolean; count: number }> {
    const key = issueId ?? 'no-issue'
    const day = this.deps.now().slice(0, 10)
    const count = await this.deps.messages.takeSpawnBudget(key, day, SPAWN_BUDGET_PER_DAY)
    return { ok: count !== null, count: count ?? SPAWN_BUDGET_PER_DAY }
  }
}
