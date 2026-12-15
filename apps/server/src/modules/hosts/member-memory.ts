import type { HostMemoryBreakdown } from '@podium/protocol'
import type { SessionReach } from '../../private-resources'

/** Machine use does not grant session reach. Preserve the totals without naming private agents. */
export async function memberMemoryBreakdown(
  breakdown: HostMemoryBreakdown,
  reach: Pick<SessionReach, 'reachable'>,
): Promise<HostMemoryBreakdown> {
  const reachable = await reach.reachable(breakdown.agents.map((agent) => agent.sessionId))
  const agents = breakdown.agents.filter((agent) => reachable.has(agent.sessionId))
  const cutBytes = breakdown.agents
    .filter((agent) => !reachable.has(agent.sessionId))
    .reduce((sum, agent) => sum + agent.bytes, 0)
  return { ...breakdown, agents, otherBytes: breakdown.otherBytes + cutBytes }
}
