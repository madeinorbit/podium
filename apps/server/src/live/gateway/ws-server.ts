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
import {
  type MachineChallenge,
  type PeerHelloRejected,
  SIGN_IN_ENDED_CLOSE,
  WORKSPACE_CONNECTION_LIMIT_CLOSE,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MACHINE_LIMIT_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_RATE_LIMITED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import { measureTask } from '@podium/runtime/task-attribution'
import {
  type DesktopStreamSocket,
  type DesktopStreamTransport,
  isDesktopViewPath,
} from '../../modules/desktop/stream-transport'

export {
  HTTP_IDLE_TIMEOUT_S,
  NATIVE_BACKPRESSURE_LIMIT_BYTES,
  NativeGatewaySocket,
  type NativeServeOptions,
  type NativeServer,
  type NativeServerWebSocket,
  type NativeWebSocketHandler,
  serveNative,
} from '../../gateway/native-socket'

import { ClientRateGuard } from '../../gateway/client-rate-guard'
import {
  admitClientUpgrade,
  bindingOf,
  CLIENT_WIRE_SUPPORT,
  daemonWireSupportForMode,
  type HeldRole,
  isAllowedWsOrigin,
  jsonRefusal,
  originRefusal,
  outdatedClientRejection,
  type WsClientPrincipal,
  type WsClientRefusal,
  type WsWorkspaceBinding,
  wireVersionRefusal,
} from '../../gateway/client-upgrade'
import { admitDaemonFrame, createDaemonAdmissionProof } from '../../gateway/daemon-admission'
import { DaemonFrameMeter } from '../../gateway/daemon-frame-meter'
import {
  ACCEPT_PLAIN_DAEMON_LINKS,
  type DaemonLinkFacts,
  daemonLinkKind,
  PLAIN_DAEMON_LINK_REFUSAL,
} from '../../gateway/daemon-link-kind'
import type { MachineAuthenticator } from '../../gateway/machine-directory'
import {
  NATIVE_BACKPRESSURE_LIMIT_BYTES,
  NativeGatewaySocket,
  type NativeServer,
  type NativeServerWebSocket,
  type NativeWebSocketHandler,
} from '../../gateway/native-socket'
import {
  createDaemonAcceptor,
  type PreparedDaemonAcceptor,
  prepareDaemonFrame,
} from '../../gateway/peer-handshake'
import { PendingDaemonAdmissions } from '../../gateway/pending-daemon-admissions'
import {
  CLIENT_PLANE_LIVENESS,
  DAEMON_PLANE_LIVENESS,
  type HeartbeatSocket,
  type SweepTimers,
} from '../../gateway/plane-liveness'
import { DAEMON_MESSAGE_BYTES, refuseOversizedMessage } from '../../gateway/socket-limits'
import {
  type ConnectGate,
  helloPredatesDirectory,
  tokenlessClientRejection,
} from '../../live-directory/connect-token'
import { runWithQueryRoute } from '../../store/executor/query-tags'
import { measureWorkspaceLoop, recordWorkspaceEntry } from '../../workspace-activity'
import type { DataComposition } from '../../workspace-composition'
import { routedPath } from '../../workspace-edge'
import {
  type HeldElsewhere,
  type HoldReason,
  HostRefusal,
  type WorkspaceHold,
  type WorkspaceHost,
} from '../../workspace-host'
import { runInWorkspaceLog } from '../../workspace-log-context'
import { workspaceRates } from '../../workspace-rates'
import { clearLiveTimer, type LiveTimer, liveTimeout } from '../live-census'
import type { LiveComposition } from '../live-composition'
import { wireClientSocket } from './client-socket'
import { MAX_QUEUED_PREAUTH_FRAMES, wireDaemonSocket, wireMachineSocket } from './daemon-socket'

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
  recheckMember(workspaceId: WorkspaceId, userId: UserId): void
  /** Sockets closed since start for a limit of their workspace (POD-8093), by close reason. */
  limitCloses(): Readonly<
    Record<
      'workspace_connection_limit' | 'workspace_machine_limit' | 'workspace_rate_limited',
      number
    >
  >
  close(): Promise<void>
}

// The socket principal's shapes and the Origin check live with the client app's upgrade
// (`client-upgrade.ts`, POD-7766), which the Sync process shares; their names stay here too.
import type { OriginVerdict } from '../../gateway/client-upgrade'
import type { ServerMode } from '../../server-mode'

export {
  type HeldRole,
  isAllowedWsOrigin,
  type OriginVerdict,
  type WsClientPrincipal,
  type WsClientRefusal,
  type WsWorkspaceBinding,
  wsOriginVerdict,
} from '../../gateway/client-upgrade'

