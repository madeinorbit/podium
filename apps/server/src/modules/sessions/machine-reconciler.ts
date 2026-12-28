/**
 * DAEMON PRESENCE RECONCILIATION (POD-1396, from POD-1385's god-object audit).
 *
 * When a machine's daemon appears or vanishes, this reconciles that machine's
 * durable session rows against it. That is the whole job, and it is one job:
 * every step below exists because the persisted row and the live process can
 * disagree, and something has to decide which one is right.
 *
 * THE SEAM. `live/gateway/daemon-mux.ts` already owns the transport half — socket
 * registration, placeholder adoption, queued-control flush, the request for the
 * sessions the daemon holds, the machine broadcast and the `machine.connected` /
 * `machine.disconnected` bus emits. It calls into `SessionLifecycle` for the
 * SESSION half, which is these methods and nothing else.
 *
 * ORDER IS PART OF THE CONTRACT, not an implementation detail:
 *
 *   1. re-arm queued sends (their drains parked while the daemon was away)
 *   2. trigger the transcript-lake catch-up sweep
 *   3. reset + push relay priorities — a fresh daemon knows none of them
 *   4. PARK ARCHIVED SURVIVORS, so an archived row is stopped (POD-108)
 *
 * Step 5, a reattach probe per session, is gone (POD-7684). The daemon holds its
 * sessions in its own database and picks the surviving ones up again by itself
 * when it restarts; after every connect it answers the server's one request with
 * the list of what it holds, and {@link SessionMachineReconciler.onSessionsHeld}
 * applies that list from the database in one pass. Nothing about the list is kept
 * in this process.
 *
 * THE DAEMON IS NOT THE AUTHORITY ON LIVENESS AND THE ROW IS NOT EITHER — the
 * durable host is. The daemon's list is what the durable host told it: a session
 * it attached to runs; a label alive in the durable host that it holds no session
 * for is named too, and the server orders that one picked up rather than reading
 * it as lost.
 */

import { createLogger } from '@podium/logger'
import type { AccessRefusal, CredentialId, MachineId } from '@podium/model'
import type { MachinePrincipal } from '@podium/protocol'
import type {
  ControlMessage,
  DaemonMessage,
  HeldSessionEntry,
  MachineSessionsHeldMessage,
} from '@podium/protocol/daemon'
import { runTimeBudgetedJob } from '@podium/runtime/time-budget'
import { driverFamilyForId, isServerFamilyResumeKind } from '../../harness-manifest'
import type { Session, SessionDurableState, SessionVolatileField } from './session'

const log = createLogger('server:sessions')

/** The diagnosis of a running row its machine does not hold (POD-7684, the operator's words). */
export const LOST_REASON = 'lost: the machine no longer runs this session'
/** The diagnosis of a recovery refused because the machine may no longer be used. */
export const MACHINE_USE_DENIED = 'you do not have access to this machine'

/** A list entry's bind, as the bind frame it restates. */
export type HeldBind = Extract<DaemonMessage, { type: 'bind' }>

/** What happened to a machine's sessions since it was asked for the ones it holds. */
export interface HeldRequestSince {
  readonly sentAfter: ReadonlySet<Session['sessionId']>
  readonly endedAfter: ReadonlySet<Session['sessionId']>
}

/** What the reconciler reads of a session row before it restores one. */
export type RowOnMachine = Pick<
  Session,
  'sessionId' | 'machineId' | 'status' | 'archived' | 'durableLabel' | 'lastActiveAt'
>

/**
 * A refresh the resolver refused (POD-7591): why, and the credential it judged
 * (null: a legacy account that resolved to no Podium credential). The process
 * the reattach binds may still hold the secret from before, so the refusal is
 * handed on at that bind ({@link MachineReconcilerPorts.accessRefused}).
 */
export interface RefreshRefused {
  readonly refused: AccessRefusal
  readonly credentialId: CredentialId | null
}

/** What judging a survivor's credential again answers: a frame to send, a refusal, or nothing. */
export type AccessRefreshResult = ControlMessage | RefreshRefused | undefined

export function isRefreshRefused(result: AccessRefreshResult): result is RefreshRefused {
  return result !== undefined && 'refused' in result
}

