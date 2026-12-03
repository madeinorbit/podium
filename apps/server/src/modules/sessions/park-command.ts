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
 *   The end is logged when it is not a success ({@link onParkEnded}); nothing
 *   retries on a timer.
 * - A WAKE CANCELS: {@link cancelOpenParks} before a session is woken, so a park that still waits
 *   on the server is never sent after the wake.
 * - AN OPEN PARK WINS over the daemon's held list (`machine-reconciler.ts`): while one has not
 *   ended, a `running` entry for its session does not make the row running again
 *   ({@link sessionsWithOpenPark}).
 * - A RESTART WAITS, FOR NOW: a park followed at once by a start of the same session (a
 *   credential's restart with resume) needs the old process gone first, and the start would
 *   cancel a park that still waits. That one caller, the credential switch's `hibernate` port,
 *   waits for its park's end ({@link awaitParkEnded}). TEMPORARY: it goes, with
 *   {@link awaitParkEnded}, when POD-7759 (the credential switch as a run command) lands.
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import { asSessionId, type MachineId, type SessionId } from '@podium/model'
import { MACHINE_COMMAND_END_STATES, SessionParkCommandBody } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import {
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'

const log = createLogger('server:session-park')

/** The kind's name, in one place for the reads below. */
export const SESSION_PARK_KIND = 'session.park' as const

// A park is the server's own decision about its row: no member's access is checked again at the
// hand-over, and the body is complete when it is stored.
defineCommandKind({ kind: SESSION_PARK_KIND, schema: SessionParkCommandBody })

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
 * Store the park command of a session, in the caller's transaction or in one of its own. A
 * machine that refuses commands (unknown or revoked, or its backlog full) gets none: the refusal
 * is logged and the row's park stands, because there is no process this server could end there.
 */
export async function orderPark(
  store: SessionStore,
  target: ParkTarget,
  opts: { readonly now?: number } = {},
): Promise<MachineCommandView | undefined> {
  const body: SessionParkCommandBody = {
    sessionId: target.sessionId,
    durableLabel: target.durableLabel,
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

/** The ids of the session's park commands that have not ended, on its machine. */
async function openParks(store: SessionStore, target: Omit<ParkTarget, 'durableLabel'>) {
  const partition = sessionPartition(target.sessionId)
  return (await store.machineCommands.openOfKind(target.machineId, SESSION_PARK_KIND))
    .filter((command) => command.partition === partition)
    .map((command) => command.id)
}

/** Store a park command for the session unless one has not ended yet. */
export async function ensurePark(store: SessionStore, target: ParkTarget): Promise<void> {
  await store.transact(async () => {
    if ((await openParks(store, target)).length > 0) return
    await orderPark(store, target)
  })
}

/**
 * Cancel the session's park commands that have not ended, before a wake. One still waiting on
 * the server ends `cancelled` and is never sent; for one handed over the cancel is sent, and the
 * daemon stops it unless its end has begun. `except` is the park a restart's run follows
 * (POD-7680 `afterPark`): it stays, and the run waits for it in the session's partition.
 */
export async function cancelOpenParks(
  store: SessionStore,
  target: Omit<ParkTarget, 'durableLabel'>,
  opts: { readonly except?: string } = {},
): Promise<void> {
  for (const id of await openParks(store, target)) {
    if (id !== opts.except) await cancelMachineCommand(store, id)
  }
}

/** The id of the session's newest park command that has not ended, if any. */
export async function openParkOf(
  store: SessionStore,
  sessionId: SessionId,
): Promise<string | undefined> {
  return (
    await store.machineCommands.openOfKindInPartition(
      sessionPartition(sessionId),
      SESSION_PARK_KIND,
    )
  )?.id
}

/** The sessions of a machine with a park command that has not ended: one read for the lot. */
export async function sessionsWithOpenPark(
  store: SessionStore,
  machineId: MachineId,
): Promise<ReadonlySet<SessionId>> {
  const out = new Set<SessionId>()
  for (const command of await store.machineCommands.openOfKind(machineId, SESSION_PARK_KIND)) {
    const sessionId = sessionOfPartition(command.partition)
    if (sessionId) out.add(sessionId)
  }
  return out
}

/** How long a restart waits for its park to end: the old stop request's 10 s, and the hand-over. */
export const PARK_END_WAIT_MS = 15_000

const ENDED: ReadonlySet<string> = new Set(MACHINE_COMMAND_END_STATES)

/**
 * TEMPORARY until POD-7759 (see the header). Wait for the session's open park commands to end, for a caller that starts the session again
 * right after its park (see the header). `ok` when every one succeeded; a park that failed, was
 * cancelled or did not end in `timeoutMs` answers why. The kind's end handler wakes the wait; the
 * store is read again at the deadline, for an end applied in another process.
 */
export async function awaitParkEnded(
  store: SessionStore,
  sessionId: SessionId,
  opts: { readonly timeoutMs?: number } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const row = await store.sessions.getSession(sessionId)
  if (!row) return { ok: true }
  const ids = await openParks(store, { sessionId, machineId: row.machineId as MachineId })
  if (ids.length === 0) return { ok: true }
  const pending = new Set(ids)
  // Ends counted, so one that lands between a read and the wait is not missed.
  let ends = 0
  let wake: () => void = () => {}
  const unsubscribe = onCommandEnded(SESSION_PARK_KIND, async (command) => {
    if (!pending.has(command.id)) return
    ends += 1
    wake()
  })
  const deadline = Date.now() + (opts.timeoutMs ?? PARK_END_WAIT_MS)
  try {
    for (;;) {
      const seen = ends
      const views = await Promise.all(ids.map(async (id) => await getMachineCommand(store, id)))
      const open = views.filter((view) => view !== undefined && !ENDED.has(view.state))
      if (open.length === 0) {
        const unsuccessful = views.find((view) => view !== undefined && view.state !== 'succeeded')
        return unsuccessful
          ? {
              ok: false,
              reason: `the session’s process did not end: ${unsuccessful.reason ?? unsuccessful.state}`,
            }
          : { ok: true }
      }
      const left = deadline - Date.now()
      if (left <= 0) return { ok: false, reason: 'the session’s process has not ended yet' }
      await new Promise<void>((resolve) => {
        if (ends !== seen) return resolve()
        const timer = setTimeout(resolve, left)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  } finally {
    unsubscribe()
  }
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