export interface WsAuthOptions {
  /**
   * THE WORKSPACE EDGE FOR SOCKETS (POD-7309): every upgrade of /client,
   * /daemon and /machine is bound to one workspace before anything else reads
   * it; its holds are that workspace's compositions (POD-8102).
   *
   * REQUIRED (POD-7558): a socket's binding is the workspace its relayed
   * agent commands are stamped with, so a composition cannot leave it out and
   * serve sockets bound to nothing.
   */
  bindWorkspace: (request: Request) => Promise<WsWorkspaceBinding>
  /**
   * End the edge's `request` hold of an upgrade (POD-8102): the socket plane takes its own
   * holds first. `linger: false` for an upgrade that admitted nobody.
   */
  releaseBinding?: (request: Request, options?: { linger?: boolean }) => void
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

export { CLIENT_CREDENTIAL_VALIDITY_MAX_AGE_MS } from '../../gateway/workspace-sockets'

export interface WsTransportDeps {
  mode?: ServerMode
  /** The installation named by a daemon's challenge, before any live composition is held. */
  installationId?: string
  /** Matching deployment bootstrap advertised to incompatible daemons. */
  /**
   * THE CONNECT TOKEN'S CHECK (POD-9106, `live-directory/connect-token.ts`): the first check of
   * every live dial, before its workspace is bound or loaded. Absent: no token is read.
   */
  connectGate?: ConnectGate
  daemonInstallerUrl?: string
  /** The desktop stream of a live composition (registry state: one transport per composition). */
  desktopStreamsOf?: (live: LiveComposition) => DesktopStreamTransport | undefined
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
  /**
   * THE FAILED-ADMISSION COUNTS (POD-8093, admission-refusals.ts), hosted only: told of every
   * client upgrade refused for its credential or membership and every daemon first frame
   * refused for its credential or pairing code.
   */
  admission?: {
    record(request: Request, workspaceId: WorkspaceId): void
    /** The same trusted caller key as the failed-admission guard. */
    addressOf?(request: Request): string
  }
  /**
   * THE LIMITS PER WORKSPACE (POD-8093): open `/client` sockets and daemon links in this process.
   * Not applied to a workspace held permanently. Absent: none.
   */
  limits?: { readonly clientSockets: number; readonly daemonLinks: number }
  /**
   * The authenticator of a suspended or deleted workspace's machine links (POD-8491,
   * gateway/suspended-machine-proof.ts): proves a machine's key on its one row, loads nothing.
   * Without it such a link is answered as an unknown workspace is.
   */
  suspendedMachines?: (workspaceId: WorkspaceId) => MachineAuthenticator
  /**
   * THE OWNERSHIP RE-CHECK (POD-8469, `live/ownership-recheck.ts`), machine processes with the
   * holder check only: told every frame's wall time, and asked before every frame whether a
   * stall made a re-read of the live holders due. Frames wait for it in arrival order.
   */
  ownershipRecheck?: {
    noteFrame(wallMs: number): void
    gate(): Promise<void> | undefined
  }
  /**
   * A self-hosted server's machine child (POD-8168): every socket arrives through its parent's
   * pipe (`gateway/child-pipe.ts`) on a private listener. Its one peer compresses for the client
   * leg, so this one compresses nothing, and a socket reads the client leg's pressure from the
   * pipe's pressure frames.
   */
  piped?: boolean
}

/** The process's two hosts, as the socket plane reads them (POD-8102). */
export interface SocketHosts {
  readonly data: Pick<WorkspaceHost<DataComposition>, 'acquire'>
  readonly live: Pick<
    WorkspaceHost<LiveComposition>,
    'acquire' | 'loaded' | 'loadedIds' | 'permanent'
  >
}

interface SocketData {
  kind: 'client' | 'daemon' | 'machine' | 'desktop'
  url: string
  /** The workspace the upgrade was bound to. */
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
  /** A client whose workspace another process holds live (POD-8180): closed at once with 4504. */
  heldElsewhere?: HeldElsewhere
  /**
   * A client accepted only to be closed at once (POD-8093): its workspace's socket limit
   * (4429), or its live load still running past the caller's wait (4503).
   */
  closeAtOpen?: { readonly code: number; readonly reason: string }
  /** Records a refused daemon hello or key proof for its caller (POD-8093). */
  recordRefusal?: () => void
  /** A separate reservation held through the full handshake, including key proof. */
  releasePending?: () => void
  /** The pending close of an outdated client's socket. */
  outdatedClose?: LiveTimer
  /** The socket's hold on its workspace's data composition (POD-8102). */
  dataHold?: WorkspaceHold<DataComposition>
  /** Its hold on the live composition, once admitted. */
  liveHold?: WorkspaceHold<LiveComposition>
  /** Frames wait in order through the hello and key proof; undefined once wired. */
  admission?: {
    queued: (string | Buffer)[]
    checking: boolean
    proof: PreparedDaemonAcceptor
  }
  /**
   * LEGACY(remove-after: 2027-06): a self-hosted daemon link that dialed without a connect token
   * (POD-9106): its hello must offer a wire version from before the live directory.
   */
  legacyTokenless?: true
  /**
   * An admitted daemon link's frame rate (POD-8459): frames past it wait here, in order. Absent
   * for a workspace held permanently.
   */
  meter?: DaemonFrameMeter
  /**
   * A machine link to a suspended or deleted workspace (POD-8491): no composition holds it. Its
   * handshake runs as far as the key proof, verify-only; a proven machine is closed with
   * `close`. At most the hello and its proof are read; it holds a pending reservation.
   */
  suspended?: {
    readonly close: { readonly code: number; readonly reason: string }
    readonly proof: PreparedDaemonAcceptor
    frames: number
    chain: Promise<void>
  }
  closed?: boolean
}

/** Close code for a client socket refused as too old (policy violation). */
const OUTDATED_CLIENT_CLOSE = { code: 1008, reason: 'client wire version too old' } as const
/** A daemon socket whose first frame failed the read-only check: the handshake's refusal. */
const DAEMON_REFUSED_CLOSE = { code: 1008, reason: 'handshake refused' } as const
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
 * permessage-deflate on every socket of a process that is not piped. A peer's frame reaches its
 * handler INFLATED, and `maxPayloadLength` bounds the inflated size (POD-8714,
 * gateway/daemon-link-budget.test.ts proves both on a real Bun server).
 */
export const SOCKET_DEFLATE = { compress: '3KB', decompress: '3KB' } as const

/** The refusals that say another process holds the workspace, by their answer (POD-8180). */
const heldElsewhereOf = new WeakMap<Response, HeldElsewhere>()
/** The host's refusal code of a refusal answer (POD-8093). */
const refusalCodeOf = new WeakMap<Response, string>()
/** How long a caller refused `workspace_loading` waits before it retries, in seconds. */
const WORKSPACE_LOADING_RETRY_AFTER = 2
/** A client socket whose live load outlived its wait: accepted and closed, so it redials. */
const WORKSPACE_LOADING_CLOSE = { code: WORKSPACE_MOVED_CLOSE.code, reason: 'workspace_loading' }

/**
 * A host's refusal, as the upgrade answers it. Another process holding the workspace is
 * `503 workspace_held_elsewhere` with its holder id (and `reason: 'holder_not_answering'` when
 * its pipe only timed out); a socket path accepts the socket and closes it with 4504 instead.
 */
function hostRefusalResponse(error: unknown): Response {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'workspace_unavailable'
  // A SUSPENDED OR DELETED WORKSPACE (POD-8491): met here only by a caller the upgrade already
  // admitted (a member, a daemon past its handshake) whose data composition was still loaded.
  const status =
    code === 'workspace_not_served'
      ? 404
      : code === 'workspace_suspended'
        ? 403
        : code === 'workspace_deleted'
          ? 410
          : 503
  const held = error instanceof HostRefusal ? error.heldElsewhere : undefined
  const suspension = error instanceof HostRefusal ? error.suspension : undefined
  const response = new Response(
    JSON.stringify(
      held !== undefined
        ? {
            error: code,
            holder: held.holder,
            ...(held.reason === 'holder_not_answering' ? { reason: held.reason } : {}),
          }
        : code === 'workspace_suspended'
          ? {
              error: code,
              reason: suspension?.kind ?? 'billing',
              message: suspension?.message ?? '',
            }
          : { error: status === 404 ? 'workspace_not_found' : code },
    ),
    {
      status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        // The load goes on; the retry finds it loaded (POD-8093).
        ...(code === 'workspace_loading'
          ? { 'retry-after': String(WORKSPACE_LOADING_RETRY_AFTER) }
          : {}),
      },
    },
  )
  if (held !== undefined) heldElsewhereOf.set(response, held)
  refusalCodeOf.set(response, code)
  return response
}

