/**
 * THE SYNC PROCESS (POD-7766; POD-6954 design 3, the Sync service).
 *
 * A server process with the role `sync` and nothing else. It serves client apps' saved-data
 * sockets (`/feed`) and, per workspace with a socket here, one follower of that workspace's change
 * log, and it pushes each socket the changes its person may see. It reads the database and never
 * writes a record: its connection is read only (SQLite: a read-only connection; Postgres:
 * sessions whose transactions are read only), so a write attempted here fails at the engine.
 *
 * WHAT IT BUILDS. The store, read only; per workspace, on the first socket and dropped after the
 * last one closes, the reading half of the ledger composition (`read-composition.ts`), a
 * `FeedPosition` that only reads the feed identity, a `FeedServing` with its log tail, the
 * workspace's identity resolved read only (no last-seen stamp), and a `MemberAccessFollower`.
 * No relay, no session registry, no job runner, no tRPC router, no daemon link.
 *
 * WHAT IT SERVES. `/feed`, admitted by the same checks as `/client` in the same order with the
 * same refusal bodies (`gateway/client-upgrade.ts`); `/health`; `/ready`; `/version` (build and wire
 * metadata on public listeners, diagnostics on the private child socket); and token-protected `/operator/version`
 * on hosted for process totals. Every other path is 404. On the socket: `hello` (the wire version and
 * window, the caps, the feed cursor; the rest is ignored), `ping`; any other frame ends the
 * socket with a protocol error. Out: `welcome` with `kindTokens` and a client id of the socket's
 * own, `pong`, and the four feed frames.
 *
 * ANY WORKSPACE OF ITS DATABASE (hosted). The workspace is bound as the workspace edge binds any
 * upgrade (`workspace-edge.ts`), through the workspace host: a workspace with no feed
 * row is refused 404. A self-hosted database has one workspace and needs no selector.
 *
 * AS A SELF-HOSTED SERVER'S CHILD (POD-7767). A server with no role list starts one Sync process
 * as its child (`sync-child.ts`) and relays each client app's `/feed` socket to it frame by frame
 * (`gateway/sync-pipe.ts`). The child then listens on a PRIVATE listener only
 * ({@link SyncProcessOptions.privateListener}): an owner-only Unix socket (on Windows, loopback
 * TCP with a secret per start). There, and only there, it reads the connection facts from the
 * headers its main process set (`gateway/relay-facts.ts`), and it compresses nothing: its one
 * peer is the main process, which compresses the client leg.
 *
 * HOW IT STOPS (POD-8483). Readiness, `/health` and `/feed` answer 503 at once; the sockets open
 * then are closed with 1012 (service restart) in batches spread evenly over the stop window
 * (`PODIUM_SYNC_STOP_WINDOW_MS`, 10 s on a public listener, none on a private one); the client
 * apps redial another Sync process after a random delay and resume by their position.
 *
 * WHAT IT CANNOT JUDGE. It records no access move and keeps no recorded-through mark, so a
 * refused resume is a rescope only on a move the durable rows hold; anything else is
 * `feedResyncRequired`, and the client app's HTTP reload asks the writing process (design 8).
 * A sign-in that ended or a member removed elsewhere reaches it as the member signal
 * (`MemberAccessFollower`); the heartbeat re-checks every socket's sign-in as `/client` does.
 */

import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type { ServerReadiness, UserId, UserRole, WorkspaceId } from '@podium/model'
import {
  CAP_METADATA_DELTA,
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type ClientMessage,
  MIN_CLIENT_WIRE_VERSION,
  negotiateVersion,
  parseClientMessage,
  SERVICE_RESTART_CLOSE,
  type ServerMessage,
  SIGN_IN_ENDED_CLOSE,
  SubscriptionRegistry,
  wireSchemaDigest,
} from '@podium/protocol'
import { resolveInstanceId, type ServerProcessRole } from '@podium/runtime/config'
import { FeedIdentityRegistry } from '@podium/sync'
import {
  AdmissionRefusals,
  type AdmissionRefusalTotals,
  admissionGuard,
  resolveRouterAddresses,
} from './admission-refusals'
import { captureServerBuildVersion } from './build-version'
import { type ClientPrincipal, userClientPrincipal } from './gateway/client-principal'
import {
  type AdmittedClientUpgrade,
  admitClientUpgrade,
  type HeldRole,
  jsonRefusal,
} from './gateway/client-upgrade'
import { FeedPosition } from './gateway/feed-position'
import { type FeedPeer, FeedServing } from './gateway/feed-serving'
import { MemberAccessFollower } from './gateway/member-access-follower'
import {
  NATIVE_BACKPRESSURE_LIMIT_BYTES,
  NativeGatewaySocket,
  type NativeServer,
  type NativeServerWebSocket,
  type NativeWebSocketHandler,
  serveNative,
} from './gateway/native-socket'
import {
  OrderedClientSend,
  type OrderedSendBudget,
  workspaceSendBudget,
} from './gateway/ordered-client-send'
import {
  CLIENT_PLANE_LIVENESS,
  type HeartbeatSocket,
  type SweepTimers,
} from './gateway/plane-liveness'
import { readRelayFacts, relaySecretMatches } from './gateway/relay-facts'
import { CLIENT_MESSAGE_BYTES } from './gateway/socket-limits'
import { drainCloseOf } from './gateway/workspace-sockets'
import type { HostMachine } from './host-machine'
import {
  connectionFactsOf,
  createMemberOfRequest,
  type MemberOfRequest,
  refusalAnswer,
} from './identity/member-of-request'
import { openServerIdentity } from './identity/server-identity'
import { frontRefusal, refusedToFront } from './live-directory/front-guard'
import { processMetrics } from './metrics'
import { effectPublication, SERVED_EFFECT_KINDS } from './modules/effects/published-input'
import { hasOperatorToken, operatorTokenFor, operatorTokensFor } from './operator-routes'
import { composeReadLedger } from './read-composition'
import { createProcessReadiness, processReadinessResponse } from './ready-route'
import { ProcessRuntimeHealth } from './runtime-health'
import { type ReportServerError, type ServerErrorHook, serverErrors } from './server-errors'
import { assertHostedIdentitySeam, type ServerMode } from './server-mode'
import type { StartServerOptions } from './server-options'
import { syncStopWindowMs } from './stop-grace'
import type { SessionStore } from './store'
import { StoreDatabase, type StoreWakeUpOptions, storeWakeUpOptions } from './store'
import { catchUpAtStartup } from './sync/catch-up'
import { readKindTokens } from './sync/kind-tokens'
import { createWorkspaceEdge, routedPath } from './workspace-edge'
import { type DrainReason, type WorkspaceHold, WorkspaceHost } from './workspace-host'
import { followSuspensions, sharedIdentityEdge } from './workspace-suspension'

