import type { MachineId, UserId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { ingestBackfill } from './backfill'
import { recordQuotaSamples } from './service'

/** A report's reading and its ledger fold join the caller's batch transaction. */
export class QuotaReports {
  constructor(private readonly store: SessionStore) {}

  async apply(
    machineId: MachineId,
    body: MachineReportBody<'machineQuota'>,
    now: number,
  ): Promise<void> {
    const reportedAt = new Date(now).toISOString()
    await this.store.quotaHistory.saveReading(machineId, body, reportedAt)
    const owner = await this.store.machines.custodian(machineId)
    await recordQuotaSamples(
      this.store.quotaHistory,
      [{ machineId, machineName: '', hostname: '', agents: body.agents, reportedAt }],
      undefined,
      async () => owner,
    )
  }

  async history(
    machineId: MachineId,
    body: MachineReportBody<'machineQuotaHistory'>,
  ): Promise<void> {
    const owner = await this.store.machines.custodian(machineId)
    // Machine identity always comes from the authenticated report, including history fallback keys.
    await ingestBackfill(
      this.store.quotaHistory,
      body.samples.map((sample) => ({ ...sample, machineId })),
      undefined,
      async () => owner,
    )
  }

  async forUser(user: UserId) {
    return await this.store.quotaHistory.readings(await this.store.machines.custodyMachineIds(user))
  }
}