/**
 * Whether this session's reattach may be a SPAWNING adopt rather than a passive
 * PTY bind (POD-2249, POD-2456): the bound driver's family, else the durable
 * `resume.kind`. Only a terminal driver proves a PTY; server, embedded and unknown
 * driver ids all answer yes. See {@link SessionMachineReconciler.reviveParkedButAlive}.
 */
function mayBeServerDriven(session: Session): boolean {
  // The live handle, else the binding the row recorded (POD-6160 D2g: a parked
  // session leaves memory, and a restart drops the handle, but not the row).
  const boundDriverId = session.driverId ?? session.boundDriverId
  return boundDriverId
    ? driverFamilyForId(boundDriverId) !== 'terminal'
    : session.resume?.kind !== undefined && isServerFamilyResumeKind(session.resume.kind)
}

export interface MachineReconcilerPorts {
  /** This machine's candidate sessions. Read-only: nothing here adds or removes. */
  sessions(): Iterable<Session>
  /** Durable queue sizes for a set of sessions, one grouped read; an empty queue is absent. */
  queuedMessageCounts(
    sessionIds: readonly Session['sessionId'][],
  ): Promise<ReadonlyMap<Session['sessionId'], number>>
  /** Re-arm a parked queued-send drain. */
  drainInbox(sessionId: Session['sessionId']): Promise<void>
  /** Transcript-lake catch-up sweep for this machine. */
  triggerLakeSweep(machineId: MachineId): Promise<void>
  /** Clear the relay-priority delta cache, then re-push the full map. */
  resetPriorities(): void
  pushPriorities(): void
  /** Archive means stopped: park a survivor that still reads live or starting. */
  parkArchivedSession(sessionId: Session['sessionId']): Promise<void>
  /** Re-kill an archived row that reads parked over a running process (POD-6349). */
  retireArchivedSurvivor(sessionId: Session['sessionId']): Promise<void>
  /**
   * The sessions of this machine with a park command that has not ended (POD-7756), one read.
   * Such a park wins: the machine's report that the session runs does not make its row running
   * again. Absent (unit fixtures): no session has one.
   */
  openParks?(machineId: MachineId): Promise<ReadonlySet<Session['sessionId']>>
  /** Build the reattach control message for a parked row whose process lives (census, kill receipt). */
  reattachMessage(session: Session, machineId: MachineId): Promise<ControlMessage>
  /**
   * The session's credential again (credential management §8): a restarted
   * daemon holds none, so a session on a vault credential gets
   * `sessionAccessRefresh` when the daemon's list says it needs one (POD-7684),
   * or just before a revive's reattach, on the same ordered socket. Undefined:
   * the session runs on no credential. A refusal is on the trail and is
   * returned as such: the daemon gets nothing, and the session is handed to
   * {@link accessRefused} at once. Absent (unit fixtures): nothing is refreshed.
   * The access is borrowed: await its send inside `use`, before plaintext is wiped.
   */
  accessRefresh?<T>(
    session: Session,
    machineId: MachineId,
    use: (refresh: AccessRefreshResult) => Promise<T>,
  ): Promise<T>
  /**
   * A running session's credential was refused when judged again (POD-7591). The
   * composition root hands it to credential health, which flags and stops a
   * session whose right was withdrawn, at once or at its next turn boundary.
   */
  accessRefused?(session: Session, refused: RefreshRefused): Promise<void>
  /**
   * Every session row of this machine, read from the database in one read (POD-6160 D2g,
   * POD-7684): what the list pass and the census repairs look at, a row this process holds no
   * copy of included (one another server process created). Absent (unit fixtures): the resident
   * sessions are all there is.
   */
  rowsOn?(machineId: MachineId): Promise<readonly RowOnMachine[]>
  /** Run one step with this session resident, restored from its row when parked. */
  withSession?<T>(
    sessionId: Session['sessionId'],
    reason: string,
    fn: (session: Session | undefined) => Promise<T>,
  ): Promise<T>
  /** Awaited for a frame that carries a secret: its link is judged at the send. */
  toMachine(machineId: MachineId, message: ControlMessage): void | Promise<void>
  /**
   * THE SESSIONS-HELD REQUEST OPEN ON THIS MACHINE'S CONNECTION (POD-7684), by its id: the
   * sessions a start or a reattach was sent to after it, and those whose end was reported after
   * it, live sets that grow while the pass runs. Undefined: no such request is open (another
   * connection's, or an answer sent twice).
   */
  sessionsHeldRequest?(machineId: MachineId, requestId: string): HeldRequestSince | undefined
  /** The pass for this request is over: the connection forgets it. */
  endSessionsHeldRequest?(machineId: MachineId, requestId: string): void
  /**
   * Apply a list entry that says the session runs, as its bind (POD-7684). `ended`: its end was
   * reported since the list was asked for, read again where the row is written.
   */
  applyHeldBind(machineId: MachineId, bind: HeldBind, ended: () => boolean): Promise<void>
  /** End a row nothing on the machine runs, with `reason` as its diagnosis (POD-7684). */
  endUnheld(sessionId: Session['sessionId'], reason: string): Promise<void>
  /**
   * Whether a `session.run` command of the session is open (POD-7680), or the start waits for
   * what comes before its run (POD-9344): its row may read `starting` before the daemon holds
   * it, and the command's end decides the row.
   */
  runOpen?(sessionId: Session['sessionId']): Promise<boolean>
  /** Raise the lease generations below the daemon's, in one read (POD-7684). */
  raiseGenerations?(
    entries: readonly { sessionId: Session['sessionId']; observationGeneration: number }[],
  ): Promise<unknown>
  /** May this machine's sessions be recovered on it now: read once per pass (POD-7684). */
  machineAccess?(machineId: MachineId): Promise<'allowed' | 'denied'>
  markVolatileSessionDirty(sessionId: Session['sessionId'], fields: SessionVolatileField[]): void
  /** Durable write for a row this module repaired [POD-1953]. */
  /** Mutate the durable half as a DRAFT and persist it [POD-3330]. */
  write(session: Session, mutate: (draft: SessionDurableState) => void): Promise<void>
  broadcastSessions(): void
}

