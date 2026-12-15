/**
 * Terminal input across a real hosted machine-process handover (POD-8890).
 * Two machine processes, api, Sync and worker share Postgres. Each workspace's
 * enrolled daemon echoes binary input; an attached client counts every echo.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_INPUT_RECEIPTS_V1,
} from '@podium/protocol'
import WebSocket from 'ws'
import {
  type SessionConnection,
  SocketHub,
  type WebSocketLike,
} from '../../../packages/client-core/src/socket-transport/socket-hub'
import { CALLER_HEADER } from './test-support/many-workspaces/driver'
import { startRig, stopRig } from './test-support/many-workspaces/proof'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

async function until(check: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await delay(20)
  }
}

test('input survives deploy, client-before-daemon reconnect and machine death without duplicate writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pod8890-handover-'))
  const rig = await startRig({ root, workspaces: 4, machines: 2, apis: 1, visit: 0 })
  let typing = true
  const writers: Promise<void>[] = []
  const sent = new Set<string>()
  const echoed = new Set<string>()
  const hubs: { hub: SocketHub; connection: SessionConnection }[] = []
  const received = new Map<string, number>()
  const closes: number[] = []
  try {
    for (const [index, driver] of rig.drivers.entries()) {
      const { daemon, client } = driver
      daemon.extraCaps = [CAP_TERMINAL_INPUT_BINARY_V1, CAP_TERMINAL_INPUT_RECEIPTS_V1]
      daemon.onPtyInput = (sessionId, bytes) => {
        const token = Buffer.from(bytes).toString()
        received.set(token, (received.get(token) ?? 0) + 1)
        daemon.output(sessionId, bytes)
      }
      await daemon.connect()
      await client.signIn()
      const hub = new SocketHub({
        url: `${rig.router.url.replace(/^http/, 'ws')}/client?cap=${CAP_SYNC_HTTP_V1}`,
        makeSocket: (url) => {
          const socket = new WebSocket(url, {
            headers: {
              [WORKSPACE_ID_HEADER]: driver.workspace.id,
              cookie: client.cookie,
              [CALLER_HEADER]: client.caller,
            },
          })
          socket.on('close', (code) => closes.push(code))
          return socket as unknown as WebSocketLike
        },
      })
      let firstAttach = true
      const connection = hub.attach(driver.workspace.sessionId, {
        onAttached: () => {
          if (firstAttach) {
            firstAttach = false
            connection.requestControl()
          }
        },
        onFrame: (bytes) => {
          for (const match of Buffer.from(bytes)
            .toString()
            .matchAll(/~k8890_\d+_\d+~/g))
            echoed.add(match[0])
        },
      })
      hubs.push({ hub, connection })
      hub.connect()
      await until(() => connection.state().role === 'controller', 'initial controller')
      daemon.keepLinked = true
      writers.push(
        (async () => {
          let sequence = 0
          while (typing) {
            const token = `~k8890_${index}_${++sequence}~`
            connection.sendInput(token)
            sent.add(token)
            await delay(25)
          }
        })(),
      )
    }
    await delay(1_000)
    const steadyMissing = [...sent].filter((token) => !echoed.has(token))
    await until(() => steadyMissing.every((token) => echoed.has(token)), 'steady input echoes')
    console.log(`POD8890 steady sent=${sent.size} echoed=${echoed.size}`)
    const old = rig.cluster.of('machine')[0]
    if (!old) throw new Error('missing old machine process')
    await rig.startMachine()
    const moving = rig.drivers.filter(
      (driver) => rig.router.table().get(driver.workspace.id) === old.name,
    )
    for (const { daemon } of moving) daemon.keepLinked = false
    const stopping = old.stop()
    await stopping
    await rig.refreshPools()
    await until(
      () => hubs.every(({ hub, connection }) => hub.connected && connection._canSendInput()),
      'clients reattached with control',
    )
    // Clients can win the reconnect race by seconds on a deployed fleet.
    // Keep the old daemon links down while the new holder has attached clients.
    await delay(500)
    for (const { daemon } of moving) {
      await daemon.connect()
      daemon.keepLinked = true
    }
    await delay(1_500)
    // Lose the receipt after a real write, then kill the machine process. The
    // same input is retried through the successor; the surviving daemon must
    // acknowledge it without writing it a second time.
    for (const { daemon } of rig.drivers) daemon.dropInputReceipts = true
    const before = received.size
    await until(() => received.size >= before + hubs.length, 'writes with lost receipts')
    await until(
      () => [...received.keys()].every((token) => echoed.has(token)),
      'last writes visible before machine death',
    )
    const killed = rig.machine(rig.router.table().get(rig.drivers[0]!.workspace.id)!)
    const killedMoving = rig.drivers.filter(
      (driver) => rig.router.table().get(driver.workspace.id) === killed.name,
    )
    for (const { daemon } of killedMoving) daemon.keepLinked = false
    killed.signal('SIGKILL')
    await killed.exited
    await rig.refreshPools()
    await until(
      () =>
        closes.includes(1006) &&
        hubs.every(({ hub, connection }) => hub.connected && connection._canSendInput()),
      'clients recovered after SIGKILL',
    )
    for (const { daemon } of rig.drivers) daemon.dropInputReceipts = false
    for (const { daemon } of killedMoving) {
      await daemon.connect()
      daemon.keepLinked = true
    }
    await delay(1_500)
    typing = false
    await Promise.all(writers)
    // Same 30 s loss threshold as the original load report.
    const deadline = Date.now() + 30_000
    while ([...sent].some((token) => !echoed.has(token)) && Date.now() < deadline) await delay(50)
    const lost = [...sent].filter((token) => !echoed.has(token))
    const duplicates = [...received].filter(([, count]) => count !== 1)
    console.log(
      `POD8890 handovers typed=${sent.size} echoed=${echoed.size} lost=${lost.length} duplicates=${duplicates.length} closes=${JSON.stringify(closes)}`,
    )
    expect(closes).toContain(4503)
    expect(closes).toContain(1006)
    expect(duplicates).toEqual([])
    expect(lost, `input never echoed: ${lost.slice(0, 20).join(', ')}`).toEqual([])
  } finally {
    typing = false
    await Promise.all(writers)
    for (const { hub } of hubs) hub.dispose()
    await stopRig(rig)
    rmSync(root, { recursive: true, force: true })
  }
}, 240_000)
