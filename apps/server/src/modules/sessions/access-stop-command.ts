/**
 * AN ACCESS STOP IS ONE SAVED MACHINE COMMAND (POD-7880; ADR 15 D4, D5).
 *
 * A session stops because the person it runs for left the workspace (removed or disabled), or
 * because the credential it runs on was removed or withdrawn. The stop is a `session.park`
 * command with a `stop` part (`SessionParkCommandBody`): any process, a background worker with
 * no machine link included, saves it in its own transaction, and whichever process holds the
 * machine's link when it connects hands it over. Nothing about it is kept in a process.
 *
 * - NOW: the daemon ends the process at once, its turn cut. AT THE TURN'S END: the daemon lets
 *   the turn running when the command starts end first, but no later than `afterTurn.by`
 *   ({@link TURN_STOP_CEILING_MS} after the change), and judges the turn on its own agent state.
 * - THE OPEN COMMAND IS THE STATE: the stop, the deadline, and the input hold (a session with an
 *   open access stop takes no input). The session row's `stopping` column is its view, written
 *   in the same transactions that save, replace, cancel or end the command: a change of it is a
 *   change of the session record, which every process hears through local refresh
 *   (`AccessStopHolds`) and client apps see. Cancelling it (the person was enabled again) is the
 *   withdrawal: one still waiting on the server is never sent; one handed over is cancelled on
 *   the daemon unless the end has begun.
 * - ONE STOP PER SESSION. A second stop for a session whose open stop already runs now, or
 *   waits for the turn's end when this one would too, adds nothing. A stop now where one waits
 *   for the turn's end cancels that one and saves the new one in the same transaction: the
 *   session's commands run one at a time in order, so the new one would otherwise wait behind
 *   the old one's wait.
 * - THE ROW is still running while the command is open. The process that receives the stop's
 *   successful end parks it ({@link registerAccessStopHandlers}); a process with no handlers
 *   (a background worker) leaves it to the machine reconciler, which finds the session gone
 *   from the daemon's held list.
 * - A HEADLESS session runs a process per turn and keeps its row while its thread lives: its
 *   stop is a `session.interrupt` command for the running turn, and its next turn is judged and
 *   refused at its start.
 * - A daemon from before the `stop` part parks at once: a disable then cuts the turn too.
 */
