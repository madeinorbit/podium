/**
 * THE `/client` SOCKET — transport only (POD-390, the mirror of `daemon-socket.ts`).
 *
 * This file holds the connection: the publication authority resolved off the
 * upgrade request, the frames in, the backpressure, the close. It holds NO
 * routing table and NO feature logic — it hands the connection to
 * client frame router (`live/gateway/client-mux.ts`) and stops. Before this extraction the equivalent code called
 * `registry.live.sessions.attachClient/onClientMessage/detachClient`, which
 * made one feature the multiplexer — and the socket owner — for every other
 * feature's client traffic.
 *
 * WHERE THE COOKIE GATE IS. NOT here: the `/client` upgrade is refused in
 * `ws-server.ts` (`auth.authorizeClient`) before a socket exists, which is the
 * pre-extraction placement and the correct one — a rejected upgrade must never
 * become a connection this module can see. This file is only reached by an
 * upgrade that already passed it.
 *
 * THE PRINCIPAL IS MINTED FROM TRANSPORT FACTS. This module never reads an
 * identity out of a frame; it does not construct a principal at all. The mux
 * derives it from the connection id it mints (`client-principal.ts`), so there
 * is no path here through which a payload value could become a routing identity.
 */

import { createLogger } from '@podium/logger'
import type { UserId, UserRole } from '@podium/model'
import { ClientPtyInputMetadata, decodeBinaryEnvelope, parseClientMessage } from '@podium/protocol'
import { measureTask } from '@podium/runtime/task-attribution'
import { feedPrincipalOf } from '../../gateway/client-principal'
import type { ClientRateGuard } from '../../gateway/client-rate-guard'
import { OrderedClientSend, type OrderedSendBudget } from '../../gateway/ordered-client-send'
import { CLIENT_PLANE_LIVENESS } from '../../gateway/plane-liveness'
import { type GatewaySocket, warnDroppedFrame } from '../../gateway/ws-send'
import { perfPrincipal } from '../../modules/perf/principal'
import { perf } from '../../modules/perf/registry'
import type { SessionRegistry } from '../relay'

const log = createLogger('server:gateway')

/** How a client's liveness ping begins on the wire (`JSON.stringify({ type: 'ping' })`). */
const PING_PREFIX = '{"type":"ping"'

/** The bytes a base64 text decodes to, without decoding it. */
const base64ByteLength = (text: string): number =>
  Math.max(
    0,
    Math.floor((text.length * 3) / 4) - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0),
  )

/** How the main authority is resolved for one upgrade, plus its fallbacks. */
export interface ClientAuthorityOptions {
  /** Account resolved from the authenticated upgrade cookie. */
  userId?: UserId
  userRole?: UserRole
  /** The queued bytes this socket reserves from: its workspace's share (POD-8093). */
  sendBudget?: OrderedSendBudget
  /**
   * The socket's rate limits (POD-8459, `gateway/client-rate-guard.ts`): its frames and its
   * workspace's terminal input. Absent for a workspace held permanently: no limit.
   */
  rates?: ClientRateGuard
}

/**
 * Per-client-socket lifecycle. Resolve the publication world, register the
 * connection with the gateway mux under a transport-derived principal, and route
 * every later frame through it.
 *
 * A connection whose authority cannot be resolved is TERMINATED rather than
 * admitted with a default world — fail closed, unchanged from the pre-extraction
 * behaviour.
 *
 * Returns the connection id, or `undefined` when the socket was refused.
 * Outbound frames go through {@link OrderedClientSend} (ordering + backpressure); the
 * caller layers the heartbeat sweep on top.
 */
