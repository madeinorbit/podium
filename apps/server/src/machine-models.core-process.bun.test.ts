/** Model reports accepted by one core are read and synced by another, on both engines. */
import { expect, test } from 'bun:test'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory, socketReportLink } from './test-support/machine-reports'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a model list reported through one process is read from the other and survives holder restart`, async () => {
    const cluster = await startCoreTestCluster(engine)
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    try {
      const reports = daemonReportHistory(`models-${daemon.machineId}`)
      await reports.attach(socketReportLink(socket))
      const byAgent = {
        codex: [{ value: 'reported', label: 'Reported', efforts: ['high', 'max'] }],
      }
      await reports.send([{ kind: 'machineModels', body: { byAgent, probedAt: 1 } }])
      expect(
        await cluster.client(0).models.catalog.query({ machineId: daemon.machineId }),
      ).toMatchObject({ byAgent, fetchedAt: 1 })
      socket.terminate()
      await cluster.stop(holder)
      await cluster.start(holder)
      expect(
        await cluster.client(holder).models.catalog.query({ machineId: daemon.machineId }),
      ).toMatchObject({ byAgent, fetchedAt: 1 })
    } finally {
      socket.terminate()
      await cluster.close()
    }
  }, 120_000)
}
