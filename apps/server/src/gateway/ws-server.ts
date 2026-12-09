/**
 * Bun-native WebSocket upgrade boundary.
 *
 * Bun intercepts `ws`, but its compatibility WebSocketServer does not negotiate
 * permessage-deflate. This boundary therefore uses Bun.serve's native server
 * sockets and adapts them to the small evented socket interface used by the
 * gateway's already-tested client and daemon protocol layers.
 */

import { createLogger } from '@podium/logger'
import type { ServerReadiness, UserId, UserRole, WorkspaceId } from '@podium/model'
import { type PeerHelloRejected, SIGN_IN_ENDED_CLOSE } from '@podium/protocol'
import { measureTask } from '@podium/runtime/task-attribution'
import {
  type DesktopStreamSocket,
  type DesktopStreamTransport,
  isDesktopViewPath,
} from '../modules/desktop/stream-transport'

export {
  HTTP_IDLE_TIMEOUT_S,
  NATIVE_BACKPRESSURE_LIMIT_BYTES,
  NativeGatewaySocket,
  type NativeServeOptions,
  type NativeServer,
  type NativeServerWebSocket,
  type NativeWebSocketHandler,
  serveNative,
} from './native-socket'

import type { SessionRegistry } from '../relay'
import { routedPath } from '../workspace-edge'
import { wireClientSocket } from './client-socket'
import {
  admitClientUpgrade,
  bindingOf,
  DAEMON_WIRE_SUPPORT,
  type HeldRole,
  isAllowedWsOrigin,
  originRefusal,
  outdatedClientRejection,
  type WsClientPrincipal,
  type WsClientRefusal,
  type WsWorkspaceBinding,
  wireVersionRefusal,
} from './client-upgrade'
import {
  ACCEPT_PLAIN_DAEMON_LINKS,
  type DaemonLinkFacts,
  PLAIN_DAEMON_LINK_REFUSAL,
} from './daemon-link-kind'
import { wireDaemonSocket, wireMachineSocket } from './daemon-socket'
import {
  NATIVE_BACKPRESSURE_LIMIT_BYTES,
  NativeGatewaySocket,
  type NativeServer,
  type NativeWebSocketHandler,
} from './native-socket'
import {
  CLIENT_PLANE_LIVENESS,
  DAEMON_PLANE_LIVENESS,
  type HeartbeatSocket,
  type SweepTimers,
} from './plane-liveness'
import { WS_MAX_PAYLOAD_BYTES } from './ws-send'

const log = createLogger('server:gateway:ws')

export interface WsHandle {
  handleRequest(
    request: Request,
    server: NativeServer<SocketData>,
  ): Promise<Response | null | undefined>
  websocket: NativeWebSocketHandler<SocketData>
  revokeClientCredential(credentialId: string): void
  /**
   * Run the heartbeat's check of every socket of this member now, instead of at the next
   * heartbeat: their sign-ins may have ended on another process (POD-7288). A socket that no
   * longer holds closes as it would at a heartbeat.
   */
  recheckMember(userId: UserId): void
  close(): Promise<void>
}

// The socket principal's shapes and the Origin check live with the client app's upgrade
// (`client-upgrade.ts`, POD-7766), which the Sync process shares; their names stay here too.
import type { OriginVerdict } from './client-upgrade'

export {
  type HeldRole,
  isAllowedWsOrigin,
  type OriginVerdict,
  type WsClientPrincipal,
  type WsClientRefusal,
  type WsWorkspaceBinding,
  wsOriginVerdict,
} from './client-upgrade'

export interface WsAuthOptions {
  /**
   * THE WORKSPACE EDGE FOR SOCKETS (POD-7309): every upgrade of /client,
   * /daemon and /machine is bound to one workspace before anything else reads
   * it. A socket bound to a workspace other than this registry's is refused:
   * its machine rows, members and sessions are another workspace's.
   *
   * REQUIRED (POD-7558): a socket's binding is the workspace its relayed
   * agent commands are stamped with, so a composition cannot leave it out and
   * serve sockets bound to nothing.
   */
  bindWorkspace: (request: Request) => Promise<WsWorkspaceBinding>
  readinessForClient?: () => ServerReadiness
  authorizeClient?: (request: Request) => boolean
  userForClient?: (request: Request) => UserId | undefined
  roleForClient?: (request: Request) => UserRole | undefined
  principalForClient?: (
    request: Request,
  ) =>
    | WsClientPrincipal
    | WsClientRefusal
    | undefined
    | Promise<WsClientPrincipal | WsClientRefusal | undefined>
}

