/**
 * THE PARKING FACTS OF EACH RUNNING SESSION (POD-7681; ADR 15 D1, D2).
 *
 * The daemon decides which idle sessions to park. A few slow facts about a session are known only
 * to the server; they travel as the session setting `hibernation-session`:
 *
 * - `issue`: the issue the session counts under (a shell's owning issue, through the one resolver
 *   the tab release and the stop read), `closed` when it is finished or deleted.
 * - `heldByDevice`: a connected device shows the session or is attached to it.
 * - `wakeAt`: the latest `nextRunAt` of an enabled automation that wakes the session (its target,
 *   or the session it last started), or null. The backstop spares the session while that time
 *   lies ahead, which is today's "some automation wakes it in the future".
 * - `childrenRunning`: a session this one started is starting or running.
 *
 * {@link ParkingFacts.refresh} works the facts out for some sessions, stores each changed value
 * under a raised revision in one transaction, deletes the rows of sessions that no longer run, and
 * after the commit tells the machine settings service about each changed row. It is called where
 * a fact can change (relay.ts wires the triggers). An unchanged value writes nothing and sends
 * nothing, so a trigger that fires too often costs reads only.
 *
 * MEMORY. Only the refresh queue: which sessions wait to be worked out. Every fact is read when it
 * is worked out; the stored value is the table's.
 */
