/** A saved raise reaches a daemon linked to another process, and survives a server restart. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type ControlMessage,
  DAEMON_LOG_LEVEL_SETTING_KEY,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'

type Setting = Extract<ControlMessage, { type: 'machineSettingSet' }>
function watch(socket: WebSocket) {
  const frames: Setting[] = []
  socket.on('message', (raw) => {
    try {
      const message = JSON.parse(raw.toString())
      if (message.type === 'machineSettingSet' && message.key === DAEMON_LOG_LEVEL_SETTING_KEY)
        frames.push(message)
    } catch {
      /* Binary terminal traffic is not a setting. */
    }
  })
  return async (matches: (frame: Setting) => boolean): Promise<Setting> => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const frame = frames.find(matches)
      if (frame) return frame
      if (Date.now() >= deadline)
        throw new Error(`log-level setting not delivered: ${JSON.stringify(frames)}`)
      await delay(20)
    }
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: log level reaches another process's daemon and is repaired after restart`, async () => {
    const cluster = await startCoreTestCluster(engine)
    try {
      const other = cluster.size - 1
      const daemon = await cluster.enrollDaemon(0)
      const caps = [MACHINE_SETTINGS_CAPABILITY]
      let socket = await cluster.connectDaemon(0, daemon, caps)
      let next = watch(socket)
      const machineId = daemon.machineId
      const input = { level: 'debug' as const, ttlMs: 60_000, target: { machineId } }
      let reply = await cluster.client(other).logs.setDaemonLevel.mutate(input)
      // Availability is saved after attach; it must be readable from the process without the link.
      const deadline = Date.now() + 10_000
      while (!reply.daemons[0]?.connected && Date.now() < deadline) {
        await delay(20)
        reply = await cluster.client(other).logs.setDaemonLevel.mutate(input)
      }
      expect(reply.daemons).toEqual([{ machineId, name: expect.any(String), connected: true }])
      expect(
        await next((frame) => (frame.value as { until: number }).until === reply.until),
      ).toMatchObject({
        scope: 'machine',
        scopeId: machineId,
        value: { level: 'debug', until: reply.until },
      })

      const reset = await cluster
        .client(other)
        .logs.setDaemonLevel.mutate({ level: null, target: { machineId } })
      expect(
        await next((frame) => (frame.value as { level: string | null }).level === null),
      ).toMatchObject({ value: { level: null, until: reset.until } })
      socket.terminate()
      // Wait until the saved machine record says its daemon is away.
      let offline = await cluster.client(other).logs.setDaemonLevel.mutate(input)
      const offlineDeadline = Date.now() + 10_000
      while (offline.daemons[0]?.connected && Date.now() < offlineDeadline) {
        await delay(20)
        offline = await cluster.client(other).logs.setDaemonLevel.mutate(input)
      }
      expect(offline.daemons[0]).toMatchObject({ machineId, connected: false })

      await cluster.kill(0)
      await cluster.start(0)
      socket = await cluster.connectDaemon(0, daemon, caps)
      next = watch(socket)
      socket.send(JSON.stringify({ type: 'machineSettingsHeld', complete: true, settings: [] }))
      expect(await next(() => true)).toMatchObject({
        value: { level: 'debug', until: offline.until },
      })
      // Repair preserves the original deadline, even when it has already passed.
      const expiring = await cluster
        .client(other)
        .logs.setDaemonLevel.mutate({ ...input, ttlMs: 1 })
      socket.terminate()
      await delay(20)
      socket = await cluster.connectDaemon(other, daemon, caps)
      next = watch(socket)
      socket.send(JSON.stringify({ type: 'machineSettingsHeld', complete: true, settings: [] }))
      const expired = await next(
        (frame) => (frame.value as { until: number }).until === expiring.until,
      )
      expect(expiring.until).toBeLessThan(Date.now())
      expect(expired.value).toEqual({ level: 'debug', until: expiring.until })
      socket.terminate()
    } finally {
      await cluster.close()
    }
  }, 180_000)
}
