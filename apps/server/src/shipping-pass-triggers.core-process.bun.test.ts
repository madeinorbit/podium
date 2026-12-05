/**
 * Shipping passes without a poll, across real Core processes (POD-7921, both store engines).
 *
 * An order saved by one process starts in the process that holds its machine's link, within a
 * second, by the local refresh; a lost wake-up is healed by the refresh's own poll; and only the
 * link holder sends its steps. Two holders of ONE machine's link are the known defect POD-7829
 * owns, documented by a unit test in `modules/shipping/service.test.ts`.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ControlMessage } from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'

type StepRequest = Extract<ControlMessage, { type: 'shippingJobRequest' }>
type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

/** Every step request a machine's socket receives. */
function stepRequests(socket: WebSocket) {
  const requests: { at: number; request: StepRequest }[] = []
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as ControlMessage
    if (frame.type === 'shippingJobRequest') requests.push({ at: Date.now(), request: frame })
  })
  return requests
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, withinMs: number) {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() - started > withinMs) throw new Error(`timed out after ${withinMs} ms`)
    await delay(10)
  }
}

async function orderState(cluster: Cluster, index: number, orderId: string) {
  return (await cluster.shipping(index, { op: 'state', orderId })) as {
    state: string | null
    attempts: number
    live: number
  }
}

/** Admit an order for `machineId` through process `index`; when the admission returned. */
async function admit(cluster: Cluster, index: number, machineId: string, title: string) {
  const { issueId } = (await cluster.shipping(index, { op: 'seed', machineId, title })) as {
    issueId: string
  }
  const { orderId } = (await cluster.shipping(index, { op: 'enqueue', issueId })) as {
    orderId: string
  }
  return { orderId, admittedAt: Date.now() }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: an order admitted through another process starts on the link holder within a second, once', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  const sockets: WebSocket[] = []
  try {
    // Each process holds a machine link: process 0 to the order's machine, process 1 to another.
    const shipTo = await cluster.enrollDaemon(0)
    const other = await cluster.enrollDaemon(0)
    await cluster.shipping(0, { op: 'stub' })
    await cluster.shipping(1, { op: 'stub' })
    const linked = await cluster.connectDaemon(0, shipTo)
    const elsewhere = await cluster.connectDaemon(1, other)
    sockets.push(linked, elsewhere)
    const onLinked = stepRequests(linked)
    const onOther = stepRequests(elsewhere)
    // Let the connect recovery passes finish.
    await delay(500)

    const { orderId, admittedAt } = await admit(cluster, 1, shipTo.machineId, 'Admitted elsewhere')
    const first = await until(
      () => onLinked.find(({ request }) => request.orderId === orderId),
      5_000,
    )
    expect(first.request.operation).toBe('preflight')
    expect(first.at - admittedAt).toBeLessThan(1_000)

    // Both processes heard the change; only the link holder ran it, once.
    await delay(1_500)
    expect(onLinked.filter(({ request }) => request.orderId === orderId)).toHaveLength(1)
    expect(onOther).toHaveLength(0)
    expect(await orderState(cluster, 1, orderId)).toEqual({
      state: 'preflight',
      attempts: 1,
      live: 1,
    })
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 120_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: a lost wake-up is healed by the local refresh poll', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  const sockets: WebSocket[] = []
  try {
    const shipTo = await cluster.enrollDaemon(0)
    await cluster.shipping(0, { op: 'stub' })
    await cluster.shipping(1, { op: 'stub' })
    const linked = await cluster.connectDaemon(0, shipTo)
    sockets.push(linked)
    const onLinked = stepRequests(linked)
    await delay(500)

    await cluster.setWakeUpsDropped(0, true)
    const { orderId, admittedAt } = await admit(cluster, 1, shipTo.machineId, 'Wake-up lost')
    const first = await until(
      () => onLinked.find(({ request }) => request.orderId === orderId),
      10_000,
    )
    // The local refresh's poll (3 s) plus one second.
    expect(first.at - admittedAt).toBeLessThan(4_000)
    expect(await cluster.setWakeUpsDropped(0, false)).toBeGreaterThan(0)
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 120_000)
