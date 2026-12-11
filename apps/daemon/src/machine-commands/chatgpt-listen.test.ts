// LISTENING FOR A CHATGPT SIGN-IN'S RETURN AS THE MACHINE COMMAND `chatgpt.listen` (POD-8189).
//
// The run listens, relays the one return whose state hashes to the body's, waits for the server's
// acknowledgement (sent again on every new link) and ends `succeeded` `{ relayed: true }`. A port
// another program holds ends it `port-in-use`; the attempt's end with no return `timed-out`; a
// cancel closes the listener. Found running after a restart it ends `interrupted` and listens no
// more. Its result never holds the code or the state.

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OauthLoopbackCallbackMessage } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeOauthLoopbacks } from '../control/oauth-loopback'
import { daemonDatabaseIdentity, openMachineCommandStore } from '../db'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { ChatgptCallbackRelay, chatgptListenCommand } from './chatgpt-listen'
import { type CommandRunContext, createCommandKinds, NO_COMMAND_LINK } from './kinds'
import { MachineCommandRunner } from './runner'

const ID = 'chatgpt-listen:chatgpt_a'
const stateHash = createHash('sha256').update('FAKE-state').digest('hex')

let root: string

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as { port: number }).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

const run = (signal = new AbortController().signal): CommandRunContext => ({
  commandId: ID,
  partition: 'chatgpt-listen:m:1455',
  signal,
  repeated: false,
  ...NO_COMMAND_LINK,
})

/** A link to the server that can go down; what was sent on it. */
function link() {
  const sent: DaemonMessage[] = []
  let up = true
  const relay = new ChatgptCallbackRelay({
    send: (message) => {
      if (!up) throw new Error('no link')
      sent.push(message)
    },
  })
  return {
    sent,
    relay,
    callbacks: () =>
      sent.filter((m): m is OauthLoopbackCallbackMessage => m.type === 'oauthLoopbackCallback'),
    down: () => {
      up = false
    },
    reconnect: () => {
      up = true
      relay.linkUp()
    },
  }
}

const until = async (check: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Fetch `url` once its listener has opened (the run opens it asynchronously). */
async function fetchOnceListening(url: string): Promise<Response> {
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      return await fetch(url)
    } catch (err) {
      if (Date.now() > deadline) throw err
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'podium-chatgpt-listen-'))
})

afterEach(() => {
  closeOauthLoopbacks()
  releaseTestReportStores()
  rmSync(root, { recursive: true, force: true })
})

