import { hasDomWindow } from '../platform-globals'
import type { SocketHub, WireSkew } from '../socket-transport'
import { workspaceCloseOf } from './workspace-close'

/** An outage edge, not a health poll: degraded alone never replaces a server. */
export function onReconnect(
  subscribe: (listener: (health: { status: 'ok' | 'degraded' | 'down' }) => void) => () => void,
  reconnected: () => void,
): () => void {
  let wasDown = false
  return subscribe((health) => {
    if (health.status === 'down') {
      wasDown = true
      return
    }
    if (health.status !== 'ok' || !wasDown) return
    wasDown = false
    reconnected()
  })
}

/**
 * A RECONNECT THE SERVER KEEPS REFUSING (POD-6940). Every lost link after the
 * first one since the last welcome: the first is the drop itself, each later
 * one is a dial that failed. A browser cannot read why an upgrade was refused (a
 * server on a newer wire answers 426), so the caller asks over plain HTTP.
 * `dial` counts the refused dials since the last welcome, from 1.
 *
 * BOTH SOCKETS, ONE QUESTION (POD-7768). The request socket and the feed socket
 * are counted apart, each from its own welcome, and this fires when the larger
 * count grows: a server that refuses both asks once per backoff step, as it did
 * when there was one socket, and a server that refuses only the feed is still
 * asked.
 */
export function onReconnectRefused(
  hub: Pick<SocketHub, 'on'>,
  refused: (dial: number) => void,
): () => void {
  const lost = { client: 0, feed: 0 }
  let asked = 0
  return hub.on('link', (state, cause, source) => {
    const socket = source ?? 'client'
    if (state === 'welcomed') {
      lost[socket] = 0
      asked = Math.max(lost.client, lost.feed) - 1
      if (asked < 0) asked = 0
      return
    }
    if (workspaceCloseOf(cause) !== undefined) return
    lost[socket]++
    const dial = Math.max(lost.client, lost.feed) - 1
    if (dial <= asked) return
    asked = dial
    refused(dial)
  })
}

export interface WakeSource {
  subscribe(hidden: () => void, shown: () => void): () => void
}

/** Browser lifecycle plug for the mobile web build's zombie Safari socket. */
export function browserWakeSource(): WakeSource | undefined {
  if (!hasDomWindow() || typeof document === 'undefined') return undefined
  return {
    subscribe: (hidden, shown) => {
      const visibility = (): void => {
        if (document.visibilityState === 'hidden') hidden()
        else shown()
      }
      window.addEventListener('pagehide', hidden)
      window.addEventListener('pageshow', shown)
      document.addEventListener('visibilitychange', visibility)
      return () => {
        window.removeEventListener('pagehide', hidden)
        window.removeEventListener('pageshow', shown)
        document.removeEventListener('visibilitychange', visibility)
      }
    },
  }
}

export interface LiveConnectionObservers {
  connectivity?: { attachHub(hub: Pick<SocketHub, 'connectNow' | 'suspend'>): void | (() => void) }
  wakeSource?: WakeSource
  onDisconnected?: () => void
  onWireSkew?: (skew: WireSkew) => void
  onReconnect?: () => void
  onReconnectRefused?: (dial: number) => void
}

/** Both roots use this attachment. It owns subscriptions, not the hub or store;
 * hiding a page must never close its replica. Disposal is StrictMode-safe. */
export function observeLiveConnection(
  hub: SocketHub,
  options: LiveConnectionObservers,
): () => void {
  const stops: (() => void)[] = []
  const detach = options.connectivity?.attachHub(hub)
  if (detach) stops.push(detach)
  if (options.onWireSkew) stops.push(hub.onWireSkew(options.onWireSkew))
  if (options.onReconnect)
    stops.push(onReconnect(hub.onConnectionHealth.bind(hub), options.onReconnect))
  if (options.onReconnectRefused) stops.push(onReconnectRefused(hub, options.onReconnectRefused))
  if (options.onDisconnected) {
    let observedInitialHealth = false
    stops.push(
      hub.onConnectionHealth((health) => {
        if (observedInitialHealth && !hub.connected && health.reason === undefined)
          options.onDisconnected?.()
        observedInitialHealth = true
      }),
    )
  }
  if (options.wakeSource) {
    let hidden = false
    stops.push(
      options.wakeSource.subscribe(
        () => {
          hidden = true
        },
        () => {
          if (!hidden) return
          hidden = false
          hub.wake()
        },
      ),
    )
  }
  return () => {
    for (const stop of stops.splice(0).reverse()) stop()
  }
}
