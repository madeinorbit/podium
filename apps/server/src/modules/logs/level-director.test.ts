import { asMachineId } from '@podium/model'
import type { ClientLogOrigin, ServerMessage } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { captureLogs } from '../../test-support/capture-logs'
import { openTestStore } from '../../test-support/open-test-store'
import {
  type ClientConnectionsPort,
  ClientLogLevelHolder,
  ClientLogLevels,
  DEFAULT_CLIENT_LEVEL_TTL_MS,
} from './level-director'

interface FakeConn {
  id: string
  origin?: ClientLogOrigin
}

/** The gateway's registry, narrowed to the two methods a raise uses. Structural,
 *  because that is exactly how the real `ClientRegistry` satisfies the port. */
function connections(conns: FakeConn[]): ClientConnectionsPort & {
  sent: Array<{ id: string; msg: ServerMessage }>
} {
  const sent: Array<{ id: string; msg: ServerMessage }> = []
  return {
    sent,
    values: () => conns.values(),
    deliverAccountEvent: (conn, msg) => void sent.push({ id: conn.id, msg }),
  }
}

const web: FakeConn = {
  id: 'c0',
  origin: { role: 'web', v: '1.0.0', machineId: asMachineId('m1') },
}
const mobile: FakeConn = {
  id: 'c1',
  origin: { role: 'mobile', v: '1.0.1', machineId: asMachineId('m2') },
}
/** A build too old to describe itself, or one that connected before its logging
 *  installed. It has no origin and never will. */
const anonymous: FakeConn = { id: 'c2' }

const NOW = 1_800_000_000_000
let now = NOW
let store: SessionStore
const holders: ClientLogLevelHolder[] = []

beforeEach(async () => {
  now = NOW
  store = await openTestStore(':memory:', null)
})
afterEach(async () => {
  for (const holder of holders.splice(0)) holder.close()
  await store.close()
})

/** A process holding these client sockets. */
function holding(conns: FakeConn[]) {
  const clients = connections(conns)
  const holder = new ClientLogLevelHolder(store, clients, { now: () => now })
  holders.push(holder)
  return { clients, holder }
}

/** The command, as any process runs it. */
const levels = (answerWaitMs = 5_000) =>
  new ClientLogLevels(store, { now: () => now, answerWaitMs })

