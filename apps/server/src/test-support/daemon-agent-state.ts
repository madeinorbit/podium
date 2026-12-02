/**
 * THE DAEMON'S AGENT STATE BETWEEN A REAL DRIVER AND THE SERVER (POD-7682), for server tests that
 * run a driver in process and hand its runtime events to the server's real ingress.
 *
 * The daemon works out each session's agent state and reports the whole value; a state change
 * event never reaches the server, which refuses one. So these tests do what the daemon's frame
 * sink does with every runtime event: the daemon's own owner observes it, a state event stops
 * there, and every report the owner stores goes to the server as `sessionAgentState`.
 */
import type { MachineId, SessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { memoryAgentStateOwner } from '../../../daemon/src/agent-state/testing'
import type { SessionRegistry } from '../relay'

export interface DaemonAgentState {
  /**
   * Take one runtime event the way the daemon does, and send the server the reports it made.
   * Returns whether the event itself is the server's: every event but a state change.
   */
  take(sessionId: SessionId, event: RuntimeEvent): Promise<boolean>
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
        await registry.gateway.routeDaemonFrame(machineId, reports[sent++]!)
      }
      return event.t !== 'state'
    },
  }
}
