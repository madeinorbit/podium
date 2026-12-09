/**
 * A MACHINE'S INVENTORY ACROSS CORE PROCESSES (POD-8005). The daemon reports its inventory and its
 * served harness descriptors as two machine reports; the process that holds its link saves them
 * on the machine row, and no process keeps a copy in memory. So another process, which holds no
 * link of the machine and was never told anything, answers with the saved values at once. The
 * daemon is played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import type { HarnessDescriptorWire } from '@podium/protocol'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import {
  daemonReportHistory,
  inventoryValueItems,
  socketReportLink,
} from './test-support/machine-reports'

const DESCRIPTORS: HarnessDescriptorWire[] = [
  {
    schemaVersion: 1,
    kind: 'codex',
    provider: 'openai',
    label: 'Codex',
    shortLabel: 'Codex',
    icon: { id: 'codex', viewBox: '0 0 24 24', d: 'M0 0h24v24H0z' },
    capabilities: { argvPrompt: true, effort: true, systemPrompt: false },
    catalog: { models: [], efforts: [], liveMerge: 'live-wins-when-non-empty' },
    accepts: [],
  },
]

test.each([
  'sqlite',
  'pg',
] as const)('%s: the inventory and descriptors a daemon reports through one process are read from the other', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  const holder = cluster.size - 1
  const reader = 0
  const daemon = await cluster.enrollDaemon(reader)
  const socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
  try {
    const inventory = fixtureInventory({ homePath: '/home/person' })
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    await reports.attach(socketReportLink(socket))
    await reports.send(inventoryValueItems(inventory, DESCRIPTORS))

    const listed = (await cluster.client(reader).machines.list.query()).find(
      (machine) => machine.id === daemon.machineId,
    )
    expect(listed?.inventory?.homePath).toBe('/home/person')
    expect(listed?.inventory?.agents.map((agent) => [agent.kind, agent.installed])).toEqual(
      inventory.agents.map((agent) => [agent.kind, agent.installed]),
    )
    expect(
      await cluster.client(reader).machines.descriptors.query({ machineId: daemon.machineId }),
    ).toEqual(DESCRIPTORS)
  } finally {
    socket.terminate()
    await cluster.close()
  }
}, 120_000)
