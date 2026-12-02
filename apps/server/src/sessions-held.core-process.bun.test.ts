/**
 * The sessions a daemon holds, across Core processes (POD-7684; ADR 15 D2). Nothing about the
 * list is kept in server memory: the request belongs to the connection that sent it, and the
 * answer is applied from the database. So a daemon that reconnects to another process, after
 * the process that held its socket was killed, gets the same rows from the same list, and an
 * answer to the dead connection's request is ignored. On SQLite the one process is killed and
 * started again. The daemon is played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type HeldSessionEntry,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { LOST_REASON } from './modules/sessions/machine-reconciler'
import { startCoreTestCluster } from './test-support/core-test-cluster'

/** The test's daemon: what the server sent it, and a way to answer. */
function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  return {
    frames,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async request(timeoutMs = 15_000): Promise<string> {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        const found = frames.find((frame) => frame.type === 'machineSessionsHeldRequest')
        if (found?.type === 'machineSessionsHeldRequest') return found.requestId
        await delay(25)
      }
      throw new Error(`no held-sessions request within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

type Row = { status?: string; spawnFailure?: string | null } | null

test.each([
  'sqlite',
  'pg',
] as const)('%s: the held list gives the same rows on any process, with nothing in memory', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const held = `core-held-${engine}`
    const lost = `core-lost-${engine}`
    for (const sessionId of [held, lost]) {
      await cluster.sessionRow(0, {
        op: 'seed',
        row: { sessionId, machineId: daemon.machineId, status: 'live' },
      })
    }
    const row = async (index: number, sessionId: string) =>
      (await cluster.sessionRow(index, { op: 'read', sessionId })) as Row
    const entry: HeldSessionEntry = {
      sessionId: held as HeldSessionEntry['sessionId'],
      durableLabel: `podium-${held}`,
      state: 'running',
      bind: { cmd: 'claude', cwd: '/core-test', agentKind: 'claude-code' },
    }
    const answer = (link: ReturnType<typeof daemonOn>, requestId: string) =>
      link.send({
        type: 'machineSessionsHeld',
        requestId,
        sessions: [entry],
        otherDurableLabels: [],
      })

    // The process holding the socket asks, and dies before the answer arrives.
    let socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_SESSIONS_HELD_V1])
    let link = daemonOn(socket)
    const first = await link.request()
    await cluster.kill(holder)
    socket.terminate()
    await cluster.start(holder)
    const next = engine === 'sqlite' ? holder : 0

    // The daemon reconnects elsewhere. Its answer to the dead connection's request is ignored.
    socket = await cluster.connectDaemon(next, daemon, [CAP_MACHINE_SESSIONS_HELD_V1])
    link = daemonOn(socket)
    const second = await link.request()
    expect(second).not.toBe(first)
    answer(link, first)
    await delay(500)
    expect((await row(next, lost))?.status).toBe('live')

    // The answer to its own request: the held session stays live, the missing one is lost.
    answer(link, second)
    const until = Date.now() + 15_000
    while ((await row(next, lost))?.status !== 'exited' && Date.now() < until) await delay(50)
    for (const index of new Set([0, holder])) {
      expect((await row(index, held))?.status).toBe('live')
      expect(await row(index, lost)).toMatchObject({ status: 'exited', spawnFailure: LOST_REASON })
    }
    const before = JSON.stringify([await row(0, held), await row(0, lost)])
    socket.terminate()

    // The same list on another connection, to the other process: the rows end up the same.
    // On Postgres that is the restarted holder; on SQLite the one process again.
    socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_SESSIONS_HELD_V1])
    link = daemonOn(socket)
    answer(link, await link.request())
    await delay(1000)
    expect((await row(0, held))?.status).toBe('live')
    expect((await row(0, lost))?.status).toBe('exited')
    const after = JSON.parse(JSON.stringify([await row(0, held), await row(0, lost)])) as Row[]
    const was = JSON.parse(before) as Row[]
    expect(after.map((r) => [r?.status, r?.spawnFailure])).toEqual(
      was.map((r) => [r?.status, r?.spawnFailure]),
    )
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 150_000)
