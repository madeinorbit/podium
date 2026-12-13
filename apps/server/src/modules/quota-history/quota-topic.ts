/** Saved quota publications and the separate demand-bound usage producer. */
import { createHash } from 'node:crypto'
import type { MachineQuotaWire, UserId } from '@podium/model'
import type { AccountQuotaPayload, AccountUsagePayload } from '@podium/protocol'
import type { LocalRefreshFeed } from '../local-refresh'

/** The holders' cadence: the old header poll's 60 s, bounded below by the daemons' memos. */
export const ACCOUNT_USAGE_INTERVAL_MS = 60_000

/**
 * The shared mechanism: accounts that hold the key, a live pass every
 * interval while any does, and the newest value per account (dropped with its
 * last holder). A subclass says how one pass reads its values.
 */
abstract class HeldAccountTopic<V> {
  private readonly held = new Set<UserId>()
  private readonly latest = new Map<UserId, { pass: number; value: V; json: string }>()
  private timer: ReturnType<typeof setInterval> | undefined
  /** Increases per pass; a slower, older pass never overwrites a newer one's value. */
  private passes = 0
  private disposed = false

  constructor(
    private readonly publish: (user: UserId, value: V) => void,
    private readonly intervalMs: number,
  ) {}

  /** Read this pass's values, one per account still listed; skip an account by leaving it out. */
  protected abstract read(users: readonly UserId[]): Promise<ReadonlyMap<UserId, V> | undefined>

  /** The value last sent to this account, or undefined (`unknown`) before the first. */
  snapshot(user: UserId): V | undefined {
    return this.latest.get(user)?.value
  }

  /** First subscriber for this account (the routing's 0 → 1). */
  start(user: UserId): void {
    if (this.disposed) return
    this.held.add(user)
    if (this.timer === undefined) {
      this.timer = setInterval(() => void this.pass(), this.intervalMs)
      this.timer.unref?.()
    }
    void this.pass([user])
  }

  /** Last subscriber gone (1 → 0): forget the value; with no holder left, stop the live passes. */
  stop(user: UserId): void {
    this.held.delete(user)
    this.latest.delete(user)
    if (this.held.size === 0 && this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  get holders(): number {
    return this.held.size
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.held.clear()
    this.latest.clear()
  }

  /**
   * One live pass for these holders (all of them by default). Never throws: a
   * failed read leaves each holder's last value in place (the next pass or a
   * resubscribe repairs it).
   */
  async pass(users: readonly UserId[] = [...this.held]): Promise<void> {
    if (this.disposed || users.length === 0) return
    const pass = ++this.passes
    let values: ReadonlyMap<UserId, V> | undefined
    try {
      values = await this.read(users.filter((user) => this.held.has(user)))
    } catch {
      values = undefined
    }
    if (!values || this.disposed) return
    for (const [user, value] of values) {
      if (!this.held.has(user)) continue
      const held = this.latest.get(user)
      if (held && held.pass > pass) continue
      const json = JSON.stringify(value)
      // Value style: an identical reading is not news, and sending it would
      // spend a position and a redraw on every holder for nothing.
      if (held?.json === json) {
        held.pass = pass
        continue
      }
      this.latest.set(user, { pass, value, json })
      this.publish(user, value)
    }
  }
}

export interface AccountQuotaTopicDeps {
  readonly readQuota: (user: UserId) => Promise<MachineQuotaWire[]>
  readonly publish: (user: UserId, value: AccountQuotaPayload) => void
  readonly refresh?: Pick<LocalRefreshFeed, 'on'>
}

/** Saved readings are never cached in this process. Only held accounts live here. */
export class AccountQuotaTopic {
  private readonly held = new Set<UserId>()
  private readonly passes = new Map<UserId, number>()
  /** Delivery fingerprints only; snapshots always re-read the database. */
  private readonly fingerprints = new Map<UserId, string>()
  private sequence = 0
  private readonly stopRefresh: (() => void) | undefined
  private disposed = false

  constructor(private readonly deps: AccountQuotaTopicDeps) {
    this.stopRefresh = deps.refresh?.on(['machine', 'machineAccess'], () => this.pass())
  }

  async snapshot(user: UserId): Promise<AccountQuotaPayload> {
    const pass = ++this.sequence
    this.passes.set(user, pass)
    const value = { machines: await this.deps.readQuota(user) }
    if (this.held.has(user) && this.passes.get(user) === pass)
      this.fingerprints.set(user, this.fingerprint(value))
    return value
  }

  start(user: UserId): void {
    if (!this.disposed) this.held.add(user)
  }
  stop(user: UserId): void {
    this.held.delete(user)
    this.passes.delete(user)
    this.fingerprints.delete(user)
  }
  get holders(): number {
    return this.held.size
  }

  async pass(
    users: readonly UserId[] = [...this.held],
    changed?: readonly string[],
  ): Promise<void> {
    if (this.disposed) return
    await Promise.all(
      users.map(async (user) => {
        if (!this.held.has(user)) return
        const pass = ++this.sequence
        this.passes.set(user, pass)
        const value = { machines: await this.deps.readQuota(user) }
        if (this.disposed || !this.held.has(user) || this.passes.get(user) !== pass) return
        if (changed && !value.machines.some((machine) => changed.includes(machine.machineId)))
          return
        const fingerprint = this.fingerprint(value)
        if (this.fingerprints.get(user) === fingerprint) return
        this.fingerprints.set(user, fingerprint)
        this.deps.publish(user, value)
      }),
    )
  }

  private fingerprint(value: AccountQuotaPayload): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex')
  }

  dispose(): void {
    this.fingerprints.clear()
    this.disposed = true
    this.stopRefresh?.()
    this.held.clear()
    this.passes.clear()
  }
}

export interface AccountUsageTopicDeps {
  /** This account's usage; null when no machine may answer for it or the scan failed. */
  readonly readUsage: (user: UserId) => Promise<AccountUsagePayload>
  /** Hand the newest value to the topic routing. */
  readonly publish: (user: UserId, value: AccountUsagePayload) => void
  readonly liveIntervalMs?: number
}

export class AccountUsageTopic extends HeldAccountTopic<AccountUsagePayload> {
  constructor(private readonly deps: AccountUsageTopicDeps) {
    super(deps.publish, deps.liveIntervalMs ?? ACCOUNT_USAGE_INTERVAL_MS)
  }

  protected async read(
    users: readonly UserId[],
  ): Promise<ReadonlyMap<UserId, AccountUsagePayload>> {
    const values = await Promise.all(
      users.map(async (user) => [user, await this.deps.readUsage(user).catch(() => null)] as const),
    )
    return new Map(values)
  }
}
