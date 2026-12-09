/**
 * An agent state owner over an in-memory store, for tests that need the daemon's one owner of
 * the agent state (POD-7682) without a daemon database. The bodies of the `sessionAgentState`
 * machine reports it would store are kept in order in `reports`: like the daemon database's
 * store, only a state worth telling the server is reported (POD-8033, `isWorthReporting`).
 */
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { type AgentStateStore, isWorthReporting } from '../db'
import { type AgentStateOwner, createAgentStateOwner } from './owner'

export interface MemoryAgentStateOwner {
  readonly owner: AgentStateOwner
  /** Each reported state's body, in the order stored. */
  readonly reports: MachineReportBody<'sessionAgentState'>[]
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
  const reports: MachineReportBody<'sessionAgentState'>[] = []
  const reported = new Map<string, AgentRuntimeState>()
  const store: AgentStateStore = {
    read: (sessionId) => rows.get(sessionId),
    write: (sessionId, state, replayed) => {
      rows.set(sessionId, state)
      if (!isWorthReporting(reported.get(sessionId), state)) return undefined
      reported.set(sessionId, state)
      const body = {
        sessionId,
        state,
        ...(replayed ? { replayed: true as const } : {}),
      } as MachineReportBody<'sessionAgentState'>
      reports.push(body)
      return body
    },
  }
  const owner = createAgentStateOwner({
    store,
    ...(opts.onChanged ? { onChanged: opts.onChanged } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  })
  return { owner, reports, rows }
}
