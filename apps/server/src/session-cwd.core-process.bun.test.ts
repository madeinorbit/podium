/**
 * THE FOLDER A SESSION WORKS IN ACROSS CORE PROCESSES (POD-8004 criteria 4 and 5). The daemon
 * reports it as the `sessionCwd` machine report value; the process that holds its link writes the
 * session row and adopts the worktree onto the session's issue in the batch's transaction. So the
 * other process reads both from the database, on both engines, and a crash right after the commit
 * loses neither. The daemon is played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { CORE_GIT_WATCH_REPO } from './test-support/core-test-git-watch'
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

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

/** An issue without a worktree on the daemon's machine, and a session of it. */
async function issueAndSession(cluster: Cluster, machineId: string, sessionId: string) {
  const { issueId } = (await cluster.gitWatch(0, { op: 'seed', machineId })) as { issueId: string }
  await cluster.gitWatch(0, { op: 'edit', issueId, patch: { worktreePath: null, branch: null } })
  await cluster.sessionRow(0, {
    op: 'seed',
    row: { sessionId, machineId, status: 'live', issueId },
  })
  const read = async (index: number) => ({
    cwd: ((await cluster.sessionRow(index, { op: 'read', sessionId })) as { cwd: string }).cwd,
    issue: (await cluster.gitWatch(index, { op: 'issue', issueId })) as {
      worktreePath: string | null
      branch: string | null
      machineId: string | null
    },
  })
  return { issueId, read }
}

const folder = (sessionId: string, name: string) => ({
  kind: 'sessionCwd',
  body: {
    sessionId,
    cwd: `${CORE_GIT_WATCH_REPO}/.worktrees/${name}`,
    kind: 'worktree',
    branch: `issue/${name}`,
    repoRoot: CORE_GIT_WATCH_REPO,
  },
})

test.each([
  'sqlite',
  'pg',
] as const)('%s: the folder and the adopted worktree applied by the link holder are read from the other process (5)', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const sessionId = `core-cwd-${engine}`
    const { read } = await issueAndSession(cluster, daemon.machineId, sessionId)
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    const socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))

    await reports.send([folder(sessionId, 'first')])
    expect(await read(0)).toMatchObject({
      cwd: `${CORE_GIT_WATCH_REPO}/.worktrees/first`,
      issue: {
        worktreePath: `${CORE_GIT_WATCH_REPO}/.worktrees/first`,
        branch: 'issue/first',
        machineId: daemon.machineId,
      },
    })
    // A later move is the session's folder; the issue keeps the worktree it adopted.
    await reports.send([folder(sessionId, 'second')])
    expect(await read(0)).toMatchObject({
      cwd: `${CORE_GIT_WATCH_REPO}/.worktrees/second`,
      issue: { worktreePath: `${CORE_GIT_WATCH_REPO}/.worktrees/first` },
    })
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 150_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: a server stopped after the commit and before what follows it has still adopted the worktree; the repeat changes nothing (4)', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const sessionId = `core-cwd-crash-${engine}`
    const { read } = await issueAndSession(cluster, daemon.machineId, sessionId)
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    let socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    const seq = (await reports.attach(daemonOn(socket))).through + 1

    await cluster.session(holder, { op: 'stopAfterCwdCommit' })
    // The holder freezes right after the commit: no confirmation, no broadcast.
    const unconfirmed = reports.sendNumbered([{ seq, ...folder(sessionId, 'crash') }]).then(
      () => 'confirmed',
      () => 'unconfirmed',
    )
    const expected = {
      cwd: `${CORE_GIT_WATCH_REPO}/.worktrees/crash`,
      issue: { worktreePath: `${CORE_GIT_WATCH_REPO}/.worktrees/crash`, branch: 'issue/crash' },
    }
    const deadline = Date.now() + 15_000
    while ((await read(0)).cwd !== expected.cwd) {
      if (Date.now() > deadline) throw new Error('the cwd report never committed')
      await delay(50)
    }
    await cluster.kill(holder)
    socket.terminate()
    expect(await unconfirmed).toBe('unconfirmed')
    expect(await read(0)).toMatchObject(expected)

    // The restarted server: the daemon states its history and sends the batch again.
    await cluster.start(holder)
    socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    expect(await reports.attach(daemonOn(socket))).toMatchObject({ through: seq })
    await reports.sendNumbered([{ seq, ...folder(sessionId, 'crash') }])
    const counters = (await cluster.session(holder, { op: 'reportCounters' })) as {
      kinds: Record<string, { repeated?: number; applied?: number } | undefined>
    }
    expect(counters.kinds.sessionCwd).toMatchObject({ repeated: 1 })
    expect(counters.kinds.sessionCwd?.applied ?? 0).toBe(0)
    expect(await read(holder)).toMatchObject(expected)
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 150_000)
