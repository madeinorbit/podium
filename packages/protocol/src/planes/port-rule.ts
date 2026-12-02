/**
 * THE NAMED PORT RULE — ADR 7 D2, restated by ADR 5 D7 and independently
 * re-derived in, and.
 *
 * Host↔server traffic stays SEPARATE from the agent command relay. This is a
 * rule with a name, not a convention: the relay bakes session identity into its
 * URL path (`/agent/<sessionId>`), so a host callback routed through it
 * re-homes identity, confuses authz, and breaks `PODIUM_NO_RELAY` hermetic
 * tests.
 *
 * On the peer wire the agent relay is EXACTLY two frames. Everything else the
 * host or daemon says — hooks, browser-open, resume-ref, PTY/agent-frame
 * streams, inventory probes, host-initiated bulk — is a host-edge channel with
 * its own typed frames and its own plane classification in the inventory.
 */

export const PORT_RULE_HOST_EDGE_SEPARATION = {
  name: 'host-edge-separation',
  adr: 'ADR 7 D2 (restated by ADR 5 D7)',
  specs: ['SP-b85a', 'SP-fccf', 'SP-a43e'] as const,
  statement:
    'Never route a new host callback through PODIUM_AGENT_RELAY for convenience. ' +
    'New host features get typed frames (or a dedicated host HTTP path under instance ' +
    'isolation) and a plane classification in the ADR 7 inventory.',
} as const

/** Which edge a frame belongs to. Disjoint by construction — see the assert below. */
export type WireEdge = 'agent-relay' | 'host'

/**
 * The complete agent-relay surface on the peer wire. Both are control · command.
 * Adding a third member is an ADR 7 amendment, not a refactor.
 */
export const AGENT_RELAY_FRAMES = ['agentRelayRequest', 'agentRelayResult'] as const
export type AgentRelayFrame = (typeof AGENT_RELAY_FRAMES)[number]

/**
 * Host-edge frames: daemon- or host-owned side channels that MUST NOT share the
 * agent-relay HTTP surface or its session-identity inheritance. The list is the
 * inventory's, not a judgement call at a send site.
 */
export const HOST_EDGE_FRAMES = [
  // Native harness hooks (instance-scoped /hooks or hook socket). The terminal title is a
  // `sessionTitle` machine report since POD-7671.
  'agentColor',
  'agentModel',
  'agentMode',
  'agentObserverLiveConfirmation',
  // The machine reports (POD-7725), which carry the agent state the daemon owns and its
  // observer checkpoint (POD-7682).
  'machineReports',
  // Resume-ref receipts — explicitly "separate from the agent
  // command relay" in that spec's own words.
  'sessionResumeRef',
  'sessionResumeRefAck',
  'sessionCwd',
  'sessionGitActivity',
  // Browser-open family: daemon→server→client, not an RPC.
  'sessionOpenUrl',
  'sessionOpenUrlResult',
  'sessionOpenUrlCallback',
  'sessionOpenUrlDismiss',
  // Inventory probes and host metrics.
  'inventoryRequest',
  'inventoryReport',
  // Live model enumeration (POD-1466) — the same host edge, request-correlated.
  'modelProbeRequest',
  'modelProbeResult',
  'hostMetrics',
  'memoryBreakdownRequest',
  'memoryBreakdownResult',
  // Host pressure giving back client terminals before any session is parked
  // (POD-2059, spec §5) — a machine-wide command on the same host channel as
  // the metrics sample that triggers it, carrying no session identity at all.
  'reclaimAttachments',
  'reclaimDiskEstimateRequest',
  'reclaimDiskEstimateResult',
  // PTY / agent-frame streams.
  'agentFrame',
  'agentFrameBatch',
  'agentExit',
  'bind',
  'transcriptDelta',
  // The Agent Runtime contract (POD-1761 W3). Session verbs and their receipts
  // on the daemon socket — never the agent relay, whose URL bakes in a session
  // identity these frames carry explicitly.
  'runtimeStageAttachmentRequest',
  'runtimeStageAttachmentResult',
  'runtimeSendRequest',
  'runtimeDurableSendRequest',
  'runtimeSendResult',
  'runtimeQueueDrainAbandoned',
  'runtimeQueueDrainAbandonedAck',
  'runtimeEventAck',
  'runtimeInterruptRequest',
  'runtimeAnswerRequest',
  'runtimeAnswerResult',
  'runtimeLifecycleRequest',
  'runtimeLifecycleResult',
  'runtimeConfigureRequest',
  'runtimeConfigureResult',
  'runtimeSnapshotRequest',
  'runtimeContextReadRequest',
  'runtimeContextReadCancel',
  'runtimeCompactRequest',
  'runtimeHistoryRequest',
  'runtimeSnapshotResult',
  'runtimeContextReadResult',
  'runtimeHistoryResult',
  'runtimeInteractionAsked',
  'runtimeEvent',
  'runtimeFineEvent',
  'runtimeWatch',
  // Host-initiated file / transcript bulk.
  'transcriptRead',
  'transcriptReadResult',
  'transcriptMirrorRead',
  'transcriptMirrorResult',
  'transcriptPathsRequest',
  'transcriptPathsResult',
  'transcriptContextRequest',
] as const
export type HostEdgeFrame = (typeof HOST_EDGE_FRAMES)[number]

/**
 * The rule as a check. Returns the violations; an empty array is compliance.
 * A frame in both sets is the exact failure the rule exists to prevent.
 */
export const hostEdgeSeparationViolations = (): string[] => {
  const relay = new Set<string>(AGENT_RELAY_FRAMES)
  return HOST_EDGE_FRAMES.filter((f) => relay.has(f))
}

/** May this frame type ride the agent relay? Only the two relay frames may. */
export const routableOverAgentRelay = (type: string): type is AgentRelayFrame =>
  (AGENT_RELAY_FRAMES as readonly string[]).includes(type)

export const edgeOf = (type: string): WireEdge | null => {
  if (routableOverAgentRelay(type)) return 'agent-relay'
  return (HOST_EDGE_FRAMES as readonly string[]).includes(type) ? 'host' : null
}
