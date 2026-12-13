/** The database owner counts every data write made by an explicit inventory query. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HARNESS_KINDS } from '@podium/harness'
import type { Inventory } from '@podium/model'
import { expect, it, vi } from 'vitest'
import { refreshInventory } from '../control/inventory'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import type { HarnessManagementContext } from '../harness-management'
import { connectionOf } from './connection'
import { machineReportsOf } from './index'

it('an unchanged inventory query writes nothing, with the counter armed by changed probes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-inventory-query-writes-'))
  try {
    const reports = testReportStore(dir)
    const { kinds } = machineReportsOf(reports)
    const sql = connectionOf(reports.db).sql
    const countChanges = sql.prepare('SELECT total_changes() AS n')
    const changes = () => (countChanges.get() as { n: number }).n
    let inventory: Inventory = {
      os: 'linux',
      arch: 'x64',
      tools: [],
      agents: HARNESS_KINDS.map((kind) => ({
        kind,
        installed: true,
        version: '1.2.3',
        login: { state: 'in' as const },
      })),
    }
    const probe = vi.fn(async () => structuredClone(inventory))
    const ctx = {
      machineId: 'probe-machine',
      homeDir: join(dir, 'home'),
      send: vi.fn(),
      agentRuntime: { inventory: probe },
      inventoryValues: {
        inventory: kinds.machineInventory,
        descriptors: kinds.machineHarnessDescriptors,
      },
    } as unknown as HarnessManagementContext
    const ask = () => refreshInventory(ctx, { what: ['inventory'] }, new AbortController().signal)
    const initial = changes()
    await expect(ask()).resolves.toEqual({ changed: true })
    expect(changes()).toBeGreaterThan(initial)
    const before = changes()
    await expect(ask()).resolves.toEqual({ changed: false })
    expect(changes() - before).toBe(0)
    inventory = {
      ...inventory,
      agents: inventory.agents.map((agent) => ({ ...agent, login: { state: 'out' as const } })),
    }
    await expect(ask()).resolves.toEqual({ changed: true })
    expect(changes()).toBeGreaterThan(before)
    expect(probe).toHaveBeenCalledTimes(3)
  } finally {
    releaseTestReportStores()
    rmSync(dir, { recursive: true, force: true })
  }
})