/** The close of a socket refused because its workspace's state refuses it (POD-8491). */
function stateCloseOf(response: Response): { code: number; reason: string } | undefined {
  const code = refusalCodeOf.get(response)
  if (code === 'workspace_suspended') return WORKSPACE_SUSPENDED_CLOSE
  if (code === 'workspace_deleted') return WORKSPACE_DELETED_CLOSE
  return undefined
}

/** 4504 names the holder even when admission required a daemon's first frame. */
function heldElsewhereClose(held: HeldElsewhere): { code: number; reason: string } {
  return {
    code: WORKSPACE_HELD_ELSEWHERE_CLOSE.code,
    reason: JSON.stringify({ reason: held.reason, holder: held.holder }),
  }
}

async function holdIn<C>(
  host: { acquire(id: WorkspaceId, why: HoldReason): Promise<WorkspaceHold<C>> },
  id: WorkspaceId,
  why: HoldReason,
): Promise<WorkspaceHold<C> | Response> {
  try {
    return await host.acquire(id, why)
  } catch (error) {
    return hostRefusalResponse(error)
  }
}

/** Every socket of one kind in every live composition of the process, walked afresh each time. */
function socketsOfAll(
  live: SocketHosts['live'],
  pick: (sockets: LiveComposition['sockets']) => Iterable<NativeGatewaySocket>,
  extra?: Iterable<NativeGatewaySocket>,
): Iterable<NativeGatewaySocket> {
  return {
    *[Symbol.iterator]() {
      if (extra) yield* extra
      for (const id of live.loadedIds()) {
        const composition = live.loaded(id)
        if (composition) yield* pick(composition.sockets)
      }
    },
  }
}

/**
 * THE PROCESS'S SOCKET PLANE (POD-8102; design POD-8084, sections 3.2 and 3.6), only in a
 * process with the `machine` role. Every upgrade of `/client`, `/daemon`, `/machine` and the
 * desktop stream is bound to a workspace, holds its data composition, is admitted on it, and
 * only then holds its live composition, which its sockets join. The process keeps one
 * heartbeat per plane; each walks the sockets of every live composition.
 *
 * Build the native handler before Bun.serve starts. Per-message deflate is
 * negotiated once, while each send decides whether its frame is worth
 * compressing. The 3 KiB settings are Bun's smallest selectable compressor
 * and decompressor memory modes.
 */
