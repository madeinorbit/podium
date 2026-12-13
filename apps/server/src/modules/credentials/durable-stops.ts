/**
 * THE SAVED STOPS OF AN ACCESS CHANGE (POD-7880; before, POD-7594's in-process stops).
 *
 * A member removed or disabled, or a credential removed or withdrawn, stops sessions. Every stop
 * here is a saved machine command (`sessions/access-stop-command.ts`): this class reads only the
 * store and writes only commands and flags, so a background worker with no machine link runs it,
 * and the machine takes the stop when it connects, from whichever process holds its link.
 *
 * - REMOVED: every running session the member owns stops now, its turn cut, whatever it runs on
 *   (security review F1 of POD-7594: such a process keeps the machine's login, the worktree and
 *   whatever the machine can push to). Their credentials are removed next (`CredentialHealth.
 *   removeMemberCredentials`), which stops now every other running session on them.
 * - DISABLED: the members' policy lets running agents finish (`runningAgentPolicy:
 *   'let-finish'`): each running session the member owns stops at the end of its current turn,
 *   and {@link TURN_STOP_CEILING_MS} after the change at the latest.
 * - BOTH: every running session on a credential its owner did not make is judged again for its
 *   own owner (review F2 of POD-7591): the member may own that credential or have given its
 *   grant as a manager. A withdrawal stops it, now or at its turn's end by the refusal
 *   (`STOPS_AT_ONCE`).
 * - ENABLED AGAIN: the member's stops that have not run are cancelled, and their "was disabled"
 *   flags withdrawn; a credential stop at the turn's end that the resolver now allows is
 *   cancelled too; each session whose member stop was lifted is judged again, and a withdrawal
 *   stops it as before (final review N3).
 *
 * The input of a session with an open stop is held by the process holding its machine's link
 * (`AccessStopHolds`); the flags are raised there when the stop is handed over.
 *
 * Reads: the running sessions of the workspace once (they grow with activity, not history),
 * their credentials once, and the open parks of each machine with a running session once.
 */
import { createLogger } from '@podium/logger'
import type { CredentialId, MachineId, SessionId, UserId } from '@podium/model'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import {
  type AccessStopFor,
  type AccessStopMode,
  cancelAccessStops,
  type OrderedAccessStop,
  openAccessStopsOn,
  orderAccessStop,
} from '../sessions/access-stop-command'
import { credentialNamedBy } from '../sessions/launch-config'
import { type AccessRefusal, STOPS_AT_ONCE, WITHDRAWS_ACCESS } from './access'
import {
  type DurableStopOutcome,
  type DurableStopPort,
  standingOf,
  TURN_STOP_CEILING_MS,
} from './health'
import { judgeSessionAccess } from './session-judgment'
import { unflagOwnerLeft, unflagWithdrawn } from './stop-flags'

const log = createLogger('server:durable-stops')

const RUNNING = ['starting', 'live'] as const

export interface DurableStopsDeps {
  readonly store: SessionStore
  readonly now?: () => number
  /** Defaults to {@link TURN_STOP_CEILING_MS}. */
  readonly turnStopCeilingMs?: number
}

export class DurableStops implements DurableStopPort {
  private readonly store: SessionStore
  private readonly now: () => number
  private readonly ceilingMs: number

  constructor(deps: DurableStopsDeps) {
    this.store = deps.store
    this.now = deps.now ?? Date.now
    this.ceilingMs = deps.turnStopCeilingMs ?? TURN_STOP_CEILING_MS
  }

  /** A credential was removed: every running session on it stops now. */
  async credentialRemoved(credentialId: CredentialId): Promise<void> {
    const ids = await this.store.sessions.liveSessionIdsOnCredential(credentialId)
    if (ids.length === 0) return
    const rows = await this.store.sessions.getSessions(ids)
    for (const row of rows.values()) {
      if (!isRunning(row)) continue
      await this.stop(row, { credential: credentialId, refusal: 'revoked' }, 'now')
    }
  }

