/**
 * An agent state owner over an in-memory store, for tests that need the daemon's one owner of
 * the agent state (POD-7682) without a daemon database. The bodies of the `sessionAgentState`
 * machine reports it would store are kept in order in `reports`: like the daemon database's
 * store, only a state that differs from the one last reported is reported, and
 * without its observation (POD-8052, `reportedAgentState`). Its gate holds nothing back unless
 * the test passes one: the waits have their own tests (`send-gate.test.ts`, `owner.test.ts`).
 */
import { isDeepStrictEqual } from 'node:util'
import type { ObservedAgentState } from '@podium/harness'
import { type AgentState, asSessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import {
  type AgentStateReportBody,
  type AgentStateStore,
  nextObservedAt,
  reportedAgentState,
} from '../db'
import {
  type AgentStateListener,
  type AgentStateOwner,
  type AgentStateOwnerDeps,
  createAgentStateOwner,
} from './owner'

export interface MemoryAgentStateOwner {
  readonly owner: AgentStateOwner
  /** Each reported state's body, in the order stored. */
  readonly reports: MachineReportBody<'sessionAgentState'>[]
  /** The stored rows, as observed. */
  readonly rows: Map<string, ObservedAgentState>
}

/** A gate that lets every state through at once. */
export const openGate: NonNullable<AgentStateOwnerDeps['gate']> = ({ send }) => ({
  offer: send,
  close: () => {},
})

export function memoryAgentStateOwner(
  opts: {
    readonly now?: () => number
    readonly onChanged?: AgentStateListener
    readonly gate?: AgentStateOwnerDeps['gate']
  } = {},
): MemoryAgentStateOwner {
  const now = opts.now ?? Date.now
  const rows = new Map<string, ObservedAgentState>()
  const agents = new Map<string, AgentState>()
  const selfReporting = new Set<string>()
  const reports: MachineReportBody<'sessionAgentState'>[] = []
  const reported = new Map<string, MachineReportBody<'sessionAgentState'>>()
  const store: AgentStateStore = {
    read: (sessionId) => rows.get(sessionId),
    readAgent: (sessionId) => agents.get(sessionId),
    selfReported: (sessionId) => selfReporting.has(sessionId),
    write: (sessionId, state, agent, selfReported) => {
      rows.set(sessionId, state)
      agents.set(sessionId, agent)
      if (selfReported) selfReporting.add(sessionId)
      else selfReporting.delete(sessionId)
    },
    reported: (sessionId) => reported.get(sessionId),
    report: (sessionId, agent, runtime, { replayed, again } = {}) => {
      const last = reported.get(sessionId)
      if (last && again !== true && isDeepStrictEqual(last.state, agent)) return undefined
      const body: AgentStateReportBody = {
        sessionId: asSessionId(sessionId),
        state: agent,
        runtime: reportedAgentState(runtime),
        ...(replayed ? { replayed: true as const } : {}),
      }
      const stamped = { ...body, observedAt: nextObservedAt(last, now()) }
      reported.set(sessionId, stamped)
      reports.push(stamped)
      return body
    },
    unreported: () => [],
  }
  const owner = createAgentStateOwner({
    store,
    gate: opts.gate ?? openGate,
    now,
    ...(opts.onChanged ? { onChanged: opts.onChanged } : {}),
  })
  return { owner, reports, rows }
}
