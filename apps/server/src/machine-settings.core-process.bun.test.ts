/**
 * SETTINGS HELD BY THE DAEMON ACROSS SERVER PROCESSES (POD-7689; brief tests 1, 2, 5, 8, 9).
 *
 * The test plays the daemon on a raw socket. Every Core defines the test-only machine setting
 * (`test-support/machine-setting-test-keys.ts`), whose value lives in the database. What is
 * shown: a change reaches a connected daemon and its acted-on revision is stored and confirmed;
 * a change made while disconnected, and a set the daemon never stored (the frame dropped on its
 * side), are both sent again after the next connect; the answer comes from the database alone,
 * on a Core that was killed and started again and on the other Core (both engines);
 * a daemon without `machine.settings.v1` gets no settings frame.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type ControlMessage,
  MACHINE_SETTINGS_CAPABILITY,
  type MachineSettingsHeldMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { TEST_MACHINE_SETTING } from './test-support/machine-setting-test-keys'

type SettingsFrame = Extract<
  ControlMessage,
  { type: 'machineSettingSet' | 'machineSettingDrop' | 'machineSettingsConfirm' }
>

/** The settings frames a socket receives, collected from the moment it is watched. */
function watchSettings(socket: WebSocket) {
  const frames: SettingsFrame[] = []
  const waiters = new Set<() => void>()
  socket.on('message', (raw) => {
    let frame: { type?: string }
    try {
      frame = JSON.parse(raw.toString()) as { type?: string }
    } catch {
      return
    }
    if (typeof frame.type !== 'string' || !frame.type.startsWith('machineSetting')) return
    // The server's own machine settings (hibernation, revision 1 by default) go to a daemon that
    // holds none of them too: this test follows its own key only.
    if ('key' in frame && frame.key !== TEST_MACHINE_SETTING) return
    frames.push(frame as SettingsFrame)
    for (const wake of [...waiters]) wake()
  })
  return {
    frames,
    async next<T extends SettingsFrame['type']>(
      type: T,
      matches: (frame: Extract<SettingsFrame, { type: T }>) => boolean = () => true,
      timeoutMs = 10_000,
    ): Promise<Extract<SettingsFrame, { type: T }>> {
      const find = () =>
        frames.find(
          (frame): frame is Extract<SettingsFrame, { type: T }> =>
            frame.type === type && matches(frame as Extract<SettingsFrame, { type: T }>),
        )
      const found = find()
      if (found) return found
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(wake)
          reject(new Error(`no ${type} within ${timeoutMs} ms; got ${JSON.stringify(frames)}`))
        }, timeoutMs)
        const wake = () => {
          const hit = find()
          if (!hit) return
          clearTimeout(timer)
          waiters.delete(wake)
          resolve(hit)
        }
        waiters.add(wake)
      })
    },
  }
}

const heldList = (
  complete: boolean,
  machineId: string,
  entries: {
    revision: number
    actedOnRevision: number
    outcome?: 'done' | 'refused'
    reason?: string
  }[],
): MachineSettingsHeldMessage => ({
  type: 'machineSettingsHeld',
  complete,
  settings: entries.map((entry) => ({
    scope: 'machine',
    scopeId: machineId,
    key: TEST_MACHINE_SETTING,
    ...entry,
  })),
})

