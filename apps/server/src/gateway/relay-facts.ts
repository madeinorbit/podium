/**
 * THE CONNECTION FACTS THE MAIN PROCESS HANDS ITS CHILDREN (POD-7767, POD-8168).
 *
 * A self-hosted server relays a client app's `/feed` socket to its Sync child, and the client
 * request sockets and the daemon links to its machine child, over a private local socket
 * (`child-pipe.ts`). A child cannot see the client app's connection: its peer is the main
 * process, on a Unix socket, so it learns the three connection facts the sign-in rules read
 * (people-and-sign-in.md, section 2.3) from three headers only the main process sets:
 *
 * - the client's address (absent when it cannot be known),
 * - whether the connection is secure,
 * - whether it comes from this same machine.
 *
 * The machine child also learns what a daemon link's kind is judged from (`daemon-link-kind.ts`:
 * its URL, its proxy headers, its client and peer addresses), as the main process read them, in
 * one more header.
 *
 * The main process works them out at its trust boundary (`MemberOfRequest.factsOf`) and REMOVES
 * every one of these headers from every request it receives, so a client app that sends them
 * itself changes nothing. A child trusts them because they arrive on its private socket, and on
 * no other listener: a `sync` or `machine` process on a TCP port (the hosted shape) never reads
 * them.
 */

import { timingSafeEqual } from 'node:crypto'
import type { ConnectionFacts } from '@podium/identity'
import type { DaemonLinkFacts } from './daemon-link-kind'

/** The client's address as the main process judged it. Absent: unknown. */
export const RELAY_CLIENT_ADDRESS_HEADER = 'x-podium-relay-client-address'
/** `1` when the client app's connection is secure (HTTPS, or a trusted proxy said so). */
export const RELAY_SECURE_HEADER = 'x-podium-relay-secure'
/** `1` when the client app's connection comes from this same machine. */
export const RELAY_SAME_MACHINE_HEADER = 'x-podium-relay-same-machine'
/**
 * Windows only, where the child listens on loopback TCP (no Unix socket): the secret of this
 * child start, required on every request so no other local program can reach the private
 * listener.
 */
export const RELAY_SECRET_HEADER = 'x-podium-relay-secret'

/**
 * The first character of a PRESSURE FRAME the machine pipe sends its child (POD-8168,
 * `child-pipe.ts`): no frame of the protocol starts with a control character, and the pipe drops
 * a client's frame that does, so only the main process can say it.
 */
export const PIPE_PRESSURE_PREFIX = '\u0001'

/** The facts a daemon link's kind is judged from, as JSON (the machine child's, POD-8168). */
export const RELAY_DAEMON_LINK_HEADER = 'x-podium-relay-daemon-link'

/** Every header only the main process may set. */
export const RELAY_FACT_HEADERS = [
  RELAY_CLIENT_ADDRESS_HEADER,
  RELAY_SECURE_HEADER,
  RELAY_SAME_MACHINE_HEADER,
  RELAY_SECRET_HEADER,
  RELAY_DAEMON_LINK_HEADER,
] as const

/** Remove the trusted headers a client app sent: the main listener does this for every request. */
export function stripRelayFactHeaders(headers: Headers): void {
  for (const name of RELAY_FACT_HEADERS) {
    if (headers.has(name)) headers.delete(name)
  }
}

/** The headers that carry `facts` to the child. */
export function relayFactHeaders(facts: ConnectionFacts): Record<string, string> {
  return {
    [RELAY_SECURE_HEADER]: facts.scheme === 'https' ? '1' : '0',
    [RELAY_SAME_MACHINE_HEADER]: facts.sameMachine ? '1' : '0',
    ...(facts.clientAddress ? { [RELAY_CLIENT_ADDRESS_HEADER]: facts.clientAddress } : {}),
  }
}

/**
 * The facts the main process sent, read on the child's private listener ONLY. A request that
 * carries none is the most restricted one: plain HTTP, remote, address unknown.
 */
export function readRelayFacts(request: Request): ConnectionFacts {
  const address = request.headers.get(RELAY_CLIENT_ADDRESS_HEADER)
  return {
    scheme: request.headers.get(RELAY_SECURE_HEADER) === '1' ? 'https' : 'http',
    sameMachine: request.headers.get(RELAY_SAME_MACHINE_HEADER) === '1',
    clientAddress: address && address.length <= 128 ? address : null,
  }
}

/** Whether `request` carries this child start's secret (Windows' loopback private listener). */
export function relaySecretMatches(request: Request, secret: string): boolean {
  const sent = Buffer.from(request.headers.get(RELAY_SECRET_HEADER) ?? '')
  const expected = Buffer.from(secret)
  return sent.length === expected.length && timingSafeEqual(sent, expected)
}

/** The header that carries a daemon link's facts to the machine child. */
export function relayDaemonLinkHeader(facts: DaemonLinkFacts): Record<string, string> {
  return { [RELAY_DAEMON_LINK_HEADER]: JSON.stringify(facts) }
}

const isOptionalString = (value: unknown, max: number): boolean =>
  value === undefined || (typeof value === 'string' && value.length <= max)

/**
 * A daemon link's facts as the main process read them, on the machine child's private listener
 * ONLY. Missing or malformed, they are the most restricted: plain HTTP, no address known.
 */
export function readRelayDaemonLink(request: Request): DaemonLinkFacts {
  const restricted: DaemonLinkFacts = {
    url: 'http://relayed.invalid/',
    hasProxyHeaders: true,
    clientAddress: undefined,
    trustedProxyHops: 0,
  }
  const raw = request.headers.get(RELAY_DAEMON_LINK_HEADER)
  if (raw === null || raw.length > 8192) return restricted
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return restricted
  }
  if (typeof parsed !== 'object' || parsed === null) return restricted
  const facts = parsed as Record<string, unknown>
  if (
    typeof facts.url !== 'string' ||
    facts.url.length > 4096 ||
    typeof facts.hasProxyHeaders !== 'boolean' ||
    !isOptionalString(facts.forwardedProto, 64) ||
    !isOptionalString(facts.clientAddress, 128) ||
    !isOptionalString(facts.peerAddress, 128) ||
    typeof facts.trustedProxyHops !== 'number' ||
    !Number.isSafeInteger(facts.trustedProxyHops)
  ) {
    return restricted
  }
  return {
    url: facts.url,
    ...(facts.forwardedProto === undefined
      ? {}
      : { forwardedProto: facts.forwardedProto as string }),
    hasProxyHeaders: facts.hasProxyHeaders,
    clientAddress: facts.clientAddress as string | undefined,
    ...(facts.peerAddress === undefined ? {} : { peerAddress: facts.peerAddress as string }),
    trustedProxyHops: facts.trustedProxyHops,
  }
}
