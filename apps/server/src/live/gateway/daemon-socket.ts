/**
 * THE `/daemon` SOCKET — transport only (POD-389).
 *
 * This file holds the connection: the frames in, the handshake ordering, the
 * backpressure, the close. It holds NO routing table and NO feature logic — it
 * hands the resolved machine principal and the parsed frame to the daemon frame router
 * (`live/gateway/daemon-mux.ts`)
 * and stops. Before this extraction the equivalent code called
 * `registry.live.sessions.attachDaemon/onDaemonMessageFrom/detachDaemon`,
 * which made one feature the multiplexer for every other feature's traffic.
 *
 * THE PRINCIPAL IS AN OBJECT ON THIS PATH, and that is the point: `principal`
 * below is a `MachinePrincipal` produced by the handshake acceptor (POD-388's
 * strategy modules, ADR 5 D5), never a value read from a frame body. The mux's
 * bare-machine-id form exists for the in-process link and cannot be reached from
 * here — this file never constructs a principal.
 *
 * FAIL CLOSED. An unpaired, unrecognised or revoked daemon is REJECTED, not
 * admitted with reduced trust: the acceptor answers `rejected`, the reply goes
 * back, and the acceptor refuses every later frame on the socket rather than
 * letting a peer retry into a usable connection. A pre-auth frame that is not a
 * handshake is dropped on the floor — it never reaches a port and no principal
 * exists. Rejected or ignored handshakes close immediately. A self-hosted install's local
 * daemon comes through this SAME path
 * (explicit setup enrollment supplies its credential), so connecting over the local
 * socket confers exactly what a remote pairing confers and nothing more.
 */

import { CREDENTIAL_PROPAGATION_HARNESSES } from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import {
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  type DaemonHandshakeReply,
  type DaemonPtyInputBatch,
  type DaemonPtyOutputBatch,
  DaemonPtyOutputMetadata,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  type HandshakeAcceptor,
  type MachineChallenge,
  type MachinePrincipal,
  type MachineSupervisorControlMessage,
  MachineSupervisorMessage,
  type PeerHelloReply,
  supervisorGenerationOf,
} from '@podium/protocol'
import {
  type ControlMessage,
  DaemonMessage,
  daemonFrameCarriesSecret,
  encodeDaemonMessage,
} from '@podium/protocol/daemon'
import type { DaemonLink } from '../../gateway/daemon-link-kind'
import type { DaemonControlTransport } from '../../gateway/daemon-ports'
import {
  createDaemonAcceptor,
  createMachineSupervisorAcceptor,
  prepareDaemonFrame,
  receiveDaemonFrame,
  receiveEstablishedDaemonFrame,
} from '../../gateway/peer-handshake'
import { DAEMON_PLANE_LIVENESS } from '../../gateway/plane-liveness'
import { CLIENT_MESSAGE_BYTES, daemonFrameSizeFits } from '../../gateway/socket-limits'
import {
  type GatewaySocket,
  type SocketClose,
  safeSendEncoded,
  warnDroppedFrame,
  warnDroppedSecretFrame,
} from '../../gateway/ws-send'
import { DEPLOYMENT, perf } from '../../modules/perf/registry'
import type { SessionRegistry } from '../relay'

const log = createLogger('server:gateway:daemon')

/** At most one frame may wait behind the credential frame on an unauthenticated socket. */
export const MAX_QUEUED_PREAUTH_FRAMES = 1

/** Separate from the frame meter: a relay may wait for later frames of its own link. */
export const MAX_OPEN_AGENT_RELAY_CALLS = 64
/** Request bytes after inflate retained by those open relay handlers. */
export const MAX_OPEN_AGENT_RELAY_BYTES = 16 * 1024 * 1024

/** The socket plane reserves an authenticated link only after the handshake proves its peer. */
export interface DaemonHandshakeAdmission {
  /** Recheck this already-proven challenge on the live store without challenging again. */
  readonly challenge?: MachineChallenge
  established(): boolean
  refused(): void
}

/** A refusal is terminal, including a frame the acceptor ignored before authentication. */
function refuseHandshake(ws: GatewaySocket, admission?: DaemonHandshakeAdmission): void {
  admission?.refused()
  if (ws.end) ws.end(1008, 'handshake refused')
  else ws.terminate()
}

// The DEVICE half of a machine principal is the connection it arrived on (ADR 3
// Amendment 1 D14.1), so each daemon socket gets a process-local id. It is not
// persisted and not an identity — a reconnect is the same machine on a new
// binding, which is precisely what "device" means here.
let daemonConnectionSeq = 0
const nextDaemonConnectionId = (): number => {
  daemonConnectionSeq += 1
  return daemonConnectionSeq
}

