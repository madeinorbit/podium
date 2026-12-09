/**
 * A MACHINE QUERY ACROSS SERVER PROCESSES (POD-8022; design POD-8009 section 5). The query goes
 * over the link of the process that holds it; nothing of it is saved. A process without the link
 * refuses at once: `not-linked-here` while the machine's saved availability says a daemon is
 * connected to another process, `machine-offline` once it says none is. The daemon is played by
 * the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import {
  daemonReportHistory,
  inventoryValueItems,
  socketReportLink,
} from './test-support/machine-reports'

const listing = { path: '/home/ada', homePath: '/home/ada', parentPath: '/home', entries: [] }

/** The test's daemon: it answers every `dir.browse` with `listing`. */
function answering(socket: WebSocket): { asked: () => number } {
  let asked = 0
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type !== 'machineQuery') return
    asked++
    const answer: DaemonMessage = {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: true,
      answer: listing,
    }
    socket.send(JSON.stringify(answer))
  })
  return { asked: () => asked }
}

/**
 * Ask until the answer is `expected` (a refusal's reason, or `ok`): the attach and the saved
 * availability are written after the link opens or closes.
 */
async function eventually(ask: () => Promise<unknown>, expected: string): Promise<unknown> {
  const until = Date.now() + 15_000
  let last: unknown
  while (Date.now() < until) {
    last = await ask()
    const answer = last as { ok?: boolean; reason?: string }
    if ((expected === 'ok' && answer.ok === true) || answer.reason === expected) return last
    await delay(100)
  }
  throw new Error(`never answered ${expected}; last ${JSON.stringify(last)}`)
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: only the process holding the link asks; the others refuse at once', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    expect(cluster.size).toBeGreaterThan(1)
    const daemon = await cluster.enrollDaemon(0)
    const holder = cluster.size - 1
    const socket = await cluster.connectDaemon(holder, daemon, [
      CAP_MACHINE_QUERIES_V1,
      CAP_MACHINE_REPORTS_V1,
    ])
    const machine = answering(socket)
    // The machine's inventory arrives as its report (POD-8005).
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    await reports.attach(socketReportLink(socket))
    await reports.send(inventoryValueItems(fixtureInventory()))
    const ask = (index: number) =>
      cluster.client(index).machineQueries.ask.query({
        machineId: daemon.machineId,
        kind: 'dir.browse',
        request: {},
      })

    // The holder asks over its link and answers with the daemon's listing.
    expect(await eventually(() => ask(holder), 'ok')).toEqual({ ok: true, answer: listing })
    expect(machine.asked()).toBe(1)

    // Another process holds no link: refused at once, never sent, never queued.
    const refused = await eventually(() => ask(0), 'not-linked-here')
    expect(refused).toMatchObject({ ok: false, reason: 'not-linked-here' })
    expect(machine.asked()).toBe(1)

    // The daemon goes away: every process says the machine is offline.
    socket.terminate()
    for (const index of [0, holder]) {
      expect(await eventually(() => ask(index), 'machine-offline')).toMatchObject({
        ok: false,
        reason: 'machine-offline',
      })
    }
  } finally {
    await cluster.close()
  }
}, 120_000)