export class SessionMachineReconciler {
  constructor(private readonly ports: MachineReconcilerPorts) {}

  /**
   * A machine's daemon became reachable — the SESSION half of what `attachDaemon`
   * used to do inline. The request for the sessions the daemon holds went out
   * just before, behind the queued frames; its answer arrives on its own
   * ({@link onSessionsHeld}).
   *
   * `principal` is the transport-resolved MACHINE principal (ADR 3 D7). Every
   * write these steps make is a daemon-class observation attributed to that
   * machine — never to a person, and with no on-behalf-of (ADR 1's daemon writer
   * class; `docs/multi-user-readiness.md` §3.1.6 S5).
   */
  async onAttached(principal: MachinePrincipal): Promise<void> {
    const machineId = principal.machine

    // Re-arm queued-send delivery for this machine's sessions: their earlier drain
    // attempts parked while the daemon was away (single-flight + liveness wait make
    // this safe to fire eagerly; bound sessions also re-trigger via 'bind').
    const here = [...this.ports.sessions()].filter((s) => s.machineId === machineId)
    const queued =
      here.length > 0
        ? await this.ports.queuedMessageCounts(here.map((s) => s.sessionId))
        : new Map()
    for (const s of here) {
      if ((queued.get(s.sessionId) ?? 0) > 0) {
        // NOT awaited: the drain waits for later daemon observations.
        // A drain pass loses nothing if it fails — the row is durable and the
        // next bind, reconnect or enqueue re-arms a fresh pass (rule 57, and
        // SessionInbox.dispose's own note).
        void this.ports.drainInbox(s.sessionId)
      }
    }

    // Attach trigger (transcript-mirror spec §2.3): catch-up sweep after server/daemon
    // downtime — re-enqueue this machine's unmirrored segments. No-op without a lake dir.
    void this.ports.triggerLakeSweep(machineId).catch((err) => {
      log.warn('attach transcript catch-up failed', { machineId, err })
    })

    // A freshly-(re)connected daemon knows no session's relay priority. Clear the
    // delta cache so every current session re-sends as a change, then push the full
    // map — otherwise a daemon restart would leave the scheduler at its default
    // until the next viewState/attach happened to flip a session.
    this.ports.resetPriorities()
    this.ports.pushPriorities()

    // Archived survivors are never rebound — archive means stopped (POD-108).
    // Rows archived before archive learned to kill, or archived while this
    // machine's daemon was away, are still 'live'/'starting' here; parking
    // them stores their park command, handed over on this connect. The list
    // pass never makes an archived row live either.
    for (const s of this.ports.sessions()) {
      if (s.machineId === machineId && s.archived) {
        await this.ports.parkArchivedSession(s.sessionId)
      }
    }
  }

