/**
 * THE DAEMON'S AGENT STATE BETWEEN A REAL DRIVER AND THE SERVER (POD-7682), for server tests that
 * run a driver in process and hand its runtime events to the server's real ingress.
 *
 * The daemon works out each session's agent state and reports the whole value; a state change
 * event never reaches the server, which refuses one. So these tests do what the daemon's frame
 * sink does with every runtime event: the daemon's own owner observes it, a state event stops
 * there, and every state the owner stores reaches the server as a `sessionAgentState` report.
 */
import type { ObservedAgentState } from '@podium/harness/metadata'
import type { MachineId, SessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { memoryAgentStateOwner } from '../../../daemon/src/agent-state/testing'
import type { SessionRegistry } from '../live/relay'
import { reportToServer } from './machine-reports'

export interface DaemonAgentState {
  /**
   * Take one runtime event the way the daemon does, and send the server the reports it made.
   * Returns whether the event itself is the server's: every event but a state change.
   */
  take(sessionId: SessionId, event: RuntimeEvent): Promise<boolean>
  /** The state the daemon stores for the session, as it observed it (POD-8052). */
  current(sessionId: SessionId): ObservedAgentState | undefined
}

export function daemonAgentState(
  registry: SessionRegistry,
  machineId: MachineId | string,
): DaemonAgentState {
  const { owner, reports } = memoryAgentStateOwner()
  let sent = 0
  return {
    async take(sessionId, event) {
      owner.observe(sessionId, event)
      while (sent < reports.length) {
        await reportToServer(registry, machineId, 'sessionAgentState', reports[sent++]!)
      }
      return event.t !== 'state'
    },
    current: (sessionId) => owner.current(sessionId),
  }
}