export function attachWebSockets(
  hosts: SocketHosts,
  auth: WsAuthOptions,
  deps: WsTransportDeps = {},
): WsHandle {
  const aliveClients = new WeakSet<HeartbeatSocket>()
  const aliveDaemons = new WeakSet<HeartbeatSocket>()
  /** Machine-plane sockets the heartbeat terminated; their close carries the cause. */
  const reapedDaemons = new WeakSet<HeartbeatSocket>()
  /** Daemon sockets whose first frame is being checked: no composition holds them yet. */
  const admitting = new Set<NativeGatewaySocket>()
  const now = deps.now ?? Date.now
  const allClients = socketsOfAll(hosts.live, (sockets) => sockets.clients)
  const allDaemons = socketsOfAll(hosts.live, (sockets) => sockets.daemons, admitting)
  const liveCompositions = (): LiveComposition[] =>
    hosts.live.loadedIds().flatMap((id) => hosts.live.loaded(id) ?? [])
  const limitCloses = {
    workspace_connection_limit: 0,
    workspace_machine_limit: 0,
    workspace_rate_limited: 0,
  }
  const pendingDaemons = new PendingDaemonAdmissions()
  let suspendedSerial = 0
  let admissionSerial = 0
  /**
   * Whether the workspace has its limit of client sockets (or daemon links) open in this process
   * now (POD-8093). A workspace held permanently has no limit.
   */
  const atLimit = (id: WorkspaceId, kind: 'clients' | 'daemons'): boolean => {
    const limits = deps.limits
    if (limits === undefined || hosts.live.permanent(id)) return false
    const sockets = hosts.live.loaded(id)?.sockets
    if (sockets === undefined) return false
    return kind === 'clients'
      ? sockets.clients.size >= limits.clientSockets
      : sockets.daemons.size >= limits.daemonLinks
  }

  /** End a socket's holds, once: after its close handler ran. */
  const releaseHolds = (data: SocketData, linger = true): void => {
    data.releasePending?.()
    data.releasePending = undefined
    const { dataHold, liveHold } = data
    data.dataHold = undefined
    data.liveHold = undefined
    liveHold?.release({ linger })
    dataHold?.release({ linger })
  }

  /** Wire an admitted daemon or machine socket to its live composition. */
  const wireDaemon = (
    native: NativeServerWebSocket<SocketData>,
    socket: NativeGatewaySocket,
    challenge?: MachineChallenge,
  ): void => {
    const data = native.data
    const live = data.liveHold?.workspace
    if (!live) return
    live.sockets.pendingDaemons.add(socket)
    // THE LINK'S BUDGET (POD-8459, POD-8714): frames, bytes after inflate, handling time and
    // work in flight. Frames past it are held in order, never dropped while the link stays.
    const limiter = workspaceRates()
    if (!limiter.exempt(data.workspaceId) && !hosts.live.permanent(data.workspaceId)) {
      data.meter = new DaemonFrameMeter({
        limiter,
        ledger: limiter.links,
        workspaceId: data.workspaceId,
        timers: {
          setTimeout: (fn, ms) =>
            liveTimeout('daemon-frame-meter', () => socketWork(data, fn), ms, { unref: true }),
          clearTimeout: (timer) => clearLiveTimer(timer as LiveTimer),
        },
        handle: (frame) => routeFrame(native, frame),
        overflow: (why) => {
          limitCloses.workspace_rate_limited += 1
          log.warn('closed a daemon link over its budget', { kind: data.kind, why })
          socket.end(WORKSPACE_RATE_LIMITED_CLOSE.code, WORKSPACE_RATE_LIMITED_CLOSE.reason)
        },
      })
    }
    const admission = {
      ...(challenge === undefined ? {} : { challenge }),
      established: (): boolean => {
        if (data.closed) return false
        if (live.sockets.closing) {
          socket.end(WORKSPACE_MOVED_CLOSE.code, WORKSPACE_MOVED_CLOSE.reason)
          return false
        }
        // The check and insertion are synchronous: two proofs completing together cannot
        // both take the last place. A key challenge alone never consumes one.
        if (atLimit(data.workspaceId, 'daemons')) {
          limitCloses.workspace_machine_limit += 1
          socket.end(WORKSPACE_MACHINE_LIMIT_CLOSE.code, WORKSPACE_MACHINE_LIMIT_CLOSE.reason)
          return false
        }
        live.sockets.pendingDaemons.delete(socket)
        live.sockets.daemons.add(socket)
        admitting.delete(socket)
        data.releasePending?.()
        data.releasePending = undefined
        return true
      },
      refused: () => data.recordRefusal?.(),
    }
    if (data.kind === 'machine') wireMachineSocket(socket, live.registry, admission)
    else wireDaemonSocket(socket, live.registry, data.workspaceId, data.link, admission)
  }

  /**
   * One frame of a suspended workspace's machine link (POD-8491): the challenge, then the proof.
   * A proven machine is closed with its workspace's state; anything else is refused as an unknown
   * machine is, and counted for its caller.
   */
  const proveSuspendedMachine = async (
    native: NativeServerWebSocket<SocketData>,
    socket: NativeGatewaySocket,
    raw: string,
  ): Promise<void> => {
    const suspended = native.data.suspended
    if (!suspended || native.data.closed) return
    const prepared = await prepareDaemonFrame(suspended.proof, raw).catch((error: unknown) => {
      log.warn("a suspended workspace's machine handshake could not be checked", { err: error })
      return undefined
    })
    if (native.data.closed) return
    const outcome = prepared?.outcome
    if (outcome?.kind === 'challenge') {
      socket.send(JSON.stringify(outcome.reply))
      return
    }
    if (outcome?.kind === 'established') {
      socket.end(suspended.close.code, suspended.close.reason)
      return
    }
    if (outcome?.kind === 'rejected') {
      socket.send(JSON.stringify(outcome.reply))
    }
    native.data.recordRefusal?.()
    socket.end(DAEMON_REFUSED_CLOSE.code, DAEMON_REFUSED_CLOSE.reason)
  }

  /** The read-only hello and proof, then the live hold and the wiring. */
  const admitDaemon = async (
    native: NativeServerWebSocket<SocketData>,
    socket: NativeGatewaySocket,
    first: string | Buffer,
  ): Promise<void> => {
    const data = native.data
    const dataHold = data.dataHold
    if (!dataHold) return
    const admission = data.admission
    if (!admission) return
    if (data.legacyTokenless && !helloPredatesDirectory(first)) {
      data.recordRefusal?.()
      socket.end(DAEMON_REFUSED_CLOSE.code, DAEMON_REFUSED_CLOSE.reason)
      return
    }
    const verdict = await admitDaemonFrame(
      dataHold.workspace.store,
      first,
      now(),
      admission.proof,
    ).catch((error: unknown) => {
      log.warn('a daemon handshake could not be checked', { err: error })
      return undefined
    })
    if (data.closed) return
    if (verdict?.admitted === false && verdict.reply.type === 'machineChallenge') {
      // The unproven hello is never replayed into the live handshake. The proof, once checked,
      // is replayed with this same challenge, so there is no second network round trip.
      admission.queued.shift()
      admission.checking = false
      socket.send(JSON.stringify(verdict.reply))
      const next = admission.queued[0]
      if (!data.closed && next !== undefined && !admission.checking) {
        admission.checking = true
        void admitDaemon(native, socket, next)
      }
      return
    }
    if (!verdict?.admitted) {
      data.recordRefusal?.()
      if (verdict) {
        socket.send(JSON.stringify(verdict.reply))
      }
      socket.end(DAEMON_REFUSED_CLOSE.code, DAEMON_REFUSED_CLOSE.reason)
      return
    }
    // THE WORKSPACE'S DAEMON LINKS ARE FULL (POD-8093): closed after its first frame, with no
    // live hold. Checked again once held: links admitted meanwhile count.
    if (atLimit(data.workspaceId, 'daemons')) {
      limitCloses.workspace_machine_limit += 1
      socket.end(WORKSPACE_MACHINE_LIMIT_CLOSE.code, WORKSPACE_MACHINE_LIMIT_CLOSE.reason)
      return
    }
    const liveHold = await holdIn(hosts.live, data.workspaceId, 'daemon-socket')
    if (liveHold instanceof Response) {
      const held = heldElsewhereOf.get(liveHold)
      const close = held
        ? heldElsewhereClose(held)
        : (stateCloseOf(liveHold) ?? WORKSPACE_MOVED_CLOSE)
      socket.end(close.code, close.reason)
      return
    }
    if (data.closed) {
      liveHold.release({ linger: false })
      return
    }
    if (atLimit(data.workspaceId, 'daemons')) {
      liveHold.release({ linger: false })
      limitCloses.workspace_machine_limit += 1
      socket.end(WORKSPACE_MACHINE_LIMIT_CLOSE.code, WORKSPACE_MACHINE_LIMIT_CLOSE.reason)
      return
    }
    data.liveHold = liveHold
    const queued = data.admission?.queued ?? []
    data.admission = undefined
    wireDaemon(native, socket, verdict.challenge)
    // THE SAME FRAMES AGAIN: the full handshake runs on the registry (it redeems the code).
    for (const frame of queued) socket.emit('message', frame)
  }

  const websocket: NativeWebSocketHandler<SocketData> = {
    data: {} as SocketData,
    perMessageDeflate: deps.piped ? false : SOCKET_DEFLATE,
    maxPayloadLength: DAEMON_MESSAGE_BYTES,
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
    // THE SOCKET'S WORK IS ITS WORKSPACE'S (POD-8104): `open`, `message` and `close` run in its
    // log context, and so does everything they start.
    open(native) {
      socketWork(native.data, () => openSocket(native))
    },
    message(native, message) {
      socketWork(native.data, () => receiveFrame(native, message))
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
      socketWork(native.data, () => closeSocket(native, code, reason))
    },
  }

  /**
   * A socket's work: its workspace's (POD-8104), its caller's kind, and its statements name the
   * `machine` role and the socket's kind (POD-8545, store/executor/query-tags.ts).
   */
  function socketWork(data: SocketData, fn: () => void): void {
    const principal = data.kind === 'daemon' || data.kind === 'machine' ? 'daemon' : 'member'
    // ITS LOOP TIME IS ITS WORKSPACE'S (POD-8459, workspace-activity.ts).
    measureWorkspaceLoop(data.workspaceId, () =>
      runInWorkspaceLog(
        data.workspaceId,
        () => runWithQueryRoute('machine', `socket ${data.kind}`, fn),
        { principal },
      ),
    )
  }

  function openSocket(native: NativeServerWebSocket<SocketData>): void {
    if (native.data.closeAtOpen) {
      // Never registered: its only frame is the close (POD-8093).
      if (native.data.closeAtOpen.code === WORKSPACE_CONNECTION_LIMIT_CLOSE.code)
        limitCloses.workspace_connection_limit += 1
      native.close(native.data.closeAtOpen.code, native.data.closeAtOpen.reason)
      return
    }
    // THE WORKSPACE'S CLIENT SOCKETS ARE FULL (POD-8093), counted at the moment this one
    // would join them: accepted, and closed at once with 4429. Its holds end with no idle time.
    if (native.data.kind === 'client' && atLimit(native.data.workspaceId, 'clients')) {
      limitCloses.workspace_connection_limit += 1
      native.close(WORKSPACE_CONNECTION_LIMIT_CLOSE.code, WORKSPACE_CONNECTION_LIMIT_CLOSE.reason)
      return
    }
    if (native.data.heldElsewhere) {
      // Never registered: no composition here holds it. Its only frame is the close.
      const close = heldElsewhereClose(native.data.heldElsewhere)
      native.close(close.code, close.reason)
      return
    }
    if (native.data.outdated) {
      // Never registered as a client: no listener, no heartbeat, no data. Its
      // input is ignored (`message` finds no socket). Not closed at once: a
      // proxy in front can drop the frame of a connection the origin ends in
      // the same tick as the upgrade (see OUTDATED_CLIENT_LINGER_MS).
      native.sendText(JSON.stringify(native.data.outdated))
      const timer = liveTimeout(
        'outdated-client-close',
        () => native.close(OUTDATED_CLIENT_CLOSE.code, OUTDATED_CLIENT_CLOSE.reason),
        deps.outdatedClientLingerMs ?? OUTDATED_CLIENT_LINGER_MS,
        { unref: true },
      )
      native.data.outdatedClose = timer
      return
    }
    const suspended = native.data.suspended
    const socket = new NativeGatewaySocket(native, { relayedPressure: deps.piped === true })
    native.data.socket = socket
    if (suspended) {
      // Held to the hello deadline (POD-8463) and the heartbeat; wired to nothing.
      socket.expectHello()
      admitting.add(socket)
      aliveDaemons.add(socket)
      return
    }
    // Desktop media streams authenticate at upgrade and have no hello frame.
    if (!native.data.stream) socket.expectHello()
    if (native.data.kind === 'daemon' || native.data.kind === 'machine') {
      // `open` wires NOTHING (design point 5): the socket waits for its first frame.
      admitting.add(socket)
      aliveDaemons.add(socket)
      const store = native.data.dataHold?.workspace.store
      if (!store) {
        socket.terminate()
        return
      }
      native.data.admission = {
        queued: [],
        checking: false,
        proof: createDaemonAdmissionProof(store, {
          installationId: deps.installationId,
          connectionId: `daemon-admission-${++admissionSerial}`,
          ...(deps.mode === undefined ? {} : { mode: deps.mode }),
        }),
      }
      return
    }
    const live = native.data.liveHold?.workspace
    if (!live) {
      socket.terminate()
      return
    }
    const sockets = live.sockets
    sockets.clients.add(socket)
    const admittedRole = native.data.userRole
    let connId: string | undefined
    // A desktop media socket (POD-7526) holds no role: its check is the stream's own,
    // which reads none, so it is held to the heartbeat without one.
    const streamCheck = native.data.stream !== undefined
    if (native.data.maintain && (admittedRole !== undefined || streamCheck)) {
      sockets.principalValidity.set(socket, {
        maintain: native.data.maintain,
        ...(!streamCheck && native.data.userId !== undefined
          ? {
              refreshAccess: async () => {
                live.registry.memberAccess.check(native.data.userId)
                await live.registry.memberAccess.settled()
              },
            }
          : {}),
        userId: native.data.userId,
        role: () =>
          (connId === undefined
            ? undefined
            : live.registry.clientGateway.registry.get(connId)?.principal.role) ??
          admittedRole ??
          'member',
        refreshedAt: now(),
        pending: false,
        again: false,
        valid: true,
      })
    }
    if (native.data.credentialId) sockets.addCredential(native.data.credentialId, socket)
    aliveClients.add(socket)
    if (native.data.stream) {
      native.data.stream.open(socket)
      return
    }
    // THE SOCKET'S RATES (POD-8459): its frames, and its workspace's terminal input.
    const limiter = workspaceRates()
    const workspaceId = native.data.workspaceId
    const rates =
      limiter.exempt(workspaceId) || hosts.live.permanent(workspaceId)
        ? undefined
        : new ClientRateGuard({
            workspaceId,
            limiter,
            notify: (notice) => socket.send(JSON.stringify(notice)),
            close: () => {
              limitCloses.workspace_rate_limited += 1
              socket.end(WORKSPACE_RATE_LIMITED_CLOSE.code, WORKSPACE_RATE_LIMITED_CLOSE.reason)
            },
          })
    const id = wireClientSocket(socket, native.data.url, live.registry, {
      userId: native.data.userId,
      userRole: native.data.userRole,
      sendBudget: sockets.sendBudget,
      ...(rates ? { rates } : {}),
    })
    connId = id
    if (id === undefined) sockets.forget(socket, native.data.credentialId)
  }

  function receiveFrame(native: NativeServerWebSocket<SocketData>, message: string | Buffer): void {
    const socket = native.data.socket
    if (!socket) return
    // The parent's report of the client leg's pressure (POD-8168): the pipe's, not the client's.
    if (socket.takePressureFrame(message)) return
    const suspended = native.data.suspended
    if (suspended) {
      if (refuseOversizedMessage(native, message, 'client')) return
      // The hello and its proof, as text, and nothing more.
      if (typeof message !== 'string' || ++suspended.frames > 2) {
        socket.end(DAEMON_REFUSED_CLOSE.code, DAEMON_REFUSED_CLOSE.reason)
        return
      }
      suspended.chain = suspended.chain.then(() => proveSuspendedMachine(native, socket, message))
      return
    }
    const admission = native.data.admission
    if (refuseOversizedMessage(native, message, admission ? 'client' : native.data.kind)) return
    if (admission) {
      // The frames behind the first wait for its check, within the pre-auth bound.
      admission.queued.push(message)
      if (admission.queued.length > MAX_QUEUED_PREAUTH_FRAMES + 1) {
        socket.terminate()
        return
      }
      if (!admission.checking) {
        admission.checking = true
        void admitDaemon(native, socket, message)
      }
      return
    }
    // OVER THE LINK'S FRAME RATE (POD-8459): held in order, and routed below when released.
    const meter = native.data.meter
    if (meter) {
      meter.offer(message)
      return
    }
    routeFrame(native, message)
  }

  /**
   * A frame past admission and its link's budget: the ownership re-check, then its handler. The
   * handler's promise, when it returned one, so the link's meter holds the frame in flight until
   * it settles (POD-8714). A deferred frame is in flight until it was handled.
   */
  function routeFrame(
    native: NativeServerWebSocket<SocketData>,
    message: string | Buffer,
  ): Promise<unknown> | undefined {
    if (native.data.closed) return undefined
    // AFTER A STALL (POD-8469): the frames behind it wait, in order, for the re-read of the
    // live holders, and a frame of a workspace found lost is dropped below.
    if (deferredFrames.length > 0) return deferFrame(native, message)
    const waiting = deps.ownershipRecheck?.gate()
    if (waiting !== undefined) {
      const deferred = deferFrame(native, message)
      void waiting.then(replayDeferredFrames, replayDeferredFrames)
      return deferred
    }
    return handleFrame(native, message)
  }

  /** The frames that waited for an ownership re-check, handled in arrival order. */
  const deferredFrames: [NativeServerWebSocket<SocketData>, string | Buffer, () => void][] = []
  function deferFrame(
    native: NativeServerWebSocket<SocketData>,
    message: string | Buffer,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      deferredFrames.push([native, message, resolve])
    })
  }
  function replayDeferredFrames(): void {
    while (deferredFrames.length > 0) {
      // A frame that took past the limit while these ran makes another re-read due.
      const waiting = deps.ownershipRecheck?.gate()
      if (waiting !== undefined) {
        void waiting.then(replayDeferredFrames, replayDeferredFrames)
        return
      }
      const [native, message, handled] = deferredFrames.shift() as [
        NativeServerWebSocket<SocketData>,
        string | Buffer,
        () => void,
      ]
      const settled = native.data.closed ? undefined : handleFrame(native, message)
      if (settled === undefined) handled()
      else settled.then(handled, handled)
    }
  }

  function handleFrame(
    native: NativeServerWebSocket<SocketData>,
    message: string | Buffer,
  ): Promise<unknown> | undefined {
    const socket = native.data.socket
    if (!socket) return undefined
    // WHILE ITS COMPOSITION CLOSES a frame is dropped and not acknowledged (design 3.6).
    if (native.data.liveHold?.workspace.sockets.closing) return undefined
    // THE I/O-COMPLETION SEAM [POD-1931]. Every inbound frame's handling runs
    // synchronously under this call, and it reaches JS without passing through
    // any scheduler — so neither the statement counters nor the patched timers
    // could see it. Measured before this line existed: 62% of blocked event
    // loop was own-CPU that no instrument could name, and this is the only
    // door that much CPU can come through. Split client from daemon because
    // they carry completely different traffic (RPC vs PTY frames) and the
    // answer "which one" is the first thing the number has to settle.
    //
    // THE FRAME'S WALL TIME, START TO SETTLE (POD-8104): until the promise its handler
    // returned settled, or the synchronous dispatch for a handler that returned none.
    const workspaceId = native.data.workspaceId
    const startedAt = performance.now()
    const settled = measureTask(`ws.message.${native.data.kind ?? 'unknown'}`, () =>
      socket.emit('message', message),
    )
    const done = () => {
      const wallMs = performance.now() - startedAt
      recordWorkspaceEntry(workspaceId, 'frame', wallMs)
      deps.ownershipRecheck?.noteFrame(wallMs)
    }
    if (!(settled instanceof Promise)) {
      done()
      return undefined
    }
    settled.then(done, (error: unknown) => {
      done()
      // Unhandled as before: the handler's own rejection is not swallowed here.
      throw error
    })
    return settled
  }

  function closeSocket(
    native: NativeServerWebSocket<SocketData>,
    code?: number,
    reason?: string,
  ): void {
    clearLiveTimer(native.data.outdatedClose)
    native.data.closed = true
    native.data.releasePending?.()
    native.data.releasePending = undefined
    native.data.meter?.dispose()
    const socket = native.data.socket
    if (!socket) {
      releaseHolds(native.data, false)
      return
    }
    socket.helloComplete()
    const unproven = admitting.delete(socket)
    if (native.data.suspended) return
    const admission = native.data.admission
    if (admission) {
      // Closed before it was admitted: it admitted nobody, so no idle time.
      native.data.admission = undefined
      admitting.delete(socket)
      releaseHolds(native.data, false)
      return
    }
    const live = native.data.liveHold?.workspace
    const closing = live?.sockets.closing === true
    live?.sockets.forget(socket, native.data.credentialId)
    // A composition that closed already ran this socket's detach work: nothing to do.
    if (!closing) socket.emit('close', { code, reason, heartbeat: reapedDaemons.has(socket) })
    releaseHolds(native.data, !unproven)
  }

  const clientHeartbeat = CLIENT_PLANE_LIVENESS.startHeartbeat(
    allClients,
    aliveClients,
    deps.timers,
    () => {
      // Each composition's member checks are its workspace's work (POD-8104).
      for (const live of liveCompositions())
        runInWorkspaceLog(live.id, () => live.sockets.maintainPrincipals())
    },
  )
  const daemonHeartbeat = DAEMON_PLANE_LIVENESS.startHeartbeat(
    allDaemons,
    aliveDaemons,
    deps.timers,
    undefined,
    (socket) => reapedDaemons.add(socket),
  )

  /** Take the live hold for an admitted client socket; a Response when the host says no. */
  const holdLiveFor = async (
    request: Request,
    id: WorkspaceId,
  ): Promise<
    | { dataHold: WorkspaceHold<DataComposition>; liveHold: WorkspaceHold<LiveComposition> }
    | Response
  > => {
    const dataHold = await holdIn(hosts.data, id, 'client-socket')
    if (dataHold instanceof Response) {
      auth.releaseBinding?.(request, { linger: false })
      return dataHold
    }
    const liveHold = await holdIn(hosts.live, id, 'client-socket')
    if (liveHold instanceof Response) {
      // A live load that failed admitted nobody: nothing of it lingers (design point 13).
      auth.releaseBinding?.(request, { linger: false })
      dataHold.release({ linger: false })
      return liveHold
    }
    auth.releaseBinding?.(request)
    return { dataHold, liveHold }
  }

  const upgradeOr400 = (
    server: NativeServer<SocketData>,
    request: Request,
    data: SocketData,
  ): Response | undefined => {
    if (server.upgrade(request, { data })) return undefined
    releaseHolds(data, false)
    return new Response('WebSocket upgrade failed', { status: 400 })
  }

  return {
    websocket,
    async handleRequest(request, server) {
      const url = new URL(request.url)
      // The decoded path, as the workspace edge and Hono read it, so the
      // socket paths and the edge's rows cannot disagree (POD-7309).
      const pathname = routedPath(request)
      // A LIVE DIAL'S CONNECT TOKEN (POD-9106): checked before anything else, so a dial without
      // a valid one costs no workspace lookup and no load.
      // A browser's `/client` socket without one is a client app from before the directory: its
      // one frame tells it to reload (POD-7841's path; a browser never reads a 426). No lookup.
      const tokenlessClient = deps.connectGate?.tokenlessClient(request, pathname)
      if (
        tokenlessClient !== undefined &&
        request.headers.get('upgrade')?.toLowerCase() === 'websocket'
      ) {
        const origin = originRefusal(request, deps)
        if (origin) return origin
        return upgradeOr400(server, request, {
          kind: 'client',
          url: request.url,
          workspaceId: tokenlessClient as WorkspaceId,
          outdated: tokenlessClientRejection(CLIENT_WIRE_SUPPORT),
        })
      }
      const tokenRefusal = deps.connectGate?.check(request, pathname)
      if (tokenRefusal) return tokenRefusal
      if (
        deps.desktopStreamsOf &&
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
        if ('refused' in binding) {
          auth.releaseBinding?.(request, { linger: false })
          const { status, body, retryAfter } = binding.refused
          return jsonRefusal(status, body, retryAfter)
        }
        // A stream's credential is a view grant, held in memory by the transport of the live
        // composition that issued it: a workspace not live here has none, and is not loaded
        // for a dial it would refuse (design point 4).
        if (!hosts.live.loaded(binding.workspaceId)) {
          auth.releaseBinding?.(request, { linger: false })
          return new Response('Unauthorized', { status: 401 })
        }
        const holds = await holdLiveFor(request, binding.workspaceId)
        if (holds instanceof Response) return holds
        const transport = deps.desktopStreamsOf(holds.liveHold.workspace)
        // The stream's own credential check (its `access`) runs in its upgrade.
        const stream = transport ? await transport.upgrade(request, pathname) : undefined
        if (stream instanceof Response || !stream) {
          holds.liveHold.release({ linger: false })
          holds.dataHold.release({ linger: false })
          return stream instanceof Response ? stream : new Response('Not Found', { status: 404 })
        }
        return upgradeOr400(server, request, {
          kind: 'desktop',
          url: request.url,
          workspaceId: binding.workspaceId,
          stream,
          maintain: stream.maintain,
          ...(stream.credentialId ? { credentialId: stream.credentialId } : {}),
          ...holds,
        })
      }
      if (pathname !== '/client' && pathname !== '/daemon' && pathname !== '/machine') return null

      if (pathname === '/client') {
        // A CLIENT TOO OLD FOR THIS SERVER IS TOLD SO ON AN OPEN SOCKET (POD-7841).
        // A browser never sees a 426: the page only learns the socket failed and
        // keeps dialling. A tab left open across an update then runs on with a
        // dead panel. The rejection is sent as the socket's only frame, before
        // any credential is read, and the socket is closed. A build that cannot
        // read the frame counts it as a refused frame. That makes it re-check
        // `/version` and reload onto the served build (0.3.1: `recoverFromWireSkew`).
        // It needs only that the workspace exists (design point 5): no live hold.
        const outdated = outdatedClientRejection(url)
        if (outdated) {
          const origin = originRefusal(request, deps)
          if (origin) return origin
          const binding = await bindingOf(request, auth.bindWorkspace, () => true)
          auth.releaseBinding?.(request, { linger: false })
          if ('refused' in binding) return binding.refused
          return upgradeOr400(server, request, {
            kind: 'client',
            url: request.url,
            workspaceId: binding.workspaceId,
            outdated,
          })
        }
        // THE CLIENT APP'S CHECKS, SHARED WITH THE SYNC PROCESS'S `/feed` (POD-7766): the
        // member check runs on the bound workspace's data composition, before any live hold.
        const answer = await admitClientUpgrade(request, url, {
          ...(deps.allowedOrigins ? { allowedOrigins: deps.allowedOrigins } : {}),
          ...(deps.onOriginRefused ? { onOriginRefused: deps.onOriginRefused } : {}),
          bindWorkspace: auth.bindWorkspace,
          serves: () => true,
          readiness: () => auth.readinessForClient?.(),
          ...(auth.principalForClient
            ? {
                principalForClient: async (request, workspaceId) => {
                  const principal = await auth.principalForClient?.(request)
                  // Refused for its credential or its membership: counted (POD-8093).
                  if (principal !== undefined && 'refused' in principal)
                    deps.admission?.record(request, workspaceId)
                  return principal
                },
              }
            : {}),
          ...(auth.authorizeClient ? { authorizeClient: auth.authorizeClient } : {}),
          ...(auth.userForClient ? { userForClient: auth.userForClient } : {}),
          ...(auth.roleForClient ? { roleForClient: auth.roleForClient } : {}),
        })
        if ('refused' in answer) {
          auth.releaseBinding?.(request, { linger: false })
          return answer.refused
        }
        const admitted = answer.admitted
        // THE WORKSPACE'S CLIENT SOCKETS ARE FULL (POD-8093): no live hold; accepted and closed
        // with 4429 (a client app reads only the close code of an accepted socket).
        if (atLimit(admitted.workspaceId, 'clients')) {
          auth.releaseBinding?.(request, { linger: false })
          return upgradeOr400(server, request, {
            kind: 'client',
            url: request.url,
            workspaceId: admitted.workspaceId,
            closeAtOpen: WORKSPACE_CONNECTION_LIMIT_CLOSE,
          })
        }
        const holds = await holdLiveFor(request, admitted.workspaceId)
        if (holds instanceof Response) {
          // ANOTHER PROCESS HOLDS IT (POD-8180): a client app cannot read a refused upgrade,
          // only the close code of an accepted socket, so the socket opens and closes with 4504.
          // ITS LOAD OUTLIVED THE WAIT (POD-8093): the same, with 4503, so the app redials.
          // A request that is no socket upgrade reads the 503 and its body.
          // ITS WORKSPACE IS SUSPENDED OR DELETED (POD-8491): the member's socket closes with
          // 4451 or 4410.
          const held = heldElsewhereOf.get(holds)
          const loading = refusalCodeOf.get(holds) === 'workspace_loading'
          const stateClose = stateCloseOf(holds)
          if (
            (held === undefined && !loading && stateClose === undefined) ||
            request.headers.get('upgrade')?.toLowerCase() !== 'websocket'
          )
            return holds
          return upgradeOr400(server, request, {
            kind: 'client',
            url: request.url,
            workspaceId: admitted.workspaceId,
            ...(held !== undefined
              ? { heldElsewhere: held }
              : { closeAtOpen: stateClose ?? WORKSPACE_LOADING_CLOSE }),
          })
        }
        return upgradeOr400(server, request, {
          kind: 'client',
          url: request.url,
          workspaceId: admitted.workspaceId,
          userId: admitted.userId,
          userRole: admitted.userRole,
          ...(admitted.maintain ? { maintain: admitted.maintain } : {}),
          ...(admitted.credentialId ? { credentialId: admitted.credentialId } : {}),
          ...holds,
        })
      }
      const version = wireVersionRefusal(url, daemonWireSupportForMode(deps.mode ?? 'self-hosted'))
      if (version) {
        if (!deps.daemonInstallerUrl) return version
        return new Response(
          `Update required: install the daemon matching this server from ${deps.daemonInstallerUrl}, then rejoin this workspace.\n${await version.text()}`,
          {
            status: 426,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              link: `<${deps.daemonInstallerUrl}>; rel="update"`,
            },
          },
        )
      }
      const origin = originRefusal(request, deps)
      if (origin) return origin
      // THE DATA HOLD ONLY (design point 5): the first frame is checked on the data
      // composition; the live hold waits for it.
      const binding = await bindingOf(request, auth.bindWorkspace, () => true)
      if ('refused' in binding) {
        auth.releaseBinding?.(request, { linger: false })
        return binding.refused
      }
      const workspaceId = binding.workspaceId
      const address =
        deps.admission?.addressOf?.(request) ?? server.requestIP?.(request)?.address ?? 'unknown'
      const releasePending =
        deps.limits === undefined || hosts.live.permanent(workspaceId)
          ? () => {}
          : pendingDaemons.take(workspaceId, address)
      if (releasePending === undefined) {
        auth.releaseBinding?.(request, { linger: false })
        return new Response(JSON.stringify({ error: 'daemon_admission_limit' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '1' },
        })
      }
      let upgraded = false
      try {
        // A SUSPENDED OR DELETED WORKSPACE (POD-8491): upgraded with nothing held; the socket
        // proves the machine's key on its one row and is closed with the state's code.
        if (binding.suspended) {
          auth.releaseBinding?.(request, { linger: false })
          const machines = deps.suspendedMachines?.(workspaceId)
          if (!machines) return jsonRefusal(404, { error: 'workspace_not_found' })
          const link = deps.daemonLink?.(request)
          // No trusted network is read for it: a plain link is refused as it would be anywhere.
          if (link !== undefined && (await daemonLinkKind(link, async () => [])) === 'plain') {
            return new Response(PLAIN_DAEMON_LINK_REFUSAL, {
              status: 403,
              headers: { connection: 'close', 'content-type': 'text/plain; charset=utf-8' },
            })
          }
          const result = upgradeOr400(server, request, {
            releasePending,
            kind: pathname === '/machine' ? 'machine' : 'daemon',
            url: request.url,
            workspaceId,
            suspended: {
              close: binding.suspended,
              proof: createDaemonAcceptor({
                machines,
                mode: deps.mode ?? 'self-hosted',
                connectionId: `daemon-suspended-${++suspendedSerial}`,
                verifyOnly: true,
              }),
              frames: 0,
              chain: Promise.resolve(),
            },
            ...(deps.admission
              ? { recordRefusal: () => deps.admission?.record(request, workspaceId) }
              : {}),
          })
          upgraded = result === undefined
          return result
        }
        // The rest of the upgrade is the workspace's work: its records name it (POD-8104).
        return await runInWorkspaceLog(workspaceId, async () => {
          const dataHold = await holdIn(hosts.data, workspaceId, 'daemon-socket')
          auth.releaseBinding?.(request, { linger: false })
          if (dataHold instanceof Response) return dataHold
          const link = deps.daemonLink?.(request)
          // Judged with the bound workspace's trusted networks as they are now, from its rows.
          if (
            link !== undefined &&
            (await daemonLinkKind(
              link,
              async () =>
                (
                  await dataHold.workspace.store.settings.getSettings()
                ).daemonLink.trustedNetworks,
            )) === 'plain'
          ) {
            // LEGACY(remove-after: 2027-02): accepts a plain ws daemon connection from another computer so local-network installs survive the upgrade; removing it refuses such a daemon at connect
            const accepted = deps.acceptPlainDaemonLinks ?? ACCEPT_PLAIN_DAEMON_LINKS
            if (!accepted) {
              dataHold.release({ linger: false })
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
          const result = upgradeOr400(server, request, {
            releasePending,
            kind: pathname === '/machine' ? 'machine' : 'daemon',
            url: request.url,
            workspaceId,
            dataHold,
            ...(deps.connectGate?.legacyDial(request, pathname)
              ? { legacyTokenless: true as const }
              : {}),
            ...(link !== undefined ? { link } : {}),
            ...(deps.admission
              ? { recordRefusal: () => deps.admission?.record(request, workspaceId) }
              : {}),
          })
          upgraded = result === undefined
          return result
        })
      } finally {
        if (!upgraded) {
          releasePending()
          auth.releaseBinding?.(request, { linger: false })
        }
      }
    },
    recheckMember(workspaceId, userId) {
      hosts.live.loaded(workspaceId)?.sockets.recheckMember(userId)
    },
    limitCloses: () => ({ ...limitCloses }),
    revokeClientCredential(credentialId) {
      // ONE PROCESS FUNCTION (design point 6): the sign-in's sockets close in every workspace.
      // The client reads the code to say "signed out on this device".
      const { code, reason } = SIGN_IN_ENDED_CLOSE.signedOut
      for (const live of liveCompositions())
        live.sockets.revokeCredential(credentialId, code, reason)
    },
    async close() {
      clientHeartbeat.stop()
      daemonHeartbeat.stop()
      for (const socket of admitting) socket.terminate()
      admitting.clear()
      for (const live of liveCompositions()) {
        deps.desktopStreamsOf?.(live)?.dispose()
        live.sockets.terminateAll()
      }
    },
  }
}