  /**
   * THE SESSIONS THE MACHINE'S DAEMON HOLDS (POD-7684; ADR 15 D2), the answer to the one
   * request sent after a connect, applied from the database in one time-budgeted pass: one read
   * of the machine's parked rows, one read of the leases, the machine's use read once.
   *
   * - a/b/c. The daemon runs it, and the row reads starting, live, exited or parked: applied as
   *   its bind, the same function a `bind` frame runs, writing nothing when nothing changed. A
   *   parked row becomes live, for every driver family. An archived row is never made live: one
   *   that reads parked or exited over the running process is retired again.
   * - d. The daemon is starting or recovering it: nothing changes.
   * - e. The row reads starting or live and the daemon does not hold it: it ends at once as lost,
   *   unless its end report is on its way (that report ends it, with its real exit), a start or a
   *   reattach was sent to it after the request (the daemon could not have listed it), or its
   *   label is alive on the machine (the daemon holds no record of a process that runs, such as
   *   one started before its database existed): that one is ordered picked up again.
   * - f. A session this machine has no row for: logged, nothing more.
   * - g. The other labels alive on the machine: the two census repairs.
   *
   * A session that needs its credential gets it inside the pass, resolved, audited and sent
   * once; a refusal is acted on at once. Never throws: one bad row is logged and the rest go on.
   */
  async onSessionsHeld(
    principal: MachinePrincipal,
    msg: MachineSessionsHeldMessage,
  ): Promise<void> {
    const machineId = principal.machine
    const since = this.ports.sessionsHeldRequest?.(machineId, msg.requestId)
    if (!since) {
      log.info('a held-sessions list answers no open request on this connection; ignored', {
        machineId,
        requestId: msg.requestId,
      })
      return
    }
    try {
      await this.applySessionsHeld(machineId, msg, since)
    } catch (err) {
      log.error('applying the sessions a machine holds failed', { machineId, err })
    } finally {
      this.ports.endSessionsHeldRequest?.(machineId, msg.requestId)
    }
  }

  private async applySessionsHeld(
    machineId: MachineId,
    msg: MachineSessionsHeldMessage,
    since: HeldRequestSince,
  ): Promise<void> {
    const listed = new Map(msg.sessions.map((entry) => [entry.sessionId, entry]))
    const otherLabels = new Set(msg.otherDurableLabels)
    const endsWaiting = new Set(msg.endsWaiting)
    const rows = await this.candidates(machineId, (s) => s.machineId === machineId)
    const byId = new Map(rows.map((row) => [row.sessionId, row]))
    const access = (await this.ports.machineAccess?.(machineId)) ?? 'allowed'
    const parks = await this.openParks(machineId)
    if (access === 'denied') {
      log.warn('this machine may no longer be used: its running sessions are not recovered', {
        machineId,
      })
    }
    // The daemon's generations first: a bind applied below must not read as stale.
    const generations = msg.sessions.flatMap((entry) =>
      entry.observerGeneration !== undefined && byId.has(entry.sessionId)
        ? [{ sessionId: entry.sessionId, observationGeneration: entry.observerGeneration }]
        : [],
    )
    if (generations.length > 0) {
      await this.ports.raiseGenerations?.(generations).catch((err: unknown) => {
        log.warn('raising the lease generations a machine reported failed', { machineId, err })
      })
    }

    const steps: Array<() => Promise<void>> = []
    for (const entry of msg.sessions) {
      const row = byId.get(entry.sessionId)
      if (!row) {
        // f. Decision 2: no stop from the list. A session of no row here is only logged.
        log.warn('the machine holds a session it has no row for here', {
          machineId,
          sessionId: entry.sessionId,
          state: entry.state,
        })
        continue
      }
      steps.push(() => this.applyHeldEntry(machineId, entry, access, parks, since))
    }
    for (const row of rows) {
      if (listed.has(row.sessionId) || row.archived) continue
      // Its end report is on the way, durably: it says how the session ended (POD-9264).
      if (endsWaiting.has(row.sessionId)) continue
      if (row.status !== 'live' && row.status !== 'starting') continue
      steps.push(() => this.applyUnheld(machineId, row.sessionId, otherLabels, since))
    }
    let index = 0
    await runTimeBudgetedJob(async () => {
      const step = steps[index++]
      if (!step) return 'done'
      try {
        await step()
      } catch (err) {
        log.warn('one session of the held list was not applied', { machineId, err })
      }
      return index >= steps.length ? 'done' : 'continue'
    })
    // g. The labels alive here that the daemon holds no session for.
    if (otherLabels.size > 0) {
      const known = new Set(rows.map((row) => row.durableLabel))
      const strays = [...otherLabels].filter((label) => !known.has(label))
      if (strays.length > 0) {
        log.info('labels alive on the machine match no session row of it', {
          machineId,
          count: strays.length,
          labels: strays.slice(0, 20),
        })
      }
      await this.repairCensus(machineId, otherLabels, parks)
    }
    this.ports.broadcastSessions()
  }

