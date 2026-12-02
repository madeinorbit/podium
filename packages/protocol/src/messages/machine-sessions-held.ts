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
 *   and the durable labels alive on the machine that belong to no held session.
 * - `sessionEnded`: a held session's process exited, its start failed or its recovery failed. A
 *   durable report: it is removed from the record and stored for the server in one daemon
 *   transaction, and waits until the server confirms it with `daemonReportConfirmed`.
 *
 * Neither the request nor the list is queued: a lost one is repeated by the next connect. Both
 * sides send these only once the other side accepted {@link CAP_MACHINE_SESSIONS_HELD_V1}. There is
 * no second path for a daemon without it (the operator's decision of 2026-12-01).
 */
import { AgentKind, Geometry, SessionIdField } from '@podium/model'
import { z } from 'zod'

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
 */
export const HELD_SESSION_STATES = ['starting', 'running', 'recovering'] as const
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
  configureFields: z.array(z.string().min(1)).optional(),
  attachKinds: z.array(z.enum(['engine', 'client'])).optional(),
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
  sessions: z.array(HeldSessionEntry),
  /** Labels alive in the durable host that belong to no held session. */
  otherDurableLabels: z.array(z.string()),
})
export type MachineSessionsHeldMessage = z.infer<typeof MachineSessionsHeldMessage>

/** How a held session ended. */
export const SessionEnd = z.discriminatedUnion('kind', [
  /** Its process exited with this code. */
  z.object({ kind: z.literal('exited'), code: z.number().int() }),
  /** Its start failed: nothing runs. */
  z.object({ kind: z.literal('start-failed'), message: z.string() }),
  /** Its recovery failed: nothing the daemon could attach to runs. */
  z.object({ kind: z.literal('recovery-failed'), reason: z.string() }),
])
export type SessionEnd = z.infer<typeof SessionEnd>

/** daemon → server, durable event: a held session ended. */
export const SessionEndedMessage = z.object({
  type: z.literal('sessionEnded'),
  deliveryId: z.string().min(1),
  sessionId: SessionIdField,
  /** The observer generation the ended process ran under, when it had one. */
  observerGeneration: z.number().int().positive().optional(),
  end: SessionEnd,
})
export type SessionEndedMessage = z.infer<typeof SessionEndedMessage>

/** The `type` of the durable end report, as the daemon's report store keys it. */
export const SESSION_ENDED = 'sessionEnded' as const
