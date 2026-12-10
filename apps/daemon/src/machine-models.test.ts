import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachineModelLists } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { refreshInventory } from './control/inventory'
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
import type { HarnessManagementContext } from './harness-management'
import { MachineModels, MODEL_PROBE_INTERVAL_MS } from './machine-models'
import { MachineReportSender } from './machine-reports/sender'

const MODELS: MachineModelLists = {
  byAgent: {
    codex: [{ value: 'model-a', label: 'Model A', efforts: ['high', 'max'] }],
    grok: [{ value: 'model-b', label: 'Model B' }],
  },
  byHome: { home: { codex: [{ value: 'home-model', label: 'Home model' }] } },
}
const closers: Array<() => void> = []
const dirs: string[] = []
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close()
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-model-reports-'))
  dirs.push(dir)
  return dir
}
function machine(dir = temp(), server = fakeReportServerState()) {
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
  const probe = vi.fn<(_: AbortSignal) => Promise<MachineModelLists>>(async () => MODELS)
  const models = new MachineModels({ report: kinds.machineModels, probe })
  const close = () => {
    models.close()
    sender.close()
  }
  closers.push(close)
  return {
    store,
    kinds,
    sent,
    models,
    probe,
    link(up: boolean) {
      linked = up
      if (up) sender.linkUp()
      else sender.linkDown()
    },
    close() {
      close()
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

describe('machine model value reports', () => {
  it('stores one value for equal probes, ignores probe time, and reports a changed list', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const m = machine()
    m.link(true)
    expect(await m.models.refresh()).toBe(true)
    await m.flush()
    const issued = m.store.position().issued
    m.sent.length = 0
    vi.setSystemTime(Date.now() + 1_000)
    expect(await m.models.refresh()).toBe(false)
    await m.flush()
    expect(m.store.position().issued).toBe(issued)
    expect(m.sent).toEqual([])
    m.probe.mockResolvedValue({ byAgent: { codex: [{ value: 'new', label: 'New' }] } })
    expect(await m.models.refresh()).toBe(true)
    await m.flush()
    expect(m.kinds.machineModels.values()).toEqual([
      expect.objectContaining({
        byAgent: { ...MODELS.byAgent, codex: [{ value: 'new', label: 'New' }] },
        byHome: MODELS.byHome,
      }),
    ])
    expect(m.sent.filter((frame) => frame.type === 'machineModels')).toHaveLength(1)
  })

  it('keeps omitted agents and homes, accepts an explicit empty list, and a failed probe stores nothing', async () => {
    const m = machine()
    await m.models.refresh()
    m.probe.mockResolvedValue({ byAgent: { grok: [] }, byHome: { home: { grok: [] } } })
    await m.models.refresh()
    expect(m.kinds.machineModels.values()[0]).toMatchObject({
      byAgent: { codex: MODELS.byAgent.codex, grok: [] },
      byHome: { home: { codex: MODELS.byHome?.home?.codex, grok: [] } },
    })
    const issued = m.store.position().issued
    m.probe.mockRejectedValueOnce(new Error('probe failed'))
    await expect(m.models.refresh()).rejects.toThrow('probe failed')
    m.probe.mockResolvedValueOnce({ byAgent: {} })
    expect(await m.models.refresh()).toBe(false)
    expect(m.store.position().issued).toBe(issued)
  })

  it('probes after the first inventory and once for a changed inventory, without a link', async () => {
    const m = machine()
    m.models.inventoryProbed(false)
    await m.models.refresh()
    expect(m.probe).toHaveBeenCalledTimes(1)
    m.models.inventoryProbed(false)
    await m.flush()
    expect(m.probe).toHaveBeenCalledTimes(1)
    m.models.inventoryProbed(true)
    await m.models.refresh()
    expect(m.probe).toHaveBeenCalledTimes(2)
    expect(m.store.waiting().count).toBe(1)
    expect(m.sent).toEqual([])
  })

  it('an inventory change during a probe gets a later observation rather than being lost', async () => {
    const m = machine()
    let finish!: (value: MachineModelLists) => void
    m.probe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const pending = m.models.refresh()
    m.models.inventoryProbed(true)
    finish(MODELS)
    await pending
    await m.models.refresh()
    expect(m.probe).toHaveBeenCalledTimes(2)
  })

  it('a change while offline survives database reopen and arrives unasked after reconnect', async () => {
    const dir = temp()
    const server = fakeReportServerState()
    const first = machine(dir, server)
    first.link(true)
    await first.models.refresh()
    await first.flush()
    first.link(false)
    first.probe.mockResolvedValue({ byAgent: { codex: [{ value: 'offline', label: 'Offline' }] } })
    await first.models.refresh()
    expect(first.store.waiting().count).toBe(1)
    first.close()
    const second = machine(dir, server)
    second.link(true)
    await second.flush()
    expect(second.sent.filter((frame) => frame.type === 'machineModels')).toEqual([
      expect.objectContaining({
        byAgent: { ...MODELS.byAgent, codex: [{ value: 'offline', label: 'Offline' }] },
      }),
    ])
    expect(second.store.waiting().count).toBe(0)
  })

  it('a daemon restart probes an unchanged machine but sends no new value', async () => {
    const dir = temp()
    const server = fakeReportServerState()
    const first = machine(dir, server)
    first.link(true)
    await first.models.refresh()
    await first.flush()
    const issued = first.store.position().issued
    first.close()
    const second = machine(dir, server)
    second.models.inventoryProbed(false)
    await second.models.refresh()
    second.link(true)
    await second.flush()
    expect(second.probe).toHaveBeenCalledOnce()
    expect(second.store.position().issued).toBe(issued)
    expect(second.sent.filter((frame) => frame.type === 'machineModels')).toEqual([])
  })

  it('an idle day rechecks once and sends nothing when the list is unchanged', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const m = machine()
    m.link(true)
    m.models.inventoryProbed(false)
    await m.models.refresh()
    await m.flush()
    const issued = m.store.position().issued
    m.sent.length = 0
    await vi.advanceTimersByTimeAsync(MODEL_PROBE_INTERVAL_MS)
    await m.flush()
    expect(m.probe).toHaveBeenCalledTimes(2)
    expect(m.store.position().issued).toBe(issued)
    expect(m.sent).toEqual([])
  })

  it('machine.refresh with models sets the report and answers only whether it changed', async () => {
    const m = machine()
    const ctx = {
      inventoryValues: {
        inventory: m.kinds.machineInventory,
        descriptors: m.kinds.machineHarnessDescriptors,
      },
      machineModels: m.models,
    } as unknown as HarnessManagementContext
    const ask = () => refreshInventory(ctx, { what: ['models'] }, new AbortController().signal)
    await expect(ask()).resolves.toEqual({ changed: true })
    await expect(ask()).resolves.toEqual({ changed: false })
    expect(m.probe).toHaveBeenCalledTimes(2)
    expect(m.kinds.machineModels.values()).toHaveLength(1)
  })
})
