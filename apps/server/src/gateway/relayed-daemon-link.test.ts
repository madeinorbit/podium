/**
 * WHAT A MACHINE CHILD READS FROM ITS PARENT (POD-8168): a daemon link's facts in one header,
 * and the client leg's pressure in frames. Both are trusted only because they arrive on the
 * child's private listener; the parent strips the header from every request it accepts.
 */
import { describe, expect, it, vi } from 'vitest'
import type { DaemonLinkFacts } from './daemon-link-kind'
import { NativeGatewaySocket, type NativeServerWebSocket } from './native-socket'
import {
  PIPE_PRESSURE_PREFIX,
  RELAY_DAEMON_LINK_HEADER,
  readRelayDaemonLink,
  relayDaemonLinkHeader,
  stripRelayFactHeaders,
} from './relay-facts'

const RESTRICTED: DaemonLinkFacts = {
  url: 'http://relayed.invalid/',
  hasProxyHeaders: true,
  clientAddress: undefined,
  trustedProxyHops: 0,
}

const requestWith = (headers: Record<string, string>) =>
  new Request('http://localhost/daemon', { headers })

describe("a daemon link's facts relayed to the machine child", () => {
  it('round-trips the facts the parent worked out', () => {
    const facts: DaemonLinkFacts = {
      url: 'https://podium.example/daemon?v=1',
      forwardedProto: 'https',
      hasProxyHeaders: false,
      clientAddress: '198.51.100.4',
      peerAddress: '127.0.0.1',
      trustedProxyHops: 1,
    }
    expect(readRelayDaemonLink(requestWith(relayDaemonLinkHeader(facts)))).toEqual(facts)
  })

  it('reads missing, malformed or oversized facts as the most restricted', () => {
    expect(readRelayDaemonLink(requestWith({}))).toEqual(RESTRICTED)
    expect(readRelayDaemonLink(requestWith({ [RELAY_DAEMON_LINK_HEADER]: '{' }))).toEqual(
      RESTRICTED,
    )
    expect(
      readRelayDaemonLink(requestWith({ [RELAY_DAEMON_LINK_HEADER]: JSON.stringify({ url: 1 }) })),
    ).toEqual(RESTRICTED)
    expect(
      readRelayDaemonLink(
        requestWith({
          [RELAY_DAEMON_LINK_HEADER]: JSON.stringify({
            url: 'http://x/',
            hasProxyHeaders: false,
            clientAddress: 'a'.repeat(200),
            trustedProxyHops: 0,
          }),
        }),
      ),
    ).toEqual(RESTRICTED)
    expect(
      readRelayDaemonLink(requestWith({ [RELAY_DAEMON_LINK_HEADER]: 'x'.repeat(9000) })),
    ).toEqual(RESTRICTED)
  })

  it('is stripped from what a client sends the parent', () => {
    const headers = new Headers({ [RELAY_DAEMON_LINK_HEADER]: '{"forged":true}', cookie: 'a=b' })
    stripRelayFactHeaders(headers)
    expect(headers.has(RELAY_DAEMON_LINK_HEADER)).toBe(false)
    expect(headers.get('cookie')).toBe('a=b')
  })
})

/** A native socket stand-in: only what the adapter reads. */
function nativeSocket(buffered: () => number): NativeServerWebSocket<unknown> {
  return {
    readyState: 1,
    getBufferedAmount: buffered,
    sendText: vi.fn(() => 1),
  } as unknown as NativeServerWebSocket<unknown>
}

describe("the client leg's pressure in a machine child's socket", () => {
  it('adds the reported bytes to its own, and a report that went down is a drain', () => {
    const socket = new NativeGatewaySocket(
      nativeSocket(() => 100),
      { relayedPressure: true },
    )
    const drains = vi.fn()
    socket.onDrain(drains)
    expect(socket.takePressureFrame(`${PIPE_PRESSURE_PREFIX}${1024 * 1024}`)).toBe(true)
    expect(socket.bufferedAmount).toBe(100 + 1024 * 1024)
    expect(drains).not.toHaveBeenCalled()
    expect(socket.takePressureFrame(`${PIPE_PRESSURE_PREFIX}0`)).toBe(true)
    expect(socket.bufferedAmount).toBe(100)
    expect(drains).toHaveBeenCalledTimes(1)
  })

  it('takes a malformed report without changing anything, and a client frame is not one', () => {
    const socket = new NativeGatewaySocket(
      nativeSocket(() => 0),
      { relayedPressure: true },
    )
    expect(socket.takePressureFrame(`${PIPE_PRESSURE_PREFIX}-5`)).toBe(true)
    expect(socket.takePressureFrame(`${PIPE_PRESSURE_PREFIX}abc`)).toBe(true)
    expect(socket.bufferedAmount).toBe(0)
    expect(socket.takePressureFrame('{"type":"hello"}')).toBe(false)
  })

  it('a socket that is not piped reads no pressure frame', () => {
    const socket = new NativeGatewaySocket(nativeSocket(() => 7))
    expect(socket.takePressureFrame(`${PIPE_PRESSURE_PREFIX}500`)).toBe(false)
    expect(socket.bufferedAmount).toBe(7)
  })
})
