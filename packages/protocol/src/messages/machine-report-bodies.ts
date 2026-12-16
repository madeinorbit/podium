import {
  AgentKind,
  AgentQuotaWire,
  boundedArray,
  HarnessAgent,
  WIRE_FRAME_LIST_MAX,
} from '@podium/model'
import { z } from 'zod'
import { QuotaHistorySampleWire } from './host'

/** Quiet version telemetry; machine identity comes from the authenticated report channel. */
export const MachineHarnessVersionReport = z.object({
  harness: HarnessAgent,
  version: z.string().min(1),
  probedAt: z.string().datetime(),
})
export type MachineHarnessVersionReport = z.infer<typeof MachineHarnessVersionReport>

/** A host integration degraded; machine identity is supplied by the report channel (ADR 3 D7). */
/** Leaves room for the machine id and job envelope within the 16 KiB job payload limit. */
export const MACHINE_DIAGNOSTIC_REPORT_MAX_BYTES = 12 * 1024
export const MachineDiagnosticReport = z.object({
  code: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  /** Plain-language description of the degradation, when supplied by the integration. */
  description: z.string().min(1).optional(),
  observedVersion: z.string().optional(),
})
export type MachineDiagnosticReport = z.infer<typeof MachineDiagnosticReport>

/** One retained diagnostic per code and observed version; diagnostics are never withdrawn. */
export const machineDiagnosticKey = (body: MachineDiagnosticReport): string =>
  body.code + '\0' + (body.observedVersion ?? '')

// ── Agent plan-quota (rate-limit windows). Distinct from UsageBucketWire, which
// is transcript-harvested token-cost analytics. Quota is the share of each rolling
// plan window consumed + when it resets, read live from each agent's own usage
// endpoint on the daemon host. Providers may add/remove scoped windows over time.

/** One newest quota reading per machine, saved until the server confirms it. */
export const MACHINE_QUOTA_MIN_GAP_MS = 5 * 60_000
export const MachineQuotaReport = z.object({
  agents: boundedArray(AgentQuotaWire, WIRE_FRAME_LIST_MAX),
  sampledAt: z.string().datetime(),
})
export type MachineQuotaReport = z.infer<typeof MachineQuotaReport>

/** Fetch times describe an observation, rather than a change of quota. */
export function equalMachineQuota(a: MachineQuotaReport, b: MachineQuotaReport): boolean {
  const readings = (body: MachineQuotaReport) =>
    body.agents.map(({ fetchedAt: _fetchedAt, ...reading }) => reading)
  return JSON.stringify(readings(a)) === JSON.stringify(readings(b))
}

// ── Quota HISTORY backfill (POD-1571). Codex writes its rate-limit state into
// every session rollout and Grok logs each billing fetch, so weeks of past
// windows sit on the daemon host as a side effect of those harnesses running.
// Claude writes nothing anywhere and cannot be recovered. These samples are
// folded by the server through the same identity rule live sampling uses.


/** Recovered history is an event: every chunk arrives once. */
export const MachineQuotaHistoryReport = z.object({
  samples: boundedArray(QuotaHistorySampleWire, WIRE_FRAME_LIST_MAX),
})
