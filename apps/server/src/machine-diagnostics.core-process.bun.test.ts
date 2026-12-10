/** Saved versions and diagnostic routing across real server processes, on both engines. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import {
  MACHINE_DIAGNOSTIC_JOB,
  machineDiagnosticJobKey,
} from './modules/machines/diagnostic-job-ref'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory, socketReportLink } from './test-support/machine-reports'

test.each([
  'sqlite',
  'pg',
] as const)('%s: either link holder saves versions and each warning routes once across processes', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    backgroundWorker: { 0: 'inline', 1: 'inline' },
    jobPollMs: 100,
  })
  try {
    const daemon = await cluster.enrollDaemon(0)
    await cluster.machineReports(0, { op: 'diagnosticRepo', machineId: daemon.machineId })
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    const warning = {
      code: 'hooks-unavailable',
      title: 'Hooks unavailable',
      body: 'The hook integration failed.',
      description: 'Hook observations may be missing.',
      observedVersion: '1.2.3',
    }
    let lastIssueId: string | undefined
    for (const holder of [cluster.size - 1, 0]) {
      const socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
      try {
        await reports.attach(socketReportLink(socket))
        const seq = holder === 0 ? 3 : 1
        const batch = [
          {
            seq,
            kind: 'machineHarnessVersion',
            body: { harness: 'codex', version: '0.154.0', probedAt: '2026-12-10T00:00:00.000Z' },
          },
          { seq: seq + 1, kind: 'machineDiagnostic', body: warning },
        ]
        await reports.sendNumbered(batch)
        await reports.sendNumbered(batch)
        const reader = holder === 0 ? cluster.size - 1 : 0
        const machine = (await cluster.client(reader).machines.list.query()).find(
          (m) => m.id === daemon.machineId,
        )
        expect(machine?.harnessVersions).toEqual([
          expect.objectContaining({ harness: 'codex', version: '0.154.0' }),
        ])
        const deadline = Date.now() + 15_000
        let issues: Array<{ id: string; mail: number }> = []
        do {
          issues = (await cluster.machineReports(reader, {
            op: 'diagnostics',
            machineId: daemon.machineId,
          })) as typeof issues
          const pending = await cluster.jobRow(
            reader,
            MACHINE_DIAGNOSTIC_JOB.kind,
            machineDiagnosticJobKey({ machineId: daemon.machineId, diagnostic: warning }),
          )
          if (issues.length === 1 && issues[0]?.mail === 1 && pending === null) break
          await delay(25)
        } while (Date.now() < deadline)
        expect(
          await cluster.jobRow(
            reader,
            MACHINE_DIAGNOSTIC_JOB.kind,
            machineDiagnosticJobKey({ machineId: daemon.machineId, diagnostic: warning }),
          ),
        ).toBeNull()
        expect(issues).toHaveLength(1)
        expect(issues[0]?.mail).toBe(1)
        if (lastIssueId) expect(issues[0]?.id).toBe(lastIssueId)
        lastIssueId = issues[0]?.id
      } finally {
        socket.terminate()
      }
    }
  } finally {
    await cluster.close()
  }
}, 150_000)
