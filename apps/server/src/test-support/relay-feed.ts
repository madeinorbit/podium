/**
 * THE SAVED-DATA SOCKET OF AN IN-PROCESS TEST (POD-7769).
 *
 * Saved data reaches a client app only on `/feed`, from a Sync process; `/client` carries none.
 * A test that boots one {@link SessionRegistry} in its own process and wants the frames a client
 * app would receive gets them here: the production serving edge (`FeedServing`, as the Sync
 * process composes it) over the registry's own log, woken by the store's wake-up as a Sync
 * process is. What a test gives up is the second process, not the code: the cluster tests
 * (`*.core-process.bun.test.ts`) run the real Sync process.
 *
 * One edge per registry, built on first use and dropped with it.
 */

import type { UserId, UserRole } from '@podium/model'
import { firstAdminMemberId } from '@podium/model'
import {
  CAP_METADATA_DELTA,
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedCursorField,
  type ServerMessage,
  SubscriptionRegistry,
} from '@podium/protocol'
import { userClientPrincipal } from '../gateway/client-principal'
import { FeedPosition } from '../gateway/feed-position'
import { FeedServing } from '../gateway/feed-serving'
import type { SessionRegistry } from '../live/relay'

export interface RelayFeed {
  readonly serving: FeedServing
  /**
   * A client app's `/feed` socket: admitted with `cursor`, or with a world when it has none.
   * Returns the socket's id.
   */
  attach(
    send: (message: ServerMessage) => void,
    options?: {
      readonly userId?: UserId
      readonly userRole?: UserRole
      readonly cursor?: FeedCursorField
      readonly wireVersion?: number
      /** The `hello` capabilities, as the Sync process reads them; a client app's by default. */
      readonly caps?: readonly string[]
      readonly terminate?: () => void
    },
  ): string
  detach(id: string): void
  /**
   * Resolves once every row the log holds now has left for the sockets here: the test's
   * "socket has log number N" (it replaces the in-process flush of the combined socket).
   */
  flush(): Promise<void>
  /**
   * Detach every socket attached here, so the registry's process serves no saved data, as a
   * writing process does not: its log tail stops. For a statement count of a writer's own
   * operation, which a test feed's passes would otherwise join on some runs and not others.
   */
  stop(): Promise<void>
}

const feeds = new WeakMap<SessionRegistry, RelayFeed>()
let minted = 0

/** The registry's saved-data socket edge; see the file header. */
export function relayFeed(registry: SessionRegistry): RelayFeed {
  const existing = feeds.get(registry)
  if (existing) return existing
  const store = registry.sessionStore
  const authority = registry.changeLedger.authority
  // The writing process's own position: the same identity, floor and access-move answers its
  // HTTP catch-up gives, so a frame here and a reply there cannot disagree.
  const position = registry.syncDelta.serving
  if (!(position instanceof FeedPosition)) throw new Error('the registry holds no FeedPosition')
  const serving = new FeedServing({
    workspaceId: store.workspaceId,
    authority,
    wakeUps: store.database.wakeUps,
    position,
    subscriptions: new SubscriptionRegistry(),
  })
  const attached = new Set<string>()
  const feed: RelayFeed = {
    serving,
    attach(send, options = {}) {
      minted += 1
      const id = `feed-${minted}`
      attached.add(id)
      const caps = options.caps ?? [CAP_METADATA_DELTA, CAP_SYNC_HTTP_V1]
      const principal = userClientPrincipal(
        id,
        options.userId ?? firstAdminMemberId(),
        options.userRole ?? 'admin',
      )
      const refusal = serving.renegotiate(
        {
          id,
          wireVersion: options.wireVersion ?? CLIENT_WIRE_VERSION,
          acceptsDelta: caps.includes(CAP_METADATA_DELTA),
          syncHttp: caps.includes(CAP_SYNC_HTTP_V1),
          send,
          ...(options.terminate ? { terminate: options.terminate } : {}),
        },
        principal,
        principal,
        options.cursor,
      )
      if (refusal !== null) {
        attached.delete(id)
        throw new Error(`feed admission refused: ${JSON.stringify(refusal)}`)
      }
      return id
    },
    detach(id) {
      attached.delete(id)
      serving.detach(id)
    },
    async flush() {
      await authority.settled()
      const head = await authority.cursor()
      const tail = serving.logTail()
      const deadline = Date.now() + 10_000
      while (serving.followsLog() && (tail.position() ?? 0) < head) {
        if (Date.now() > deadline) {
          throw new Error(`the feed did not reach log number ${head} (at ${tail.position()})`)
        }
        await tail.settled()
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await serving.admissionSettled()
      await serving.flushPending()
    },
    async stop() {
      for (const id of [...attached]) feed.detach(id)
      await serving.admissionSettled()
      await serving.logTail().settled()
    },
  }
  feeds.set(registry, feed)
  return feed
}