type BinaryProtocolFailure = 'preAuth' | 'unnegotiated' | 'malformed'

const terminateBinaryProtocolFailure = (
  ws: GatewaySocket,
  failure: BinaryProtocolFailure,
  byteLength: number,
  error?: unknown,
): void => {
  perf.record(
    'phase',
    failure === 'malformed'
      ? 'terminal.output.daemon.protocol.malformedBinary'
      : 'terminal.output.daemon.protocol.unnegotiatedBinary',
    0,
    DEPLOYMENT,
    byteLength,
  )
  log.warn('terminated a daemon connection after binary protocol failure', {
    failure,
    ...(error === undefined ? {} : { err: error }),
  })
  ws.terminate()
}

const decodeLegacyOutput = (message: DaemonMessage): DaemonPtyOutputBatch | null => {
  if (message.type === 'agentFrame')
    return {
      sessionId: message.sessionId,
      sourceFrames: 1,
      bytes: Buffer.from(message.data, 'base64'),
    }
  if (message.type === 'agentFrameBatch') {
    if (message.frames.length === 0) return null
    const decoded = message.frames.map((frame) => Buffer.from(frame, 'base64'))
    return {
      sessionId: message.sessionId,
      sourceFrames: decoded.length,
      bytes: decoded.length === 1 ? decoded[0]! : Buffer.concat(decoded),
    }
  }
  return null
}

const decodeDaemonOutputFrame = (raw: Buffer) => decodeBinaryEnvelope(raw, DaemonPtyOutputMetadata)

/** A live source can become sealed after sockets were wired. Re-read on every
 * event so only transfer result traffic survives both live and boot recovery. */
// LEGACY(remove-after: 2027-03): a daemon below wire version 5 still sends the retired runtime
// event `transcript-reset` (POD-9055 removed it; its items reach the server as `item` events).
// The frame no longer parses, and an unacknowledged delivery keeps that daemon's outbox
// resending it, so it is acknowledged and dropped. Removing this drops nothing once
// MIN_DAEMON_WIRE_VERSION is 5.
export function retiredRuntimeEventDelivery(decoded: unknown): { deliveryId?: string } | null {
  if (typeof decoded !== 'object' || decoded === null) return null
  const frame = decoded as { type?: unknown; deliveryId?: unknown; event?: { t?: unknown } | null }
  if (frame.type !== 'runtimeEvent' || frame.event?.t !== 'transcript-reset') return null
  return typeof frame.deliveryId === 'string' ? { deliveryId: frame.deliveryId } : {}
}

function recoveryTransportOnly(registry: SessionRegistry): boolean {
  return registry.recoveryOnly || registry.sessionStore.transferFenceActive
}

/**
 * Per-daemon-socket lifecycle: hold the connection unauthenticated until the
 * FIRST frame proves identity, then route everything after through the gateway
 * mux under the principal that frame resolved.
 *
 * The first frame MUST parse as a handshake (pair/hello) — anything else (junk,
 * or a stray control frame from a buggy/hostile peer) is dropped on the floor.
 * One auth path for every daemon, local or remote:
 *  - `hello` (token in the store): the machine strategies verify it.
 *  - `pair` (one-time code): redeemed, and the minted token handed back once via
 *    `paired` (the daemon persists it).
 *
 * Outbound frames go through {@link safeSend} (backpressure + never-throws). The
 * caller (`attachWebSockets`) layers the heartbeat sweep on top — terminating a
 * wedged daemon fires this socket's `close` → `detachDaemon`, which re-queues
 * pending control messages and frees its sessions for the next daemon.
 *
 * Extracted from the connection handler so the auth logic is unit-testable
 * against a fake socket (see `wsServer.daemon.test.ts`).
 */