  /** The sessions of the machine whose park command has not ended; none when unreadable. */
  private async openParks(machineId: MachineId): Promise<ReadonlySet<Session['sessionId']>> {
    try {
      return (await this.ports.openParks?.(machineId)) ?? new Set()
    } catch (err) {
      log.warn('could not read the open park commands of a machine', { machineId, err })
      return new Set()
    }
  }

  /** One entry of the list whose row is this machine's. */
  private async applyHeldEntry(
    machineId: MachineId,
    entry: HeldSessionEntry,
    access: 'allowed' | 'denied',
    parks: ReadonlySet<Session['sessionId']>,
    { endedAfter }: HeldRequestSince,
  ): Promise<void> {
    await this.withSession(entry.sessionId, 'sessionsHeld', async (s) => {
      if (!s || s.machineId !== machineId) return
      // It ended after the daemon listed it (POD-9287): the end is the newer word.
      const ended = () => endedAfter.has(entry.sessionId)
      if (ended()) return
      if (access === 'denied') {
        // S5, today's outcome of a recovery the machine's use refuses: the row ends with the
        // refusal as its reason. No stop is sent: the process is left to the machine.
        if (!s.archived && (s.status === 'live' || s.status === 'starting')) {
          await this.ports.endUnheld(s.sessionId, MACHINE_USE_DENIED)
        }
        return
      }
      if (entry.state === 'running') {
        if (s.archived) {
          // Never made live by the list: an archived row over a running process is retired.
          if (s.status === 'hibernated' || s.status === 'exited') {
            await this.ports.retireArchivedSurvivor(s.sessionId)
          }
          return
        }
        // A park the server ordered and the machine has not ended wins (POD-7756): its row stays
        // parked, and the command ends the process.
        if (parks.has(s.sessionId)) return
        if (entry.bind) {
          await this.ports.applyHeldBind(
            machineId,
            {
              type: 'bind',
              sessionId: entry.sessionId,
              ...entry.bind,
              ...(entry.observerGeneration !== undefined
                ? { observerGeneration: entry.observerGeneration }
                : {}),
            },
            ended,
          )
        }
      }
      // d. Starting or recovering: nothing changes. Any state: the credential it waits for.
      if (entry.needsAccess && !s.archived) {
        await this.sendAccess(s, machineId)
      }
    })
  }

  /** e. A running row the daemon does not hold. */
  private async applyUnheld(
    machineId: MachineId,
    sessionId: Session['sessionId'],
    otherLabels: ReadonlySet<string>,
    { sentAfter }: HeldRequestSince,
  ): Promise<void> {
    await this.withSession(sessionId, 'sessionsHeld', async (s) => {
      if (!s || s.machineId !== machineId || s.archived) return
      if (s.status !== 'live' && s.status !== 'starting') return
      // A start or a reattach sent after the request: the list could not have held it.
      if (sentAfter.has(s.sessionId)) return
      // A run on its way (POD-7680): the command's end decides the row, not this list.
      if (await this.ports.runOpen?.(s.sessionId)) return
      if (otherLabels.has(s.durableLabel)) {
        // Its process lives, and the daemon holds no record of it: order it picked up again.
        await this.reattachSurvivor(s, machineId, 'the machine runs it but holds no record of it')
        return
      }
      log.warn('a running session is not held by its machine: ended as lost', {
        machineId,
        sessionId: s.sessionId,
      })
      await this.ports.endUnheld(s.sessionId, LOST_REASON)
    })
  }

