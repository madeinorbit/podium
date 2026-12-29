/**
 * THE AGENT STATE THE DAEMON OWNS, ON THE WIRE (POD-7682; ADR 15 D2, D3, D4, D6).
 *
 * The daemon works out each session's agent state once, keeps it in its own database and tells
 * the server the whole current value. The server stores what it is told and starts the reactions
 * that concern people (attention, notifications, offers, snoozes, issue activity). The daemon also
 * runs the observers' acceptance check itself, against the checkpoint it keeps, so no hook waits
 * for the server.
 *
 * Daemon to server, each a kind of machine report (`machine-reports.ts`, POD-7725): it waits in
 * the daemon's database until the server says it saved it.
 * - `sessionAgentState`: the session's whole current agent state, the source of the saved reading
 *   `session.agentState` (POD-9448). A value: while it waits, only the newest one is kept, and a
 *   replaced one moves to the end of the send order.
 * - `sessionObserverIdentity`: the observer identity of the session's lease (provider, provider
 *   session id, binding version, generation). A value, set only when one of the four changes
 *   (POD-7757). The observer's checkpoint itself stays on the daemon.
 * - `sessionProviderRebound`: the agent replaced its own provider session (for example `/new`)
 *   and the daemon now observes the new one. An event: every one is kept and sent in order.
 *
 * Reported only to a server that accepted `machine.reports.v1`. The capability
 * {@link CAP_SESSION_AGENT_STATE_V1} still says the daemon owns the state (the server sends it the
 * stored working time total); a daemon without it is not given a second path: its sessions read
 * as `unknown` until it updates.
 */
import { AgentRuntimeState, AgentState, SessionIdField } from '@podium/model'
import { z } from 'zod'
import { ObservationProvider } from './runtime-state'

/** The daemon reports agent state as a value: handshake and build-report capability. */
export const CAP_SESSION_AGENT_STATE_V1 = 'session.agent-state.v1' as const

/** The largest body of the kind: a request's content is in it twice while `runtime` is there. */
export const SESSION_AGENT_STATE_REPORT_MAX_BYTES = 128 * 1024

/** The body of the `sessionAgentState` report, a value: the session's whole agent state. */
export const SessionAgentStateReport = z.object({
  sessionId: SessionIdField,
  /** What the agent does, with its turn times and working time. */
  state: AgentState,
  /**
   * The same state in the old form, for the readers of the session record's `agentState` only. It
   * goes with that field ("Old fields out of the record"); a report without it leaves the field.
   * It rides along and never causes a report: a change in it alone (the subagent count during a
   * turn) is not sent, and the field catches up with the next change of `state`.
   * Never how sure or when the machine last observed it (POD-8052): those stay on
   * the machine, and a state that differs from the one last reported only in them is not
   * reported at all.
   */
  runtime: AgentRuntimeState.optional(),
  /** When the daemon stored this value (its own clock), strictly rising per session (POD-8050). */
  observedAt: z.string().datetime(),
  /**
   * The value came only from history the observer folded again (a bootstrap, or the snapshot of
   * a process that survived a reattach), not from a live edge. The server stores it and runs no
   * reactions: replayed history causes no notification, auto-continue or attention, as the
   * observation path ran none for a snapshot. Absent for a live change.
   */
  replayed: z.literal(true).optional(),
})
export type SessionAgentStateReport = z.infer<typeof SessionAgentStateReport>

/**
 * The body of the `sessionObserverIdentity` report, a value (POD-7757): the observer identity the
 * daemon holds for the session, the four facts of its lease. The daemon sets it whenever one of
 * them changes (a fence, the provider session id learned after the start, a rebound), not with
 * every observation. The server writes the provider session id onto its lease row when that row
 * still has this provider, binding version and generation.
 */
export const SessionObserverIdentityReport = z.object({
  sessionId: SessionIdField,
  provider: ObservationProvider,
  /** UNBRANDED BY DECISION: the PROVIDER's own session id, not Podium's. */
  providerSessionId: z.string().min(1).nullable(),
  bindingVersion: z.number().int().positive(),
  observerGeneration: z.number().int().positive(),
})
export type SessionObserverIdentityReport = z.infer<typeof SessionObserverIdentityReport>

/**
 * The body of the `sessionProviderRebound` report, an event: the agent replaced its own provider
 * session and the daemon observes the new one under `bindingVersion` and `observerGeneration`
 * (each one more than before, as the server's own rebind counted them).
 */
export const SessionProviderReboundReport = z.object({
  sessionId: SessionIdField,
  provider: ObservationProvider,
  /** UNBRANDED BY DECISION: the PROVIDER's own session ids, not Podium's. */
  priorProviderSessionId: z.string().min(1).nullable(),
  nextProviderSessionId: z.string().min(1),
  resumeKind: z.string().min(1),
  bindingVersion: z.number().int().positive(),
  observerGeneration: z.number().int().positive(),
})
export type SessionProviderReboundReport = z.infer<typeof SessionProviderReboundReport>
