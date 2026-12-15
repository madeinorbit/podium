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
import { CAP_TERMINAL_INPUT_BINARY_V1 } from '@podium/protocol'
import { startRig, stopRig } from './test-support/many-workspaces/proof'

async function until(check: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await delay(20)
  }
}

test('every input sent on an attached socket is echoed across a rolling machine deploy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pod8890-handover-'))
  const rig = await startRig({ root, workspaces: 4, machines: 2, apis: 1, visit: 0 })
  let typing = true
  const writers: Promise<void>[] = []
  const sent = new Set<string>()
  const echoed = new Set<string>()
  let unsent = 0
  try {
    for (const [index, driver] of rig.drivers.entries()) {
      const { daemon, client } = driver
      daemon.extraCaps = [CAP_TERMINAL_INPUT_BINARY_V1]
      daemon.onPtyInput = (sessionId, bytes) => daemon.output(sessionId, bytes)
      client.withFeed = false
      client.takeControl = true
      client.onOutput = (_sessionId, text) => {
        for (const match of text.matchAll(/~k8890_\d+_\d+~/g)) echoed.add(match[0])
      }
      await daemon.connect()
      await client.signIn()
      await client.openSockets()
      await client.attach()
      daemon.keepLinked = true
      client.keepOpen = true
      writers.push((async () => {
        let sequence = 0
        while (typing) {
          const token = `~k8890_${index}_${++sequence}~`
          if (client.attached && client.input(token)) sent.add(token)
          else unsent++
          await delay(25)
        }
      })())
    }
    await delay(1_000)
    const steadyMissing = [...sent].filter((token) => !echoed.has(token))
    await until(() => steadyMissing.every((token) => echoed.has(token)), 'steady input echoes')
    console.log(`POD8890 steady sent=${sent.size} echoed=${echoed.size}`)
    const old = rig.cluster.of('machine')[0]
    if (!old) throw new Error('missing old machine process')
    await rig.startMachine()
    const moving = rig.drivers.filter((driver) => rig.router.table().get(driver.workspace.id) === old.name)
    for (const { daemon } of moving) daemon.keepLinked = false
    const stopping = old.stop()
    await stopping
    await rig.refreshPools()
    await until(() => rig.drivers.every(({ client }) => client.attached), 'clients reattached')
    // Clients can win the reconnect race by seconds on a deployed fleet.
    // Keep the old daemon links down while the new holder has attached clients.
    await delay(500)
    for (const { daemon } of moving) {
      await daemon.connect()
      daemon.keepLinked = true
    }
    await delay(3_000)
    typing = false
    await Promise.all(writers)
    // Same 30 s loss threshold as the original load report.
    const deadline = Date.now() + 30_000
    while ([...sent].some((token) => !echoed.has(token)) && Date.now() < deadline) await delay(50)
    const lost = [...sent].filter((token) => !echoed.has(token))
    console.log(`POD8890 deploy sent=${sent.size} echoed=${echoed.size} lost=${lost.length} unsent=${unsent} closes=${JSON.stringify(rig.drivers.map(({ client }) => client.closes))}`)
    expect(lost, `input never echoed: ${lost.slice(0, 20).join(', ')}`).toEqual([])
  } finally {
    typing = false
    await Promise.all(writers)
    await stopRig(rig)
    rmSync(root, { recursive: true, force: true })
  }
}, 240_000)