  /** The session's credential, resolved, audited and sent once; a refusal acted on at once. */
  private async sendAccess(session: Session, machineId: MachineId): Promise<void> {
    await this.withAccessRefresh(session, machineId, async (refresh) => {
      if (isRefreshRefused(refresh)) {
        await this.handOnRefusal(session, refresh)
        return
      }
      if (!refresh || session.machineId !== machineId || session.archived) return
      // The access's link is judged at the send, which reads the settings.
      await this.ports.toMachine(machineId, refresh)
    })
  }

  private async withAccessRefresh<T>(
    session: Session,
    machineId: MachineId,
    use: (refresh: AccessRefreshResult) => Promise<T>,
  ): Promise<T> {
    if (this.ports.accessRefresh) return await this.ports.accessRefresh(session, machineId, use)
    return await use(undefined)
  }

  /**
   * THE CENSUS REPAIRS [POD-1953, POD-6349], for the labels alive on the machine that its daemon
   * holds no session for.
   *
   * A park flips the row before its kill is on the wire, and nothing else ever
   * re-asks: a reap that silently failed, or a kill sent into a socket that had
   * already died, leaves a row reading 'hibernated' over a live agent for as
   * long as the fleet stays up (measured: ten such rows across two machines, the
   * oldest a week). Resume then spawns a SECOND process under a label the first
   * still owns, which is how POD-1945 died.
   *
   * The durable host wins, per this module's own rule — so a parked row whose
   * master is alive is revived, not re-killed. Archived rows are excluded:
   * archive means stopped, and {@link onAttached} parks (and verifiably kills) them.
   */
  private async repairCensus(
    machineId: MachineId,
    live: ReadonlySet<string>,
    parks: ReadonlySet<Session['sessionId']>,
  ): Promise<void> {
    const parkedButAlive = await this.candidates(
      machineId,
      (s) =>
        s.machineId === machineId &&
        !s.archived &&
        s.status === 'hibernated' &&
        live.has(s.durableLabel),
    )
    for (const candidate of parkedButAlive) {
      // The daemon MEASURED a live durable host under this row's label —
      // an identity a server-family session never has — so this caller may
      // bypass the server-family hold below: the reattach it triggers is the
      // passive PTY bind, never a spawning adopt.
      await this.withSession(candidate.sessionId, 'durableCensus', async (s) => {
        if (s)
          await this.reviveParkedButAlive(s, machineId, 'the durable host is still running', {
            measuredPtyHost: true,
            parks,
          })
      })
    }
    // ARCHIVED SURVIVORS ARE RE-KILLED, NOT REVIVED [POD-6349]. An archive park
    // now stores its park command with the row (POD-7756); a row parked before
    // that, or whose park ended without ending the process, reads parked over a
    // live agent. The attach pass cannot see it (it parks only rows that still
    // read running) and the revival above deliberately skips archived rows, so
    // the machine's own report orders a park when none is open.
    const archivedButAlive = await this.candidates(
      machineId,
      (s) =>
        s.machineId === machineId &&
        s.archived &&
        (s.status === 'hibernated' || s.status === 'exited') &&
        live.has(s.durableLabel),
    )
    for (const candidate of archivedButAlive) {
      await this.withSession(candidate.sessionId, 'archivedSurvivor', async (s) => {
        if (s) await this.ports.retireArchivedSurvivor(s.sessionId)
      })
    }
  }

  /** Hand a running session's refusal on to credential health; never throws. */
  private async handOnRefusal(session: Session, refused: RefreshRefused): Promise<void> {
    try {
      await this.ports.accessRefused?.(session, refused)
    } catch (err) {
      log.warn('a refused credential was not acted on for its session', {
        sessionId: session.sessionId,
        refusal: refused.refused,
        err,
      })
    }
  }

