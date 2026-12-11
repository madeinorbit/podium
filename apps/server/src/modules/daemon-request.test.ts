/**
 * THE ONE DAEMON-RPC CORRELATOR'S CONTRACT (POD-318 / POD-1175).
 *
 * The rules that used to be re-implemented per pending map — settle once,
 * clear the timer, resolve the fallback on timeout — plus the one that could not
 * be written at all before the fold: a reply is only accepted from the machine
 * the request was SENT to.
 *
 * The wrong-machine assertions are the point of the suite, so they are written
 * as counterfactuals: each one is preceded (or followed) by the SAME reply from
 * the right machine, proving the instrument can say yes. A refusal-only suite
 * would pass against a broker that settles nothing.
 */

import { asMachineId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { captureLogs } from '../test-support/capture-logs'
import { DaemonRequestBroker, daemonRequestKind } from './daemon-request'
import { DaemonRpcService } from './machines/rpc'

const PROBE = daemonRequestKind<{ answer: string }>('p')
const OTHER = daemonRequestKind<{ answer: string }>('o')

function harness(defaultMachine = 'm1') {
  const sent: { machineId: string; msg: ControlMessage }[] = []
  const broker = new DaemonRequestBroker({
    toMachine: (machineId, msg) => {
      sent.push({ machineId, msg })
    },
    linked: () => true,
    defaultMachine: async () => asMachineId(defaultMachine),
  })
  const ask = async (machineId?: string) =>
    await broker.request({
      kind: PROBE,
      timeoutMs: 1_000,
      onTimeout: () => ({ answer: 'timeout' }),
      build: async (requestId) =>
        ({
          type: 'dirListRequest',
          requestId,
          root: '/tmp',
          path: '/tmp',
        }) as ControlMessage,
      machineId: machineId ? asMachineId(machineId) : undefined,
    })
  /** The id the broker minted for the Nth send. */
  const idOf = (index: number): string =>
    (sent[index]?.msg as unknown as { requestId: string }).requestId
  const waitForSends = async (count: number) => {
    await vi.waitFor(() => expect(sent).toHaveLength(count))
  }
  return { broker, sent, ask, idOf, waitForSends }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('correlation', () => {
  it('a dispatch refusal rejects immediately without leaving a pending request or timer', async () => {
    const broker = new DaemonRequestBroker({
      linked: () => true,
      defaultMachine: () => asMachineId('m1'),
      toMachine: () => {
        throw new Error('Upgrade the daemon before copying a login')
      },
    })
    await expect(
      broker.request({
        kind: PROBE,
        timeoutMs: 1_000,
        onTimeout: () => ({ answer: 'timeout' }),
        build: (requestId) => ({
          type: 'dirListRequest',
          requestId,
          root: '/tmp',
          path: '/tmp',
        }),
      }),
    ).rejects.toThrow(/upgrade.*daemon/i)
    expect(broker.inFlight).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a refusal at the send, after the link was judged, rejects the same way (POD-7484)', async () => {
    const broker = new DaemonRequestBroker({
      linked: () => true,
      defaultMachine: () => asMachineId('m1'),
      toMachine: async () => {
        throw new Error('refusing to send a login file to m1: its connection is not encrypted')
      },
    })
    await expect(
      broker.request({
        kind: PROBE,
        timeoutMs: 1_000,
        onTimeout: () => ({ answer: 'timeout' }),
        build: (requestId) => ({
          type: 'dirListRequest',
          requestId,
          root: '/tmp',
          path: '/tmp',
        }),
      }),
    ).rejects.toThrow('not encrypted')
    expect(broker.inFlight).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('sends to the named machine and settles that machine`s answer', async () => {
    const h = harness()
    const p = h.ask('m2')
    await h.waitForSends(1)

    expect(h.sent[0]?.machineId).toBe('m2')
    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m2'), { answer: 'ok' })).toBe(true)

    await expect(p).resolves.toEqual({ answer: 'ok' })
  })

  it('targets the default machine when the caller names none, and pins it at SEND time', async () => {
    // The target is a fact about the request, not about the moment the reply
    // arrives: a fleet whose default machine changes mid-flight must not make a
    // late answer from the NEW default settle a request sent to the old one.
    let current = 'm1'
    const sent: { machineId: string; msg: ControlMessage }[] = []
    const broker = new DaemonRequestBroker({
      toMachine: (machineId, msg) => {
        sent.push({ machineId, msg })
      },
      linked: () => true,
      defaultMachine: () => asMachineId(current),
    })
    const p = broker.request({
      kind: PROBE,
      timeoutMs: 1_000,
      onTimeout: () => ({ answer: 'timeout' }),
      build: async (requestId) =>
        ({
          type: 'dirListRequest',
          requestId,
          root: '/tmp',
          path: '/tmp',
        }) as ControlMessage,
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]?.machineId).toBe('m1')
    const requestId = (sent[0]?.msg as unknown as { requestId: string }).requestId

    current = 'm2'
    captureLogs()
    expect(broker.settle(PROBE, requestId, asMachineId('m2'), { answer: 'stolen' })).toBe(false)
    expect(broker.settle(PROBE, requestId, asMachineId('m1'), { answer: 'ok' })).toBe(true)

    await expect(p).resolves.toEqual({ answer: 'ok' })
  })

  it('mints ids that never collide across request families', async () => {
    const h = harness()
    const first = h.ask()
    const other = h.broker.request({
      kind: OTHER,
      timeoutMs: 1_000,
      onTimeout: () => ({ answer: 'timeout' }),
      build: async (requestId) =>
        ({
          type: 'dirListRequest',
          requestId,
          root: '/tmp',
          path: '/tmp',
        }) as ControlMessage,
    })
    const last = h.ask()
    await h.waitForSends(3)

    expect([h.idOf(0), h.idOf(1), h.idOf(2)]).toEqual(['p0', 'o1', 'p2'])
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(Promise.all([first, other, last])).resolves.toEqual([
      { answer: 'timeout' },
      { answer: 'timeout' },
      { answer: 'timeout' },
    ])
  })

  it('resolves the caller`s fallback on timeout and forgets the request', async () => {
    const h = harness()
    const p = h.ask('m1')
    await h.waitForSends(1)
    expect(h.broker.inFlight).toBe(1)

    await vi.advanceTimersByTimeAsync(1_000)

    await expect(p).resolves.toEqual({ answer: 'timeout' })
    expect(h.broker.inFlight).toBe(0)
    // A late answer to a timed-out request is silently ignored, not a crash.
    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m1'), { answer: 'late' })).toBe(false)
  })

  it('settles once — a duplicate reply is dropped', async () => {
    const h = harness()
    const p = h.ask('m1')
    await h.waitForSends(1)

    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m1'), { answer: 'first' })).toBe(true)
    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m1'), { answer: 'second' })).toBe(false)

    await expect(p).resolves.toEqual({ answer: 'first' })
  })

  it('clears the timeout when it settles, so the fallback never lands after an answer', async () => {
    const h = harness()
    const p = h.ask('m1')
    await h.waitForSends(1)
    h.broker.settle(PROBE, h.idOf(0), asMachineId('m1'), { answer: 'ok' })

    await vi.advanceTimersByTimeAsync(5_000)

    await expect(p).resolves.toEqual({ answer: 'ok' })
  })

  it('refuses a reply settled through the WRONG request family', async () => {
    // The runtime half of the typed-token contract: a compile error catches this
    // at the settle site, but a table wired to the wrong family must not resolve
    // a different caller's promise just because the id happens to exist.
    const h = harness()
    const logs = captureLogs()
    const p = h.ask('m1')
    await h.waitForSends(1)

    expect(h.broker.settle(OTHER, h.idOf(0), asMachineId('m1'), { answer: 'wrong family' })).toBe(
      false,
    )
    expect(logs.at('warn')).toContainEqual(expect.objectContaining({ settledAs: 'o', sentAs: 'p' }))
    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m1'), { answer: 'ok' })).toBe(true)

    await expect(p).resolves.toEqual({ answer: 'ok' })
  })
})

describe('the answering machine is checked (POD-1175)', () => {
  it('DROPS a reply from a machine other than the one the request was sent to', async () => {
    const h = harness()
    const logs = captureLogs()
    const p = h.ask('m1')
    await h.waitForSends(1)

    expect(
      h.broker.settle(PROBE, h.idOf(0), asMachineId('m2'), { answer: 'from the wrong machine' }),
    ).toBe(false)

    // LOUD: a machine answering for a request it was never sent is either a
    // routing bug or an attempt to serve its own data under this caller's id.
    expect(logs.at('error')).toContainEqual(
      expect.objectContaining({ answeredBy: 'm2', sentTo: 'm1' }),
    )
    // And the honest machine can still answer — the drop did not consume it.
    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m1'), { answer: 'ok' })).toBe(true)
    await expect(p).resolves.toEqual({ answer: 'ok' })
  })

  it('LEAVES the request pending after a wrong-machine reply, so it times out', async () => {
    // Not "fails fast": a wrong answerer must not be able to force even a FAILED
    // resolution, because that would let any attached daemon deny every other
    // machine's RPCs by racing them.
    const h = harness()
    captureLogs()
    const p = h.ask('m1')
    await h.waitForSends(1)

    h.broker.settle(PROBE, h.idOf(0), asMachineId('m2'), { answer: 'from the wrong machine' })
    expect(h.broker.inFlight).toBe(1)

    await vi.advanceTimersByTimeAsync(1_000)

    await expect(p).resolves.toEqual({ answer: 'timeout' })
  })

  it('does not let one machine`s reply settle a CONCURRENT request to another', async () => {
    // The multi-machine shape the single-daemon deployment hides: two requests
    // in flight, one per machine. Each must be settled only by its own.
    const h = harness()
    captureLogs()
    const toM1 = h.ask('m1')
    const toM2 = h.ask('m2')
    await h.waitForSends(2)

    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m2'), { answer: 'crosstalk' })).toBe(
      false,
    )
    expect(h.broker.settle(PROBE, h.idOf(1), asMachineId('m2'), { answer: 'from m2' })).toBe(true)
    expect(h.broker.settle(PROBE, h.idOf(0), asMachineId('m1'), { answer: 'from m1' })).toBe(true)

    await expect(toM1).resolves.toEqual({ answer: 'from m1' })
    await expect(toM2).resolves.toEqual({ answer: 'from m2' })
  })
})
describe('a machine with no link here (POD-8023)', () => {
  /** A broker whose links are the set `linked`; every send is recorded. */
  function offlineHarness(linked: Set<string>) {
    const sent: { machineId: string; msg: ControlMessage }[] = []
    const broker = new DaemonRequestBroker({
      toMachine: (machineId, msg) => {
        sent.push({ machineId, msg })
      },
      defaultMachine: () => asMachineId('m1'),
      linked: (machineId) => linked.has(machineId),
    })
    const ask = (machineId: string, onOffline?: (cause: string) => { answer: string }) =>
      broker.request({
        kind: PROBE,
        timeoutMs: 60_000,
        onTimeout: () => ({ answer: 'timeout' }),
        ...(onOffline ? { onOffline } : {}),
        build: (requestId) => ({
          type: 'dirListRequest',
          requestId,
          root: '/tmp',
          path: '/tmp',
        }),
        machineId: asMachineId(machineId),
      })
    return { broker, sent, ask }
  }

  it('answers at once with the offline value and sends nothing, leaving no timer', async () => {
    const h = offlineHarness(new Set(['m2']))
    await expect(h.ask('m1', (cause) => ({ answer: `offline:${cause}` }))).resolves.toEqual({
      answer: 'offline:not-sent',
    })
    expect(h.sent).toHaveLength(0)
    expect(h.broker.inFlight).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    // Counterfactual: the linked machine is asked over its link.
    const linked = h.ask('m2', () => ({ answer: 'offline' }))
    await vi.waitFor(() => expect(h.sent).toHaveLength(1))
    expect(h.sent[0]?.machineId).toBe('m2')
    const requestId = (h.sent[0]?.msg as { requestId: string }).requestId
    expect(h.broker.settle(PROBE, requestId, asMachineId('m2'), { answer: 'ok' })).toBe(true)
    await expect(linked).resolves.toEqual({ answer: 'ok' })
  })

  it('a family with no offline words answers its timeout value, at once', async () => {
    const h = offlineHarness(new Set())
    await expect(h.ask('m1')).resolves.toEqual({ answer: 'timeout' })
    expect(h.sent).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a link that goes while the frame is built: nothing is sent', async () => {
    const links = new Set(['m1'])
    const sent: ControlMessage[] = []
    const broker = new DaemonRequestBroker({
      toMachine: (_machineId, msg) => {
        sent.push(msg)
      },
      defaultMachine: () => asMachineId('m1'),
      linked: (machineId) => links.has(machineId),
    })
    const answer = await broker.request({
      kind: PROBE,
      timeoutMs: 60_000,
      onTimeout: () => ({ answer: 'timeout' }),
      onOffline: (cause) => ({ answer: cause }),
      build: async (requestId) => {
        links.delete('m1')
        return {
          type: 'dirListRequest',
          requestId,
          root: '/tmp',
          path: '/tmp',
        }
      },
    })
    expect(answer).toEqual({ answer: 'not-sent' })
    expect(sent).toHaveLength(0)
  })

  it('a closed link ends every request waiting on that machine at once, and only those', async () => {
    const h = offlineHarness(new Set(['m1', 'm2']))
    const onM1 = h.ask('m1', (cause) => ({ answer: `offline:${cause}` }))
    const onM1Bare = h.ask('m1')
    const onM2 = h.ask('m2', (cause) => ({ answer: `offline:${cause}` }))
    await vi.waitFor(() => expect(h.sent).toHaveLength(3))

    h.broker.linkClosed(asMachineId('m1'))

    await expect(onM1).resolves.toEqual({ answer: 'offline:link-lost' })
    await expect(onM1Bare).resolves.toEqual({ answer: 'timeout' })
    expect(h.broker.inFlight).toBe(1)
    const m2Request = (h.sent[2]?.msg as { requestId: string }).requestId
    expect(h.broker.settle(PROBE, m2Request, asMachineId('m2'), { answer: 'ok' })).toBe(true)
    await expect(onM2).resolves.toEqual({ answer: 'ok' })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the words a person reads when the machine is offline (POD-8023)', () => {
  function offlineRpc() {
    const toMachine = vi.fn()
    const rpc = new DaemonRpcService({
      toMachine,
      defaultMachine: () => asMachineId('laptop'),
      resolveMachine: () => 'laptop',
      linkedHere: () => false,
      daemonSupports: () => false,
      machineName: async () => 'Laptop',
      repoPaths: async () => ['/repo'],
    } as never)
    return { rpc, toMachine }
  }

  it('a turn for an offline machine is refused as not running: nothing can have been typed', async () => {
    const { rpc, toMachine } = offlineRpc()
    await expect(
      rpc.runtimeSend(
        {
          sessionId: 'session-1' as never,
          text: 'hello',
          origin: 'controller' as never,
          delivery: 'when-ready' as never,
        },
        asMachineId('laptop'),
      ),
    ).resolves.toMatchObject({ outcome: 'refused', refusal: { reason: 'not_running' } })
    expect(toMachine).not.toHaveBeenCalled()
  })
})
