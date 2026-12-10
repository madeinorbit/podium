/** Saved context use across separate API and machine processes, on both store engines. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { openFeedClient, startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory } from './test-support/machine-reports'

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
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

/** Each body represents one source path's coarse saved report: a normalized token
 * measurement and a terminal-family percent-only measurement. The daemon keeper's
 * tests exercise extraction from the actual outgoing frames. */
test.each([
  'sqlite',
  'pg',
] as const)('%s: context survives API and machine restarts with no new measurement', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    sqliteProcesses: 2,
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'machine' },
  })
  try {
    const { code } = (await cluster.session(1, { op: 'pairingCode' })) as { code: string }
    const enrolled = await cluster.pairDaemon(1, code)
    const reports = daemonReportHistory(`context-database-${enrolled.machineId}`)
    const socket = await cluster.connectDaemon(1, enrolled, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))
    const measuredAt = '2026-12-10T12:00:00.000Z'
    const observedAt = '2026-12-10T12:00:01.000Z'
    const ids = ['context-rich', 'context-terminal']
    for (const [n, sessionId] of ids.entries()) {
      await cluster.sessionRow(0, {
        op: 'seed',
        row: { sessionId, machineId: enrolled.machineId, status: 'live' },
      })
      const before = (await cluster.savedReadings(0, { op: 'context', sessionId })) as {
        status: { contextUsagePercent: number | null }
      }
      expect(before.status.contextUsagePercent).toBeNull()
      await reports.send([
        {
          kind: 'sessionContextUse',
          body: {
            sessionId,
            usedTokens: n === 0 ? 42000 : null,
            capacityTokens: n === 0 ? 100000 : null,
            percent: n === 0 ? 42 : 17,
            measuredAt,
            observedAt,
          },
        },
      ])
    }
    const verify = async (state: 'live' | 'lastKnown') => {
      for (const [n, sessionId] of ids.entries()) {
        const result = (await cluster.savedReadings(0, { op: 'context', sessionId })) as {
          reading: unknown
          facts: unknown[]
          status: unknown
        }
        const expected = { state, value: { percent: n === 0 ? 42 : 17, measuredAt }, observedAt }
        expect(result.reading).toMatchObject(expected)
        expect(result.facts[0]).toMatchObject({
          contextUsagePercent: n === 0 ? 42 : 17,
          contextUse: expected,
        })
        expect(result.status).toMatchObject({
          contextUsagePercent: n === 0 ? 42 : 17,
          contextUse: expected,
        })
      }
    }
    await verify('live')
    await cluster.stop(0)
    await cluster.start(0)
    await verify('live')
    // The machine role also restarts; the daemon resumes the same epoch with no restatement.
    socket.terminate()
    await cluster.stop(1)
    await verify('lastKnown')
    await cluster.start(1)
    const reconnected = await cluster.connectDaemon(1, enrolled, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(reconnected))
    await verify('live')
    // A lower measurement after compaction wins by observedAt. A late value cannot undo it.
    await reports.send([
      {
        kind: 'sessionContextUse',
        body: {
          sessionId: ids[0],
          usedTokens: 1000,
          capacityTokens: 100000,
          percent: 1,
          measuredAt,
          observedAt: '2026-12-10T12:00:02.000Z',
        },
      },
    ])
    await reports.send([
      {
        kind: 'sessionContextUse',
        body: {
          sessionId: ids[0],
          usedTokens: 42000,
          capacityTokens: 100000,
          percent: 42,
          measuredAt,
          observedAt,
        },
      },
    ])
    expect(await cluster.savedReadings(0, { op: 'context', sessionId: ids[0]! })).toMatchObject({
      status: { contextUsagePercent: 1, contextUse: { observedAt: '2026-12-10T12:00:02.000Z' } },
    })
    reconnected.terminate()
  } finally {
    await cluster.close()
  }
}, 150_000)
