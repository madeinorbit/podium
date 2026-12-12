/** The production send pump over a TCP machine socket; fixture data, no database or ClientMux. */
import { NativeGatewaySocket, serveNative } from '../../gateway/native-socket'
import { OrderedClientSend, OrderedSendBudget } from '../../gateway/ordered-client-send'
import { CLIENT_PLANE_LIVENESS } from '../../gateway/plane-liveness'
import { WS_MAX_PAYLOAD_BYTES } from '../../gateway/ws-send'
import { bootstrapSource } from '../throttled-ws-client'

interface TransportData {
  socket?: NativeGatewaySocket
}

if (import.meta.main) {
  const world = bootstrapSource(Number(process.env.API_PROOF_BOOTSTRAP_BYTES))
  const result = {
    finished: false,
    closed: false,
    chunks: [] as string[],
    bytes: 0,
    failure: undefined as string | undefined,
  }
  const pumps = new Set<OrderedClientSend>()
  const server = serveNative<TransportData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, native) {
      if (new URL(request.url).pathname === '/proof') return Response.json(result)
      return native.upgrade(request, { data: {} })
        ? undefined
        : new Response('upgrade required', { status: 400 })
    },
    websocket: {
      data: undefined as unknown as TransportData,
      perMessageDeflate: false,
      maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
      backpressureLimit: 64 * 1024 * 1024,
      closeOnBackpressureLimit: false,
      idleTimeout: 0,
      sendPings: false,
      open(native) {
        const socket = new NativeGatewaySocket(native as never)
        native.data.socket = socket
        const sink = new OrderedClientSend(socket, CLIENT_PLANE_LIVENESS, new OrderedSendBudget(), {
          noProgressTimeoutMs: 60_000,
        })
        pumps.add(sink)
        socket.on('close', () => {
          result.closed = true
          sink.dispose()
          pumps.delete(sink)
        })
        void sink.sendSequence(world.source).then((outcome) => {
          result.finished = outcome.ok
          result.bytes = world.bytes()
          result.chunks = world.chunks
          result.failure = sink.stats().failure
        })
      },
      message(native, message) {
        native.data.socket?.emit('message', message)
      },
      pong(native) {
        native.data.socket?.emit('pong')
      },
      drain(native) {
        native.data.socket?.emit('drain')
      },
      close(native) {
        result.closed = true
        native.data.socket?.emit('close')
      },
    },
  })
  const stop = () => {
    for (const pump of pumps) pump.dispose()
    void server.stop(true)
    process.exit(0)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  process.send?.({ type: 'ready', port: server.port, startMs: 0 })
}
