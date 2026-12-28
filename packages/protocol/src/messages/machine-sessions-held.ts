/**
 * THE SESSIONS A DAEMON HOLDS, ON THE WIRE (POD-7684; ADR 15 D2, D4, D5).
 *
 * The daemon keeps a record of every session it is responsible for (a start it accepted, a
 * running process, a recovery) in its own database, and after a restart it picks the surviving
 * ones up again by itself, with or without a link. The server no longer asks about sessions one
 * by one after a connect: it asks once for the whole list and applies it from its database.
 *
 * Server to daemon:
 * - `machineSessionsHeldRequest`: sent once after every connect, after the control frames the
 *   server had queued for the machine. Frames on one link arrive in order, and the daemon writes
 *   a start to its record when it receives it, so the answer covers every start sent before.
 *
 * Daemon to server:
 * - `machineSessionsHeld`: the answer, made off the connect path: one entry per held session,
 *   the durable labels alive on the machine that belong to no held session, and the sessions
 *   whose `sessionEnded` report the server has not confirmed.
 * - the `sessionEnded` report (a kind of machine report, `machine-reports.ts`, POD-7725): a held
 *   session's process exited, its start failed or its recovery failed. It is removed from the
 *   record and stored for the server in one daemon transaction, and waits until the server says
 *   it saved it.
 *
 * Neither the request nor the list is queued: a lost one is repeated by the next connect. Both
 * sides send these only once the other side accepted {@link CAP_MACHINE_SESSIONS_HELD_V1}. There is
 * no second path for a daemon without it (the operator's decision of 2026-12-01).
 */
import {
  AgentKind,
  boundedArray,
  Geometry,
  MACHINE_SESSIONS_MAX,
  SessionIdField,
  WIRE_SHORT_LIST_MAX,
} from '@podium/model'
import { z } from 'zod'
import { ParkReason } from './hibernation'

/** The daemon holds and reports its sessions: handshake and build-report capability. */
export const CAP_MACHINE_SESSIONS_HELD_V1 = 'machine.sessions-held.v1' as const

/** server → daemon: list the sessions you hold. */
export const MachineSessionsHeldRequestMessage = z.object({
  type: z.literal('machineSessionsHeldRequest'),
  requestId: z.string().min(1),
})
export type MachineSessionsHeldRequestMessage = z.infer<typeof MachineSessionsHeldRequestMessage>

/**
 * Where a held session stands on the daemon.
 * - `starting`: a start was accepted and has not bound yet.
 * - `running`: the process runs and the daemon is bound to it.
 * - `recovering`: the daemon is picking it up again after its own restart, or waits for the
 *   session's credential before a recovery may start a process.
 * - `parking`: the daemon decided to park or retire it (POD-7681) and is ending its process; its
 *   `sessionEnded` report follows.
 */
export const HELD_SESSION_STATES = ['starting', 'running', 'recovering', 'parking'] as const
export const HeldSessionState = z.enum(HELD_SESSION_STATES)
export type HeldSessionState = z.infer<typeof HeldSessionState>

/** What a `bind` carries, as one held entry restates it. */
export const HeldSessionBind = z.object({
  cmd: z.string(),
  cwd: z.string(),
  agentKind: AgentKind,
  geometry: Geometry.optional(),
  pictures: z.literal(true).optional(),
  driverId: z.string().min(1).optional(),
  requestedDriverId: z.string().min(1).optional(),
  configureFields: boundedArray(z.string().min(1), WIRE_SHORT_LIST_MAX).optional(),
  attachKinds: boundedArray(z.enum(['engine', 'client']), WIRE_SHORT_LIST_MAX).optional(),
})
export type HeldSessionBind = z.infer<typeof HeldSessionBind>

/** One session the daemon holds. */
export const HeldSessionEntry = z.object({
  sessionId: SessionIdField,
  durableLabel: z.string(),
  state: HeldSessionState,
  /** Why the session is in this state, for a person: what a recovery waits for. */
  reason: z.string().optional(),
  /** The facts of the session's last bind; present once it is `running`. */
  bind: HeldSessionBind.optional(),
  /** The observer generation the daemon uses for the session, when it observes one. */
  observerGeneration: z.number().int().positive().optional(),
  /** The session runs on a Podium credential the daemon does not hold. */
  needsAccess: z.literal(true).optional(),
})
export type HeldSessionEntry = z.infer<typeof HeldSessionEntry>

/** daemon → server: the answer to one request. */
export const MachineSessionsHeldMessage = z.object({
  type: z.literal('machineSessionsHeld'),
  requestId: z.string().min(1),
  sessions: boundedArray(HeldSessionEntry, MACHINE_SESSIONS_MAX),
  /** Labels alive in the durable host that belong to no held session. */
  otherDurableLabels: boundedArray(z.string(), MACHINE_SESSIONS_MAX),
  /**
   * Sessions whose `sessionEnded` report waits on the daemon or for the server's confirmation
   * (POD-9264): that report says how they ended, so the list does not end them as lost.
   */
  endsWaiting: boundedArray(SessionIdField, MACHINE_SESSIONS_MAX).optional(),
})
export type MachineSessionsHeldMessage = z.infer<typeof MachineSessionsHeldMessage>

/** How a held session ended. */
export const SessionEnd = z.discriminatedUnion('kind', [
  /**
   * Its process exited with this code. `turnHadEnded` (POD-7757): at the exit, the daemon's stored
   * observer checkpoint had an end-of-turn mark that was not closing, and nothing was typed into
   * the session after it. Absent when the daemon observes no turns for the session.
   */
  z.object({
    kind: z.literal('exited'),
    code: z.number().int(),
    turnHadEnded: z.boolean().optional(),
  }),
  /** Its start failed: nothing runs. */
  z.object({ kind: z.literal('start-failed'), message: z.string() }),
  /** Its recovery failed: nothing the daemon could attach to runs. */
  z.object({ kind: z.literal('recovery-failed'), reason: z.string() }),
  /**
   * The daemon parked it by its own decision (POD-7681): the process ended, the conversation is
   * kept and the session can be woken. `detail` is the rule's own reason text, for the log.
   */
  z.object({
    kind: z.literal('parked'),
    because: ParkReason,
    detail: z.string().max(200).optional(),
  }),
  /**
   * The daemon retired it by its own decision (POD-7681): a shell nobody used ended, and its row
   * goes. `detail` is the rule's own reason text, for the log.
   */
  z.object({
    kind: z.literal('retired'),
    because: ParkReason,
    detail: z.string().max(200).optional(),
  }),
])
export type SessionEnd = z.infer<typeof SessionEnd>

/** The body of the `sessionEnded` report, an event: a held session ended. */
export const SessionEndedReport = z.object({
  sessionId: SessionIdField,
  /** The observer generation the ended process ran under, when it had one. */
  observerGeneration: z.number().int().positive().optional(),
  end: SessionEnd,
})
export type SessionEndedReport = z.infer<typeof SessionEndedReport>
