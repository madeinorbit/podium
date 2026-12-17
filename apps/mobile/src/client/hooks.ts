/** Phone reads use the shared pool; actions and transport handles retain
 * their existing owner and API. Missing pool facts retain loading values. */
import type { LiveStore } from '@podium/client-core/live'
import {
  useClientRuntime,
  useHttpOrigin as useCoreHttpOrigin,
  useReplica as useCoreReplica,
  useDeviceState,
  useRequestClient,
  useSocketHub,
} from '@podium/client-core/react'
import type { SocketHub } from '@podium/client-core/socket-transport'
import type { RoutedUiState } from '@podium/client-core/ui-state'
import { rememberedTab, workspaceKeyFor } from '@podium/client-core/values'
import { omitGone } from '@podium/client-graph/lookup'
import {
  MissionScreen,
  missionOpeningResolved,
  missionRootId,
} from '@podium/client-graph/mission-screen'
import type { MobxPool } from '@podium/client-graph/pool'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import type { SessionId } from '@podium/model'
import { reaction } from 'mobx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { demoEnabled } from './demoData'
import { useMobilePool, useMobilePoolProjection } from './mobile-pool'
import type { MobileTrpc, TranscriptPage } from './trpc'

export {
  useSessionContextBooting as useBooting,
  useSessionContextIssue as useIssue,
  useSessionContextSession as useSession,
  useSessionContextSpawnPending as useSpawnPending,
  useSessionContextSpawnPrompt as useSpawnPrompt,
} from './use-session-context'

/**
 * THE LAST SESSION SHOWN ON A TASK, on this phone (POD-2432). The desktop's own
 * memory, not a copy: the device-local `podium.workspaces` layouts keyed by
 * mission root, held by the UiStore. The phone never makes a workspace
 * current, so it reads the mission's focused tab and records its seat without
 * moving a pane.
 */
export function useTaskSeatMemory(): {
  recall: (rootId: string) => string | null
  remember: (rootId: string, sessionId: SessionId) => void
} {
  const { ui } = useClientRuntime<MobileTrpc>()
  return useMemo(
    () => ({
      recall: (rootId) => rememberedTab(ui.workspaces[workspaceKeyFor({ missionRootId: rootId })]),
      remember: (rootId, sessionId) =>
        ui.rememberWorkspaceTab(workspaceKeyFor({ missionRootId: rootId }), sessionId),
    }),
    [ui],
  )
}

/** The existing replica handle, acquired without a snapshot subscription. */
export function useReplica(): import('@podium/client-core/replica').Replica {
  return useCoreReplica()
}

/** The server this app is talking to, e.g. `https://podium.example.com`. */
export function useHttpOrigin(): string {
  return useCoreHttpOrigin()
}

export function useTrpc(): MobileTrpc {
  return useRequestClient<MobileTrpc>()
}

/** The app-wide transport hub; terminal views share it instead of opening a
 *  second socket. */
export function useHub(): SocketHub {
  return useSocketHub()
}

/** ONE UI persistence mechanism: the replica's per-principal ui-state
 *  collection. No screen writes raw AsyncStorage (doc §3.3 / POD-329). */
export function useUiState(): RoutedUiState {
  return useDeviceState()
}

/**
 * Transport liveness, as six mobile surfaces ask for it: the LiveStore's
 * connection condition (POD-5798). Connected means the link is up and
 * answering, slowly or not; the first dial and a link declared lost are not.
 * The hub's health rule decides "lost", so a quick reconnect does not flicker
 * an offline banner.
 *
 * Demo mode reports connected because there is no socket at all in it: the
 * fixture store is the whole world, and painting an offline banner over a design
 * fixture would be reporting a fact about a server nobody asked it to reach.
 */
export function useConnected(): boolean {
  const connected = useLiveValue(isLinkUp)
  return demoEnabled() ? true : connected
}

const isLinkUp = (live: LiveStore): boolean =>
  live.connection.state === 'online' || live.connection.state === 'degraded'

export function useConnectionReason(): LiveStore['connection']['reason'] {
  return useLiveValue(connectionReasonOf)
}

const connectionReasonOf = (live: LiveStore) => live.connection.reason

/** The server's build, from the newest `welcome` (LiveStore, POD-5798). */
export function useServerBuild(): string | undefined {
  return useLiveValue(serverBuildOf)
}

