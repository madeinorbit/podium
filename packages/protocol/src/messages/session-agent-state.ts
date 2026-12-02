/**
 * THE AGENT STATE THE DAEMON OWNS, ON THE WIRE (POD-7682; ADR 15 D2, D3, D4, D6).
 *
 * The daemon works out each session's agent state once, keeps it in its own database and tells
 * the server the whole current value. The server stores what it is told and starts the reactions
 * that concern people (attention, notifications, offers, snoozes, issue activity). The daemon also
 * runs the observers' acceptance check itself, against the checkpoint it keeps, so no hook waits
 * for the server.
 *
 * Daemon to server, each a durable report that waits in the daemon's database until the server
 * answers with `daemonReportConfirmed`:
 * - `sessionAgentState`: the session's whole current agent state. A value: while it waits, only
 *   the newest one is kept, and a replaced one moves to the end of the send order.
 * - `sessionObservationCheckpoint`: the observer's accepted position. A value, like the state.
 *   The server keeps a copy only for its terminal proof (hibernation and the reaper), until
 *   POD-7681 (Daemon-decided hibernation) removes that proof.
 * - `sessionProviderRebound`: the agent replaced its own provider session (for example `/new`)
 *   and the daemon now observes the new one. An event: every one is kept and sent in order.
 *
 * Sent only to a server that accepted {@link CAP_SESSION_AGENT_STATE_V1}. A daemon without it is
 * not given a second path: its sessions read as `unknown` until it updates.
 */
import { AgentRuntimeState, SessionIdField } from '@podium/model'
import { z } from 'zod'
import { ObservationProvider, SessionObservationCheckpointV1 } from './runtime-state'

/** The daemon reports agent state as a value: handshake and build-report capability. */
export const CAP_SESSION_AGENT_STATE_V1 = 'session.agent-state.v1' as const

/** daemon → server, durable value: the session's whole agent state. */
export const SessionAgentStateMessage = z.object({
  type: z.literal('sessionAgentState'),
  deliveryId: z.string().min(1),
  sessionId: SessionIdField,
  /** Includes the working time total, the turn marker and the subagents. */
  state: AgentRuntimeState,
  /**
   * The value came only from history the observer folded again (a bootstrap, or the snapshot of
   * a process that survived a reattach), not from a live edge. The server stores it and runs no
   * reactions: replayed history causes no notification, auto-continue or attention, as the
   * observation path ran none for a snapshot. Absent for a live change.
   */
  replayed: z.literal(true).optional(),
})
export type SessionAgentStateMessage = z.infer<typeof SessionAgentStateMessage>

/**
 * What the daemon's acceptance check answered for the observation that moved the checkpoint.
 * `checkpoint_replayed`: a replacement observer replayed the stored checkpoint exactly under its
 * new generation. The check refuses it as a duplicate, but it proves the terminal fence survived
 * the reattach, so the server renews an unconsumed terminal candidate.
 */
export const ObservationCheckpointOutcome = z.enum([
  'snapshot_applied',
  'live_transition_accepted',
  'live_refresh_accepted',
  'checkpoint_replayed',
])
export type ObservationCheckpointOutcome = z.infer<typeof ObservationCheckpointOutcome>

/** daemon → server, durable value: the observer's accepted checkpoint. */
export const SessionObservationCheckpointMessage = z.object({
  type: z.literal('sessionObservationCheckpoint'),
  deliveryId: z.string().min(1),
  sessionId: SessionIdField,
  provider: ObservationProvider,
  /** UNBRANDED BY DECISION: the PROVIDER's own session id, not Podium's. */
  providerSessionId: z.string().min(1).nullable(),
  bindingVersion: z.number().int().positive(),
  observerGeneration: z.number().int().positive(),
  checkpoint: SessionObservationCheckpointV1,
  outcome: ObservationCheckpointOutcome,
})
export type SessionObservationCheckpointMessage = z.infer<
  typeof SessionObservationCheckpointMessage
>

/**
 * daemon → server, durable event: the agent replaced its own provider session and the daemon
 * observes the new one under `bindingVersion` and `observerGeneration` (each one more than
 * before, as the server's own rebind counted them).
 */
export const SessionProviderReboundMessage = z.object({
  type: z.literal('sessionProviderRebound'),
  deliveryId: z.string().min(1),
  sessionId: SessionIdField,
  provider: ObservationProvider,
  /** UNBRANDED BY DECISION: the PROVIDER's own session ids, not Podium's. */
  priorProviderSessionId: z.string().min(1).nullable(),
  nextProviderSessionId: z.string().min(1),
  resumeKind: z.string().min(1),
  bindingVersion: z.number().int().positive(),
  observerGeneration: z.number().int().positive(),
})
export type SessionProviderReboundMessage = z.infer<typeof SessionProviderReboundMessage>

/** The daemon reports about agent state that wait for the server's confirmation. */
export const SESSION_AGENT_STATE_REPORT_TYPES = [
  'sessionAgentState',
  'sessionObservationCheckpoint',
  'sessionProviderRebound',
] as const
export type SessionAgentStateReportType = (typeof SESSION_AGENT_STATE_REPORT_TYPES)[number]
