/** Checkout reports and refresh requests cross processes through the existing feed and relay. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { GitRepositoryWire } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory, socketReportLink } from './test-support/machine-reports'

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 15_000
  while (Date.now() < end) {
    if (await check()) return
    await delay(25)
  }
  throw new Error('checkout state did not settle')
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: one process accepts checkout reports and another reads them and requests an immediate look', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  const daemon = await cluster.enrollDaemon(0)
  const machineId = daemon.machineId
  const caps = [CAP_MACHINE_QUERIES_V1, CAP_MACHINE_REPORTS_V1, MACHINE_SETTINGS_CAPABILITY]
  let socket = await cluster.connectDaemon(1, daemon, caps)
  let repository: GitRepositoryWire = {
    path: '/checkout-repo',
    kind: 'repository',
    branch: 'main',
    originUrl: 'https://example.test/team/project.git',
    worktrees: [{ path: '/old-tree', branch: 'old' }],
  }
  const frames: ControlMessage[] = []
  const reports = daemonReportHistory(`checkout-database-${machineId}`)
  const answer = () => {
    socket.on('message', (raw, binary) => {
      if (binary) return
      const frame = JSON.parse(raw.toString()) as ControlMessage
      frames.push(frame)
      if (frame.type !== 'machineQuery') return
      if (frame.kind === 'checkout.scan') {
        socket.send(
          JSON.stringify({
            type: 'machineQueryAnswer',
            id: frame.id,
            ok: true,
            answer: { repositories: [repository], diagnostics: [] },
          }),
        )
      }
      if (frame.kind === 'machine.refresh') {
        void reports.send([{ kind: 'repositoryCheckouts', body: repository }]).then(() => {
          socket.send(
            JSON.stringify({
              type: 'machineQueryAnswer',
              id: frame.id,
              ok: true,
              answer: { changed: true },
            }),
          )
        })
      }
    })
  }
  type Facts = {
    repos: { path: string; originUrl: string }[]
    checkouts: { path: string; branch: string }[]
  }
  const facts = async () =>
    (await cluster.machineQueries(0, { op: 'checkoutFacts', machineId })) as Facts
  try {
    answer()
    await reports.attach(socketReportLink(socket))
    await cluster.client(0).repos.add.mutate({ machineId, path: repository.path })
    await until(() =>
      frames.some(
        (frame) => frame.type === 'machineSettingSet' && frame.key === 'registered-repositories',
      ),
    )
    const firstSetting = frames.find(
      (frame) => frame.type === 'machineSettingSet' && frame.key === 'registered-repositories',
    )
    expect(firstSetting).toMatchObject({
      scope: 'machine',
      value: { roots: [repository.path] },
      revision: 1,
    })
    await reports.send([{ kind: 'repositoryCheckouts', body: repository }])
    expect((await facts()).checkouts.map((row) => row.path).sort()).toEqual([
      '/checkout-repo',
      '/old-tree',
    ])

    frames.length = 0
    repository = {
      ...repository,
      worktrees: [{ path: '/server-made-tree', branch: 'server-made' }],
    }
    // The production callback, after a server worktree operation, on the process without the link.
    await cluster.machineQueries(0, {
      op: 'worktreesChanged',
      machineId,
      repoPath: repository.path,
    })
    await until(async () =>
      (await facts()).checkouts.some((row) => row.path === '/server-made-tree'),
    )
    expect(frames.filter((frame) => frame.type === 'machineQuery')).toEqual([
      expect.objectContaining({ kind: 'machine.refresh', request: { what: ['checkouts'] } }),
    ])

    socket.terminate()
    repository = { ...repository, worktrees: [{ path: '/offline-added-tree', branch: 'offline' }] }
    socket = await cluster.connectDaemon(1, daemon, caps)
    answer()
    await reports.attach(socketReportLink(socket))
    const saved = await reports.send([{ kind: 'repositoryCheckouts', body: repository }])
    expect((await facts()).checkouts.map((row) => row.path).sort()).toEqual([
      '/checkout-repo',
      '/offline-added-tree',
    ])
    const before = await facts()
    await reports.sendNumbered([
      { seq: saved.through, kind: 'repositoryCheckouts', body: repository },
    ])
    expect(await facts()).toEqual(before)
    await cluster.client(0).repos.remove.mutate({ machineId, path: repository.path })
    await until(() =>
      frames.some(
        (frame) => frame.type === 'machineSettingDrop' && frame.key === 'registered-repositories',
      ),
    )
    expect((await facts()).checkouts).toEqual([])
  } finally {
    socket.terminate()
    await cluster.close()
  }
}, 120_000)