  /**
   * One running session may no longer use this credential (a grant taken back, a machine
   * withdrawn, a refresh refused: `CredentialHealth`): its stop, now or at its turn's end.
   */
  async credentialWithdrawn(
    sessionId: SessionId,
    credentialId: CredentialId,
    refusal: AccessRefusal,
    mode: AccessStopMode,
  ): Promise<DurableStopOutcome> {
    const row = await this.store.sessions.getSession(sessionId)
    if (!row || !isRunning(row)) return 'not-running'
    const ordered = await this.stop(row, { credential: credentialId, refusal }, mode)
    return ordered.saved ? 'saved' : ordered.reason
  }

  /**
   * A grant on the credential was taken back or a machine withdrawn from it
   * (`credentials.unshare`, `credentials.disallowMachine`; POD-7591, POD-8188). Each session
   * running on it is judged again from its row, as a launch would judge it; a withdrawal saves
   * its stop: now when the grant was taken back, at the end of its turn when a machine was
   * withdrawn (`STOPS_AT_ONCE`). A session that does not run holds no secret: its next revival
   * is judged then.
   *
   * Runs in the caller's transaction, so the stops commit with the change that withdrew the
   * access, in whichever process served it. Nothing here is held in memory: the process holding
   * the machine's link holds the session's input from the saved stop (`AccessStopHolds`).
   */
  async credentialAccessWithdrawn(credentialId: CredentialId): Promise<void> {
    const ids = await this.store.sessions.liveSessionIdsOnCredential(credentialId)
    if (ids.length === 0) return
    const rows = await this.store.sessions.getSessions(ids)
    for (const id of ids) {
      const row = rows.get(id)
      if (!row || !isRunning(row) || standingOf(row) === 'not-running') continue
      const access = await judgeSessionAccess(this.store, row)
      if (access.ok || !WITHDRAWS_ACCESS.has(access.refusal)) continue
      await this.stop(
        row,
        { credential: access.credentialId, refusal: access.refusal },
        STOPS_AT_ONCE.has(access.refusal) ? 'now' : 'at-turn-end',
      )
    }
  }

  /** The member was removed or disabled, and the change committed. */
  async memberLeft(memberId: UserId, change: 'removed' | 'disabled'): Promise<void> {
    const mode: AccessStopMode = change === 'removed' ? 'now' : 'at-turn-end'
    const running = await this.running()
    const owned = running.filter((row) => row.ownerUserId === memberId)
    for (const row of owned) await this.stop(row, { member: memberId }, mode)
    await this.judgeShared(running.filter((row) => row.ownerUserId !== memberId))
    // A launch that resolved its access before the change and registered while the above ran
    // (review F6 of POD-7594): one more look.
    const seen = new Set(owned.map((row) => row.id))
    for (const row of await this.running()) {
      if (row.ownerUserId !== memberId || seen.has(row.id)) continue
      await this.stop(row, { member: memberId }, mode)
    }
  }

  /** The member was enabled again: the stops their disable left waiting will not happen. */
  async memberReturned(memberId: UserId): Promise<void> {
    const running = await this.running()
    const lifted: SessionRow[] = []
    for (const row of running) {
      if (row.ownerUserId !== memberId) continue
      const cancelled = await cancelAccessStops(
        this.store,
        { sessionId: row.id, machineId: row.machineId },
        (stop) => 'member' in stop.for && stop.for.member === memberId,
        { now: this.now() },
      )
      if (cancelled.length > 0) lifted.push(row)
    }
    await this.liftAllowedCredentialStops(running)
    try {
      await unflagOwnerLeft(this.store, memberId, this.now())
    } catch (err) {
      log.warn('could not withdraw the flags of a member who returned', { err, memberId })
    }
    // A member stop may have taken the place of a credential stop that still stands (a machine
    // withdrawn meanwhile): judge each lifted session again (final review N3).
    for (const row of lifted) await this.judge(row)
  }