const log = createLogger('server:sync-process')

/** The roles a Sync process runs: `sync`, alone. */
export const SYNC_PROCESS_ROLES: ReadonlySet<ServerProcessRole> = new Set<ServerProcessRole>([
  'sync',
])

/** The close a frame other than `hello` or `ping` gets on `/feed`. */
export const FEED_PROTOCOL_ERROR_CLOSE = { code: 1002, reason: 'not_a_feed_frame' } as const

/** The readiness a socket is refused with while the workspace has no feed identity. */
const NO_FEED_IDENTITY: ServerReadiness = {
  state: 'activation_pending',
  reason: 'restart_required',
  dataPlane: 'blocked',
  controlPlane: 'blocked',
} as ServerReadiness

export interface SyncProcessOptions {
  /** Optional diagnostics from the hosted composition root. Sync loads no plugins. */
  readonly onServerError?: ServerErrorHook
  /** The store's location: a SQLite file a server booted, or a Postgres URL. */
  readonly location: string
  /** `self-hosted` (default): the one workspace; `hosted`: any workspace of the database. */
  readonly mode?: ServerMode
  readonly port?: number
  readonly host?: string
  /** The identity seam of each hosted workspace, asked at every load. Self-hosted: none. */
  readonly workspaces?: StartServerOptions['workspaces']
  /** Tests only: hosted without the seam (`StartServerOptions.identityWithoutSeamForTests`). */
  readonly identityWithoutSeamForTests?: true
  /** The effect kinds the server serves, for `kindTokens`. Default {@link SERVED_EFFECT_KINDS}. */
  readonly effectKinds?: readonly string[]
  /** The machine a self-hosted server runs on, for the same-machine rule. Hosted: null. */
  readonly hostMachine?: HostMachine
  readonly allowedOrigins?: ReadonlySet<string>
  readonly trustedProxyHops?: number
  /** The front's (Caddy's) IP addresses or CIDR prefixes; overrides `PODIUM_ROUTER_ADDRESSES`. */
  readonly routerAddresses?: readonly string[]
  readonly publicUrl?: () => string | undefined
  readonly wakeUp?: StoreWakeUpOptions
  /** Tests: the heartbeat's timers. */
  readonly heartbeatTimers?: SweepTimers
  /** Tests only: replace selected compositions while keeping real admission and socket lifetime. */
  readonly composeForTests?: (
    id: WorkspaceId,
    compose: () => Promise<SyncWorkspace>,
  ) => Promise<SyncWorkspace>
  /**
   * The self-hosted child's private listener (POD-7767), in place of a port: a Unix socket path,
   * or (Windows) loopback TCP on a port the OS picks with a secret every request must carry.
   * Only here are the main process's connection-fact headers read.
   */
  readonly privateListener?: SyncPrivateListener
  /**
   * The window over which a stop closes the feed sockets (POD-8483). Default:
   * `PODIUM_SYNC_STOP_WINDOW_MS`, 10 s on a public listener (a pool process) and 0 on a private
   * one (a self-hosted server's child, whose main process has already closed the client legs).
   */
  readonly stopWindowMs?: number
}

/** Where the Sync child listens: never a network port its main process does not guard. */
export type SyncPrivateListener = { readonly unix: string } | { readonly secret: string }

/**
 * What the operator diagnostics (or private child `/version`) of a Sync process report: never a
 * workspace id (POD-8084 point 19). It is built field by field, so a new status field stays off
 * the route until it is added here.
 */
export interface SyncProcessTotals {
  readonly role: 'sync'
  readonly roles: readonly ServerProcessRole[]
  /** Open `/feed` sockets. */
  readonly sockets: number
  /** Workspace compositions held now (one per workspace with a socket or an upgrade). */
  readonly compositions: number
  /** Hosted: refused admissions recorded, and dials refused `admission_refused` (POD-8093). */
  readonly admissionRefusals?: AdmissionRefusalTotals
  /** What this process started, by name: never a relay, registry, job runner or router. */
  readonly started: readonly string[]
  /** Composed workspaces whose feed follows the change log now. */
  readonly tailsFollowing: number
  readonly version: string
}

