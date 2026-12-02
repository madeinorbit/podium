/**
 * HOW LONG A MACHINE COMMAND TAKES TO REACH THE DAEMON (POD-7675, the operator's gate for
 * instant commands): from its creation (the row's `created_at`, on the creating process's clock)
 * to the frame arriving on the daemon's socket (the test's clock; same host). Two set-ups on
 * Postgres: the daemon connected to the process that creates the command, and to the other one
 * (the nudge crosses processes). One set-up on SQLite (one process). Runs only on request:
 * `PODIUM_MEASURE_COMMAND_LATENCY=1`; it prints p50 and p95 and checks nothing else.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import { startCoreTestCluster } from './test-support/core-test-cluster'

const RUNS = Number(process.env.PODIUM_MEASURE_COMMAND_RUNS ?? 250)
const WARMUP = 10
const measure = process.env.PODIUM_MEASURE_COMMAND_LATENCY === '1'

const percentile = (sorted: readonly number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN

async function measureSetup(
  engine: 'sqlite' | 'pg',
  createOn: number,
  socketOn: (size: number) => number,
): Promise<{ p50: number; p95: number; max: number; runs: number }> {
  const cluster = await startCoreTestCluster(engine)
  try {
    const daemon = await cluster.enrollDaemon(0)
    const socket = await cluster.connectDaemon(
      socketOn(cluster.size),
      daemon,
      [CAP_MACHINE_COMMANDS_V1],
    )
    const arrived = new Map<string, number>()
    let wake: (() => void) | undefined
    socket.on('message', (raw, isBinary) => {
      if (isBinary) return
      const at = Date.now()
      try {
        const frame = JSON.parse(raw.toString()) as ControlMessage
        if (frame.type === 'machineCommand') {
          arrived.set(frame.id, at)
          wake?.()
        }
      } catch {
        // Not a control frame.
      }
    })
    const send = (message: DaemonMessage) => socket.send(JSON.stringify(message))
    send({ type: 'machineCommandsReceived', databaseId: 'latency-db', epoch: 0, mark: 0 })
    await delay(500)
    const samples: number[] = []
    for (let i = 1; i <= RUNS + WARMUP; i++) {
      const id = `latency:${i}`
      const created = (await cluster.machineCommand(createOn, {
        op: 'create',
        command: { id, machineId: daemon.machineId, partition: `p${i}`, body: { n: i } },
      })) as { createdAt: number; seq: number }
      const until = Date.now() + 15_000
      while (!arrived.has(id)) {
        if (Date.now() > until) throw new Error(`command ${id} did not arrive`)
        await new Promise<void>((resolve) => {
          wake = resolve
          setTimeout(resolve, 50)
        })
      }
      if (i > WARMUP) samples.push((arrived.get(id) ?? 0) - created.createdAt)
      // The daemon stores it and states its mark, so the send window never fills.
      send({ type: 'machineCommandsReceived', databaseId: 'latency-db', epoch: 0, mark: i })
    }
    socket.terminate()
    const sorted = [...samples].sort((a, b) => a - b)
    return {
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      max: sorted.at(-1) ?? Number.NaN,
      runs: sorted.length,
    }
  } finally {
    await cluster.close()
  }
}

test.skipIf(!measure)(
  'machine command hand-over latency, created to received',
  async () => {
    const results = {
      'sqlite, same process': await measureSetup('sqlite', 0, () => 0),
      'pg, same process': await measureSetup('pg', 0, () => 0),
      'pg, other process': await measureSetup('pg', 0, (size) => size - 1),
    }
    console.log(`MACHINE COMMAND LATENCY (ms) ${JSON.stringify(results, null, 2)}`)
    for (const result of Object.values(results)) expect(result.runs).toBe(RUNS)
  },
  600_000,
)