test.each([
  'sqlite',
  'pg',
] as const)('%s: settings reach the daemon and are repaired from its held list', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { machineSettings: true })
  try {
    const other = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const machineId = daemon.machineId
    const caps = [MACHINE_SETTINGS_CAPABILITY]

    // 1. Connected to Core 0: a change goes out; the acted-on revision is stored and confirmed.
    let socket = await cluster.connectDaemon(0, daemon, caps)
    let watch = watchSettings(socket)
    socket.send(JSON.stringify(heldList(true, machineId, [])))
    expect(
      await cluster.changeTestSetting(0, machineId, { revision: 1, value: { minutes: 30 } }),
    ).toBe('sent')
    expect(await watch.next('machineSettingSet')).toMatchObject({
      scope: 'machine',
      scopeId: machineId,
      key: TEST_MACHINE_SETTING,
      revision: 1,
      value: { minutes: 30 },
    })
    socket.send(
      JSON.stringify(
        heldList(false, machineId, [{ revision: 1, actedOnRevision: 1, outcome: 'done' }]),
      ),
    )
    expect(await watch.next('machineSettingsConfirm')).toEqual({
      type: 'machineSettingsConfirm',
      settings: [
        { scope: 'machine', scopeId: machineId, key: TEST_MACHINE_SETTING, actedOnRevision: 1 },
      ],
    })
    expect(await cluster.readTestSettingState(other, machineId)).toMatchObject({
      sentRevision: 1,
      observedRevision: 1,
      outcome: 'done',
    })
    socket.terminate()
    await delay(300)

    // 2. A change while the daemon is away is not sent, and nothing waits for it in memory.
    expect(
      await cluster.changeTestSetting(0, machineId, { revision: 2, value: { minutes: 20 } }),
    ).toBe('not-connected')

    // 5a. The daemon reconnects to the OTHER Core (on SQLite a second writer, POD-7704): its held list
    // there produces the send, from the database alone.
    socket = await cluster.connectDaemon(other, daemon, caps)
    watch = watchSettings(socket)
    socket.send(
      JSON.stringify(
        heldList(true, machineId, [{ revision: 1, actedOnRevision: 1, outcome: 'done' }]),
      ),
    )
    expect(await watch.next('machineSettingSet')).toMatchObject({
      revision: 2,
      value: { minutes: 20 },
    })
    // 9. The daemon "loses" that frame: it never stores revision 2 and reconnects.
    socket.terminate()
    await delay(300)
    socket = await cluster.connectDaemon(other, daemon, caps)
    watch = watchSettings(socket)
    socket.send(
      JSON.stringify(
        heldList(true, machineId, [{ revision: 1, actedOnRevision: 1, outcome: 'done' }]),
      ),
    )
    expect(await watch.next('machineSettingSet')).toMatchObject({ revision: 2 })
    // A refusal is stored with its reason (test 7, across processes).
    socket.send(
      JSON.stringify(
        heldList(false, machineId, [
          { revision: 2, actedOnRevision: 2, outcome: 'refused', reason: 'sessions are pinned' },
        ]),
      ),
    )
    await watch.next('machineSettingsConfirm', (frame) =>
      frame.settings.some((entry) => entry.actedOnRevision === 2),
    )
    expect(await cluster.readTestSettingState(0, machineId)).toMatchObject({
      observedRevision: 2,
      outcome: 'refused',
      reason: 'sessions are pinned',
    })
    socket.terminate()
    await delay(300)

    // 5b. Core 0 is killed and started again; a change made meanwhile is delivered by the
    // restarted Core when the daemon connects to it.
    expect(
      await cluster.changeTestSetting(other, machineId, { revision: 3, value: { minutes: 3 } }),
    ).toBe('not-connected')
    await cluster.kill(0)
    await cluster.start(0)
    socket = await cluster.connectDaemon(0, daemon, caps)
    watch = watchSettings(socket)
    socket.send(
      JSON.stringify(
        heldList(true, machineId, [
          { revision: 2, actedOnRevision: 2, outcome: 'refused', reason: 'sessions are pinned' },
        ]),
      ),
    )
    expect(await watch.next('machineSettingSet')).toMatchObject({
      revision: 3,
      value: { minutes: 3 },
    })
    // A daemon holding the newest revision is sent nothing more.
    socket.send(
      JSON.stringify(
        heldList(true, machineId, [{ revision: 3, actedOnRevision: 3, outcome: 'done' }]),
      ),
    )
    await watch.next('machineSettingsConfirm', (frame) =>
      frame.settings.some((entry) => entry.actedOnRevision === 3),
    )
    expect(watch.frames.filter((frame) => frame.type === 'machineSettingSet')).toHaveLength(1)
    socket.terminate()
    await delay(300)

    // 8. A daemon without the capability: nothing is sent, and its held list is not read.
    socket = await cluster.connectDaemon(0, daemon, [])
    watch = watchSettings(socket)
    expect(
      await cluster.changeTestSetting(0, machineId, { revision: 4, value: { minutes: 4 } }),
    ).toBe('unsupported')
    socket.send(JSON.stringify(heldList(true, machineId, [])))
    await delay(1000)
    expect(watch.frames).toEqual([])
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 180_000)
