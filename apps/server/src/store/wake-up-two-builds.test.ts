/**
 * WAKE-UP SIGNALS BETWEEN TWO CONSECUTIVE BUILDS (POD-8484).
 *
 * During a rolling deploy the next build's processes publish on the same transport. On Postgres
 * each signal kind is a channel of its own (`workspace-wake-up-pg.ts`), so a process never hears
 * a kind it does not LISTEN to. On a SQLite file the serving process relays every writer's
 * notices (`workspace-wake-up-local.ts`): it must relay a kind it does not know to the writers
 * that do, and deliver only the kinds it knows. A named key's extra elements are the next
 * build's and are ignored.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseNamedKey, type WakeUpKey, type WakeUpSignal } from './workspace-wake-up'
import { localWakeUpTransport } from './workspace-wake-up-local'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function rawWriter(path: string): Promise<{ socket: Socket; lines: () => string[] }> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8')
    })
    socket.once('error', reject)
    socket.once('connect', () => {
      cleanups.push(() => {
        socket.destroy()
      })
      resolve({ socket, lines: () => text.split('\n').filter((line) => line.length > 0) })
    })
  })
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
}

describe('wake-ups between two builds', () => {
  it('the serving process relays a signal kind it does not know, and delivers only the ones it knows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wake-two-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'wake.sock')
    const serving = localWakeUpTransport({ path, role: 'serve' })
    cleanups.push(() => serving.close())
    const received: Array<[WakeUpKey, WakeUpSignal]> = []
    await serving.start()
    serving.listen(
      (key, signal) => received.push([key, signal]),
      () => {},
    )
    const sender = await rawWriter(path)
    const listener = await rawWriter(path)
    sender.socket.write('next-build-signal ws-1\n')
    sender.socket.write('effect ["ws-1","e1","added-later"]\n')
    await until(() => listener.lines().length >= 2)
    expect(listener.lines()).toEqual([
      'next-build-signal ws-1',
      'effect ["ws-1","e1","added-later"]',
    ])
    await until(() => received.length >= 1)
    expect(received).toEqual([['["ws-1","e1","added-later"]', 'effect']])
    expect(serving.mode).toBe('serving')
  })

  it("reads a named key with the next build's extra elements", () => {
    expect(parseNamedKey('["ws-1","e1","added-later",{"x":1}]')).toEqual({
      workspaceId: 'ws-1',
      id: 'e1',
    })
    expect(parseNamedKey('["ws-1"]')).toBeUndefined()
    expect(parseNamedKey('["ws-1",2]')).toBeUndefined()
  })
})