/** The in-process status: the `/version` totals plus what is keyed by workspace. */
export interface SyncProcessStatus extends SyncProcessTotals {
  /** Each composed workspace's log tail: where it stands (null when not following) and its reads. */
  readonly tails: Readonly<
    Record<string, { position: number | null; reads: number; following: boolean }>
  >
}

export interface SyncProcessHandle {
  readonly port: number
  readonly roles: ReadonlySet<ServerProcessRole>
  readonly database: StoreDatabase
  /** A Sync process never serves recovery only. */
  readonly recoveryOnly: false
  status(): SyncProcessStatus
  started(): ReadonlySet<string>
  close(): Promise<void>
}

/** One admitted `/feed` socket. */
class FeedConnection {
  readonly id = randomUUID()
  principal: ClientPrincipal
  authzGeneration?: number
  wireVersion = 1
  caps = new Set<string>()
  /** The heartbeat's view of the socket's sign-in. */
  refreshedAt: number
  checking = false
  again = false
  valid = true

  constructor(
    readonly socket: NativeGatewaySocket,
    readonly sink: OrderedClientSend,
    readonly held: WorkspaceHold<SyncWorkspace>,
    readonly admitted: AdmittedClientUpgrade & { userId: UserId; userRole: UserRole },
    now: number,
  ) {
    this.principal = userClientPrincipal(this.id, admitted.userId, admitted.userRole)
    this.refreshedAt = now
  }

  get workspace(): SyncWorkspace {
    return this.held.workspace
  }

  /** The feed's view of this socket: built per call from its negotiated state. */
  peer(): FeedPeer {
    return {
      id: this.id,
      terminate: () => this.socket.terminate(),
      wireVersion: this.wireVersion,
      acceptsDelta: this.caps.has(CAP_METADATA_DELTA),
      syncHttp: this.caps.has(CAP_SYNC_HTTP_V1),
      send: (msg) => this.sink.send(msg as ServerMessage),
      sendSequence: (source) => this.sink.sendSequence(source as never),
    } as FeedPeer
  }
}

/** One workspace's composition in this process: made at its first socket, dropped after its last. */
export class SyncWorkspace {
  readonly connections = new Set<FeedConnection>()
  identityReady = false
  private closing: Promise<void> | undefined

  constructor(
    readonly id: WorkspaceId,
    readonly store: SessionStore,
    readonly memberOfRequest: MemberOfRequest,
    readonly revalidate: (held: {
      deviceSignInId?: string
      sameMachine?: true
      memberId: UserId
      role: UserRole
    }) => Promise<boolean>,
    readonly feed: FeedServing,
    readonly follower: MemberAccessFollower,
    private readonly database: StoreDatabase,
    /** The queued bytes its sockets may hold (POD-8093): a share of the process's. */
    readonly sendBudget: OrderedSendBudget,
    private readonly releaseIdentity: () => void,
  ) {}

  close(): Promise<void> {
    this.closing ??= (async () => {
      try {
        await this.follower.close()
      } finally {
        this.releaseIdentity()
        await this.database.releaseWorkspace(this.id)
      }
    })()
    return this.closing
  }

  /**
   * A drain's last step (POD-8491): its feed sockets close with the drain's code, 4451 or 4410
   * when the workspace's state ended it.
   */
  endSockets(why: DrainReason): void {
    const { code, reason } = drainCloseOf(why)
    for (const conn of [...this.connections]) {
      this.connections.delete(conn)
      this.feed.detach(conn.id)
      conn.held.release()
      conn.socket.end(code, reason)
    }
  }

  /** Whether the workspace has its feed identity; read again while it has none. */
  async ready(): Promise<boolean> {
    if (this.identityReady) return true
    this.identityReady = (await this.store.sync.readFeedIdentity()) !== null
    return this.identityReady
  }
}

/**
 * Start a Sync process: open the database read only and serve `/feed`. Builds nothing that
 * writes, and nothing of a serving process but the listener.
 */
/** Run one step of opening a socket; a failure names the step it failed in. */
async function step<T>(name: string, run: () => Promise<T> | T): Promise<T> {
  try {
    return await run()
  } catch (err) {
    throw new Error(`the Sync process failed at ${name}`, { cause: err })
  }
}

export async function startSyncProcess(options: SyncProcessOptions): Promise<SyncProcessHandle> {
  const errors = serverErrors(options.onServerError, 'sync', options.mode)
  const detach = errors.installProcessHandlers()
  try {
    const handle = await bootSyncProcess(options, errors.report)
    const close = handle.close.bind(handle)
    handle.close = async () => {
      try {
        await close()
      } finally {
        detach()
      }
    }
    return handle
  } catch (error) {
    errors.report('boot-failed', error)
    detach()
    throw error
  }
}