  /** The running sessions of the workspace, by their rows. */
  private async running(): Promise<SessionRow[]> {
    return (await this.store.sessions.sessionsWithStatuses(RUNNING)).filter(isRunning)
  }

  /** Judge each session on a credential its owner did not make (review F2 of POD-7591). */
  private async judgeShared(rows: readonly SessionRow[]): Promise<void> {
    const onKeys = rows.filter((row) => credentialNamedBy(onRow(row)) !== null)
    if (onKeys.length === 0) return
    const ids = [...new Set(onKeys.map((row) => credentialNamedBy(onRow(row)) as CredentialId))]
    // Removed credentials are left out: such a session is judged, and refused.
    const owners = new Map(
      (await this.store.credentials.getMany(ids)).map((c) => [c.id, c.ownerUserId]),
    )
    for (const row of onKeys) {
      const credentialId = credentialNamedBy(onRow(row)) as CredentialId
      if (owners.get(credentialId) === row.ownerUserId) continue
      await this.judge(row)
    }
  }

  /** Judge one running session again; a withdrawal stops it. Never throws. */
  private async judge(row: SessionRow): Promise<void> {
    try {
      const access = await judgeSessionAccess(this.store, row)
      if (access.ok || !WITHDRAWS_ACCESS.has(access.refusal)) return
      await this.stop(
        row,
        { credential: access.credentialId, refusal: access.refusal },
        STOPS_AT_ONCE.has(access.refusal) ? 'now' : 'at-turn-end',
      )
    } catch (err) {
      log.warn('could not judge a running session after a member left', { err, sessionId: row.id })
    }
  }

  /**
   * A credential's stop at the turn's end on a running session that the resolver now allows is
   * cancelled, and its flag withdrawn (POD-7594, review F4). One read of open parks per machine.
   */
  private async liftAllowedCredentialStops(running: readonly SessionRow[]): Promise<void> {
    const byMachine = new Map<MachineId, Map<SessionId, SessionRow>>()
    for (const row of running) {
      let rows = byMachine.get(row.machineId)
      if (!rows) {
        rows = new Map()
        byMachine.set(row.machineId, rows)
      }
      rows.set(row.id, row)
    }
    for (const [machineId, rows] of byMachine) {
      for (const [sessionId, stop] of await openAccessStopsOn(this.store, machineId)) {
        const row = rows.get(sessionId)
        if (!row || !('credential' in stop.for) || stop.mode !== 'at-turn-end') continue
        try {
          const access = await judgeSessionAccess(this.store, row)
          if (!access.ok) continue
          const credentialId = stop.for.credential
          await cancelAccessStops(
            this.store,
            { sessionId, machineId },
            (open) => 'credential' in open.for && open.for.credential === credentialId,
            { now: this.now() },
          )
          await unflagWithdrawn(this.store, sessionId, this.now())
        } catch (err) {
          log.warn('could not lift a stop after a member returned', { err, sessionId })
        }
      }
    }
  }

  private async stop(
    row: SessionRow,
    why: AccessStopFor,
    mode: AccessStopMode,
  ): Promise<OrderedAccessStop> {
    const now = this.now()
    try {
      // The server's own write, also when a plain command set it off (`credentials.remove`,
      // `credentials.unshare`): the row's `stopping` is synced data.
      return await asSystemWrite(
        async () =>
          await orderAccessStop(
            this.store,
            {
              sessionId: row.id,
              machineId: row.machineId,
              durableLabel: row.durableLabel,
            },
            { for: why, mode, by: now + this.ceilingMs },
            { now },
          ),
      )
    } catch (err) {
      log.warn('could not save the stop of a session', { err, sessionId: row.id })
      throw err
    }
  }
}

const isRunning = (row: Pick<SessionRow, 'status' | 'deletedAt'>): boolean =>
  (row.status === 'live' || row.status === 'starting') && !row.deletedAt

const onRow = (row: SessionRow) => ({
  ...(row.credentialId ? { credentialId: row.credentialId } : {}),
  ...(row.accountId ? { accountId: row.accountId } : {}),
})