  /** This machine's resident sessions, and its rows this process holds no copy of, filtered. */
  private async candidates(
    machineId: MachineId,
    keep: (s: RowOnMachine) => boolean,
  ): Promise<RowOnMachine[]> {
    const resident = [...this.ports.sessions()].filter(keep)
    if (!this.ports.rowsOn) return resident
    const ids = new Set(resident.map((s) => s.sessionId))
    const parked = (await this.ports.rowsOn(machineId)).filter(
      (s) => !ids.has(s.sessionId) && keep(s),
    )
    return [...resident, ...parked]
  }

  /** `fn` with the session resident: the map's, else restored for the step. */
  private async withSession(
    sessionId: Session['sessionId'],
    reason: string,
    fn: (session: Session | undefined) => Promise<void>,
  ): Promise<void> {
    const resident = [...this.ports.sessions()].find((s) => s.sessionId === sessionId)
    if (resident || !this.ports.withSession) return await fn(resident)
    await this.ports.withSession(sessionId, reason, fn)
  }

  /**
   * One parked row, one live process: believe the process.
   *
   * The row goes `live` and the daemon is ordered to pick the session up again: it holds the
   * session from that reattach on, and its bind makes the row live for good. A master that
   * turns out to be gone after all ends the held session as a failed recovery, and `onExit`
   * leaves a hibernated row hibernated — a wrong guess here costs a reattach, never a
   * resurrection.
   */
  async reviveParkedButAlive(
    session: Session,
    machineId: MachineId,
    reason: string,
    opts: {
      /** The CALLER measured a live durable host under this row's label —
       *  an identity no server-family session ever has — so the reattach this
       *  revive triggers is the passive PTY bind. Only the census can say it. */
      measuredPtyHost?: boolean
      /** The machine's sessions with an open park command: the held list's pass reads them. */
      parks?: ReadonlySet<Session['sessionId']>
    } = {},
  ): Promise<void> {
    if (session.status !== 'hibernated' && session.status !== 'exited') return
    // A park the machine has not ended wins over the held list's report of a live process
    // (POD-7756). A kill receipt is not held back: it is the park's own measured failure.
    if (opts.parks?.has(session.sessionId)) return
    /**
     * A POSSIBLY-SERVER-FAMILY ROW IS NEVER BLIND-REATTACHED FROM A RECEIPT
     * (POD-2249).
     *
     * For the PTY family the reattach below is passive — it binds an existing
     * master or answers `reattachFailed`; a wrong guess costs a probe. For the
     * server family the reattach path routes to `adoptFromJournal`, and codex's
     * `adopt()` STARTS A FRESH APP-SERVER: an unconfirmed reap would spawn a
     * SECOND credentialed child beside the un-killable first, and every
     * repeated `killed:false` would spawn another. So the row stays parked —
     * needs-recovery, loudly logged — rather than converging through a probe
     * that is not passive for this family. The daemon's reap escalates to
     * SIGKILL on its own; a process that survives that needs an operator, not
     * a spawn loop.
     *
     * THE DRIVER-ID TEST IS NEGATIVE (POD-2456). Only a manifest-declared
     * TERMINAL driver PROVES there is a PTY behind this row, so that is the one
     * answer that unlocks the revive; server, embedded and UNKNOWN all hold.
     * Asking `driverIdIsServerFamily` instead — the first version — inverted on
     * exactly the ids nobody can enumerate: a driver id no manifest HERE
     * declares (a renamed or brand-new server driver bound by a newer daemon,
     * the embedded driver whose id is already written down) answered false AND
     * short-circuited the durable fallback below, which made the guard LESS
     * safe WITH a driver id than without one and walked a version-skewed codex
     * row straight into the spawn loop this whole comment exists to prevent.
     * The drain's twin of the same inversion is POD-2327; the safe direction
     * there is the opposite one, because there the cost of a wrong hold is a
     * re-drain and here it is a second credentialed child.
     *
     * THE TWO WRONG ANSWERS ARE NOT SYMMETRIC, which is what makes folding
     * "unknown" into the hold safe. Hold a row that did have a PTY and it stays
     * parked behind the warn — and the census still repairs it, because it
     * measures the durable host itself and says so via `opts.measuredPtyHost`.
     * Revive a row whose reattach is a spawning `adopt()` and there is a second
     * credentialed child, once per receipt, unbounded. Fail toward the park.
     *
     * THE BOUND DRIVER IS DURABLE SINCE POD-6160 (`boundDriverId`, written by
     * the bind with the row): a parked session leaves memory minutes after it
     * parks and a restart drops every live handle, and neither may change this
     * answer. The resume-kind fallback below now answers only for a row bound
     * before that column, or bound by a daemon that named no driver.
     *
     * THE FALLBACK KEYS ON DURABLE DATA, because `driverId` is transient (set
     * only from the bind frame, absent from `toRow()`, and a hibernated row is
     * deliberately never reattached): a parked server row that survived a
     * server redeploy holds none, and keying on it alone failed OPEN on exactly
     * the rows this guard protects. The persisted `resume.kind` answers for
     * that row — a per-HARNESS fact, so post-redeploy it also holds PTY-driven
     * rows of the harnesses that declare a server driver. RECORDED
     * CONSEQUENCE, not a defect: receipt-driven repair is off for the whole
     * server family (and, post-redeploy, for those harnesses' PTY rows) — a
     * genuinely parked-but-alive row there has only the warn. A row that DID
     * bind a terminal driver needs no fallback: the bind measured which driver
     * is running it, which is strictly better evidence than the per-harness
     * kind, and that is the only case where the short-circuit is a proof
     * rather than a guess.
     */
    if (!opts.measuredPtyHost && mayBeServerDriven(session)) {
      log.warn(
        'a parked possibly-server-driver session still reports a live process — holding the park (needs recovery)',
        {
          sessionId: session.sessionId,
          driverId: session.driverId ?? session.boundDriverId,
          resumeKind: session.resume?.kind,
          status: session.status,
          reason,
        },
      )
      return
    }
    log.warn('a parked session is still running — reviving the row', {
      sessionId: session.sessionId,
      durableLabel: session.durableLabel,
      status: session.status,
      reason,
    })
    // `lastActiveAt` is deliberately NOT stamped. The session is alive but it has
    // not done anything, and pretending otherwise would both reorder the board on
    // a bookkeeping repair and hide the row from the idle governor. If the park
    // was right, the governor takes it again on its next tick — and now the kill
    // reports whether that one landed.
    this.ports.markVolatileSessionDirty(session.sessionId, ['status'])
    await this.ports.write(session, (draft) => {
      draft.status = 'live'
      draft.exitCode = undefined
    })
    await this.reattachSurvivor(session, machineId, reason)
    this.ports.broadcastSessions()
  }