import { randomUUID } from 'node:crypto'
import { createLogger, describeError } from '@podium/logger'
import {
  type AccessRefusal,
  asSessionId,
  type CredentialId,
  isAccessRefusal,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { SessionParkCommandBody } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type { SessionStopping } from '../../store/types'
import { TURN_STOP_CEILING_MS } from '../credentials/health'
import {
  cancelMachineCommand,
  createMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'
import { createInterruptCommand } from './interrupt-command'
import { SESSION_PARK_KIND, sessionPartition } from './park-command'

const log = createLogger('server:access-stop')

/**
 * What a stop is for: the person who left, or the credential that was taken away, with the
 * refusal that took it (absent: judged again when the stop is handed over).
 */
export type AccessStopFor =
  | { readonly member: UserId }
  | { readonly credential: CredentialId; readonly refusal?: AccessRefusal }

/** `now`: the turn is cut. `at-turn-end`: the turn running when it starts may end first. */
export type AccessStopMode = 'now' | 'at-turn-end'

/** An open access stop, as its command says. */
export interface OpenAccessStop {
  readonly commandId: string
  readonly sessionId: SessionId
  readonly for: AccessStopFor
  readonly mode: AccessStopMode
}

/** The session a stop is saved for. */
export interface AccessStopTarget {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  readonly durableLabel: string
  readonly headless?: boolean
}

export const sameStopFor = (a: AccessStopFor, b: AccessStopFor): boolean =>
  'member' in a
    ? 'member' in b && a.member === b.member
    : 'credential' in b && a.credential === b.credential

/** The access stop a park command carries, or `undefined` for a plain park (or another kind). */
export function accessStopOf(
  command: Pick<MachineCommandView, 'id' | 'kind' | 'body'>,
): OpenAccessStop | undefined {
  if (command.kind !== SESSION_PARK_KIND) return undefined
  return stopOfBody(command.id, command.body)
}

/** The access stop of a park's stored body (`openOfKind`'s JSON text). */
function accessStopOfStored(command: { id: string; bodyJson: string }): OpenAccessStop | undefined {
  let body: unknown
  try {
    body = JSON.parse(command.bodyJson)
  } catch {
    return undefined
  }
  return stopOfBody(command.id, body)
}

function stopOfBody(commandId: string, body: unknown): OpenAccessStop | undefined {
  const parsed = SessionParkCommandBody.safeParse(body)
  if (!parsed.success || !parsed.data.stop) return undefined
  const stop = parsed.data.stop
  return {
    commandId,
    sessionId: asSessionId(parsed.data.sessionId),
    for:
      'member' in stop.for
        ? { member: stop.for.member as UserId }
        : {
            credential: stop.for.credential as CredentialId,
            ...(isAccessRefusal(stop.for.refusal) ? { refusal: stop.for.refusal } : {}),
          },
    mode: stop.afterTurn ? 'at-turn-end' : 'now',
  }
}

/** What saving a stop came to. */
export type OrderedAccessStop =
  /** A new stop was saved (`replaced`: it took the place of one that waited for the turn). */
  | { readonly saved: true; readonly replaced: boolean }
  /** An open stop or park already ends the session at least as soon; nothing was saved. */
  | { readonly saved: false; readonly reason: 'already' | 'refused' }

/** The open parks of the session on its machine, plain and access stops alike. */
async function openParksOf(
  store: SessionStore,
  target: Pick<AccessStopTarget, 'sessionId' | 'machineId'>,
): Promise<{ id: string; stop: OpenAccessStop | undefined }[]> {
  const partition = sessionPartition(target.sessionId)
  // A command whose cancel was asked for will not stand: it neither holds the session nor stands
  // in for a new stop (a member disabled again before the machine answered the cancel).
  return (await store.machineCommands.openOfKind(target.machineId, SESSION_PARK_KIND))
    .filter((command) => command.partition === partition && !command.cancelRequested)
    .map((command) => ({ id: command.id, stop: accessStopOfStored(command) }))
}

/**
 * Save the stop of one session, in the caller's transaction or one of its own. `by` is the
 * latest end of a stop at the turn's end (epoch ms). A machine that refuses commands (unknown,
 * revoked, its backlog full) gets none: logged, as a park is.
 */
export async function orderAccessStop(
  store: SessionStore,
  target: AccessStopTarget,
  stop: { readonly for: AccessStopFor; readonly mode: AccessStopMode; readonly by?: number },
  opts: { readonly now?: number } = {},
): Promise<OrderedAccessStop> {
  const now = opts.now ?? Date.now()
  if (target.headless) {
    // A headless turn is cut; the next one is judged at its start.
    if (stop.mode === 'at-turn-end') return { saved: false, reason: 'already' }
    try {
      await createInterruptCommand(store, {
        sessionId: target.sessionId,
        machineId: target.machineId,
        now,
      })
      return { saved: true, replaced: false }
    } catch (err) {
      if (!(err instanceof MachineCommandRefusedError)) throw err
      log.warn('the stop of a headless session was not saved', {
        sessionId: target.sessionId,
        refusal: err.refusal,
      })
      return { saved: false, reason: 'refused' }
    }
  }
  return await store.transact(async () => {
    const waiting: string[] = []
    for (const { stop: open } of await openParksOf(store, target)) {
      // A plain park, or a stop now: the session ends at least as soon already.
      if (!open || open.mode === 'now') return { saved: false, reason: 'already' } as const
      if (stop.mode === 'at-turn-end') return { saved: false, reason: 'already' } as const
      waiting.push(open.commandId)
    }
    for (const id of waiting) await cancelMachineCommand(store, id, { now })
    const body: SessionParkCommandBody = {
      sessionId: target.sessionId,
      durableLabel: target.durableLabel,
      stop: {
        for:
          'member' in stop.for
            ? { member: stop.for.member }
            : {
                credential: stop.for.credential,
                ...(stop.for.refusal ? { refusal: stop.for.refusal } : {}),
              },
        ...(stop.mode === 'at-turn-end'
          ? { afterTurn: { by: new Date(stop.by ?? now).toISOString() } }
          : {}),
      },
    }
    const commandId = `stop:${target.sessionId}:${randomUUID()}`
    try {
      await createMachineCommand(
        store,
        {
          id: commandId,
          machineId: target.machineId,
          kind: SESSION_PARK_KIND,
          partition: sessionPartition(target.sessionId),
          body,
        },
        { now },
      )
    } catch (err) {
      if (!(err instanceof MachineCommandRefusedError)) throw err
      log.warn('the stop of a session was not saved: its machine refuses commands', {
        sessionId: target.sessionId,
        machineId: target.machineId,
        refusal: err.refusal,
      })
      return { saved: false, reason: 'refused' } as const
    }
    // The row's view of the stop, in the same transaction (it takes the place of a waiting one).
    await store.sessions.setStopping(target.sessionId, {
      commandId,
      when: stop.mode,
      ...(body.stop?.afterTurn ? { by: body.stop.afterTurn.by } : {}),
      for: body.stop!.for as SessionStopping['for'],
    })
    return { saved: true, replaced: waiting.length > 0 } as const
  })
}

/** The open access stops of one session. */
export async function openAccessStopsOf(
  store: SessionStore,
  target: Pick<AccessStopTarget, 'sessionId' | 'machineId'>,
): Promise<OpenAccessStop[]> {
  const out: OpenAccessStop[] = []
  for (const { stop } of await openParksOf(store, target)) if (stop) out.push(stop)
  return out
}

/** The open access stops on a machine, by session: one read for the lot. */
export async function openAccessStopsOn(
  store: SessionStore,
  machineId: MachineId,
): Promise<Map<SessionId, OpenAccessStop>> {
  const out = new Map<SessionId, OpenAccessStop>()
  for (const command of await store.machineCommands.openOfKind(machineId, SESSION_PARK_KIND)) {
    if (command.cancelRequested) continue
    const open = accessStopOfStored(command)
    if (open) out.set(open.sessionId, open)
  }
  return out
}

/**
 * Cancel the session's open access stops that `match` picks: the withdrawal of a stop that has
 * not run (the person was enabled again, the credential is allowed again). Answers the stops it
 * cancelled.
 */
export async function cancelAccessStops(
  store: SessionStore,
  target: Pick<AccessStopTarget, 'sessionId' | 'machineId'>,
  match: (stop: OpenAccessStop) => boolean,
  opts: { readonly now?: number } = {},
): Promise<OpenAccessStop[]> {
  return await store.transact(async () => {
    const cancelled: OpenAccessStop[] = []
    for (const open of await openAccessStopsOf(store, target)) {
      if (!match(open)) continue
      await cancelMachineCommand(
        store,
        open.commandId,
        opts.now !== undefined ? { now: opts.now } : {},
      )
      cancelled.push(open)
    }
    if (cancelled.length > 0)
      await clearStopping(store, target.sessionId, (id) =>
        cancelled.some((open) => open.commandId === id),
      )
    return cancelled
  })
}

/**
 * Clear the row's view of its stop when it names a command `ended` picks, in the transaction
 * that cancels or ends that command. A newer stop that took its place keeps its own.
 */
async function clearStopping(
  store: SessionStore,
  sessionId: SessionId,
  ended: (commandId: string) => boolean,
): Promise<void> {
  const stopping = await store.sessions.stoppingOf(sessionId)
  if (stopping && ended(stopping.commandId)) await store.sessions.setStopping(sessionId, null)
}

/** What the process that serves a workspace does when one of its access stops ended. */
export interface AccessStopHandlers {
  /** The stop ended the process: park the row (after the commit). Idempotent. */
  stopped(stop: OpenAccessStop, command: MachineCommandView): Promise<void>
}

const handlers = new WeakMap<SessionStore, AccessStopHandlers>()

/** The serving process's handlers for `store`'s access stops. */
export function registerAccessStopHandlers(store: SessionStore, h: AccessStopHandlers): void {
  handlers.set(store, h)
}

/**
 * How an access stop ended. `succeeded`: the row is parked after the commit, where it ended. A
 * stop that did not end the process (`failed`: its end was not confirmed; `unknown`: the
 * machine's history was reset) fails closed, as the in-process stop did: it is saved again for
 * the end of the current turn, the ceiling counted from now, so the input stays held and the
 * stop runs at the next turn boundary or at the ceiling. A cancel (the access came back) and an
 * expiry change nothing more. Every end clears the row's `stopping` when it names this command.
 */
onCommandEnded(SESSION_PARK_KIND, async (command, { store }) => {
  const stop = accessStopOf(command)
  if (!stop) return
  // However it ended, the row no longer shows this stop (a re-order below saves its own).
  await clearStopping(store, stop.sessionId, (id) => id === command.id)
  if (command.state === 'failed' || command.state === 'unknown') {
    await orderAgain(store, command, stop)
    return
  }
  if (command.state !== 'succeeded') return
  const h = handlers.get(store)
  if (!h) return
  afterCommit(async () => {
    try {
      await h.stopped(stop, command)
    } catch (error) {
      log.warn('the row of a stopped session could not be parked', {
        sessionId: stop.sessionId,
        err: describeError(error),
      })
    }
  }, 'access-stop.stopped')
})

async function orderAgain(
  store: SessionStore,
  command: MachineCommandView,
  stop: OpenAccessStop,
): Promise<void> {
  const row = await store.sessions.getSession(stop.sessionId)
  if (!row || (row.status !== 'live' && row.status !== 'starting') || row.deletedAt) return
  log.warn('an access stop did not end the session’s process; it is saved again', {
    sessionId: stop.sessionId,
    commandId: command.id,
    state: command.state,
    reason: command.reason,
  })
  const now = Date.now()
  await orderAccessStop(
    store,
    { sessionId: row.id, machineId: row.machineId, durableLabel: row.durableLabel },
    { for: stop.for, mode: 'at-turn-end', by: now + TURN_STOP_CEILING_MS },
    { now },
  )
}
