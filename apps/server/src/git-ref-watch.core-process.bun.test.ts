/** Watch lists follow saved records, whoever wrote them (POD-7849, both store engines). */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type ControlMessage,
  GIT_WATCHED_REFS_SETTING_KEY,
  GitWatchedRefsSetting,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { TEST_JOB } from './test-support/core-test-job-kinds'
import { enrollCoreTestMachine } from './test-support/core-test-machine'

type SetFrame = Extract<ControlMessage, { type: 'machineSettingSet' }>
type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

function watchLists(socket: WebSocket) {
  const frames: SetFrame[] = []
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as ControlMessage
    if (frame.type === 'machineSettingSet' && frame.key === GIT_WATCHED_REFS_SETTING_KEY)
      frames.push(frame)
  })
  return frames
}

const refs = (frame: SetFrame) =>
  GitWatchedRefsSetting.parse(frame.value)
    .refs.map((entry) => entry.ref)
    .sort()

async function until<T>(read: () => T | undefined | Promise<T | undefined>, withinMs = 5_000) {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() - started > withinMs)
      throw new Error(`watch list timed out after ${withinMs} ms`)
    await delay(20)
  }
}

async function state(cluster: Cluster, machineId: string) {
  return (await cluster.gitWatch(0, { op: 'state', machineId })) as {
    passes: number
    list: { revision: number; refs: string } | null
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: the connected process refreshes issues, defaults, repositories and worker writes', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    // Process 0 holds the daemon link (the `machine` role); process 1 only runs jobs.
    roles: { 0: 'machine', 1: 'worker' },
    wakeUpPollMs: 250,
    jobPollMs: 100,
  })
  let socket: WebSocket | undefined
  try {
    const daemon = await enrollCoreTestMachine(cluster, 0)
    const { machineId } = daemon
    const { issueId } = (await cluster.gitWatch(1, { op: 'seed', machineId })) as {
      issueId: string
    }
    socket = await cluster.connectDaemon(0, daemon, [MACHINE_SETTINGS_CAPABILITY])
    let frames = watchLists(socket)
    const held = (revision?: number) =>
      JSON.stringify({
        type: 'machineSettingsHeld',
        complete: true,
        settings:
          revision === undefined
            ? []
            : [
                {
                  scope: 'machine',
                  scopeId: machineId,
                  key: GIT_WATCHED_REFS_SETTING_KEY,
                  revision,
                  actedOnRevision: 0,
                },
              ],
      })
    socket.send(held())
    let latest = await until(() => frames.at(-1))
    expect(refs(latest)).toEqual(['main'])

    const changed = async (write: () => Promise<unknown>, expected: string[]) => {
      const revision = latest.revision
      const started = Date.now()
      await write()
      latest = await until(() => frames.find((frame) => frame.revision > revision))
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(refs(latest)).toEqual([...expected].sort())
    }
    // The writer holds no machine connection. No feature-level announcement is made.
    await changed(
      () => cluster.gitWatch(1, { op: 'edit', issueId, patch: { parentBranch: 'stack/parent' } }),
      ['main', 'stack/parent'],
    )
    await changed(
      () => cluster.gitWatch(1, { op: 'defaultBase', branch: 'develop' }),
      ['develop', 'stack/parent'],
    )
    await changed(
      () => cluster.gitWatch(1, { op: 'repoBase', machineId, branch: 'release' }),
      ['release', 'stack/parent'],
    )

    await changed(
      () =>
        cluster.scheduleTestJob(0, {
          kind: TEST_JOB,
          key: 'watched-parent',
          payload: { issue: { issueId, parentBranch: 'worker/parent' } },
        }),
      ['release', 'worker/parent'],
    )
    const runs = await cluster.jobRuns(0)
    expect(
      runs.some((run) => run.key === 'watched-parent' && run.pid === cluster.route(1).pid),
    ).toBe(true)

    // Let the pass finish, then observe a genuine title-triggered pass with no send or revision.
    await delay(100)
    const before = await state(cluster, machineId)
    const sent = frames.length
    await cluster.gitWatch(1, { op: 'edit', issueId, patch: { title: 'Title only' } })
    await until(async () => {
      const now = await state(cluster, machineId)
      return now.passes > before.passes ? now : undefined
    })
    await delay(100)
    expect((await state(cluster, machineId)).list?.revision).toBe(before.list?.revision)
    expect(frames.length).toBe(sent)

    const burstBefore = (await state(cluster, machineId)).passes
    for (let i = 0; i < 50; i++)
      await cluster.gitWatch(1, { op: 'edit', issueId, patch: { title: `Edit ${i}` } })
    await until(async () => {
      const now = await state(cluster, machineId)
      return now.passes > burstBefore ? now : undefined
    })
    await delay(2_200)
    const passes = (await state(cluster, machineId)).passes - burstBefore
    expect(passes).toBeGreaterThan(0)
    expect(passes).toBeLessThanOrEqual(2)
    expect(frames.length).toBe(sent)

    // Restart the connection holder; a write while it is down is repaired by the held list.
    const revision = latest.revision
    await cluster.kill(0)
    await cluster.gitWatch(1, { op: 'edit', issueId, patch: { parentBranch: 'restart/parent' } })
    await cluster.start(0)
    socket = await cluster.connectDaemon(0, daemon, [MACHINE_SETTINGS_CAPABILITY])
    frames = watchLists(socket)
    socket.send(held(revision))
    latest = await until(() => frames.find((frame) => frame.revision > revision))
    expect(refs(latest)).toEqual(['release', 'restart/parent'])
  } finally {
    socket?.terminate()
    await cluster.close()
  }
}, 120_000)