describe('chatgpt.listen', () => {
  it('relays the one matching return, waits for the acknowledgement, and ends relayed (acceptance 8)', async () => {
    const port = await freePort()
    const wire = link()
    const kind = chatgptListenCommand({ relay: wire.relay })
    const ended = kind.run(
      { attemptId: 'chatgpt_a', port, stateHash, notAfter: Date.now() + 60_000 },
      run(),
    )
    // A wrong state: a 404 and nothing relayed; the listener keeps waiting.
    const wrong = await fetchOnceListening(
      `http://127.0.0.1:${port}/auth/callback?code=FAKE-other&state=FAKE-other-state`,
    )
    expect(wrong.status).toBe(404)
    expect(wire.callbacks()).toHaveLength(0)
    const res = await fetch(
      `http://127.0.0.1:${port}/auth/callback?code=FAKE-code&state=FAKE-state&client_id=oaiapp_FAKE`,
    )
    expect(res.status).toBe(200)
    await until(() => wire.callbacks().length === 1)
    expect(wire.callbacks()[0]).toEqual({
      type: 'oauthLoopbackCallback',
      commandId: ID,
      code: 'FAKE-code',
      state: 'FAKE-state',
      clientId: 'oaiapp_FAKE',
    })
    wire.relay.answer({ type: 'oauthLoopbackCallbackAck', commandId: ID })
    const outcome = await ended
    expect(outcome).toEqual({ state: 'succeeded', result: { relayed: true } })
    expect(JSON.stringify(outcome)).not.toContain('FAKE-code')
    expect(JSON.stringify(outcome)).not.toContain('FAKE-state')
    expect(wire.relay.waiting).toBe(0)
  })

  it('sends the return again after the link drops, until it is acknowledged (acceptance 6)', async () => {
    const wire = link()
    let deliver: (fields: { code: string; state: string }) => void = () => {}
    const kind = chatgptListenCommand({
      relay: wire.relay,
      listen: async () => ({
        listening: true,
        returned: new Promise((resolve) => {
          deliver = resolve
        }),
        close: () => {},
      }),
    })
    const ended = kind.run(
      { attemptId: 'chatgpt_a', port: 1455, stateHash, notAfter: Date.now() + 60_000 },
      run(),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    deliver({ code: 'FAKE-code', state: 'FAKE-state' })
    await until(() => wire.callbacks().length === 1)
    wire.down()
    wire.reconnect()
    expect(wire.callbacks()).toHaveLength(2)
    expect(wire.callbacks()[1]).toEqual(wire.callbacks()[0])
    // The server applied it once and acknowledges each delivery; the second ack is dropped.
    wire.relay.answer({ type: 'oauthLoopbackCallbackAck', commandId: ID })
    wire.relay.answer({ type: 'oauthLoopbackCallbackAck', commandId: ID })
    expect(await ended).toEqual({ state: 'succeeded', result: { relayed: true } })
    wire.reconnect()
    expect(wire.callbacks()).toHaveLength(2)
  })

  it('ends port-in-use with today’s sentence when another program holds the port (acceptance 5)', async () => {
    const holder = createServer()
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))
    const port = (holder.address() as { port: number }).port
    const kind = chatgptListenCommand({ relay: link().relay })
    try {
      expect(
        await kind.run(
          { attemptId: 'chatgpt_a', port, stateHash, notAfter: Date.now() + 60_000 },
          run(),
        ),
      ).toEqual({
        state: 'failed',
        reason: 'port-in-use',
        result: { message: `Port ${port} on this machine is in use by another program.` },
      })
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()))
    }
  })

  it('ends timed-out at the attempt’s end, and at once when it already passed (rule 16)', async () => {
    const port = await freePort()
    const kind = chatgptListenCommand({ relay: link().relay })
    expect(
      await kind.run({ attemptId: 'chatgpt_a', port, stateHash, notAfter: Date.now() - 1 }, run()),
    ).toEqual({ state: 'failed', reason: 'timed-out' })
    expect(
      await kind.run({ attemptId: 'chatgpt_a', port, stateHash, notAfter: Date.now() + 50 }, run()),
    ).toEqual({ state: 'failed', reason: 'timed-out' })
    // The listener is closed.
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback?state=FAKE-state`)).rejects.toThrow()
  })

  it('ends timed-out when the relay is not acknowledged by the attempt’s end', async () => {
    const wire = link()
    const kind = chatgptListenCommand({
      relay: wire.relay,
      listen: async () => ({
        listening: true,
        returned: Promise.resolve({ code: 'FAKE-code', state: 'FAKE-state' }),
        close: () => {},
      }),
    })
    expect(
      await kind.run(
        { attemptId: 'chatgpt_a', port: 1455, stateHash, notAfter: Date.now() + 50 },
        run(),
      ),
    ).toEqual({ state: 'failed', reason: 'timed-out' })
    expect(wire.relay.waiting).toBe(0)
  })

  it('a cancel closes the listener and ends cancelled (acceptance 7)', async () => {
    const port = await freePort()
    const stop = new AbortController()
    const kind = chatgptListenCommand({ relay: link().relay })
    const ended = kind.run(
      { attemptId: 'chatgpt_a', port, stateHash, notAfter: Date.now() + 60_000 },
      run(stop.signal),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    stop.abort()
    expect(await ended).toEqual({ state: 'cancelled' })
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback?state=FAKE-state`)).rejects.toThrow()
  })
})

describe('through the runner (acceptance 4)', () => {
  it('found running at a start, it ends interrupted and listens no more', async () => {
    const port = await freePort()
    const reports = testReportStore(join(root, 'daemon'))
    const store = openMachineCommandStore(reports.db, reports)
    const kinds = createCommandKinds()
    kinds.register('chatgpt.listen', chatgptListenCommand({ relay: link().relay }))
    store.receive({
      seq: 1,
      after: 0,
      id: ID,
      kind: 'chatgpt.listen',
      partition: `chatgpt-listen:m:${port}`,
      body: { attemptId: 'chatgpt_a', port, stateHash, notAfter: Date.now() + 60_000 },
    })
    store.start(ID)
    const commands = new MachineCommandRunner({
      store,
      kinds,
      databaseId: daemonDatabaseIdentity(reports.db).databaseId,
      send: () => {},
      linked: () => false,
    })
    try {
      commands.start()
      await commands.idle()
      expect(store.get(ID)?.state).toBe('failed')
      expect(store.get(ID)?.reason).toBe('interrupted')
      await expect(
        fetch(`http://127.0.0.1:${port}/auth/callback?state=FAKE-state`),
      ).rejects.toThrow()
    } finally {
      commands.close()
    }
  })
})
