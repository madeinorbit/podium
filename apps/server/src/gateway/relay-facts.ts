/**
 * THE CONNECTION FACTS THE MAIN PROCESS HANDS ITS SYNC CHILD (POD-7767).
 *
 * A self-hosted server relays a client app's `/feed` socket to its Sync child over a private
 * local socket (`sync-pipe.ts`). The child cannot see the client app's connection: its peer is
 * the main process, on a Unix socket, so it learns the three connection facts the sign-in rules
 * read (people-and-sign-in.md, section 2.3) from three headers only the main process sets:
 *
 * - the client's address (absent when it cannot be known),
 * - whether the connection is secure,
 * - whether it comes from this same machine.
 *
 * The main process works them out at its trust boundary (`MemberOfRequest.factsOf`) and REMOVES
 * all three from every request it receives, so a client app that sends them itself changes
 * nothing. The child trusts them because they arrive on its private socket, and on no other
 * listener: a `sync` process on a TCP port (the hosted shape) never reads them.
 */

import { timingSafeEqual } from 'node:crypto'
import type { ConnectionFacts } from '@podium/identity'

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

/** Every header only the main process may set. */
export const RELAY_FACT_HEADERS = [
  RELAY_CLIENT_ADDRESS_HEADER,
  RELAY_SECURE_HEADER,
  RELAY_SAME_MACHINE_HEADER,
  RELAY_SECRET_HEADER,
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