/** A socket's validity fails closed if its heartbeat refresh is older than two ticks. */
export const CLIENT_CREDENTIAL_VALIDITY_MAX_AGE_MS = CLIENT_PLANE_LIVENESS.heartbeatIntervalMs * 2

export interface WsTransportDeps {
  desktopStreams?: DesktopStreamTransport
  timers?: SweepTimers
  /** Test seam for {@link OUTDATED_CLIENT_LINGER_MS}. */
  outdatedClientLingerMs?: number
  /**
   * The facts of a daemon's upgrade request, read the way sign-in reads them
   * (its peer address and the trusted proxy hops are the server's). Absent: no
   * link is recorded, so no daemon is judged safe for credentials.
   */
  daemonLink?: (request: Request) => DaemonLinkFacts
  /** Tests only: the removal-date switch below, flipped. */
  acceptPlainDaemonLinks?: boolean
  /** Exact origins from `allowedOrigins` that may open a browser socket. */
  allowedOrigins?: ReadonlySet<string>
  /**
   * Told about every upgrade refused on its Origin. The 403 is otherwise
   * indistinguishable from every other reason a socket did not open, and a
   * deployment whose allow-list is wrong has nothing to read.
   */
  now?: () => number
  onOriginRefused?: (info: {
    origin: string | undefined
    host: string | undefined
    reason: Exclude<OriginVerdict, 'allowed'>
  }) => void
}

/** A client socket's entitlement, as the heartbeat last checked it. */
interface PrincipalValidity {
  maintain: (current: HeldRole) => Promise<boolean>
  readonly userId: UserId | undefined
  /** The role the socket's connection holds now; its admitted role until registered. */
  role: () => UserRole
  refreshedAt: number
  pending: boolean
  /** A recheck asked for while a check ran: run one more when it ends. */
  again: boolean
  valid: boolean
}

interface SocketData {
  kind: 'client' | 'daemon' | 'machine' | 'desktop'
  url: string
  /** The workspace the upgrade was bound to; the registry's own. */
  workspaceId: WorkspaceId
  /** How a daemon's request reached the server (credential management §8). */
  link?: DaemonLinkFacts
  userId?: UserId
  userRole?: UserRole
  credentialId?: string
  maintain?: (current: HeldRole) => Promise<boolean>
  socket?: NativeGatewaySocket
  stream?: DesktopStreamSocket
  /** A client below the minimum wire version: sent this frame, then closed. */
  outdated?: PeerHelloRejected
  /** The pending close of an outdated client's socket. */
  outdatedClose?: ReturnType<typeof setTimeout>
}

/** Close code for a client socket refused as too old (policy violation). */
const OUTDATED_CLIENT_CLOSE = { code: 1008, reason: 'client wire version too old' } as const
/**
 * How long an outdated client's socket stays open after its one frame
 * (POD-7877). Closing in the same tick as the upgrade lost the frame on the
 * 0.4.0 lab run: behind the tunnel, every 0.3.1 tab saw the handshake succeed
 * and then a 1006 close with no frame, 24 times, and never reloaded. Left
 * open, the frame arrives, the tab re-checks /version and reloads, which
 * closes the socket from its side well before this.
 */
export const OUTDATED_CLIENT_LINGER_MS = 30_000

/**
 * Build the native handler before Bun.serve starts. Per-message deflate is
 * negotiated once, while each send decides whether its frame is worth
 * compressing. The 3 KiB settings are Bun's smallest selectable compressor
 * and decompressor memory modes.
 */
