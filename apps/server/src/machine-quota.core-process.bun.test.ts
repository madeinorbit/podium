/** Quota reported through one Core is read and published by another, on both engines. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { asUserId } from '@podium/model'
import { CAP_TOPICS_V1, topicKey } from '@podium/protocol'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import { openFeedClient, startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory, socketReportLink } from './test-support/machine-reports'

const AT = '2026-12-10T00:00:00.000Z'
const reading = (percent: number) => ({
  sampledAt: AT,
  agents: [
    {
      agent: 'codex',
      status: 'ok',
      account: { email: 'person@example.com' },
      fetchedAt: AT,
      windows: [
        {
          key: 'weekly',
          label: 'Weekly',
          usedPercent: percent,
          resetsAt: '2026-12-17T00:00:00.000Z',
          windowMinutes: 10080,
        },
      ],
    },
  ],
})

test.each([
  'sqlite',
  'pg',
] as const)('%s: saved quota crosses processes and survives a server restart, with no machine asked', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { sqliteProcesses: 2, postgresProcesses: 2 })
  const holder = 1,
    reader = 0
  const daemon = await cluster.enrollDaemon(reader)
  const socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
  const route = cluster.route(reader)
  const client = await openFeedClient(route.clientSocketUrl, route.clientHeaders, {
    caps: [CAP_TOPICS_V1],
  })
  try {
    const welcome = await client.frame('welcome')
    const key = topicKey('account.quota', asUserId(String(welcome.accountUser)))
    client.socket.send(JSON.stringify({ type: 'topicSubscribe', key }))
    await client.frame('topicSnapshot')
    const reports = daemonReportHistory(`quota-${daemon.machineId}`)
    await reports.attach(socketReportLink(socket))
    const item = { seq: 1, kind: 'machineQuota', body: reading(20) }
    await reports.sendNumbered([item])
    expect(await cluster.client(reader).quota.summary.query()).toMatchObject([
      {
        machineId: daemon.machineId,
        reportedAt: expect.any(String),
        agents: [{ windows: [{ usedPercent: 20 }] }],
      },
    ])
    const deadline = Date.now() + 10_000
    while (
      !client.frames.some(
        (frame) =>
          frame.type === 'topicUpdate' &&
          frame.key === key &&
          JSON.stringify(frame).includes('usedPercent'),
      )
    ) {
      if (Date.now() > deadline)
        throw new Error('the other process did not publish the saved quota')
      await delay(20)
    }
    await reports.sendNumbered([item])
    const history = await cluster.client(reader).quota.history.query()
    expect(history[0]?.sampleCount).toBe(1)
    // The restarted reader has no machine link and no in-memory quota value.
    await client.close()
    socket.terminate()
    await cluster.stop(reader)
    await cluster.start(reader)
    expect(await cluster.client(reader).quota.summary.query()).toMatchObject([
      { machineId: daemon.machineId, agents: [{ windows: [{ usedPercent: 20 }] }] },
    ])
    expect((await cluster.client(reader).quota.history.query())[0]?.sampleCount).toBe(1)
    const nextRoute = cluster.route(reader)
    const next = await openFeedClient(nextRoute.clientSocketUrl, nextRoute.clientHeaders, {
      caps: [CAP_TOPICS_V1],
    })
    try {
      await next.frame('welcome')
      next.socket.send(JSON.stringify({ type: 'topicSubscribe', key }))
      const snapshot = await next.frame('topicSnapshot')
      expect(JSON.stringify(snapshot)).toContain('usedPercent')
      await expect(cluster.client(reader).quota.refresh.query()).rejects.toThrow(
        'The machine is offline',
      )
      expect(await cluster.client(reader).quota.summary.query()).toHaveLength(1)
    } finally {
      await next.close()
    }
  } finally {
    await client.close()
    socket.terminate()
    await cluster.close()
  }
}, 180_000)
