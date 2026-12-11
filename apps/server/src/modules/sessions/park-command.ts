/**
 * THE `session.park` MACHINE COMMAND, THE SERVER'S HALF (POD-7756; ADR 15 D4, D5).
 *
 * When the server parks a session (an archive, a person's click, a stop, a closed issue, a freed
 * worktree) it writes the row and stores ONE command for the session's machine: {@link orderPark}.
 * Where the caller writes the row in a transaction, the command is stored in that transaction,
 * so a park and its command exist together or not at all. The daemon stops holding the session,
 * ends its process and reports one result (`apps/daemon/src/runtime/session-park-command.ts`).
 *
 * - THE COMMAND WAITS for an offline machine: it has no latest start, and it is handed over when
 *   the machine connects. Nothing about it is kept in this process.
 * - A PARK IS ORDERED, NOT CONFIRMED. Callers answer once the row and the command are stored.
 *   A failed or unknown end gets a status record on the session and is logged
 *   ({@link onParkEnded}); a success writes no record and clears an earlier warning. Nothing
 *   retries on a timer. Access stops keep their own flag and create no status record.
 * - A WAKE CANCELS: {@link cancelOpenParks} before a session is woken, so a park that still waits
 *   on the server is never sent after the wake.
 * - AN OPEN PARK WINS over the daemon's held list (`machine-reconciler.ts`): while one has not
 *   ended, a `running` entry for its session does not make the row running again
 *   ({@link sessionsWithOpenPark}).
 * - A RESTART IS NO PARK: a credential's restart with resume is one `session.run` command whose
 *   daemon stops the old process itself before the start (POD-7759), so nothing waits for a park.
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import { asSessionId, type MachineId, type SessionId } from '@podium/model'
import { sessionParkStatus } from '@podium/protocol/command-status'
import { SessionParkCommandBody } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import {
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'
import { NO_TARGET } from '../sync-write/registry'
import { assertMayCommandSession, resolveSessionTarget } from './session-access'
import { rowSessionAccess } from './session-gate-rows'

const log = createLogger('server:session-park')

/** The kind's name, in one place for the reads below. */
export const SESSION_PARK_KIND = 'session.park' as const

/**
 * What the serving process does once it handed an access stop over (POD-7880,
 * `access-stop-command.ts`): its flag. It runs after the hand-over's commit, so nothing it does
 * can fail the hand-over; the body goes as it was stored.
 */
export type ParkHandOver = (command: MachineCommandView) => Promise<void>

const handOvers = new WeakMap<SessionStore, ParkHandOver>()

/** The serving process's work after handing over `store`'s access stops. */
export function registerParkHandOver(store: SessionStore, handOver: ParkHandOver): void {
  handOvers.set(store, handOver)
}

// A park is the server's own decision about its row: no member's access is checked again at the
// hand-over, and the body is complete when it is stored. An access stop's flag follows it. A
// stop is never refused for a full backlog (POD-7907): the row is parked in the same write, and a
// park without its command would leave the process running and be revived by the machine's next
// connect; an access stop (POD-7880) would leave only an in-process input hold.
defineCommandKind({
  kind: SESSION_PARK_KIND,
  schema: SessionParkCommandBody,
  neverRefusedForBacklog: true,
  status: {
    view: sessionParkStatus,
    record: 'on-trouble',
    about: (body) =>
      body.stop === undefined ? { kind: 'session', id: body.sessionId } : undefined,
    supersede: true,
    allowed: async (target, principal, { store }) => {
      if (target.kind !== 'session' || principal.kind === 'system') return undefined
      const access = rowSessionAccess(store)
      const resolved = await resolveSessionTarget(principal, asSessionId(target.id), access)
      if (resolved.kind !== 'visible' || resolved.session.sessionId !== target.id) return undefined
      // Putting away a warning needs session access, even if its machine was deleted.
      await assertMayCommandSession(principal, resolved.session, 'effects.dismiss', access)
      return NO_TARGET
    },
  },
  prepare: async (command, store) => {
    const handOver = handOvers.get(store)
    if (handOver && (command.body as { stop?: unknown } | null)?.stop !== undefined) {
      afterCommit(async () => {
        try {
          await handOver(command)
        } catch (err) {
          log.warn('the flag of a stop that was handed over was not raised', {
            commandId: command.id,
            err,
          })
        }
      }, 'access-stop.handed-over')
    }
    return command.body
  },
})

/** The partition of every command about one session: its commands run in order. */
export const sessionPartition = (sessionId: SessionId): string => `session:${sessionId}`

const sessionOfPartition = (partition: string): SessionId | undefined =>
  partition.startsWith('session:') ? asSessionId(partition.slice('session:'.length)) : undefined

/** What a park names of its session. */
export interface ParkTarget {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  readonly durableLabel: string
}