export function attachWebSockets(
  registry: SessionRegistry,
  auth: WsAuthOptions,
  deps: WsTransportDeps = {},
): WsHandle {
  const clients = new Set<NativeGatewaySocket>()
  const daemons = new Set<NativeGatewaySocket>()
  const aliveClients = new WeakSet<HeartbeatSocket>()
  const aliveDaemons = new WeakSet<HeartbeatSocket>()
  /** Machine-plane sockets the heartbeat sweep terminated; their close says so. */
  const reapedDaemons = new WeakSet<HeartbeatSocket>()
  const principalValidity = new Map<NativeGatewaySocket, PrincipalValidity>()
  const clientsByCredential = new Map<string, Set<NativeGatewaySocket>>()
  const now = deps.now ?? Date.now
  const checkPrincipal = (socket: NativeGatewaySocket, state: PrincipalValidity): void => {
    // A hung provider cannot keep a socket alive indefinitely or queue more work.
    if (!state.valid || now() - state.refreshedAt > CLIENT_CREDENTIAL_VALIDITY_MAX_AGE_MS) {
      state.valid = false
      socket.terminate()
      return
    }
    if (state.pending) return
    state.pending = true
    void Promise.resolve()
      .then(() => state.maintain({ role: state.role() }))
      .then(
        (valid) => {
          if (principalValidity.get(socket) !== state || !state.valid) return
          state.valid = valid === true
          state.refreshedAt = now()
          if (!state.valid) socket.terminate()
        },
        () => {
          if (principalValidity.get(socket) !== state) return
          state.valid = false
          socket.terminate()
        },
      )
      .finally(() => {
        state.pending = false
        if (state.again && principalValidity.get(socket) === state) {
          state.again = false
          checkPrincipal(socket, state)
        }
      })
  }
  const maintainClientPrincipals = (): void => {
    for (const [socket, state] of principalValidity) checkPrincipal(socket, state)
  }
  const recheckMember = (userId: UserId): void => {
    for (const [socket, state] of principalValidity) {
      if (state.userId !== userId) continue
      // A check that started before the sign-in ended may still answer yes: ask again after it.
      if (state.pending) state.again = true
      else checkPrincipal(socket, state)
    }
  }

  const websocket: NativeWebSocketHandler<SocketData> = {
    data: {} as SocketData,
    perMessageDeflate: { compress: '3KB', decompress: '3KB' },
    maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
    // THE NATIVE LIMIT SITS ABOVE THE APPLICATION MARK, BY ONE FRAME (POD-3931).
    // The sender pauses on `-1` and whenever Bun's buffer is at the plane's
    // 16 MB mark, so its buffer can exceed the mark by at most one frame. Bun
    // returns 0 — and DROPS the frame — once its buffer passes this limit, so
    // the limit must leave room for that one frame or ordinary backpressure
    // reads as a fatal overflow. This is a safety net, not the mechanism.
    backpressureLimit: NATIVE_BACKPRESSURE_LIMIT_BYTES,
    closeOnBackpressureLimit: false,
    idleTimeout: 0,
    sendPings: false,
    open(native) {
      if (native.data.outdated) {
        // Never registered as a client: no listener, no heartbeat, no data. Its
        // input is ignored (`message` finds no socket). Not closed at once: a
        // proxy in front can drop the frame of a connection the origin ends in
        // the same tick as the upgrade (see OUTDATED_CLIENT_LINGER_MS).
        native.sendText(JSON.stringify(native.data.outdated))
        const timer = setTimeout(
          () => native.close(OUTDATED_CLIENT_CLOSE.code, OUTDATED_CLIENT_CLOSE.reason),
          deps.outdatedClientLingerMs ?? OUTDATED_CLIENT_LINGER_MS,
        )
        ;(timer as { unref?: () => void }).unref?.()
        native.data.outdatedClose = timer
        return
      }
      const socket = new NativeGatewaySocket(native)
      native.data.socket = socket
      if (native.data.kind === 'daemon' || native.data.kind === 'machine') {
        daemons.add(socket)
        aliveDaemons.add(socket)
        if (native.data.kind === 'machine') wireMachineSocket(socket, registry)
        else wireDaemonSocket(socket, registry, native.data.workspaceId, native.data.link)
        return
      }
      clients.add(socket)
      const admittedRole = native.data.userRole
      let connId: string | undefined
      // A desktop media socket (POD-7526) holds no role: its check is the stream's own,
      // which reads none, so it is held to the heartbeat without one.
      const streamCheck = native.data.stream !== undefined
      if (native.data.maintain && (admittedRole !== undefined || streamCheck)) {
        principalValidity.set(socket, {
          maintain: native.data.maintain,
          userId: native.data.userId,
          role: () =>
            (connId === undefined
              ? undefined
              : registry.clientGateway.registry.get(connId)?.principal.role) ??
            admittedRole ??
            'member',
          refreshedAt: now(),
          pending: false,
          again: false,
          valid: true,
        })
      }
      if (native.data.credentialId) {
        const current = clientsByCredential.get(native.data.credentialId)
        if (current) current.add(socket)
        else clientsByCredential.set(native.data.credentialId, new Set([socket]))
      }
      aliveClients.add(socket)
      if (native.data.stream) {
        native.data.stream.open(socket)
        return
      }
      const id = wireClientSocket(socket, native.data.url, registry, {
        userId: native.data.userId,
        userRole: native.data.userRole,
      })
      connId = id
      if (id === undefined) {
        clients.delete(socket)
        principalValidity.delete(socket)
        if (native.data.credentialId) {
          const current = clientsByCredential.get(native.data.credentialId)
          current?.delete(socket)
          if (current?.size === 0) clientsByCredential.delete(native.data.credentialId)
        }
      }
    },
    message(native, message) {
      // THE I/O-COMPLETION SEAM [POD-1931]. Every inbound frame's handling runs
      // synchronously under this call, and it reaches JS without passing through
      // any scheduler — so neither the statement counters nor the patched timers
      // could see it. Measured before this line existed: 62% of blocked event
      // loop was own-CPU that no instrument could name, and this is the only
      // door that much CPU can come through. Split client from daemon because
      // they carry completely different traffic (RPC vs PTY frames) and the
      // answer "which one" is the first thing the number has to settle.
      measureTask(`ws.message.${native.data.kind ?? 'unknown'}`, () =>
        native.data.socket?.emit('message', message),
      )
    },
    drain(native) {
      native.data.socket?.emit('drain')
    },
    pong(native) {
      const socket = native.data.socket
      if (!socket) return
      if (native.data.kind === 'daemon' || native.data.kind === 'machine') {
        aliveDaemons.add(socket)
      } else {
        aliveClients.add(socket)
      }
      socket.emit('pong')
    },
    close(native, code, reason) {
      if (native.data.outdatedClose !== undefined) clearTimeout(native.data.outdatedClose)
      const socket = native.data.socket
      if (!socket) return
      clients.delete(socket)
      principalValidity.delete(socket)
      daemons.delete(socket)
      if (native.data.credentialId) {
        const current = clientsByCredential.get(native.data.credentialId)
        current?.delete(socket)
        if (current?.size === 0) clientsByCredential.delete(native.data.credentialId)
      }
      socket.emit('close', { code, reason, heartbeat: reapedDaemons.has(socket) })
    },
  }

  const clientHeartbeat = CLIENT_PLANE_LIVENESS.startHeartbeat(
    clients,
    aliveClients,
    deps.timers,
    maintainClientPrincipals,
  )
  const daemonHeartbeat = DAEMON_PLANE_LIVENESS.startHeartbeat(
    daemons,
    aliveDaemons,
    deps.timers,
    undefined,
    (socket) => reapedDaemons.add(socket),
  )

  return {
    websocket,
    async handleRequest(request, server) {
      const url = new URL(request.url)
      // The decoded path, as the workspace edge and Hono read it, so the
      // socket paths and the edge's rows cannot disagree (POD-7309).
      const pathname = routedPath(request)
      if (
        deps.desktopStreams &&
        request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
        (pathname.startsWith('/desktop-stream/') || pathname === '/desktop-stream/attach')
      ) {
        if (
          !(isDesktopViewPath(pathname) && request.headers.get('origin') === 'null') &&
          !isAllowedWsOrigin(
            request.headers.get('origin'),
            request.headers.get('host'),
            deps.allowedOrigins,
          )
        )
          return new Response('Forbidden', { status: 403 })
        const binding = await auth.bindWorkspace(request)
        if ('refused' in binding)
          return new Response('Not Found', { status: binding.refused.status })
        if (binding.workspaceId !== registry.sessionStore.workspaceId)
          return new Response('Not Found', { status: 404 })
        const stream = await deps.desktopStreams.upgrade(request, pathname)
        if (stream instanceof Response) return stream
        if (!stream) return new Response('Not Found', { status: 404 })
        const data: SocketData = {
          kind: 'desktop',
          url: request.url,
          workspaceId: binding.workspaceId,
          stream,
          maintain: stream.maintain,
          ...(stream.credentialId ? { credentialId: stream.credentialId } : {}),
        }
        if (!server.upgrade(request, { data }))
          return new Response('WebSocket upgrade failed', { status: 400 })
        return undefined
      }
      if (pathname !== '/client' && pathname !== '/daemon' && pathname !== '/machine') return null

      let data: SocketData
      if (pathname === '/client') {
        // A CLIENT TOO OLD FOR THIS SERVER IS TOLD SO ON AN OPEN SOCKET (POD-7841).
        // A browser never sees a 426: the page only learns the socket failed and
        // keeps dialling. A tab left open across an update then runs on with a
        // dead panel. The rejection is sent as the socket's only frame, before
        // any credential is read, and the socket is closed. A build that cannot
        // read the frame counts it as a refused frame. That makes it re-check
        // `/version` and reload onto the served build (0.3.1: `recoverFromWireSkew`).
        const outdated = outdatedClientRejection(url)
        if (outdated) {
          const origin = originRefusal(request, deps)
          if (origin) return origin
          const binding = await bindingOf(
            request,
            auth.bindWorkspace,
            (workspaceId) => workspaceId === registry.sessionStore.workspaceId,
          )
          if ('refused' in binding) return binding.refused
          const outdatedData: SocketData = {
            kind: 'client',
            url: request.url,
            workspaceId: binding.workspaceId,
            outdated,
          }
          return server.upgrade(request, { data: outdatedData })
            ? undefined
            : new Response('WebSocket upgrade failed', { status: 400 })
        }
        // THE CLIENT APP'S CHECKS, SHARED WITH THE SYNC PROCESS'S `/feed` (POD-7766).
        const answer = await admitClientUpgrade(request, url, {
          ...(deps.allowedOrigins ? { allowedOrigins: deps.allowedOrigins } : {}),
          ...(deps.onOriginRefused ? { onOriginRefused: deps.onOriginRefused } : {}),
          bindWorkspace: auth.bindWorkspace,
          // Bound before the credential is read: a client's member is checked against this
          // registry's memberships, so the registry must be the bound workspace's.
          serves: (workspaceId) => workspaceId === registry.sessionStore.workspaceId,
          readiness: () => auth.readinessForClient?.(),
          ...(auth.principalForClient
            ? { principalForClient: (request) => auth.principalForClient?.(request) }
            : {}),
          ...(auth.authorizeClient ? { authorizeClient: auth.authorizeClient } : {}),
          ...(auth.userForClient ? { userForClient: auth.userForClient } : {}),
          ...(auth.roleForClient ? { roleForClient: auth.roleForClient } : {}),
        })
        if ('refused' in answer) return answer.refused
        const admitted = answer.admitted
        data = {
          kind: 'client',
          url: request.url,
          workspaceId: admitted.workspaceId,
          userId: admitted.userId,
          userRole: admitted.userRole,
          ...(admitted.maintain ? { maintain: admitted.maintain } : {}),
          ...(admitted.credentialId ? { credentialId: admitted.credentialId } : {}),
        }
      } else {
        const version = wireVersionRefusal(url, DAEMON_WIRE_SUPPORT)
        if (version) return version
        const origin = originRefusal(request, deps)
        if (origin) return origin
        // Bound before the credential is read: a daemon's handshake is checked against this
        // registry's machine rows, so the registry must be the bound workspace's.
        const binding = await bindingOf(
          request,
          auth.bindWorkspace,
          (workspaceId) => workspaceId === registry.sessionStore.workspaceId,
        )
        if ('refused' in binding) return binding.refused
        const workspaceId = binding.workspaceId
        const link = deps.daemonLink?.(request)
        // Judged with the bound workspace's trusted networks as they are now.
        if (link !== undefined && (await registry.daemonLinks.kindOf(link)) === 'plain') {
          // LEGACY(remove-after: 2027-02): accepts a plain ws daemon connection from another computer so local-network installs survive the upgrade; removing it refuses such a daemon at connect
          const accepted = deps.acceptPlainDaemonLinks ?? ACCEPT_PLAIN_DAEMON_LINKS
          if (!accepted) {
            return new Response(PLAIN_DAEMON_LINK_REFUSAL, {
              status: 403,
              headers: { connection: 'close', 'content-type': 'text/plain; charset=utf-8' },
            })
          }
          log.warn('accepted a daemon connection that is not encrypted', {
            path: pathname,
            clientAddress: link.clientAddress,
          })
        }
        data = {
          kind: pathname === '/machine' ? 'machine' : 'daemon',
          url: request.url,
          workspaceId,
          ...(link !== undefined ? { link } : {}),
        }
      }

      return server.upgrade(request, { data })
        ? undefined
        : new Response('WebSocket upgrade failed', { status: 400 })
    },
    recheckMember,
    revokeClientCredential(credentialId) {
      const sockets = clientsByCredential.get(credentialId)
      if (!sockets) return
      // The client reads the code to say "signed out on this device".
      const { code, reason } = SIGN_IN_ENDED_CLOSE.signedOut
      for (const socket of sockets) socket.end(code, reason)
      clientsByCredential.delete(credentialId)
    },
    async close() {
      deps.desktopStreams?.dispose()
      clientHeartbeat.stop()
      daemonHeartbeat.stop()
      for (const socket of clients) socket.terminate()
      for (const socket of daemons) socket.terminate()
      clients.clear()
      daemons.clear()
      clientsByCredential.clear()
      principalValidity.clear()
    },
  }
}
