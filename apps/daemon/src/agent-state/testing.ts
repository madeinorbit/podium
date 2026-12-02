/**
 * An agent state owner over an in-memory store, for tests that need the daemon's one owner of
 * the agent state (POD-7682) without a daemon database. The reports it would store are kept in
 * order in `reports`.
 */
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import type { AgentStateStore } from '../db'
import { type AgentStateOwner, createAgentStateOwner } from './owner'

export interface MemoryAgentStateOwner {
  readonly owner: AgentStateOwner
  /** Each stored state's report, in the order stored. */
  readonly reports: DaemonMessage[]
  /** The stored rows. */
  readonly rows: Map<string, AgentRuntimeState>
}

export function memoryAgentStateOwner(
  opts: {
    readonly now?: () => number
    readonly onChanged?: (sessionId: SessionId, state: AgentRuntimeState) => void
  } = {},
): MemoryAgentStateOwner {
  const rows = new Map<string, AgentRuntimeState>()
  const reports: DaemonMessage[] = []
  let next = 0
  const store: AgentStateStore = {
    read: (sessionId) => rows.get(sessionId),
    write: (sessionId, state) => {
      rows.set(sessionId, state)
      next += 1
      return { type: 'sessionAgentState', deliveryId: `memory-state-${next}`, sessionId, state }
    },
  }
  const owner = createAgentStateOwner({
    store,
    report: (message) => reports.push(message),
    ...(opts.onChanged ? { onChanged: opts.onChanged } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  })
  return { owner, reports, rows }
}