/**
 * Store the park command of a session, in the caller's transaction or in one of its own. ONE
 * OPEN PARK PER SESSION (POD-7907): a park is never refused for a full backlog, so its number is
 * bounded here instead: while the session has a park that has not ended and whose cancel was not
 * asked for, a second park joins it and stores nothing. An access stop (POD-7880) is not a park
 * of the row and keeps its own one-per-session rule (`access-stop-command.ts`). A machine that
 * refuses commands (unknown or revoked) gets none: the refusal is logged and the row's park
 * stands, because there is no process this server could end there.
 */
export async function orderPark(
  store: SessionStore,
  target: ParkTarget,
  opts: {
    readonly now?: number
    readonly freeWorktree?: SessionParkCommandBody['freeWorktree']
  } = {},
): Promise<MachineCommandView | undefined> {
  const joined = (await openParks(store, target)).find((command) => !command.cancelRequested)
  if (joined) {
    const command = await getMachineCommand(store, joined.id)
    const previous = SessionParkCommandBody.safeParse(command?.body)
    if (
      !opts.freeWorktree ||
      (previous.success &&
        JSON.stringify(previous.data.freeWorktree) === JSON.stringify(opts.freeWorktree))
    )
      return command
    await cancelMachineCommand(store, joined.id)
  }
  const body: SessionParkCommandBody = {
    sessionId: target.sessionId,
    durableLabel: target.durableLabel,
    ...(opts.freeWorktree ? { freeWorktree: opts.freeWorktree } : {}),
  }
  try {
    const { command } = await createMachineCommand(
      store,
      {
        id: `park:${target.sessionId}:${randomUUID()}`,
        machineId: target.machineId,
        kind: SESSION_PARK_KIND,
        partition: sessionPartition(target.sessionId),
        body,
      },
      opts.now !== undefined ? { now: opts.now } : {},
    )
    return command
  } catch (err) {
    if (!(err instanceof MachineCommandRefusedError)) throw err
    log.warn('the park of a session was stored without a command for its machine', {
      sessionId: target.sessionId,
      machineId: target.machineId,
      refusal: err.refusal,
    })
    return undefined
  }
}

/**
 * Whether a stored park body is an access stop (POD-7880, `access-stop-command.ts`): its row
 * still runs, so it is not a park of the row. A wake never cancels one, a stop of the row still
 * stores its own park, and the machine's held list still binds the running session.
 */
export function isAccessStopBody(bodyJson: string): boolean {
  try {
    return (JSON.parse(bodyJson) as { stop?: unknown } | null)?.stop !== undefined
  } catch {
    return false
  }
}

/**
 * The session's park commands that have not ended, on its machine (no access stop): one read of
 * the session's partition.
 */
async function openParks(store: SessionStore, target: Omit<ParkTarget, 'durableLabel'>) {
  return (
    await store.machineCommands.openAllOfKindInPartition(
      sessionPartition(target.sessionId),
      SESSION_PARK_KIND,
    )
  ).filter(
    (command) => command.machineId === target.machineId && !isAccessStopBody(command.bodyJson),
  )
}

/**
 * Cancel the session's park commands that have not ended, before a wake. One still waiting on
 * the server ends `cancelled` and is never sent; for one handed over the cancel is sent, and the
 * daemon stops it unless its end has begun.
 */
export async function cancelOpenParks(
  store: SessionStore,
  target: Omit<ParkTarget, 'durableLabel'>,
): Promise<void> {
  for (const { id } of await openParks(store, target)) await cancelMachineCommand(store, id)
}

/**
 * The sessions of a machine with a park command that has not ended: one read for the lot. An
 * access stop is not one: its row still runs until the stop ends.
 */
export async function sessionsWithOpenPark(
  store: SessionStore,
  machineId: MachineId,
): Promise<ReadonlySet<SessionId>> {
  const out = new Set<SessionId>()
  for (const command of await store.machineCommands.openOfKind(machineId, SESSION_PARK_KIND)) {
    if (isAccessStopBody(command.bodyJson)) continue
    const sessionId = sessionOfPartition(command.partition)
    if (sessionId) out.add(sessionId)
  }
  return out
}

/**
 * How a park ended. `succeeded` changes nothing, and neither does a cancel (a wake asked for it);
 * `failed` and `unknown` are logged with the session and the reason. Nothing retries.
 */
export async function onParkEnded(command: MachineCommandView): Promise<void> {
  if (command.state !== 'failed' && command.state !== 'unknown') return
  const parsed = SessionParkCommandBody.safeParse(command.body)
  log.warn('a park did not end the session’s process', {
    sessionId: parsed.success ? parsed.data.sessionId : undefined,
    machineId: command.machineId,
    commandId: command.id,
    state: command.state,
    reason: command.reason,
  })
}

onCommandEnded(SESSION_PARK_KIND, onParkEnded)
