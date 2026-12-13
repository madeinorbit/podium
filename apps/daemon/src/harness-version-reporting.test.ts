import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from './db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from './fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import {
  reportHarnessProbe,
  reportHarnessVersion,
  withHarnessVersionReporting,
} from './harness-version-reporting'
import { MachineReportSender } from './machine-reports/sender'

const diagnostic = {
  code: 'hooks-unavailable',
  title: 'Hooks unavailable',
  body: 'The hook integration failed.',
  description: 'Hook observations may be missing.',
  observedVersion: '1.2.3',
}
const dirs: string[] = []
const senders: MachineReportSender[] = []
afterEach(() => {
  for (const sender of senders.splice(0)) sender.close()
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-machine-facts-'))
  dirs.push(dir)
  return dir
}
function machine(dir: string, server = fakeReportServerState()) {
  const reports = testReportStore(dir)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  let linked = false
  const sender: MachineReportSender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    linked: () => linked,
    send: loopbackReportServer(server, sent, () => sender),
  })
  senders.push(sender)
  return {
    reports,
    store,
    kinds,
    sent,
    link(up: boolean) {
      linked = up
      if (up) sender.linkUp()
      else sender.linkDown()
    },
    close() {
      sender.close()
      closeTestReportStore(reports)
    },
    async flush() {
      for (let i = 0; i < 4; i++) {
        await sender.idle()
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    },
  }
}

describe('saved harness versions and diagnostics', () => {
  it('stores and sends only a changed version, ignoring the next probe time', async () => {
    const m = machine(temp())
    m.link(true)
    reportHarnessVersion(
      m.kinds.machineHarnessVersion,
      'codex',
      '0.154.0',
      '2026-12-10T00:00:00.000Z',
    )
    await m.flush()
    const issued = m.store.position().issued
    m.sent.length = 0
    reportHarnessVersion(
      m.kinds.machineHarnessVersion,
      'codex',
      '0.154.0',
      '2026-12-10T00:01:00.000Z',
    )
    await m.flush()
    expect(m.store.position().issued).toBe(issued)
    expect(m.store.waiting().count).toBe(0)
    expect(m.sent).toEqual([])
    reportHarnessVersion(
      m.kinds.machineHarnessVersion,
      'codex',
      '0.155.0',
      '2026-12-10T00:02:00.000Z',
    )
    await m.flush()
    expect(m.store.position().issued).toBeGreaterThan(issued)
    expect(m.sent.filter((frame) => frame.type === 'machineHarnessVersion')).toEqual([
      expect.objectContaining({ harness: 'codex', version: '0.155.0' }),
    ])
    expect(m.kinds.machineHarnessVersion.values()).toHaveLength(1)
  })

  it('a warning and version raised offline survive a daemon restart and arrive on reconnect', async () => {
    const dir = temp()
    const server = fakeReportServerState()
    const first = machine(dir, server)
    first.link(true)
    await first.flush()
    first.link(false)
    first.kinds.machineDiagnostic.set(diagnostic)
    reportHarnessVersion(first.kinds.machineHarnessVersion, 'codex', '0.154.0')
    await first.flush()
    expect(first.sent.filter((frame) => frame.type === 'machineDiagnostic')).toEqual([])
    expect(first.store.waiting().count).toBe(2)
    first.close()
    const second = machine(dir, server)
    second.link(true)
    await second.flush()
    expect(second.sent.filter((frame) => frame.type === 'machineDiagnostic')).toEqual([
      { type: 'machineDiagnostic', seq: expect.any(Number), ...diagnostic },
    ])
    expect(second.sent.filter((frame) => frame.type === 'machineHarnessVersion')).toHaveLength(1)
    expect(second.store.waiting().count).toBe(0)
    expect(second.kinds.machineDiagnostic.set(diagnostic)).toBeUndefined()
    expect(
      second.kinds.machineDiagnostic.set({ ...diagnostic, observedVersion: '1.2.4' }),
    ).toBeTypeOf('number')
    expect(second.kinds.machineDiagnostic.values()).toHaveLength(2)
  })

  it('an idle machine sends and stores nothing over an hour of unchanged probes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const m = machine(temp())
    m.link(true)
    const probe = () =>
      withHarnessVersionReporting(m.kinds.machineHarnessVersion, () =>
        reportHarnessProbe('codex', 'codex-cli 0.154.0'),
      )
    probe()
    m.kinds.machineDiagnostic.set(diagnostic)
    await m.flush()
    const issued = m.store.position().issued
    m.sent.length = 0
    for (let minute = 1; minute <= 60; minute++) {
      vi.setSystemTime(Date.now() + 60_000)
      probe()
      m.kinds.machineDiagnostic.set(diagnostic)
      await m.flush()
    }
    expect(m.store.position().issued).toBe(issued)
    expect(m.store.waiting().count).toBe(0)
    expect(m.sent).toEqual([])
  })
})
