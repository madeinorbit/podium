/**
 * SENDING THE AGENT STATE REPORTS (POD-7682).
 *
 * The reports wait in the daemon database (`reports`) until the server confirms each with
 * `daemonReportConfirmed`. This sender only moves them: every waiting one after a connect, a new
 * one at once while the link is up, and the unconfirmed ones again on a timer. A server that has
 * not accepted `session.agent-state.v1` is sent nothing; the reports wait.
 */
import type { DaemonMessage, DaemonReportConfirmedMessage } from '@podium/protocol/daemon'
import type { ReportStore } from '../db'

/** How often reports the server has not confirmed are sent again while the link is up. */
export const AGENT_STATE_REPORT_RETRY_MS = 30_000

export interface AgentStateReportsDeps {
  readonly reports: ReportStore
  /** The report types this sender owns. */
  readonly types: readonly string[]
  readonly send: (message: DaemonMessage) => void
  /** The link is up and the server accepted the capability. */
  readonly linked: () => boolean
  readonly retryMs?: number
}

export class AgentStateReports {
  private readonly owned: ReadonlySet<string>
  /** Delivery ids sent on the current link and not yet confirmed. */
  private readonly sentOnLink = new Set<string>()
  private retryTimer: ReturnType<typeof setInterval> | undefined
  private closed = false

  constructor(private readonly deps: AgentStateReportsDeps) {
    this.owned = new Set(deps.types)
  }

  /** Whether a confirmation of this report type is this sender's. */
  owns(reportType: string): boolean {
    return this.owned.has(reportType)
  }

  /** A report was just stored: send it now if the link is up. */
  stored(message: DaemonMessage & { deliveryId?: string }): void {
    if (this.closed || !this.deps.linked() || message.deliveryId === undefined) return
    this.sentOnLink.add(message.deliveryId)
    this.deps.send(message)
  }

  linkUp(): void {
    if (this.closed || !this.deps.linked()) return
    this.sentOnLink.clear()
    this.flush()
    if (this.retryTimer === undefined) {
      this.retryTimer = setInterval(() => {
        this.sentOnLink.clear()
        this.flush()
      }, this.deps.retryMs ?? AGENT_STATE_REPORT_RETRY_MS)
      this.retryTimer.unref?.()
    }
  }

  linkDown(): void {
    this.sentOnLink.clear()
    if (this.retryTimer !== undefined) clearInterval(this.retryTimer)
    this.retryTimer = undefined
  }

  onReportConfirmed(message: DaemonReportConfirmedMessage): void {
    if (!this.owns(message.reportType)) return
    this.deps.reports.remove(message.deliveryId, message.reportType)
    this.sentOnLink.delete(message.deliveryId)
  }

  /** Every waiting report of the owned types, in the one send order. */
  pending(): DaemonMessage[] {
    return this.deps.reports
      .listOf(this.deps.types)
      .map((report) => JSON.parse(report.body) as DaemonMessage)
  }

  close(): void {
    this.closed = true
    this.linkDown()
  }

  private flush(): void {
    if (!this.deps.linked()) return
    for (const report of this.deps.reports.listOf(this.deps.types)) {
      if (this.sentOnLink.has(report.deliveryId)) continue
      this.sentOnLink.add(report.deliveryId)
      this.deps.send(JSON.parse(report.body) as DaemonMessage)
    }
  }
}