import { createLogger } from '@podium/logger'
import type { IssueId, MachineId, SessionId } from '@podium/model'
import {
  HIBERNATION_SESSION_SETTING_KEY,
  type HibernationSessionFacts,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'

const log = createLogger('server:parking-facts')

/** What one session looks like to the facts: a projection of the live session. */
export interface ParkingFactsSession {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  readonly status: string
  readonly agentKind: string
  readonly issueId?: IssueId | undefined
  /** The session that started this one, when one did. */
  readonly parentSessionId?: SessionId | undefined
}

export interface ParkingFactsDeps {
  readonly store: SessionStore
  /** The resident sessions (every starting or running session is resident). */
  readonly sessions: () => Iterable<ParkingFactsSession>
  readonly session: (sessionId: SessionId) => ParkingFactsSession | undefined
  /** A connected device shows or is attached to the session (`SessionStateService.isHeld`). */
  readonly heldByDevice: (sessionId: SessionId) => boolean
  /** The owning issue of each running shell, through the one resolver (mapping first). */
  readonly shellOwners: (
    shells: readonly ParkingFactsSession[],
  ) => Promise<ReadonlyMap<SessionId, IssueId>>
  /** Which of these issues are finished or deleted. */
  readonly closedIssues: (ids: readonly IssueId[]) => Promise<ReadonlySet<string>>
  /** `machineSettings.changed('session', sessionId, 'hibernation-session')`, after the commit. */
  readonly settingChanged: (sessionId: SessionId) => Promise<unknown>
  readonly now?: () => number
}

const RUNNING = new Set(['starting', 'live'])

export class ParkingFacts {
  private readonly now: () => number
  /** Sessions waiting to be worked out, and the drain that works them out. */
  private readonly waiting = new Set<SessionId>()
  private draining: Promise<void> | undefined

  constructor(private readonly deps: ParkingFactsDeps) {
    this.now = deps.now ?? Date.now
  }

  /**
   * Work out these sessions' facts again, store what changed and send it. Calls made while a
   * refresh runs join the next one; the returned promise settles once these sessions were done.
   */
  async refresh(sessionIds: Iterable<SessionId>): Promise<void> {
    for (const id of sessionIds) this.waiting.add(id)
    if (this.waiting.size === 0) return
    // A session write's hooks fire around the install of its new fields on the live session (the
    // routing one before it); one turn later the live session holds what the row holds.
    await Promise.resolve()
    while (this.draining) await this.draining
    if (this.waiting.size === 0) return
    const batch = [...this.waiting]
    this.waiting.clear()
    this.draining = this.refreshNow(batch)
      .catch((err: unknown) => {
        log.warn('could not refresh the parking facts of sessions', { count: batch.length, err })
      })
      .finally(() => {
        this.draining = undefined
      })
    await this.draining
  }

  /** {@link refresh} for every running session (a fact many sessions share changed). */
  async refreshAll(): Promise<void> {
    const ids = [...this.deps.sessions()]
      .filter((session) => RUNNING.has(session.status))
      .map((session) => session.sessionId)
    await this.refresh(ids)
  }

  /** {@link refresh} for the running sessions bound to an issue, and every running shell. */
  async refreshIssue(issueId: IssueId): Promise<void> {
    const ids = [...this.deps.sessions()]
      .filter(
        (session) =>
          RUNNING.has(session.status) &&
          (session.agentKind === 'shell' || session.issueId === issueId),
      )
      .map((session) => session.sessionId)
    await this.refresh(ids)
  }

  /** A session's status changed: its own facts, and its parent's `childrenRunning`. */
  async statusChanged(sessionId: SessionId): Promise<void> {
    const parent = this.deps.session(sessionId)?.parentSessionId
    await this.refresh(parent ? [sessionId, parent] : [sessionId])
  }

  /** The facts these sessions have now; a session that does not run has none. */
  async factsOf(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, { machineId: MachineId; facts: HibernationSessionFacts }>> {
    const running = sessionIds
      .map((id) => this.deps.session(id))
      .filter((session): session is ParkingFactsSession => !!session && RUNNING.has(session.status))
    const out = new Map<SessionId, { machineId: MachineId; facts: HibernationSessionFacts }>()
    if (running.length === 0) return out
    const owners = await this.deps.shellOwners(running.filter((s) => s.agentKind === 'shell'))
    const issueOf = (session: ParkingFactsSession): IssueId | undefined =>
      session.agentKind === 'shell' ? owners.get(session.sessionId) : session.issueId
    const issues = running.flatMap((session) => {
      const issue = issueOf(session)
      return issue ? [issue] : []
    })
    const closed = issues.length > 0 ? await this.deps.closedIssues(issues) : new Set<string>()
    const wakes = await this.wakeTimes()
    const all = [...this.deps.sessions()]
    for (const session of running) {
      const issue = issueOf(session)
      out.set(session.sessionId, {
        machineId: session.machineId,
        facts: {
          issue: issue === undefined ? 'none' : closed.has(issue) ? 'closed' : 'open',
          heldByDevice: this.deps.heldByDevice(session.sessionId),
          wakeAt: wakes.get(session.sessionId) ?? null,
          childrenRunning: all.some(
            (child) => child.parentSessionId === session.sessionId && RUNNING.has(child.status),
          ),
        },
      })
    }
    return out
  }

  /** The latest `nextRunAt` of an enabled automation per session it wakes. */
  private async wakeTimes(): Promise<Map<SessionId, string>> {
    const [automations, lastSpawned] = await Promise.all([
      this.deps.store.automations.list(),
      this.deps.store.automations.lastSpawnedSessions(),
    ])
    const out = new Map<SessionId, string>()
    for (const automation of automations) {
      if (!automation.enabled || automation.nextRunAt === null) continue
      const target = automation.targetSessionId ?? lastSpawned.get(automation.id)
      if (!target) continue
      const held = out.get(target)
      if (held === undefined || Date.parse(automation.nextRunAt) > Date.parse(held)) {
        out.set(target, automation.nextRunAt)
      }
    }
    return out
  }

  private async refreshNow(sessionIds: readonly SessionId[]): Promise<void> {
    const now = this.now()
    const current = await this.factsOf(sessionIds)
    const changed: SessionId[] = []
    await this.deps.store.transact(async () => {
      // A session that no longer runs only loses its row: one delete, no read first (an exit
      // fires two triggers, so this runs twice there).
      for (const sessionId of sessionIds) {
        if (current.has(sessionId)) continue
        if (await this.deps.store.parkingFacts.delete(sessionId)) changed.push(sessionId)
      }
      const running = sessionIds.filter((sessionId) => current.has(sessionId))
      if (running.length === 0) return
      const stored = await this.deps.store.parkingFacts.factsOf(running)
      for (const sessionId of running) {
        const row = stored.get(sessionId)
        const next = current.get(sessionId)
        if (!next) continue
        const value = JSON.stringify(next.facts)
        if (row && row.value === value && row.machineId === next.machineId) continue
        await this.deps.store.parkingFacts.write(
          { sessionId, machineId: next.machineId, revision: (row?.revision ?? 0) + 1, value },
          now,
        )
        changed.push(sessionId)
      }
    })
    for (const sessionId of changed) {
      await this.deps.settingChanged(sessionId).catch((err: unknown) => {
        log.warn('could not send the parking facts of a session', {
          sessionId,
          key: HIBERNATION_SESSION_SETTING_KEY,
          err,
        })
      })
    }
  }
}