export function wireClientSocket(
  ws: GatewaySocket,
  _requestUrl: string,
  registry: SessionRegistry,
  auth: ClientAuthorityOptions = {},
): string | undefined {
  if (auth.userId === undefined || auth.userRole === undefined) {
    log.warn('rejected a client with an incomplete authenticated account')
    ws.terminate()
    return undefined
  }
  // The plane applies its own budget: this file never names a byte count, so it
  // cannot name the daemon plane's (POD-391).
  const sink =
    auth.sendBudget === undefined
      ? new OrderedClientSend(ws, CLIENT_PLANE_LIVENESS)
      : new OrderedClientSend(ws, CLIENT_PLANE_LIVENESS, auth.sendBudget)
  const id = registry.clientGateway.attachClient({
    send: sink.send,
    terminate: () => ws.terminate(),
    endSignIn: ({ code, reason }) => (ws.end ? ws.end(code, reason) : ws.terminate()),
    sendStream: sink.sendLossy,
    sendBinary: sink.sendBinary,
    sendBinaryStream: sink.sendBinaryLossy,
    sendSequence: sink.sendSequence,
    userId: auth.userId,
    userRole: auth.userRole,
  })
  sink.describe(id)
  let failed = false
  const rates = auth.rates
  ws.on('message', (raw) => {
    if (failed) return
    // OVER THE SOCKET'S FRAME RATE (POD-8459): dropped before it is read. The liveness ping is
    // not counted: dropping it would make a client that is merely busy drop its own socket.
    if (rates && !(typeof raw === 'string' && raw.startsWith(PING_PREFIX)) && !rates.frame()) return
    try {
      if (typeof raw !== 'string') {
        const client = registry.clientGateway.registry.get(id)
        const perfKey =
          client && perfPrincipal(client.workspaceId, feedPrincipalOf(client.principal))
        if (!registry.clientGateway.acceptsClientInputBinary(id)) {
          if (perfKey) {
            perf.record(
              'phase',
              'terminal.input.client.protocol.unnegotiatedBinary',
              0,
              perfKey,
              raw.byteLength,
            )
          }
          failed = true
          warnDroppedFrame('client', new Error('unnegotiated binary client input'))
          ws.terminate()
          return
        }
        try {
          const decoded = decodeBinaryEnvelope(raw, ClientPtyInputMetadata)
          if (decoded.payload.byteLength === 0) return
          if (rates && !rates.input(decoded.payload.byteLength)) return
          if (perfKey) {
            perf.record(
              'phase',
              'terminal.input.client.binary',
              0,
              perfKey,
              decoded.payload.byteLength,
            )
          }
          registry.clientGateway.routeClientInputBytes(
            id,
            decoded.metadata.sessionId,
            Uint8Array.from(decoded.payload),
            decoded.metadata.input,
          )
        } catch (error) {
          if (perfKey) {
            perf.record(
              'phase',
              'terminal.input.client.protocol.malformedBinary',
              0,
              perfKey,
              raw.byteLength,
            )
          }
          failed = true
          warnDroppedFrame('client', error)
          ws.terminate()
        }
        return
      }
      // The frame is parsed here and CLASSIFIED in the mux. The connection id
      // passed is this socket's own — a `clientId` in the payload (`hello` has
      // one, for the reconnect reclaim) can never become the routing identity.
      //
      // ATTRIBUTED BY FRAME TYPE [POD-1931]. `ws.message.client` measured ~400ms
      // of blocked event loop PER MESSAGE over a handful of messages — a unit
      // cost, not a frequency problem, so the useful next number is which frame
      // costs it. Parse is timed apart from routing because the two fail
      // differently: a slow parse is frame SIZE, a slow route is the handler.
      const parsed = measureTask('ws.client.parse', () => parseClientMessage(raw))
      // Terminal input as text: its bytes count toward the workspace's input rate (POD-8459).
      if (rates && parsed.type === 'input' && !rates.input(base64ByteLength(parsed.data))) return
      // Returned, so the socket plane counts the frame's wall time to its settle (POD-8104).
      const completion = measureTask(`ws.client.${parsed.type}`, () =>
        registry.clientGateway.routeClientFrame(id, parsed),
      )
      // Negotiation and the welcome are synchronous in routeClientFrame.
      if (parsed.type === 'hello') ws.helloComplete?.()
      return completion
    } catch (err) {
      // Drop the malformed frame (don't let it tear down the connection) — but
      // never silently: a silent drop here hides protocol drift / poison frames.
      warnDroppedFrame('client', err)
    }
  })
  ws.on('close', () => {
    sink.dispose()
    registry.clientGateway.detachClient(id)
  })
  return id
}