const serverBuildOf = (live: LiveStore): string | undefined => live.connection.serverBuild

/**
 * One LiveStore field for a component that is not an observer: re-renders
 * only when `read`'s answer changes. `read` must be a stable function.
 */
function useLiveValue<T>(read: (live: LiveStore) => T): T {
  const live = useClientRuntime<MobileTrpc>().live
  const [value, setValue] = useState(() => read(live))
  useEffect(() => reaction(() => read(live), setValue, { fireImmediately: true }), [live, read])
  return value
}

function poolBooting(pool: MobxPool): boolean {
  if (demoEnabled()) return false
  const reader = omitGone(pool.row('mobileSessionReader', 'reader'))
  return !reader || typeof reader === 'symbol' || reader.booting()
}

/**
 * POD-9075 — ONE MISSION SCREEN PER MISSION ROOT. On the web build the deck is
 * its own route, pushed over the mission's chat, which stays mounted under it.
 * Each route used to build its own screen, so the deck route derived the
 * mission's task models a second time (about 17 MiB of phone heap for a
 * 1,286-task mission, on top of the chat's). The routes now share one screen
 * per root; the last route to let go closes it.
 */
interface SharedMission {
  readonly screen: MissionScreen
  holders: number
}
const sharedMissions = new WeakMap<MobxPool, Map<string, SharedMission>>()

function sharedMission(pool: MobxPool, rootId: string, ui: () => RoutedUiState): SharedMission {
  let byRoot = sharedMissions.get(pool)
  if (!byRoot) {
    byRoot = new Map()
    sharedMissions.set(pool, byRoot)
  }
  const known = byRoot.get(rootId)
  if (known) return known
  const shared: SharedMission = {
    // The phone draws the shared Full deck only, as the desktop does: the
    // older row roll-ups and mode tabs it would warm otherwise are never shown.
    screen: new MissionScreen(pool, rootId, {
      fullOnly: true,
      setPreference: (key, raw) => ui().set(key, raw),
    }),
    holders: 0,
  }
  byRoot.set(rootId, shared)
  // A render that never commits holds nothing: close what nobody took.
  releaseLater(byRoot, rootId, shared)
  return shared
}

/** Close the screen once no route holds it, after a route that replaces another has mounted. */
function releaseLater(
  byRoot: Map<string, SharedMission>,
  rootId: string,
  shared: SharedMission,
): void {
  setTimeout(() => {
    if (shared.holders > 0 || byRoot.get(rootId) !== shared) return
    byRoot.delete(rootId)
    shared.screen.close()
  }, 0)
}

/**
 * One opening of the mission a phone route shows: the mission root's shared
 * screen (archived roots included), held while the route is mounted and closed,
 * with its companions, when the last route showing that mission unmounts.
 * `resolved` keeps the old contract: a root has settled, or the pool is past
 * its boot and the mission is simply not there.
 */
export function useMissionOpening(selectedId: string): {
  screen: MissionScreen | null
  resolved: boolean
} {
  const pool = useMobilePool()
  const uiState = useUiState()
  const uiRef = useRef(uiState)
  uiRef.current = uiState
  const readRoot = useCallback(
    (pool: MobxPool) => missionRootId(pool, selectedId, true),
    [selectedId],
  )
  const rootId = useMobilePoolProjection(readRoot, LOADING)
  const booting = useMobilePoolProjection(poolBooting, true)
  const shared = useMemo(
    () =>
      pool && typeof rootId === 'string' ? sharedMission(pool, rootId, () => uiRef.current) : null,
    [pool, rootId],
  )
  useEffect(() => {
    if (!pool || !shared) return
    shared.holders++
    return () => {
      shared.holders--
      const byRoot = sharedMissions.get(pool)
      if (byRoot) releaseLater(byRoot, shared.screen.rootId, shared)
    }
  }, [pool, shared])
  const screen = shared?.screen ?? null
  return { screen, resolved: missionOpeningResolved(screen, rootId, booting) }
}

export function readTranscriptPage(
  trpc: MobileTrpc,
  sessionId: SessionId,
  anchor?: string,
): Promise<TranscriptPage> {
  return trpc.sessions.transcriptRead.query({
    sessionId,
    ...(anchor ? { anchor } : {}),
    direction: 'before',
    limit: 80,
  })
}
