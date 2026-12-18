/**
 * SOCKET CONSTRUCTION (#262, POD-7768): the request socket (SocketHub, `/client`)
 * and the feed socket (`/feed`) that delivers saved data into the replica. Moved
 * out of the old engine wiring (POD-6681); the connection service
 * (`./connection-service.ts`) is the one caller of both.
 */

import type { PodiumClientApi } from '../../api'
import type { Replica } from '../../replica/kernel/facade'
import {
  type CompanionReports,
  type FeedSinkPort,
  FeedSocket,
  type FeedSocketHealth,
  feedSocketUrl,
  SocketHub,
  type SocketHubOptions,
} from '../../socket-transport'

/** SocketHub construction seam — injectable so engine unit tests run a fake hub. */
export type CreateHub = (opts: ConstructorParameters<typeof SocketHub>[0]) => SocketHub

/** Expected cold-offline failures leave the persisted kernel slice mounted. */
export function isInitialConnectivityError(message: string): boolean {
  return (
    message === 'WebSocket connection failed' ||
    message === 'WebSocket connection closed before connecting'
  )
}

export function createEngineHub(args: {
  wsClientUrl: string
  api: PodiumClientApi
  replica: Replica
  onFatalError: (message: string) => void
  createHub?: CreateHub
  /** The replica's sink: the hub holds the feed key and follows its access moves. */
  feed?: FeedSinkPort
  /** The feed socket, built with the hub's report seam (`createEngineFeedSocket`). */
  companion?: SocketHubOptions['companion']
  /** Liveness ping cadence, when the platform has an opinion (native: 10 s). */
  heartbeatIntervalMs?: number
  makeSocket?: SocketHubOptions['makeSocket']
  /** The live directory, asked before every dial (POD-9105). */
  resolveLive?: SocketHubOptions['resolveLive']
}): SocketHub {
  const make: CreateHub = args.createHub ?? ((opts) => new SocketHub(opts))
  const heartbeat =
    args.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: args.heartbeatIntervalMs }
      : undefined
  return make({
    url: args.wsClientUrl,
    onError: (message) => {
      if (!isInitialConnectivityError(message)) args.onFatalError(message)
    },
    ...(args.feed
      ? {
          feedSubscription: true,
          onAccessMoved: (listener: () => void) => args.feed?.onAccessMoved?.(listener),
        }
      : {}),
    ...(args.companion ? { companion: args.companion } : {}),
    ...(args.makeSocket ? { makeSocket: args.makeSocket } : {}),
    ...(args.resolveLive ? { resolveLive: args.resolveLive } : {}),
    ...heartbeat,
  })
}

/**
 * THE FEED SOCKET'S CONSTRUCTION (POD-7768): the second connection, to `/feed`,
 * derived from the request socket's endpoint and dialled with the same login
 * carriage and liveness cadence. The connection service is its one caller.
 */
export function createEngineFeedSocket(args: {
  wsClientUrl: string
  feed: FeedSinkPort
  reports: CompanionReports
  onHealth: (health: FeedSocketHealth) => void
  heartbeatIntervalMs?: number
  makeSocket?: SocketHubOptions['makeSocket']
  /** Wait for the workspace's id from the directory before the first dial (POD-9105). */
  awaitWorkspaceId?: boolean
}): FeedSocket {
  return new FeedSocket({
    url: feedSocketUrl(args.wsClientUrl),
    sink: args.feed,
    onLink: (state, cause) => args.reports.link(state, cause),
    onSkew: (drop) => args.reports.skew(drop),
    onHealth: args.onHealth,
    ...(args.makeSocket ? { makeSocket: args.makeSocket } : {}),
    ...(args.awaitWorkspaceId ? { awaitWorkspaceId: true } : {}),
    ...(args.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: args.heartbeatIntervalMs }
      : {}),
  })
}