export function wireDaemonSocket(
  ws: GatewaySocket,
  registry: SessionRegistry,
  /** The workspace the upgrade was bound to (POD-7558): every frame of this
   *  socket is routed with it, and the agent relay stamps its capabilities
   *  from it. */
  boundWorkspace: WorkspaceId,
  link?: DaemonLink,
  admission?: DaemonHandshakeAdmission,
): void {
  // The AUTHENTICATED principal for this socket. Typed as the principal object,
  // not a machine id, so nothing on this path can substitute a payload value.
  const credentialCurrent = registry.live.machines.credentialFence()
  let unregisterCredential: (() => void) | undefined
  let principal: MachinePrincipal | undefined
  // The send fn registered for THIS socket — the identity `close` detaches against.
  let acceptedCaps = new Set<string>()
  let send: ((msg: ControlMessage) => void) | undefined
  let failed = false
  let openRelayCalls = 0
  let openRelayBytes = 0
  let transport: DaemonControlTransport | undefined
  const failBinary = (
    failure: BinaryProtocolFailure,
    byteLength: number,
    error?: unknown,
  ): void => {
    if (failed) return
    failed = true
    terminateBinaryProtocolFailure(ws, failure, byteLength, error)
  }
  // Reply helper. The reply `type` literals (helloOk/paired/…) collide with members
  // of other encode() unions, so annotate the value as a DaemonHandshakeReply to
  // pin it to the handshake schema.
  const reply = (msg: DaemonHandshakeReply | PeerHelloReply): void => {
    ws.send(encodeDaemonMessage(msg as DaemonHandshakeReply))
  }
  // The shared framing (ADR 5 D3) does the version negotiation, the role
  // resolution, the ORDER enforcement and the strategy selection; this socket
  // supplies the transport facts and does what the step says.
  const preparedAcceptor = createDaemonAcceptor({
    mode: registry.capabilities.mode,
    machines: registry.live.machines,
    connectionId: admission?.challenge?.connectionId ?? `daemon-${nextDaemonConnectionId()}`,
    verifyOnly: recoveryTransportOnly(registry),
  })
  if (admission?.challenge) {
    preparedAcceptor.challenged = true
    preparedAcceptor.challenge = admission.challenge
  }
  let acceptor: HandshakeAcceptor | undefined
  // FRAMES WAIT IN ONE ORDERED CHAIN until this socket's attach has landed (POD-8655). The
  // handshake reply goes out BEFORE the attach (it must be the first frame), and the attach can
  // take a while: it judges every frame queued while the daemon was away before it links the
  // machine (POD-6293). A daemon answers the reply at once, so its first frames, the report
  // handshake among them, would otherwise be handled while the machine is not yet linked here,
  // and every answer to them dropped.
  let pendingFrames = 0
  let serial = Promise.resolve()
  let attached = false
  const receiveDaemonMessage = async (raw: string | Buffer): Promise<void> => {
    if (failed) return
    if (typeof raw !== 'string') {
      if (recoveryTransportOnly(registry)) return
      if (principal === undefined) {
        failBinary('preAuth', raw.byteLength)
        return
      }
      if (!acceptedCaps.has(CAP_TERMINAL_OUTPUT_BINARY_V1)) {
        failBinary('unnegotiated', raw.byteLength)
        return
      }
      let decoded: ReturnType<typeof decodeDaemonOutputFrame>
      try {
        decoded = decodeDaemonOutputFrame(raw)
      } catch (error) {
        failBinary('malformed', raw.byteLength, error)
        return
      }
      if (decoded.metadata.type === 'ptyPicture') {
        // In order with the data around it, synchronously (POD-4912).
        perf.record(
          'phase',
          'terminal.picture.daemon.binary',
          0,
          DEPLOYMENT,
          decoded.payload.byteLength,
        )
        const { reason } = decoded.metadata
        // LEGACY(remove-after: 2027-03): the last screen of an unwatched end, from a daemon
        // before POD-9264. Nothing shows it; removing this drops only the quiet ignoring.
        if (reason === 'end') return
        registry.gateway.routeDaemonOutput(principal, {
          type: 'ptyPicture',
          sessionId: decoded.metadata.sessionId,
          reason,
          cols: decoded.metadata.cols,
          rows: decoded.metadata.rows,
          bytes: decoded.payload,
        })
        return
      }
      perf.record(
        'phase',
        'terminal.output.daemon.binary',
        0,
        DEPLOYMENT,
        decoded.payload.byteLength,
      )
      registry.gateway.routeDaemonOutput(principal, {
        sessionId: decoded.metadata.sessionId,
        sourceFrames: decoded.metadata.sourceFrames,
        bytes: decoded.payload,
      })
      return
    }
    if (principal === undefined) {
      if (recoveryTransportOnly(registry)) {
        try {
          if ((JSON.parse(raw.toString()) as { type?: string }).type === 'pair') return
        } catch {
          return
        }
      }
      const prepared = acceptor
        ? { acceptor, outcome: receiveDaemonFrame(acceptor, raw.toString()) }
        : await prepareDaemonFrame(preparedAcceptor, raw.toString())
      if (failed) return
      acceptor = prepared.acceptor
      const outcome = prepared.outcome
      // No unproven peer keeps a socket after a rejected or ignored handshake.
      if (outcome.kind === 'challenge') {
        ws.send(JSON.stringify(outcome.reply))
        return
      }
      if (outcome.kind === 'ignored' || outcome.kind === 'rejected') {
        failed = true
        if (outcome.kind === 'rejected') reply(outcome.reply)
        refuseHandshake(ws, admission)
        return
      }
      if (outcome.kind !== 'established') return
      if (!credentialCurrent(outcome.principal.machine)) {
        failed = true
        ws.terminate()
        return
      }
      if (admission?.established() === false) {
        failed = true
        return
      }
      unregisterCredential = registry.live.machines.registerCredentialConnection(
        outcome.principal.machine,
        () => {
          failed = true
          ws.terminate()
        },
      )
      principal = outcome.principal
      ws.helloComplete?.()
      acceptedCaps = new Set(outcome.acceptedCaps)
      // Before the attach, so the machine's first condition already names its
      // link. Keyed to THIS socket: a stale socket's close cannot erase it.
      if (link !== undefined) registry.daemonLinks.connected(principal.machine, link, ws)
      perf.record(
        'phase',
        acceptedCaps.has(CAP_TERMINAL_OUTPUT_BINARY_V1)
          ? 'terminal.output.daemon.capability.binary'
          : 'terminal.output.daemon.capability.base64',
        0,
        DEPLOYMENT,
      )
      perf.record(
        'phase',
        acceptedCaps.has(CAP_TERMINAL_INPUT_BINARY_V1)
          ? 'terminal.input.daemon.capability.binary'
          : 'terminal.input.daemon.capability.base64',
        0,
        DEPLOYMENT,
      )
      if (!recoveryTransportOnly(registry) && outcome.build) {
        await registry.live.machines.recordLegacyBuild(
          outcome.machineId,
          outcome.build,
          outcome.offeredCaps,
          new Date().toISOString(),
        )
      }
      if (failed || !credentialCurrent(outcome.principal.machine)) return
      // A fresh pair hands the minted token back exactly once (the daemon persists
      // it). `paired` is itself the successful handshake reply; sending a second
      // `helloOk` would arrive after the daemon has entered its control-message loop.
      reply(outcome.reply)
      // Send the handshake reply BEFORE attaching. attachDaemon synchronously flushes
      // any buffered control frames and pushes priorities, which would otherwise
      // reach the daemon ahead of helloOk — on a server with live sessions to prioritize
      // the daemon's first-frame handshake parse then sees a sessionPriority frame, fails
      // ("malformed reply"), and refuses, looping forever. The successful `paired` or
      // `helloOk` reply must be the first frame. (The daemon end now NAMES that
      // failure — `traffic-before-ack` in the shared dialer — instead of looping.)
      // The plane applies its own budget (POD-391): this file never names a byte
      // count, so it cannot name the client plane's.
      const sink = DAEMON_PLANE_LIVENESS.sink(ws)
      send = sink.send
      transport = {
        send,
        sendInput: (input: DaemonPtyInputBatch) => {
          if (acceptedCaps.has(CAP_TERMINAL_INPUT_BINARY_V1)) {
            const framed = encodeBinaryEnvelope(
              {
                v: 1,
                type: 'ptyInput',
                ...(input.input ? { input: input.input } : {}),
                sessionId: input.sessionId,
                inputOrigin: input.inputOrigin,
                ...(input.attribution ? { attribution: input.attribution } : {}),
              },
              input.bytes,
            )
            perf.record(
              'phase',
              'terminal.input.daemon.binary',
              0,
              DEPLOYMENT,
              input.bytes.byteLength,
            )
            sink.sendBinary(framed)
            return
          }
          perf.record(
            'phase',
            'terminal.input.daemon.base64',
            0,
            DEPLOYMENT,
            input.bytes.byteLength,
          )
          send?.({
            type: 'input',
            ...(input.input ? { input: input.input } : {}),
            sessionId: input.sessionId,
            inputOrigin: input.inputOrigin,
            data: Buffer.from(input.bytes).toString('base64'),
            ...(input.attribution ? { attribution: input.attribution } : {}),
          })
        },
      }
      if (recoveryTransportOnly(registry)) {
        await registry.live.machines.attach(principal.machine, send, [...acceptedCaps])
        await registry.live.machines.flushQueued(principal.machine)
      } else {
        await registry.gateway.attachDaemon(principal, transport, [...acceptedCaps])
      }
      attached = true
      // A server that only finishes its move announces no machine on the bus. Not awaited: the
      // machine's answers come over this socket, behind this frame (POD-9224).
      if (recoveryTransportOnly(registry))
        void registry.live.serverTransfer
          ?.machineConnected(principal.machine)
          .catch((error: unknown) => log.warn('the open server move was not checked', { err: error }))
      // A machine that just paired reports an EMPTY agent list until install.sh finishes: the
      // daemon itself looks again every 10 s for its first three minutes and reports a change
      // (POD-8005). The server never asks.
      // A NEWLY PAIRED MACHINE gets its custodian's ticked logins (POD-6301,
      // D11: "all machines I hold custody of, now and in future"). The pairing
      // grant's `copyAgentCredentials` no longer copies anything by itself: the
      // owner's per-login choice decides. Propagation excludes targets that
      // keep their own logins (`podiumManaged=false`), reaches only the
      // custodian's own machines and never replaces a login already there.
      if (!recoveryTransportOnly(registry) && outcome.pairingGrant !== undefined) {
        // Every harness with a propagatable native login (POD-4737): derived
        // from the registry, so a third propagatable harness is picked up
        // with no second edit here.
        for (const agentKind of CREDENTIAL_PROPAGATION_HARNESSES) {
          await registry.live.loginPropagation.trigger({
            targetMachineId: outcome.principal.machine,
            agentKind,
            force: true,
          })
        }
      }
      return
    }
    // Post-handshake: the acceptor is asked FIRST, so a hello arriving on a live
    // connection is refused as an ordering violation rather than being parsed as
    // application traffic (a re-handshake would be a principal-swap primitive).
    if (acceptor === undefined) {
      failed = true
      ws.terminate()
      return
    }
    // THE ONE PARSE of the frame's text (POD-8714): the acceptor's order check reads the
    // decoded value, not the text again.
    const routed = receiveEstablishedDaemonFrame(acceptor, raw)
    if (routed.kind === 'rejected') {
      reply(routed.reply)
      return
    }
    if (routed.kind === 'ignored') return
    if (routed.kind === 'malformed') {
      warnDroppedFrame('daemon', routed.error)
      return
    }
    // A frame larger than ordinary text was let through by its leading type
    // (socket-limits.ts); the parsed type must be the same one. No UTF-16 unit is
    // more than three bytes, so a short string needs no count.
    if (
      raw.length * 3 > CLIENT_MESSAGE_BYTES &&
      !daemonFrameSizeFits(routed.type, Buffer.byteLength(raw))
    ) {
      failed = true
      log.warn('closed a daemon link whose large frame was not the type it led with', {
        frameType: routed.type,
      })
      ws.terminate()
      return
    }
    const retired = retiredRuntimeEventDelivery(routed.decoded)
    if (retired) {
      if (retired.deliveryId !== undefined && !recoveryTransportOnly(registry))
        send?.({ type: 'runtimeEventAck', deliveryId: retired.deliveryId, outcome: 'committed' })
      return
    }
    try {
      // The frame is parsed here and CLASSIFIED in the mux. The principal passed
      // is this socket's authenticated one — a machine id in the payload (there
      // is no such field today, and an injected one is inert) can never become
      // the routing identity.
      const message = DaemonMessage.parse(routed.decoded)
      if (
        recoveryTransportOnly(registry) &&
        message.type !== 'serverTransferResult' &&
        message.type !== 'serverEndpointResult'
      )
        return
      const output = decodeLegacyOutput(message)
      if (output !== null) {
        perf.record(
          'phase',
          'terminal.output.daemon.base64',
          0,
          DEPLOYMENT,
          output.bytes.byteLength,
        )
        registry.gateway.routeDaemonOutput(principal, output)
        return
      }
      if (message.type === 'agentRelayRequest') {
        // A relay may wait minutes for later frames of THIS link. Holding its frame-meter
        // slot or queueing excess relays can block those frames, so reserve a separate budget
        // before starting the handler and answer excess calls immediately (POD-8756).
        const bytes = Buffer.byteLength(raw)
        if (
          openRelayCalls >= MAX_OPEN_AGENT_RELAY_CALLS ||
          openRelayBytes + bytes > MAX_OPEN_AGENT_RELAY_BYTES
        ) {
          send?.({
            type: 'agentRelayResult',
            requestId: message.requestId,
            ok: false,
            error: 'too many open agent relay calls on this connection',
          })
          return
        }
        openRelayCalls += 1
        openRelayBytes += bytes
        const release = (): void => {
          openRelayCalls -= 1
          openRelayBytes -= bytes
        }
        try {
          const routing = registry.gateway.routeDaemonFrame(principal, message, boundWorkspace)
          void routing.then(release, release)
        } catch (error) {
          release()
          throw error
        }
        return
      }
      // Other handlers hold their frame-meter slot until they settle (POD-8714).
      return registry.gateway.routeDaemonFrame(principal, message, boundWorkspace)
    } catch (err) {
      // Drop the malformed frame (don't let it tear down the connection) — but
      // never silently: a silent drop here hides protocol drift / poison frames.
      // A frame that can carry a login file is named by its type only (§8).
      const type = routed.type
      if (type !== undefined && daemonFrameCarriesSecret(type))
        warnDroppedSecretFrame('daemon', type)
      else warnDroppedFrame('daemon', err)
    }
  }
  ws.on('message', (raw) => {
    // Straight through once attached and nothing waits ahead, so the order holds. A binary
    // frame before the handshake is refused at once.
    if (failed || (attached && pendingFrames === 0)) return receiveDaemonMessage(raw)
    if (principal === undefined) {
      if (typeof raw !== 'string') return receiveDaemonMessage(raw)
      // Only an unauthenticated socket is held to the limit; an authenticated one waits for
      // its own attach.
      if (pendingFrames > MAX_QUEUED_PREAUTH_FRAMES) {
        failed = true
        ws.terminate()
        return
      }
    }
    pendingFrames += 1
    serial = serial
      .then(() => receiveDaemonMessage(raw))
      .catch((error: unknown) => {
        if (failed) return
        failed = true
        log.warn('terminated a daemon connection after its handshake or attach failed', {
          err: error,
        })
        ws.terminate()
      })
      .finally(() => {
        pendingFrames -= 1
      })
    return serial
  })
  // THE DETACH WORK, ONCE (POD-8102, design 3.6): the socket's close runs it, or the live
  // composition's close runs it first, with the socket still open, and the late close finds
  // nothing left to do.
  let detached = false
  const detach = (close?: SocketClose): void => {
    if (detached) return
    detached = true
    failed = true
    registry.openDaemonLinks.delete(detach)
    unregisterCredential?.()
    acceptedCaps.clear()
    if (principal && close?.heartbeat) {
      log.warn('the heartbeat ended a daemon connection that stopped answering pings', {
        machineId: principal.machine,
      })
    }
    if (principal && link !== undefined) registry.daemonLinks.disconnected(principal.machine, ws)
    // Pass THIS socket's send fn: if the daemon already reconnected, the registry
    // holds the new socket and this close must not evict it.
    if (principal && send) {
      if (recoveryTransportOnly(registry)) registry.live.machines.detach(principal.machine, send)
      else if (transport) registry.gateway.detachDaemon(principal, transport)
    }
  }
  registry.openDaemonLinks.add(detach)
  ws.on('close', detach)
}

