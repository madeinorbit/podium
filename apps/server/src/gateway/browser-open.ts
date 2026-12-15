import type { Attribution, MachineId, SessionId, UserId } from '@podium/model'
import { actorSystem, actorUser } from '@podium/model'
import type {
  ClientMessage,
  SessionOpenUrlResultMessage,
  SubscriptionRegistry,
} from '@podium/protocol'
import {
  asSubscriberId,
  MAX_BROWSER_OPEN_TTL_MS,
  MAX_PENDING_BROWSER_OPENS,
  MAX_PENDING_BROWSER_OPENS_PER_SESSION,
  roomRoutingKey,
  SessionOpenUrlMessage,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { mayReachPrivate } from '../issue-authz'
import { isRefusedSend } from '../modules/machines/refused-send'
import type { ClientConn, ClientRegistry } from './client-registry'

interface BrowserOpenSession {
  machineId: MachineId
}

interface BrowserOpenOwnership {
  owner: UserId
}

export interface BrowserOpenGatewayDeps {
  now(): number
  clients: ClientRegistry
  subscriptions: SubscriptionRegistry
  session(sessionId: SessionId): BrowserOpenSession | undefined
  sessionOwner(sessionId: SessionId): Promise<BrowserOpenOwnership | undefined>
  /** A refused callback (no link to the machine here, POD-8023) rejects or throws. */
  toMachine(machineId: MachineId, message: ControlMessage): void | Promise<void>
}

/**
 * Gateway/control-plane choreography for remote browser-open requests.
 *
 * This owns transport-principal attribution, visibility-gated client routing,
 * deferred delivery, callback forwarding and expiry. Session lifecycle only
 * supplies the current host lookup; it does not interpret this control flow.
 */
export class BrowserOpenGateway {
  // NOT the daemon-RPC correlator (POD-318), judged deliberately. What is keyed
  // here is a SESSION-SCOPED COMPOSITE (sessionId + requestId), not a request id
  // minted by the broker, and the entries are user-facing: they survive to be
  // re-offered to a client that connects later, they expire on a clock the user
  // experiences, and a callback can arrive without any prior server request.
  // That is an offer lifecycle, not a request/reply round-trip.
  private readonly pending = new Map<string, SessionOpenUrlMessage>()
  private readonly resolvers = new Map<string, Attribution>()
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly deps: BrowserOpenGatewayDeps) {}

  dispose(): void {
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
    this.pending.clear()
    this.resolvers.clear()
  }

  replayPending(client: ClientConn): void {
    for (const request of this.pending.values()) {
      if (this.clientInSessionRoom(client, request.sessionId)) {
        this.deps.clients.deliverAccountEvent(client, request)
      }
    }
  }

  onOpenUrl(request: SessionOpenUrlMessage): void {
    // Runtime events can reach this port without passing the daemon wire schema.
    const parsed = SessionOpenUrlMessage.safeParse(request)
    if (!parsed.success) return
    const now = this.deps.now()
    if (!this.deps.session(request.sessionId) || request.expiresAt <= now) return
    const requestKey = this.key(request.sessionId, request.requestId)
    if (this.pending.has(requestKey)) return
    if (this.pending.size >= MAX_PENDING_BROWSER_OPENS) return
    let sessionPending = 0
    for (const pending of this.pending.values()) {
      if (pending.sessionId === request.sessionId) sessionPending++
    }
    if (sessionPending >= MAX_PENDING_BROWSER_OPENS_PER_SESSION) return
    // The daemon chooses the deadline. Clamp it before retaining or forwarding
    // it, both to bound retention and to avoid setTimeout's 32-bit overflow.
    request = {
      ...parsed.data,
      expiresAt: Math.min(request.expiresAt, now + MAX_BROWSER_OPEN_TTL_MS),
    }
    this.pending.set(requestKey, request)
    const timer = setTimeout(
      () => this.expire(request.sessionId, request.requestId),
      Math.max(1, request.expiresAt - now),
    )
    timer.unref?.()
    this.expiryTimers.set(requestKey, timer)

    for (const client of this.recipients(request.sessionId)) {
      this.deps.clients.deliverAccountEvent(client, request)
    }
  }

  onOpenUrlResult(machineId: MachineId, message: SessionOpenUrlResultMessage): void {
    const session = this.deps.session(message.sessionId)
    if (!session || session.machineId !== machineId) return
    const requestKey = this.key(message.sessionId, message.requestId)
    if (!this.pending.has(requestKey)) return
    // The daemon is authenticated as a machine, not as the human who resolved
    // this login. Preserve the actor stamped at the browser command boundary.
    const resolvedBy = this.resolvers.get(requestKey)
    const { resolvedBy: _ignoredPayloadIdentity, ...result } = message
    if (message.status !== 'failed') this.clear(message.sessionId, message.requestId)
    this.deliverResult({ ...result, ...(resolvedBy ? { resolvedBy } : {}) })
  }

  async submitCallback(
    client: ClientConn,
    message: Extract<ClientMessage, { type: 'sessionOpenUrlCallback' }>,
  ): Promise<void> {
    const maySee = await this.clientMaySeeSession(client, message.sessionId)
    const requestKey = this.key(message.sessionId, message.requestId)
    const request = this.pending.get(requestKey)
    const session = this.deps.session(message.sessionId)
    const resolvedBy = this.resolutionActor(client)
    if (
      !request ||
      !session ||
      request.expiresAt <= this.deps.now() ||
      !this.clientInSessionRoom(client, message.sessionId) ||
      !maySee
    ) {
      this.deps.clients.deliverAccountEvent(client, {
        type: 'sessionOpenUrlResult',
        sessionId: message.sessionId,
        requestId: message.requestId,
        status: 'expired',
        resolvedBy,
      })
      return
    }
    this.resolvers.set(requestKey, resolvedBy)
    try {
      await this.deps.toMachine(session.machineId, {
        type: 'sessionOpenUrlCallback',
        sessionId: message.sessionId,
        requestId: message.requestId,
        url: message.url,
        resolvedBy,
      })
    } catch (error) {
      if (!isRefusedSend(error)) throw error
      // Never queued for a later connect (POD-8023). The request stays open, so the
      // person can paste the address again once the machine is back.
      this.deps.clients.deliverAccountEvent(client, {
        type: 'sessionOpenUrlResult',
        sessionId: message.sessionId,
        requestId: message.requestId,
        status: 'failed',
        error: 'The machine running this session is offline. Try again once it is back.',
        resolvedBy,
      })
    }
  }

  async dismiss(
    client: ClientConn,
    message: Extract<ClientMessage, { type: 'sessionOpenUrlDismiss' }>,
  ): Promise<void> {
    // No session-room requirement here, unlike delivery: the pending-login card
    // is shell-wide, while the room is joined only while that session's agent
    // panel is open. Requiring the room made the X a silent no-op everywhere
    // else, and the un-revoked request was re-offered on the next join.
    // Visibility (the owner check) is the authorization.
    const maySee = await this.clientMaySeeSession(client, message.sessionId)
    const requestKey = this.key(message.sessionId, message.requestId)
    if (!this.pending.has(requestKey) || !maySee) return
    const session = this.deps.session(message.sessionId)
    const resolvedBy = this.resolutionActor(client)
    this.clear(message.sessionId, message.requestId)
    if (session) {
      this.deps.toMachine(session.machineId, {
        type: 'sessionOpenUrlDismiss',
        sessionId: message.sessionId,
        requestId: message.requestId,
        resolvedBy,
      })
    }
    const result: SessionOpenUrlResultMessage = {
      type: 'sessionOpenUrlResult',
      sessionId: message.sessionId,
      requestId: message.requestId,
      status: 'dismissed',
      resolvedBy,
    }
    this.deliverResult(result)
    // Room delivery skips a dismisser outside the room; it still gets its answer.
    if (!this.clientInSessionRoom(client, message.sessionId)) {
      this.deps.clients.deliverAccountEvent(client, result)
    }
  }

  private key(sessionId: SessionId, requestId: string): string {
    return `${sessionId}:${requestId}`
  }

  private clear(sessionId: SessionId, requestId: string): void {
    const requestKey = this.key(sessionId, requestId)
    this.pending.delete(requestKey)
    this.resolvers.delete(requestKey)
    const timer = this.expiryTimers.get(requestKey)
    if (timer) clearTimeout(timer)
    this.expiryTimers.delete(requestKey)
  }

  private expire(sessionId: SessionId, requestId: string): void {
    const requestKey = this.key(sessionId, requestId)
    if (!this.pending.has(requestKey)) return
    this.clear(sessionId, requestId)
    const session = this.deps.session(sessionId)
    const resolvedBy: Attribution = {
      actor: actorSystem('browser-open-expiry'),
      onBehalfOf: null,
    }
    if (session) {
      this.deps.toMachine(session.machineId, {
        type: 'sessionOpenUrlDismiss',
        sessionId,
        requestId,
        resolvedBy,
      })
    }
    this.deliverResult({
      type: 'sessionOpenUrlResult',
      sessionId,
      requestId,
      status: 'expired',
      resolvedBy,
    })
  }

  private async clientMaySeeSession(client: ClientConn, sessionId: SessionId): Promise<boolean> {
    // The live owner the feed visibility policy reads; no connection-cached
    // authorization copy. Sessions are private: the owner only (POD-6283).
    const ownership = await this.deps.sessionOwner(sessionId)
    if (!ownership) return false
    return mayReachPrivate(client.principal.user, { id: sessionId, owner: ownership.owner })
  }

  private recipients(sessionId: SessionId): ClientConn[] {
    return this.deps.subscriptions
      .subscribers(roomRoutingKey({ kind: 'session', id: sessionId }))
      .flatMap((subscription) => {
        const client = this.deps.clients.get(String(subscription.subscriberId))
        return client === undefined ? [] : [client]
      })
  }

  private clientInSessionRoom(client: ClientConn, sessionId: SessionId): boolean {
    return this.deps.subscriptions.has(
      roomRoutingKey({ kind: 'session', id: sessionId }),
      asSubscriberId(client.id),
    )
  }

  private deliverResult(message: SessionOpenUrlResultMessage): void {
    for (const client of this.recipients(message.sessionId)) {
      this.deps.clients.deliverAccountEvent(client, message)
    }
  }

  private resolutionActor(client: ClientConn): Attribution {
    return { actor: actorUser(client.principal.user), onBehalfOf: client.principal.user }
  }
}