describe('logs.setLevel', () => {
  it('raises every connected client when no target is given, for the time asked', async () => {
    const { clients } = holding([web, mobile, anonymous])

    const result = await levels().setLevel({ level: 'debug', ttlMs: 60_000 })

    expect(clients.sent.map((s) => s.id)).toEqual(['c0', 'c1', 'c2'])
    expect(clients.sent[0]?.msg).toEqual({ type: 'setLogLevel', level: 'debug', ttlMs: 60_000 })
    expect(result.until).toBe(NOW + 60_000)
    expect(result.clients?.map((c) => c.clientId)).toEqual(['c0', 'c1', 'c2'])
  })

  it('gives a raise without a duration the default window, as an absolute deadline', async () => {
    const { clients } = holding([web])

    const result = await levels().setLevel({ level: 'debug' })

    expect(result.until).toBe(NOW + DEFAULT_CLIENT_LEVEL_TTL_MS)
    expect(clients.sent[0]?.msg).toEqual({
      type: 'setLogLevel',
      level: 'debug',
      ttlMs: DEFAULT_CLIENT_LEVEL_TTL_MS,
    })
  })

  it('reaches one client by the role and machine its log file is named after', async () => {
    const { clients } = holding([web, mobile])

    const result = await levels().setLevel({
      level: 'debug',
      target: { role: 'mobile', machineId: asMachineId('m2') },
    })

    expect(clients.sent.map((s) => s.id)).toEqual(['c1'])
    expect(result.clients).toEqual([
      { clientId: 'c1', role: 'mobile', v: '1.0.1', machineId: 'm2' },
    ])
  })

  it('names one of two tabs by connection id', async () => {
    const otherTab: FakeConn = {
      id: 'c9',
      origin: { role: 'web', v: '1.0.0', machineId: asMachineId('m1') },
    }
    const { clients } = holding([web, otherTab])

    await levels().setLevel({ level: 'trace', target: { clientId: 'c9' } })

    expect(clients.sent.map((s) => s.id)).toEqual(['c9'])
  })

  it('never guesses on behalf of a client that did not describe itself', async () => {
    // The bug this pins is a selector matching `undefined === undefined` and
    // raising an anonymous connection because it was asked for `web`. An
    // operator investigating one machine would be turning up another.
    const { clients } = holding([anonymous])

    const result = await levels().setLevel({ level: 'debug', target: { role: 'web' } })

    expect(clients.sent).toEqual([])
    expect(result.clients).toEqual([])
  })

  it('reports reaching nobody rather than refusing an unknown client id', async () => {
    // Unknown id and just-disconnected are deliberately indistinguishable: the
    // alternative is a liveness oracle over other people's sessions.
    holding([web])

    const result = await levels().setLevel({ level: 'debug', target: { clientId: 'c404' } })

    expect(result).toEqual({
      level: 'debug',
      until: NOW + DEFAULT_CLIENT_LEVEL_TTL_MS,
      clients: [],
    })
  })

  it('sends the reset as a null level, carrying no threshold of its own', async () => {
    const { clients } = holding([web])

    const result = await levels().setLevel({ level: null })

    expect(clients.sent[0]?.msg).toEqual({ type: 'setLogLevel', level: null })
    expect(result.level).toBeNull()
  })

  it('replies without clients at its limit when no process holds client sockets', async () => {
    const started = Date.now()

    const result = await levels(200).setLevel({ level: 'debug', ttlMs: 60_000 })

    expect(result).toEqual({ level: 'debug', until: NOW + 60_000 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
    // The raise is saved: a holder that starts later finds it at the next hello.
    const { clients, holder } = holding([])
    await holder.greeted(web)
    expect(clients.sent).toEqual([{ id: 'c0', msg: expect.objectContaining({ level: 'debug' }) }])
  })

  it('names the connections of every holder that answered, and keeps one answer row each', async () => {
    const first = holding([web])
    const second = holding([mobile])

    const result = await levels().setLevel({ level: 'debug', ttlMs: 60_000 })
    // The command replies at the first answer; both holders push.
    await expect.poll(() => second.clients.sent.length + first.clients.sent.length).toBe(2)
    expect(result.clients?.length).toBeGreaterThanOrEqual(1)
    const again = await levels().setLevel({ level: null })

    // Once both answered the newest raise, only their two answers to it remain.
    const answers = async () =>
      (await store.settings.clientLogLevelAnswers()).map(
        (row) => (JSON.parse(row.json) as { raiseId: string }).raiseId,
      )
    await expect
      .poll(async () => {
        const raises = await answers()
        return raises.length === 2 && new Set(raises).size === 1
      })
      .toBe(true)
    expect(again.clients?.length).toBeGreaterThanOrEqual(1)
  })

  it('pushes the saved raise at hello with only the time left, and nothing past its deadline', async () => {
    const { clients, holder } = holding([])
    await levels().setLevel({ level: 'debug', ttlMs: 60_000, target: { role: 'web' } })

    now = NOW + 45_000
    await holder.greeted(mobile)
    await holder.greeted(web)
    expect(clients.sent).toEqual([
      { id: 'c0', msg: { type: 'setLogLevel', level: 'debug', ttlMs: 15_000 } },
    ])

    now = NOW + 60_000
    await holder.greeted(web)
    expect(clients.sent).toHaveLength(1)
  })

  it('pushes neither a reset nor a raise for one connection id at hello', async () => {
    const { clients, holder } = holding([])
    await levels().setLevel({ level: 'debug', target: { clientId: 'c0' } })
    await holder.greeted(web)
    await levels().setLevel({ level: null })
    await holder.greeted(web)

    expect(clients.sent).toEqual([])
  })

  it('records the operator act in the server log', async () => {
    // A REAL SINK following the namespace level, not a console spy: the record
    // is at `info`, which is the server family's default, so this observes what
    // an operator would actually find in `~/.podium/logs/server.ndjson`.
    holding([web, mobile])
    const logs = captureLogs()
    try {
      await levels().setLevel({ level: 'debug', ttlMs: 1000 })
    } finally {
      logs.restore()
    }

    // `to`, not `level`: the record shape owns `level` and drops a caller field
    // of that name, so the act would be logged without saying what it did.
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        ns: 'server:logs',
        level: 'info',
        msg: 'client log level command',
        to: 'debug',
        reached: 2,
      }),
    )
  })
})