/** Parent-owned machine presence and update plane. */
export function wireMachineSocket(
  ws: GatewaySocket,
  registry: SessionRegistry,
  admission?: DaemonHandshakeAdmission,
): void {
  const credentialCurrent = registry.live.machines.credentialFence()
  let unregisterCredential: (() => void) | undefined
  let principal: MachinePrincipal | undefined
  let send: ((message: MachineSupervisorControlMessage) => void) | undefined
  const acceptor = createMachineSupervisorAcceptor({
    mode: registry.capabilities.mode,
    machines: registry.live.machines,
    connectionId: admission?.challenge?.connectionId ?? 'machine-' + nextDaemonConnectionId(),
  })
  if (admission?.challenge) {
    acceptor.challenged = true
    acceptor.challenge = admission.challenge
  }
  const sendEncoded = (message: unknown): void =>
    safeSendEncoded(
      ws,
      JSON.stringify(message),
      DAEMON_PLANE_LIVENESS.sendBufferLimitBytes,
      undefined,
      DAEMON_PLANE_LIVENESS.peer,
    )
  let resolved: HandshakeAcceptor | undefined
  // Settles once THIS socket's attach has landed in the supervisor map. The
  // handshake reply goes out before the attach completes, so a peer that answers
  // promptly has its first frame read while the map is still empty — and the
  // fence below would then close the sender that is about to become the holder.
  // Never rejects: the establish branch owns that failure.
  let attached: Promise<void> = Promise.resolve()
  // PRE-HANDSHAKE FRAMES ARE SERIALISED (POD-3788), the way `/daemon` has always
  // serialised them. Without this the listener is re-entered on the next frame
  // while the hello is still inside `prepareDaemonFrame`, and a parent whose
  // greeting and first report arrive in the same read has that report replayed
  // as though IT were the handshake: `ignored`, dropped, no log, and the machine
  // shows no services until the next report a minute later.
  //
  // The chain is also what makes `resolved` safe to assign below. Before it, the
  // assignment relied on `prepareDaemonFrame` happening to return no acceptor for
  // an `ignored` outcome — had it returned one, the report's throwaway probe
  // acceptor would have overwritten the hello's real one and pinned this socket to
  // an acceptor that never authenticated. Serialised, a second frame never enters
  // `prepareDaemonFrame` at all: `resolved` is already set and it goes through the
  // resolved acceptor, so the ordering does the work instead of the accident.
  let failed = false
  let pendingPreAuthFrames = 0
  let preAuthSerial = Promise.resolve()
  const receiveMachineMessage = async (raw: string | Buffer): Promise<void> => {
    if (failed) return
    if (recoveryTransportOnly(registry)) return
    if (principal !== undefined && resolved !== undefined)
      return receiveSupervisorMessage(principal, resolved, raw.toString())
    // Resolve the credential BEFORE the synchronous acceptor sees the frame.
    const prepared = resolved
      ? { acceptor: resolved, outcome: receiveDaemonFrame(resolved, raw.toString()) }
      : await prepareDaemonFrame(acceptor, raw.toString())
    if (failed) return
    resolved = prepared.acceptor ?? resolved
    const outcome = prepared.outcome
    if (principal === undefined) {
      if (outcome.kind === 'challenge') {
        sendEncoded(outcome.reply)
        return
      }
      if (outcome.kind === 'ignored' || outcome.kind === 'rejected') {
        failed = true
        if (outcome.kind === 'rejected') sendEncoded(outcome.reply)
        refuseHandshake(ws, admission)
        return
      }
      if (outcome.kind !== 'established') return
      // POD-3752: a parent incarnation this machine has already replaced does
      // not get to establish. Refused BEFORE the reply, so no frame of its is
      // ever admitted: an outgoing parent still sends `updateStatus`, and one
      // accepted from the wrong incarnation is execution proof for a grant the
      // successor is running. Closed WITHOUT a rejection frame, because the
      // refusal is temporary by design — the successor may still abort, and the
      // predecessor has to be dialling when it does. A close is what every
      // dialer, including one built before this fence existed, already retries.
      const machines = registry.live.machines
      if (machines.supervisorSuperseded(outcome.machineId, outcome.build ?? {})) {
        log.warn('refused a superseded supervisor hello', {
          machine: outcome.machineId,
          generation: supervisorGenerationOf(outcome.build),
          attached: machines.attachedSupervisorGeneration(outcome.machineId),
          appVersion: outcome.build?.appVersion,
        })
        ws.terminate()
        return
      }
      if (!credentialCurrent(outcome.principal.machine)) {
        failed = true
        ws.terminate()
        return
      }
      if (admission?.established() === false) {
        failed = true
        return
      }
      unregisterCredential = registry.live.machines.registerCredentialConnection(
        outcome.principal.machine,
        () => {
          failed = true
          ws.terminate()
        },
      )
      principal = outcome.principal
      ws.helloComplete?.()
      sendEncoded(outcome.reply)
      send = sendEncoded
      const attaching = registry.live.machines.attachSupervisor(
        outcome.machineId,
        send,
        outcome.build ?? {},
        outcome.offeredCaps,
      )
      // Published synchronously with the principal above, so a frame read during
      // the attach cannot see one without the other.
      attached = attaching.then(
        () => undefined,
        () => undefined,
      )
      await attaching
      // Supervisor-only desktops have no daemon attach to wake standing catch-up.
      // Publish only after the authenticated build and live sender are installed.
      if (!recoveryTransportOnly(registry))
        registry.bus.emit('machine.connected', { machineId: outcome.machineId })
      return
    }
    if (outcome.kind === 'rejected') {
      sendEncoded(outcome.reply)
      return
    }
    if (outcome.kind !== 'deliver') return
    let decoded: unknown
    try {
      decoded = JSON.parse(outcome.raw)
    } catch (error) {
      warnDroppedFrame('machine', error)
      return
    }
    return handleSupervisorMessage(principal, decoded)
  }
  /** A frame after the handshake: its text parsed once (POD-8714). */
  const receiveSupervisorMessage = async (
    principal: MachinePrincipal,
    acceptor: HandshakeAcceptor,
    raw: string,
  ): Promise<void> => {
    const routed = receiveEstablishedDaemonFrame(acceptor, raw)
    if (routed.kind === 'rejected') {
      sendEncoded(routed.reply)
      return
    }
    if (routed.kind === 'ignored') return
    if (routed.kind === 'malformed') {
      warnDroppedFrame('machine', routed.error)
      return
    }
    return handleSupervisorMessage(principal, routed.decoded)
  }
  const handleSupervisorMessage = async (
    principal: MachinePrincipal,
    decoded: unknown,
  ): Promise<void> => {
    // Wait for this socket's own attach before asking who holds the slot, so the
    // question is never put while the answer is still being written.
    await attached
    // POD-3782: RE-FENCE THE MESSAGE PATH. The attach fence (POD-3752) decides
    // which incarnation may establish and says nothing about a socket that
    // established while it WAS the newest and is still open when its successor
    // takes the slot. That happens by construction on a mixed fleet, where the
    // outgoing parent's build has no cede (POD-3765) to keep it off the wire,
    // and whenever a parent dies mid-handover. Both frames below are wrong from
    // the wrong sender: `recordSupervisorReport` stamps the caller's services
    // onto the ATTACHED supervisor's build, and an accepted `updateStatus` is
    // execution proof for a grant the successor is running.
    //
    // Asked as socket identity against the map, which is the one question
    // `detachSupervisor` already asks, so there is a single notion of holding
    // the slot rather than two that can drift.
    //
    // CLOSED, NOT DROPPED, and for the reason POD-3752 chose a close over a
    // rejection frame: the refusal is temporary by design, and a predecessor
    // whose successor aborts is the one that has to be there. A dropped frame
    // leaves that parent reporting into a void on a socket it still believes
    // in, with nothing to tell it otherwise — the machine goes stale and stays
    // stale, which is the failure this epic exists to remove. A close is what
    // every dialer already retries, and a redial re-asks the attach fence:
    // refused again while the successor holds the slot, admitted once it is
    // gone. Terminated rather than closed politely for the same reason the
    // superseded hello is: this sender must not go on speaking meanwhile.
    if (!send || !registry.live.machines.supervisorHolds(principal.machine, send)) {
      log.warn('closed a supervisor socket that no longer holds the machine slot', {
        machine: principal.machine,
      })
      ws.terminate()
      return
    }
    try {
      const message = MachineSupervisorMessage.parse(decoded)
      if (message.type === 'updateSpaceResult') {
        registry.live.machines.recordUpdateSpaceResult(principal.machine, message)
      } else if (message.type === 'machineReport') {
        await registry.live.machines.recordSupervisorReport(
          principal.machine,
          { ...message.services, ...(message.topology ? { topology: message.topology } : {}) },
          new Date().toISOString(),
        )
      } else {
        await registry.live.updates.onStatus(principal.machine, message)
        if (message.state === 'current' && !message.grantId)
          await registry.live.updates.convergeHostedDaemon(principal.machine)
        if (!recoveryTransportOnly(registry))
          await registry.live.updateFleetBridge?.onFleetChanged()
      }
    } catch (error) {
      warnDroppedFrame('machine', error)
    }
  }
  ws.on('message', (raw) => {
    // A recovery-only server holds no supervisor and does nothing with this
    // plane, so it queues nothing — and must therefore bound nothing. Read here
    // as well as at the drain, because the fence can close after a frame queued.
    if (recoveryTransportOnly(registry)) return
    if (principal !== undefined || failed) return receiveMachineMessage(raw)
    // The queue is what makes the report survive, so the queue is bounded: an
    // unauthenticated peer must not be able to make the server hold frames for it
    // without limit. Terminated rather than dropped, for the reason every other
    // refusal on this socket terminates — a close is what every dialer already
    // retries, and a redial re-asks the handshake.
    if (pendingPreAuthFrames > MAX_QUEUED_PREAUTH_FRAMES) {
      failed = true
      ws.terminate()
      return
    }
    pendingPreAuthFrames += 1
    preAuthSerial = preAuthSerial
      .then(() => receiveMachineMessage(raw))
      .catch((error: unknown) => {
        if (failed) return
        failed = true
        log.warn('terminated a supervisor connection after credential preparation failed', {
          err: error,
        })
        ws.terminate()
      })
      .finally(() => {
        pendingPreAuthFrames -= 1
      })
    return preAuthSerial
  })
  let detached = false
  const detach = async (close?: SocketClose): Promise<void> => {
    if (detached) return
    detached = true
    failed = true
    registry.openDaemonLinks.delete(detach)
    unregisterCredential?.()
    if (!principal || !send) return
    const machineId = principal.machine
    try {
      // AWAITED: detachSupervisor is async, and a promise in this condition is
      // always truthy -- the disconnect would be announced for a socket that was
      // already replaced, which is exactly what the comment below rules out.
      const current = await registry.live.machines.detachSupervisor(machineId, send)
      // Every supervisor close leaves a line (POD-7994); a replaced socket is named too.
      const fields = { machineId, current, code: close?.code, reason: close?.reason || undefined }
      if (close?.heartbeat) {
        log.warn('the heartbeat ended a supervisor connection that stopped answering pings', fields)
      } else {
        log.info('supervisor detached', fields)
      }
      // A replaced socket closing is not a new lifecycle transition.
      if (current && !recoveryTransportOnly(registry))
        registry.bus.emit('machine.disconnected', { machineId })
    } catch (error) {
      warnDroppedFrame('machine', error)
    }
  }
  registry.openDaemonLinks.add(detach)
  ws.on('close', detach)
}