  /**
   * Order the daemon to pick up a session whose process lives: its credential first, on the
   * same ordered socket, then the reattach. A refused credential is acted on at once; the
   * reattach still goes out, so the daemon binds what survives.
   */
  private async reattachSurvivor(
    session: Session,
    machineId: MachineId,
    reason: string,
  ): Promise<void> {
    const message = await this.ports.reattachMessage(session, machineId)
    await this.withAccessRefresh(session, machineId, async (refresh) => {
      const still = () => session.machineId === machineId && !session.archived
      if (!still()) return
      if (!isRefreshRefused(refresh) && refresh) {
        // Judged at the send.
        await this.ports.toMachine(machineId, refresh)
        if (!still()) return
      }
      log.info('ordering a surviving session picked up again', {
        sessionId: session.sessionId,
        machineId,
        reason,
      })
      await this.ports.toMachine(machineId, message)
      if (isRefreshRefused(refresh)) await this.handOnRefusal(session, refresh)
    })
  }

  /**
   * That machine's daemon went away — the SESSION half of `detachDaemon`. The
   * superseded-socket guard, the `machine.disconnected` emit and the machine
   * broadcast are the gateway's; this runs only once the gateway has decided the
   * detach is real, in the same position it occupied before.
   *
   * NO STATUS CHANGES, no mark and nothing is broadcast (ADR 12 D1, POD-6646, POD-7684): the
   * agent is still meant to run, and the daemon's list after the next connect says whether it
   * does. Readers show it as reconnecting from the machine's live connection, which the
   * gateway's machine broadcast already carries.
   */
  onDetached(principal: MachinePrincipal): void {
    const machineId = principal.machine
    for (const s of this.ports.sessions()) {
      if (s.machineId !== machineId) continue
      // Its pictures went with the daemon (POD-4912): the returning daemon
      // rebinds and sends a fresh one. An exited session keeps its last screen.
      s.terminal.linkDetached()
      if (s.markContextOffline()) this.ports.broadcastSessions()
    }
  }
}
