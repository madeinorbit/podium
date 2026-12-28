/**
 * A followed conversation across two machine-role restarts during a turn (POD-9057, acceptance 8).
 * Machine processes, api, Sync and worker share Postgres. The workspace's daemon sends the turn's
 * items as runtime events; a client app follows the conversation with the production engine
 * (`TranscriptLog` on `SocketHub`). After each restart, the window must equal the item store
 * within 3 s of the client's socket being back.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { SessionId } from '@podium/model'
import { CAP_SYNC_HTTP_V1 } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import WebSocket from 'ws'
import { TranscriptLog } from '../../../packages/client-core/src/conversation/transcript-log'
import {
  SocketHub,
  type WebSocketLike,
} from '../../../packages/client-core/src/socket-transport/socket-hub'
import { liveDial } from './test-support/live-dial'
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

test('after each of two machine restarts during a turn, the window is complete within 3 s of the socket being back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pod9057-follow-'))
  const rig = await startRig({ root, workspaces: 1, machines: 2, apis: 1, visit: 0 })
  const driver = rig.drivers[0]
  if (!driver) throw new Error('missing workspace driver')
  const { daemon, client } = driver
  const sessionId = driver.workspace.sessionId as SessionId
  let writing = true
  let writer: Promise<void> = Promise.resolve()
  const closes: number[] = []
  let hub: SocketHub | undefined
  let transcript: TranscriptLog | undefined
  try {
    await daemon.connect()
    await client.signIn()
    daemon.keepLinked = true
    hub = new SocketHub({
      url: `${rig.router.url.replace(/^http/, 'ws')}/client?cap=${CAP_SYNC_HTTP_V1}`,
      makeSocket: (url) => {
        const socket = new WebSocket(liveDial(url), {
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
    const live = hub
    hub.connect()
    await until(() => live.connected, 'client socket')
    const page = (request: { anchor?: string; direction: 'before' | 'after'; limit: number }) =>
      client.transcriptPage({ sessionId, ...request }) as never
    transcript = new TranscriptLog({
      sessionId,
      initialLimit: 2_000,
      source: {
        read: page,
        follow: (id, fromRev, listener) => live.followTranscript(id, fromRev, listener),
      },
    })
    const window = transcript
    await window.start()

    // The turn: one item every 30 ms while the daemon is linked; every fifth one changes an
    // earlier item, as a tool call's result does.
    let cursor = 0
    writer = (async () => {
      let n = 0
      while (writing) {
        const id = n > 0 && n % 5 === 0 ? `t${n - 3}` : `t${n}`
        const event = {
          t: 'item',
          item: {
            kind: 'complete',
            item: { id, cursor: `native-${id}`, role: 'assistant', text: `${id} at ${n}` },
          },
          at: new Date(Date.UTC(2026, 11, 18) + cursor + 1).toISOString(),
          provenance: 'live',
          cursor: { segmentId: 'pod9057', components: { seq: cursor + 1 } },
          observerGeneration: 1,
          turnEpoch: 1,
        }
        const sent = daemon.sendFrame({
          type: 'runtimeEvent',
          sessionId,
          deliveryId: `pod9057-${cursor + 1}`,
          event,
        } as unknown as DaemonMessage)
        if (sent) {
          cursor += 1
          n += 1
        }
        await delay(30)
      }
    })()

    /** The store's items, newest page, as id and text in seq order. */
    const stored = async () =>
      (
        (await client.transcriptPage({ sessionId, direction: 'before', limit: 2_000 })) as {
          items: { id: string; text: string }[]
        }
      ).items.map((item) => `${item.id}=${item.text}`)
    const shown = () => window.items.map((item) => `${item.id}=${item.text}`)

    /** Within `ms`: the window equals the store as read now (the turn is paused). */
    async function complete(ms: number, what: string): Promise<number> {
      const want = await stored()
      const start = Date.now()
      while (shown().join('\n') !== want.join('\n')) {
        if (Date.now() - start > ms) {
          const have = new Set(shown())
          const missing = want.filter((entry) => !have.has(entry))
          throw new Error(
            `${what}: window not complete after ${ms} ms; missing ${missing.slice(0, 10).join(', ')} ` +
              `(have ${shown().length}, store ${want.length})`,
          )
        }
        await delay(20)
      }
      return Date.now() - start
    }

    await delay(1_500)
    await complete(3_000, 'steady')
    // The turn's items are stored: the window is compared with something.
    let held = (await stored()).length
    expect(held).toBeGreaterThan(10)
    for (const round of [1, 2]) {
      const old = rig.machine(rig.router.table().get(driver.workspace.id)!)
      await rig.startMachine()
      // The turn pauses while its machine link is down: the daemon dials back after the move.
      daemon.keepLinked = false
      const closesBefore = closes.length
      await old.stop()
      await rig.refreshPools()
      await until(() => closes.length > closesBefore, `client socket closed (round ${round})`)
      await until(() => live.connected, `client socket back (round ${round})`)
      const back = Date.now()
      const took = await complete(3_000 - (Date.now() - back), `restart ${round}`)
      console.log(
        `POD9057 restart ${round}: window complete ${Date.now() - back} ms after the socket (${took} ms waiting)`,
      )
      await daemon.connect()
      daemon.keepLinked = true
      await delay(1_500)
      // The turn goes on after the restart, and the window keeps up with it.
      await complete(3_000, `after restart ${round}`)
      const now = (await stored()).length
      expect(now).toBeGreaterThan(held)
      held = now
    }
    writing = false
    await writer
    await complete(3_000, 'end of the turn')
    const ids = window.items.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
  } finally {
    writing = false
    await writer
    transcript?.dispose()
    hub?.dispose()
    await stopRig(rig)
    rmSync(root, { recursive: true, force: true })
  }
}, 240_000)