async function bootSyncProcess(
  options: SyncProcessOptions,
  reportError: ReportServerError,
): Promise<SyncProcessHandle> {
  const mode = options.mode ?? 'self-hosted'
  const routerAddresses = resolveRouterAddresses(process.env, options.routerAddresses)
  assertHostedIdentitySeam({
    hosted: mode === 'hosted',
    composes: true,
    seam: options.workspaces !== undefined,
    withoutSeamForTests: options.identityWithoutSeamForTests,
  })
  const effectKinds = options.effectKinds ?? SERVED_EFFECT_KINDS
  const hostMachine: HostMachine = mode === 'hosted' ? null : (options.hostMachine ?? null)
  const trustedProxyHops = options.trustedProxyHops ?? 0
  const started = new Set<string>()
  const database = await StoreDatabase.open(options.location, hostMachine, {
    createVaultKey: mode !== 'hosted',
    readOnly: true,
    // READ LEASES PER WORKSPACE (POD-8093): hosted, Postgres.
    ...(mode === 'hosted' ? { workspaceReadLeases: { exempt: () => false } } : {}),
    migrateAtBoot: false,
    wakeUp: options.wakeUp ?? storeWakeUpOptions(),
  })
  await database.localWakeUps?.start()
  database.wakeUps.start()
  const processReadiness = createProcessReadiness({
    storeOpen: () => database.isOpen,
    ledgerPassed: () => true,
    wakeUpReady: () => database.wakeUps.ready(),
  })
  started.add('sync.store')

  const sockets = new Set<NativeGatewaySocket>()
  const alive = new WeakSet<HeartbeatSocket>()
  const connectionOf = new Map<NativeGatewaySocket, FeedConnection>()
  /** Set at the stop: `/health` answers 503 and `/feed` takes no new socket (POD-8483). */
  let stopping = false
  const now = Date.now
  // POD-7987: collapsed, or the LEGACY replay fallback, chosen once at startup.
  const catchUp = catchUpAtStartup()

  async function compose(id: WorkspaceId): Promise<SyncWorkspace> {
    const store = await step('opening the workspace store', () => database.workspace(id))
    let workspace: SyncWorkspace | undefined
    let releaseIdentity: () => void = () => undefined
    try {
      const identity = await step('opening the identity', () =>
        openServerIdentity(store, {
          // A hosted workspace's seam, asked per workspace; self-hosted builds its own core.
          ...(mode === 'hosted' ? { seam: options.workspaces?.identity(id) } : {}),
          // Resolving a sign-in here stamps no last-seen time: this process writes nothing.
          readOnly: true,
        }),
      )
      releaseIdentity = () => identity.workspace.release()
      const memberOfRequest = createMemberOfRequest({
        workspaceId: id,
        identity: identity.workspace,
        users: store.users,
        trustedProxyHops,
        hostMachine,
        ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
        // Behind the main process the peer is that process: the facts are the ones it sent.
        ...(options.privateListener ? { factsOf: readRelayFacts } : {}),
      })
      const read = composeReadLedger(store, {
        effectExecutors: effectPublication(effectKinds),
        now,
      })
      const position = new FeedPosition({
        authority: read.authority,
        // The writing process mints the identity; this one only reads it (design 7).
        identity: new FeedIdentityRegistry(
          {
            readIdentity: async () => await store.sync.readFeedIdentity(),
            writeIdentity: async () => {
              throw new Error('the Sync process never mints a feed identity')
            },
          },
          () => randomUUID(),
        ),
        retention: { minAvailableSeq: async () => await store.sync.minAvailableSeq() },
        accessMoves: store.sync,
      })
      const feed = new FeedServing({
        workspaceId: id,
        authority: read.authority,
        wakeUps: database.wakeUps,
        position,
        accessAnswer: 'durable-rows',
        subscriptions: new SubscriptionRegistry(),
        // POD-7979, POD-7981: the bounds `/sync/delta` keeps, at resume. A resume past the gap
        // cutoff and inside the scan bound is framed from the head and healed over the
        // collapsed `/sync/delta`; past the scan bound it reloads.
        catchUp,
        // A delivery that moved someone's access is held until their member row is read again:
        // a member removed by that commit gets no frame of it, nor of a later one.
        beforeAccessMove: async () => {
          if (workspace) await readAccessNow(workspace)
        },
      })
      const follower = new MemberAccessFollower({
        workspaceId: id,
        wakeUps: database.wakeUps,
        connections: () => workspace?.connections ?? [],
        readAccess: async (ids) => await store.users.accessOf(ids),
        apply: (change) => {
          if (workspace) applyAccessChange(workspace, change)
        },
      })
      workspace = new SyncWorkspace(
        id,
        store,
        memberOfRequest,
        (held) => identity.workspace.revalidate(held as never),
        feed,
        follower,
        database,
        workspaceSendBudget(mode !== 'hosted'),
        releaseIdentity,
      )
      const composed = workspace
      follower.recheckSockets = (memberId) => {
        for (const conn of composed.connections) {
          if (conn.principal.user === memberId) recheck(conn)
        }
      }
      await step('starting the member follower', () => follower.start())
      log.info('workspace composed', { workspaceId: id })
      return workspace
    } catch (error) {
      if (workspace) await workspace.close()
      else {
        releaseIdentity()
        await database.releaseWorkspace(id)
      }
      throw error
    }
  }

  /** Read the members of this workspace's sockets now, and apply what changed. */
  const readAccessNow = async (workspace: SyncWorkspace): Promise<void> => {
    const members = [...new Set([...workspace.connections].map((c) => c.principal.user))]
    if (members.length === 0) return
    const rows = await workspace.store.users.accessOf(members)
    for (const member of members) {
      const row = rows.get(member)
      for (const conn of [...workspace.connections]) {
        if (conn.principal.user !== member) continue
        if (row === undefined || row.role === null) endAccess(conn)
      }
    }
  }

  const applyAccessChange = (
    workspace: SyncWorkspace,
    change: { memberId: UserId; generation: number; effect: string; role: UserRole | null },
  ): void => {
    for (const conn of [...workspace.connections]) {
      if (conn.principal.user !== change.memberId) continue
      if (conn.authzGeneration !== undefined && conn.authzGeneration > change.generation) continue
      if (change.effect === 'revoked' || change.role === null) {
        endAccess(conn)
      } else {
        // Feed visibility does not depend on the role (design 4.1); the heartbeat checks the
        // socket against the role it has now.
        conn.principal = userClientPrincipal(conn.id, conn.principal.user, change.role)
        conn.authzGeneration = change.generation
      }
    }
  }

  function endAccess(conn: FeedConnection): void {
    log.info('a feed socket ended: the member has no access', {
      workspaceId: conn.workspace.id,
      memberId: conn.principal.user,
    })
    detach(conn)
    const { code, reason } = SIGN_IN_ENDED_CLOSE.accessEnded
    conn.socket.end(code, reason)
  }

  /** The heartbeat's check of one socket's sign-in, as `/client`'s (`ws-server.ts`). */
  const recheck = (conn: FeedConnection): void => {
    const maintain = conn.admitted.maintain
    if (maintain === undefined) return
    if (conn.checking) {
      conn.again = true
      return
    }
    if (!conn.valid || now() - conn.refreshedAt > CLIENT_CREDENTIAL_VALIDITY_MAX_AGE_MS) {
      conn.valid = false
      conn.socket.terminate()
      return
    }
    conn.checking = true
    void Promise.resolve()
      .then(async () => {
        const valid = await maintain({ role: conn.principal.role } satisfies HeldRole)
        if (valid === true || !conn.workspace.connections.has(conn) || !conn.valid) return valid
        // A lost role signal can leave the held role stale. Apply the member's current access
        // before treating a failed role-bound check as a sign-out; revocation ends access here.
        conn.workspace.follower.check(conn.principal.user)
        await conn.workspace.follower.settled()
        if (!conn.workspace.connections.has(conn) || !conn.valid) return false
        return await maintain({ role: conn.principal.role } satisfies HeldRole)
      })
      .then(
        (valid) => {
          if (!conn.workspace.connections.has(conn) || !conn.valid) return
          conn.valid = valid === true
          conn.refreshedAt = now()
          if (!conn.valid) {
            log.info('a feed socket ended: its sign-in ended', {
              workspaceId: conn.workspace.id,
              memberId: conn.principal.user,
            })
            detach(conn)
            const { code, reason } = SIGN_IN_ENDED_CLOSE.signedOut
            conn.socket.end(code, reason)
          }
        },
        () => {
          if (!conn.workspace.connections.has(conn)) return
          conn.valid = false
          conn.socket.terminate()
        },
      )
      .finally(() => {
        conn.checking = false
        if (conn.again && conn.workspace.connections.has(conn)) {
          conn.again = false
          recheck(conn)
        }
      })
  }

  // Sync has no capacity or load gate: each workspace with a client app needs one store and
  // a follower. Compose stays before authentication because the member check needs its
  // identity. The failed-admission counts (POD-8093, admission-refusals.ts) bound the composes
  // an unauthenticated caller can cause: per caller address and per (workspace, address), never
  // per workspace alone. Hosted only, as in the serving processes.
  const host = new WorkspaceHost<SyncWorkspace>({
    compose: (id) => options.composeForTests?.(id, () => compose(id)) ?? compose(id),
    // Self-hosted knows its one workspace, including before its feed identity exists. Hosted:
    // provisioned, and neither suspended nor deleted (POD-8491).
    exists:
      mode === 'hosted'
        ? async (id) => await database.workspaceLifecycle.admission(id)
        : async () => true,
    idleDropMs: 0,
    failedLoadBackoffMs: 0,
  })

  function detach(conn: FeedConnection): void {
    if (!conn.workspace.connections.delete(conn)) return
    conn.workspace.feed.detach(conn.id)
    conn.held.release()
  }

  /** The request as the members' resolution reads it: the peer this listener saw. */
  const peerAddresses = new WeakMap<Request, string>()
  const admissionRefusals = mode === 'hosted' ? new AdmissionRefusals() : undefined
  const admission = admissionRefusals
    ? admissionGuard(
        admissionRefusals,
        (request) =>
          peerAddresses.get(request) ?? request.headers.get('x-podium-peer-address') ?? undefined,
        { routers: routerAddresses },
      )
    : undefined
  const edgeFactsOf = options.privateListener
    ? readRelayFacts
    : connectionFactsOf({ trustedProxyHops, hostMachine })
  const identityCore = options.workspaces?.identityCore
  const edge = createWorkspaceEdge({
    mode,
    host,
    // THE MEMBERSHIP TEST OF A SUSPENDED WORKSPACE (POD-8491) beside the member gate: one read.
    ...(identityCore
      ? sharedIdentityEdge(identityCore, edgeFactsOf, (id, accountId) =>
          database.activeMemberOfAccount(id, accountId),
        )
      : {}),
    ...(admission ? { admission } : {}),
  })
  // A SUSPENSION THAT LANDS ON A WORKSPACE THIS PROCESS SERVES drains it (POD-8491): its feed
  // sockets close with 4451 or 4410.
  const stopFollowingSuspensions =
    mode === 'hosted'
      ? followSuspensions({
          wakeUps: database.wakeUps,
          statesOf: (ids) => database.workspaceLifecycle.statesOf(ids),
          present: () => host.presentIds(),
          drain: (id, reason) => host.drain(id, reason),
        })
      : undefined
  const observed = (request: Request): Request => {
    const headers = new Headers(request.headers)
    const peer = peerAddresses.get(request)
    if (peer) headers.set('x-podium-peer-address', peer)
    else headers.delete('x-podium-peer-address')
    return new Request(request, { headers })
  }

  interface FeedSocketData {
    held: WorkspaceHold<SyncWorkspace>
    admitted: AdmittedClientUpgrade & { userId: UserId; userRole: UserRole }
    connection?: FeedConnection
  }

  function onFrame(conn: FeedConnection, raw: string | Buffer): void {
    if (typeof raw !== 'string') {
      protocolError(conn)
      return
    }
    let msg: ClientMessage
    try {
      msg = parseClientMessage(raw)
    } catch {
      protocolError(conn)
      return
    }
    if (msg.type === 'ping') {
      conn.sink.send({ type: 'pong', serverTime: now() } as ServerMessage)
      return
    }
    if (msg.type !== 'hello') {
      protocolError(conn)
      return
    }
    void hello(conn, msg).catch((err: unknown) => {
      log.warn('a feed hello failed', { err })
      conn.socket.terminate()
    })
  }

  const hello = async (conn: FeedConnection, msg: Extract<ClientMessage, { type: 'hello' }>) => {
    if (!msg.caps?.includes(CAP_SYNC_HTTP_V1)) {
      conn.socket.terminate()
      return
    }
    const version = negotiateVersion(
      { min: msg.wireVersionMin ?? msg.wireVersion ?? 1, max: msg.wireVersion ?? 1 },
      { wire: CLIENT_WIRE_VERSION, min: MIN_CLIENT_WIRE_VERSION },
    )
    if (!version.ok) {
      conn.socket.terminate()
      return
    }
    conn.wireVersion = version.agreed
    conn.caps = new Set(msg.caps)
    const refusal = conn.workspace.feed.renegotiate(
      conn.peer(),
      conn.principal,
      conn.principal,
      msg.feedCursor,
    )
    if (refusal !== null) {
      conn.socket.terminate()
      return
    }
    conn.socket.helloComplete()
    const kindTokens = await readKindTokens(conn.workspace.store.sync, effectKinds)
    if (!conn.workspace.connections.has(conn)) return
    conn.sink.send({
      type: 'welcome',
      wireVersion: conn.wireVersion,
      clientId: conn.id,
      caps: [],
      kindTokens,
    } as ServerMessage)
  }

  const protocolError = (conn: FeedConnection): void => {
    log.info('a feed socket ended: a frame that is not a feed frame', {
      workspaceId: conn.workspace.id,
    })
    detach(conn)
    conn.socket.end(FEED_PROTOCOL_ERROR_CLOSE.code, FEED_PROTOCOL_ERROR_CLOSE.reason)
  }

  const websocket: NativeWebSocketHandler<FeedSocketData> = {
    data: {} as FeedSocketData,
    // The private listener's one peer is the main process, which compresses the client leg.
    perMessageDeflate: options.privateListener ? false : { compress: '3KB', decompress: '3KB' },
    maxPayloadLength: CLIENT_MESSAGE_BYTES,
    backpressureLimit: NATIVE_BACKPRESSURE_LIMIT_BYTES,
    closeOnBackpressureLimit: false,
    idleTimeout: 0,
    sendPings: false,
    open(native: NativeServerWebSocket<FeedSocketData>) {
      const socket = new NativeGatewaySocket(native)
      socket.expectHello()
      const sink = new OrderedClientSend(
        socket,
        CLIENT_PLANE_LIVENESS,
        native.data.held.workspace.sendBudget,
      )
      const conn = new FeedConnection(socket, sink, native.data.held, native.data.admitted, now())
      sink.describe(conn.id)
      native.data.connection = conn
      sockets.add(socket)
      alive.add(socket)
      connectionOf.set(socket, conn)
      // The upgrade's hold on the composition is now this socket's.
      conn.workspace.connections.add(conn)
      conn.workspace.follower.admitted(conn)
      socket.on('message', (raw) => onFrame(conn, raw))
      socket.on('close', () => {
        sink.dispose()
        sockets.delete(socket)
        connectionOf.delete(socket)
        detach(conn)
      })
    },
    message(native, message) {
      native.data.connection?.socket.emit('message', message)
    },
    drain(native) {
      native.data.connection?.socket.emit('drain')
    },
    pong(native) {
      const conn = native.data.connection
      if (!conn) return
      alive.add(conn.socket)
      conn.socket.emit('pong')
    },
    close(native) {
      native.data.connection?.socket.emit('close')
    },
  }

  /**
   * Admit a `/feed` upgrade and upgrade it. A plain request (`server` undefined) gets the same
   * checks and the refusal the upgrade would get, or 400 `upgrade_required` where the upgrade
   * would be accepted: the main process's pipe asks this way when its own upgrade to the child
   * was refused, because a refused WebSocket client learns no body (POD-7767).
   */
  async function upgradeFeed(
    request: Request,
    url: URL,
    server: NativeServer<FeedSocketData> | undefined,
  ): Promise<Response | undefined> {
    let held: WorkspaceHold<SyncWorkspace> | undefined
    const observedRequest = observed(request)
    try {
      const answer = await admitClientUpgrade(request, url, {
        ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
        onOriginRefused: (info) => log.warn('refused a feed socket from another origin', info),
        bindWorkspace: async () => {
          const bound = await edge.bind(observedRequest, true)
          if (bound.kind === 'refused') return { refused: bound.refusal }
          if (bound.kind !== 'bound')
            return { refused: { status: 404, body: { error: 'not_found' } } }
          return { workspaceId: bound.workspace.id }
        },
        // The edge's host already refused a hosted workspace with no feed row.
        serves: () => true,
        readiness: async (workspaceId) => {
          held = await step('composing the workspace', () =>
            host.acquire(workspaceId, 'client-socket'),
          )
          const workspace = held.workspace
          return (await step('reading the feed identity', () => workspace.ready()))
            ? undefined
            : NO_FEED_IDENTITY
        },
        principalForClient: async () => {
          const workspace = held?.workspace
          if (workspace === undefined) return undefined
          const resolution = await step('resolving the member', () =>
            workspace.memberOfRequest(observedRequest),
          )
          if (resolution.kind !== 'member') {
            // Refused for its credential or its membership: counted (POD-8093).
            admission?.record(observedRequest, workspace.id)
            return { refused: refusalAnswer(resolution) }
          }
          const { memberId, role, deviceSignIn } = resolution
          const heldSignIn = deviceSignIn
            ? { deviceSignInId: deviceSignIn.id, memberId, role }
            : { sameMachine: true as const, memberId, role }
          return {
            userId: memberId,
            userRole: role,
            ...(deviceSignIn ? { credentialId: deviceSignIn.id } : {}),
            maintain: (current: HeldRole) =>
              workspace.revalidate({ ...heldSignIn, role: current.role }),
          }
        },
      })
      if ('refused' in answer) return answer.refused
      const { admitted } = answer
      const workspace = held?.workspace
      if (
        held === undefined ||
        workspace === undefined ||
        admitted.userId === undefined ||
        admitted.userRole === undefined
      ) {
        return new Response('Unauthorized', { status: 401, headers: { connection: 'close' } })
      }
      if (server === undefined) return jsonRefusal(400, { error: 'upgrade_required' })
      const data: FeedSocketData = {
        held,
        admitted: { ...admitted, userId: admitted.userId, userRole: admitted.userRole },
      }
      if (!server.upgrade(request, { data })) {
        return new Response('WebSocket upgrade failed', { status: 400 })
      }
      // Handed to the socket: `open` keeps it, `close` releases it.
      held = undefined
      return undefined
    } finally {
      held?.release({ linger: false })
      edge.release(observedRequest, { linger: false })
    }
  }

  const tails = (): SyncProcessStatus['tails'] =>
    Object.fromEntries(
      host.loadedIds().map((id) => {
        const workspace = host.loaded(id) as SyncWorkspace
        const tail = workspace.feed.logTail()
        return [
          workspace.id,
          {
            position: tail.position() ?? null,
            reads: tail.reads,
            following: workspace.feed.followsLog(),
          },
        ]
      }),
    )
  const totals = (byWorkspace: SyncProcessStatus['tails']): SyncProcessTotals => ({
    role: 'sync',
    roles: [...SYNC_PROCESS_ROLES],
    sockets: sockets.size,
    compositions: host.counts().loaded,
    ...(admissionRefusals ? { admissionRefusals: admissionRefusals.totals() } : {}),
    started: [...started].sort(),
    tailsFollowing: Object.values(byWorkspace).filter((tail) => tail.following).length,
    version: captureServerBuildVersion(),
  })
  const status = (): SyncProcessStatus => {
    const byWorkspace = tails()
    return { ...totals(byWorkspace), tails: byWorkspace }
  }
  const runtimeHealth = new ProcessRuntimeHealth({
    jobLag: async () => [],
    commandAge: async () => await database.runtimeCommandAge(host.loadedIds()),
    live: () => ({ liveWorkspaces: 0, sessionsInMemory: 0 }),
  })

  const privateListener = options.privateListener
  const listenOn =
    privateListener === undefined
      ? { port: options.port ?? 0, hostname: options.host ?? '127.0.0.1' }
      : 'unix' in privateListener
        ? { unix: privateListener.unix }
        : { port: 0, hostname: '127.0.0.1' }
  const secret = privateListener && 'secret' in privateListener ? privateListener.secret : undefined
  const metrics = processMetrics(process.env.PODIUM_METRICS === '1' && !privateListener)
  const operatorToken = operatorTokenFor(mode, process.env)
  const operatorTokens = operatorTokensFor(mode, process.env)
  const build = {
    wireVersion: CLIENT_WIRE_VERSION,
    minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
    wireSchemaDigest: wireSchemaDigest(),
    appVersion: captureServerBuildVersion(),
    instanceId: resolveInstanceId(),
  }
  const diagnostics = async () => {
    const snapshot =
      mode === 'hosted' ? await runtimeHealth.diagnostics() : await runtimeHealth.snapshot()
    await runtimeHealth.summary(snapshot)
    return { ...totals(tails()), process: { load: snapshot.load }, runtime: snapshot.runtime }
  }
  const server = serveNative<FeedSocketData>({
    ...listenOn,
    maxRequestBodySize: CLIENT_MESSAGE_BYTES,
    websocket,
    fetch: metrics.publicFetch<FeedSocketData>(async (request, srv) => {
      // Windows' private listener is a loopback port: only the main process knows the secret.
      if (secret !== undefined && !relaySecretMatches(request, secret)) {
        return jsonRefusal(403, { error: 'forbidden' })
      }
      const peer = srv.requestIP?.(request)?.address
      // The operator paths are never the front's (POD-9106, live-directory/front-guard.ts).
      if (refusedToFront(request, peer, routerAddresses)) return frontRefusal()
      if (peer) peerAddresses.set(request, peer)
      const url = new URL(request.url)
      const path = routedPath(request)
      // A stopping process answers 503: the front sends it no new socket (POD-8483).
      if (path === '/health')
        return stopping
          ? Response.json({ ok: false, role: 'sync', stopping: true }, { status: 503 })
          : Response.json({ ok: true, role: 'sync' })
      if (request.method === 'GET' && path === '/ready')
        return processReadinessResponse(processReadiness.status())
      if (path === '/version')
        return Response.json(
          privateListener && mode === 'self-hosted' ? await diagnostics() : build,
        )
      if (
        mode === 'hosted' &&
        path === '/operator/version' &&
        (operatorToken !== undefined || operatorTokens.length > 0)
      ) {
        const headers = { 'cache-control': 'no-store' }
        if (
          !(
            (operatorToken !== undefined && hasOperatorToken(request, operatorToken)) ||
            operatorTokens.some(({ token }) => hasOperatorToken(request, token))
          )
        )
          return Response.json({ error: 'unauthorized' }, { status: 401, headers })
        if (request.method !== 'GET')
          return Response.json({ error: 'not_found' }, { status: 404, headers })
        return Response.json(await diagnostics(), { headers })
      }
      if (path === '/feed') {
        if (stopping) return jsonRefusal(503, { error: 'server_stopping' })
        const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket'
        try {
          return await upgradeFeed(request, url, upgrade ? srv : undefined)
        } catch (err) {
          reportError('http-5xx', err, { route: '/feed' })
          const chain: string[] = []
          for (let at: unknown = err; at !== undefined && chain.length < 5; ) {
            chain.push(at instanceof Error ? (at.stack ?? at.message) : String(at))
            at = at instanceof Error ? at.cause : undefined
          }
          log.error('a feed socket could not be opened', { causes: chain.join('\n<- ') })
          return Response.json({ error: 'internal' }, { status: 500 })
        }
      }
      return Response.json({ error: 'not_found' }, { status: 404 })
    }),
  })
  let scrape: ReturnType<typeof metrics.listen>
  try {
    scrape = metrics.listen({
      health: runtimeHealth,
      ready: () => processReadiness.status().ready,
      probe: () => database.jobs.nextDue('worker'),
      data: () => host.counts().loaded,
      runners: [],
      sockets: () => ({ client: 0, daemon: 0, feed: sockets.size }),
    })
  } catch (error) {
    await server.stop(true)
    runtimeHealth.close()
    await host.close()
    await database.close()
    throw error
  }
  started.add('sync.feed')

  const heartbeat = CLIENT_PLANE_LIVENESS.startHeartbeat(
    sockets,
    alive,
    options.heartbeatTimers,
    () => {
      for (const conn of connectionOf.values()) recheck(conn)
    },
  )
  log.info('serving sockets', {
    roles: 'sync',
    paths: ['/feed'],
    ...(privateListener && 'unix' in privateListener
      ? { socket: privateListener.unix }
      : { port: server.port }),
  })

  let closing: Promise<void> | undefined
  const stopWindow = options.stopWindowMs ?? syncStopWindowMs(privateListener === undefined)
  /**
   * THE STOP (POD-8483): every feed socket open now is closed with 1012 (service restart), in
   * batches spread evenly over the stop window, so the client apps of this process come back to
   * the others, and catch up through the api, a few at a time rather than all in one second.
   */
  const closeFeedSocketsOver = async (windowMs: number): Promise<void> => {
    const open = [...connectionOf.values()]
    if (open.length === 0 || windowMs <= 0) return
    const batches = Math.max(1, Math.min(open.length, Math.floor(windowMs / STOP_BATCH_MIN_MS)))
    const every = windowMs / batches
    log.info('stopping: closing the feed sockets over the stop window', {
      sockets: open.length,
      batches,
      windowMs,
    })
    let next = 0
    for (let batch = 0; batch < batches; batch++) {
      if (batch > 0) await new Promise((resolve) => setTimeout(resolve, every))
      const end = Math.floor(((batch + 1) * open.length) / batches)
      for (; next < end; next++) {
        const conn = open[next] as FeedConnection
        // Closed by its client app meanwhile.
        if (!connectionOf.has(conn.socket)) continue
        detach(conn)
        conn.socket.end(SERVICE_RESTART_CLOSE.code, SERVICE_RESTART_CLOSE.reason)
      }
    }
  }
  return {
    // A Unix socket listener has no port.
    port: server.port ?? 0,
    roles: SYNC_PROCESS_ROLES,
    database,
    recoveryOnly: false,
    status,
    started: () => started,
    close: () => {
      processReadiness.stop()
      stopping = true
      closing ??= (async () => {
        heartbeat.stop()
        stopFollowingSuspensions?.()
        await closeFeedSocketsOver(stopWindow)
        await scrape?.stop(true)
        runtimeHealth.close()
        for (const socket of sockets) socket.terminate()
        await server.stop(true)
        await host.close()
        await database.close()
      })()
      return closing
    },
  }
}

/** The shortest time between two batches of a stop's socket closes (POD-8483). */
const STOP_BATCH_MIN_MS = 100

/** A socket's sign-in check fails closed when its last answer is older than two heartbeats. */
const CLIENT_CREDENTIAL_VALIDITY_MAX_AGE_MS = CLIENT_PLANE_LIVENESS.heartbeatIntervalMs * 2
