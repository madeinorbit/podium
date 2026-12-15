/**
 * ONE WORKSPACE'S SOCKETS IN THIS PROCESS (POD-8102; design "Many workspaces per machine
 * process", POD-8084, section 2.1 and 3.6).
 *
 * A live composition holds the client and daemon sockets admitted to its workspace: the sets
 * the heartbeats walk, the credentials they were admitted with and the entitlement each
 * client socket last proved. The process keeps one heartbeat per plane and walks the sockets
 * of every live composition; nothing here starts a timer.
 *
 * A member id is unique only inside its workspace (srv/modules/perf/principal.ts), so a
 * member's recheck is asked of the composition of the workspace it is a member of, and
 * reaches that workspace's sockets only.
 */
import type { UserId, UserRole } from '@podium/model'
import {
  SIGN_IN_ENDED_CLOSE,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import type { DrainReason } from '../workspace-host'
import type { NativeGatewaySocket } from './native-socket'
import { type OrderedSendBudget, workspaceSendBudget } from './ordered-client-send'
import { CLIENT_PLANE_LIVENESS } from './plane-liveness'

/** What a client socket held, as the heartbeat revalidates it. */
export interface HeldRole {
  readonly role: UserRole
}

/** A client socket's entitlement, as the heartbeat last checked it. */
export interface PrincipalValidity {
  maintain: (current: HeldRole) => Promise<boolean>
  /** Refresh member access after a failed role-bound check, before deciding the sign-in ended. */
  refreshAccess?: () => Promise<void>
  readonly userId: UserId | undefined
  /** The role the socket's connection holds now; its admitted role until registered. */
  role: () => UserRole
  refreshedAt: number
  pending: boolean
  /** A recheck asked for while a check ran: run one more when it ends. */
  again: boolean
  valid: boolean
}

/** A socket's validity fails closed if its heartbeat refresh is older than two ticks. */
export const CLIENT_CREDENTIAL_VALIDITY_MAX_AGE_MS = CLIENT_PLANE_LIVENESS.heartbeatIntervalMs * 2

export interface WorkspaceSocketCounts {
  readonly clients: number
  readonly daemons: number
}

export class WorkspaceSockets {
  readonly clients = new Set<NativeGatewaySocket>()
  readonly daemons = new Set<NativeGatewaySocket>()
  /** Live wiring before proof; closed with the workspace, excluded from its machine limit. */
  readonly pendingDaemons = new Set<NativeGatewaySocket>()
  readonly principalValidity = new Map<NativeGatewaySocket, PrincipalValidity>()
  readonly clientsByCredential = new Map<string, Set<NativeGatewaySocket>>()
  /**
   * Set once the workspace's composition began to close here: a frame that arrives on one of
   * its sockets is dropped and not acknowledged (design 3.6), and a close handler does nothing.
   */
  private draining = false

  constructor(
    private readonly now: () => number = Date.now,
    /** The queued bytes its client sockets may hold (POD-8093): a share of the process's. */
    readonly sendBudget: OrderedSendBudget = workspaceSendBudget(true),
  ) {}

  get closing(): boolean {
    return this.draining
  }

  /** From now on frames are dropped: the composition is closing (design 3.6 step 1). */
  stopFrames(): void {
    this.draining = true
  }

  counts(): WorkspaceSocketCounts {
    return { clients: this.clients.size, daemons: this.daemons.size }
  }

  addCredential(credentialId: string, socket: NativeGatewaySocket): void {
    const current = this.clientsByCredential.get(credentialId)
    if (current) current.add(socket)
    else this.clientsByCredential.set(credentialId, new Set([socket]))
  }

  dropCredential(credentialId: string, socket: NativeGatewaySocket): void {
    const current = this.clientsByCredential.get(credentialId)
    current?.delete(socket)
    if (current?.size === 0) this.clientsByCredential.delete(credentialId)
  }

  /** Forget a closed socket. */
  forget(socket: NativeGatewaySocket, credentialId: string | undefined): void {
    this.clients.delete(socket)
    this.daemons.delete(socket)
    this.pendingDaemons.delete(socket)
    this.principalValidity.delete(socket)
    if (credentialId !== undefined) this.dropCredential(credentialId, socket)
  }

  /** The heartbeat's check of one client socket's entitlement. */
  checkPrincipal(socket: NativeGatewaySocket, state: PrincipalValidity): void {
    // A hung provider cannot keep a socket alive indefinitely or queue more work.
    if (!state.valid || this.now() - state.refreshedAt > CLIENT_CREDENTIAL_VALIDITY_MAX_AGE_MS) {
      state.valid = false
      socket.terminate()
      return
    }
    if (state.pending) return
    state.pending = true
    void Promise.resolve()
      .then(async () => {
        const valid = await state.maintain({ role: state.role() })
        if (
          valid === true ||
          state.refreshAccess === undefined ||
          this.principalValidity.get(socket) !== state ||
          !state.valid
        )
          return valid
        // The heartbeat may beat the lost-signal healing poll. Refresh the member's row so a
        // role change becomes the socket's role; a revoked member is closed as access ended.
        await state.refreshAccess()
        if (this.principalValidity.get(socket) !== state || !state.valid) return false
        return await state.maintain({ role: state.role() })
      })
      .then(
        (valid) => {
          if (this.principalValidity.get(socket) !== state || !state.valid) return
          state.valid = valid === true
          state.refreshedAt = this.now()
          // POD-8449: an answered no ends the sign-in, in words the client apps show (as the
          // Sync process's `/feed`); a dropped socket would only be redialled.
          if (!state.valid) {
            const { code, reason } = SIGN_IN_ENDED_CLOSE.signedOut
            socket.end(code, reason)
          }
        },
        () => {
          if (this.principalValidity.get(socket) !== state) return
          state.valid = false
          socket.terminate()
        },
      )
      .finally(() => {
        state.pending = false
        if (state.again && this.principalValidity.get(socket) === state) {
          state.again = false
          this.checkPrincipal(socket, state)
        }
      })
  }

  /** Every client socket's check, as a heartbeat tick runs it. */
  maintainPrincipals(): void {
    for (const [socket, state] of this.principalValidity) this.checkPrincipal(socket, state)
  }

  /**
   * Run the heartbeat's check of every socket of this member of THIS workspace now, instead of
   * at the next heartbeat (POD-7288): their sign-ins may have ended on another process.
   */
  recheckMember(memberId: UserId): void {
    for (const [socket, state] of this.principalValidity) {
      if (state.userId !== memberId) continue
      // A check that started before the sign-in ended may still answer yes: ask again after it.
      if (state.pending) state.again = true
      else this.checkPrincipal(socket, state)
    }
  }

  /** Close the sockets of a device sign-in in this workspace with `code`; false when it had none. */
  revokeCredential(credentialId: string, code: number, reason: string): boolean {
    const sockets = this.clientsByCredential.get(credentialId)
    if (!sockets) return false
    for (const socket of sockets) socket.end(code, reason)
    this.clientsByCredential.delete(credentialId)
    return true
  }

  /**
   * CLOSE EVERY SOCKET OF THE WORKSPACE, after its composition closed (design 3.6 step 4):
   * `4451 workspace_suspended` or `4410 workspace_deleted` when its state ended it (POD-8491),
   * else `4503 workspace_moved`; their close handlers find a closed composition and do nothing.
   */
  endSockets(why: DrainReason): void {
    this.draining = true
    const { code, reason } = drainCloseOf(why)
    for (const socket of [...this.clients, ...this.daemons]) socket.end(code, reason)
    // An unproven peer must not learn whether the workspace was suspended or deleted.
    for (const socket of this.pendingDaemons)
      socket.end(WORKSPACE_MOVED_CLOSE.code, WORKSPACE_MOVED_CLOSE.reason)
  }

  /** Terminate every socket at once: the process's socket plane closes. */
  terminateAll(): void {
    this.draining = true
    for (const socket of [...this.clients, ...this.daemons, ...this.pendingDaemons])
      socket.terminate()
    this.clients.clear()
    this.daemons.clear()
    this.pendingDaemons.clear()
    this.principalValidity.clear()
    this.clientsByCredential.clear()
  }
}

/** The close a drain ends a workspace's sockets with (POD-8491): its state's, else 4503. */
export function drainCloseOf(why: DrainReason): { readonly code: number; readonly reason: string } {
  if (why === 'suspended') return WORKSPACE_SUSPENDED_CLOSE
  if (why === 'deleted') return WORKSPACE_DELETED_CLOSE
  return WORKSPACE_MOVED_CLOSE
}
