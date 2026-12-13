/**
 * THE TEST PLUGIN OF A CORE TEST PROCESS (POD-8184): with `PODIUM_CORE_TEST_PLUGIN=1` the Core
 * starts with a plugin that has both per-workspace hooks and records, for the `pluginTrace` op,
 * what `register` was given, every hook call and its end, and the events each workspace's
 * listeners heard, named by the workspace whose hook subscribed them.
 */
import type { WorkspaceId } from '@podium/model'
import type {
  PluginMachineWorkspace,
  PluginWorkspace,
  PodiumPlugin,
  PodiumPluginHooks,
} from '../plugins'
import type { startServer } from '../server'

type Server = Awaited<ReturnType<typeof startServer>>

/** Set to `1`: the Core starts with {@link corePlugin}. */
export const CORE_TEST_PLUGIN_ENV = 'PODIUM_CORE_TEST_PLUGIN'

export type CorePluginEntry =
  | { kind: 'register'; keys: string[] }
  | { kind: 'workspace' | 'machineWorkspace'; workspaceId: string; keys: string[] }
  | { kind: 'workspaceEnd' | 'machineWorkspaceEnd'; workspaceId: string }
  | { kind: 'auth.login'; workspaceId: string; userId: string }
  | { kind: 'issue.created'; workspaceId: string; issueId: string }
  | { kind: 'machine.connected'; workspaceId: string; machineId: string }

export interface CorePluginTrace {
  readonly entries: readonly CorePluginEntry[]
  /**
   * For each workspace this process has loaded: whether the last hook call was given that
   * composition's own parts (its `services` and `events`; its registry's `modules` and `bus`).
   */
  readonly sameParts: Record<string, { data: boolean; live: boolean | null }>
}

const entries: CorePluginEntry[] = []
const lastData = new Map<WorkspaceId, PluginWorkspace>()
const lastLive = new Map<WorkspaceId, PluginMachineWorkspace>()

export const corePlugin: PodiumPlugin = {
  name: 'core-test-plugin',
  register: (hooks: PodiumPluginHooks) => {
    entries.push({ kind: 'register', keys: Object.keys(hooks).sort() })
  },
  onWorkspace: (workspace) => {
    const workspaceId = workspace.id
    lastData.set(workspaceId, workspace)
    entries.push({ kind: 'workspace', workspaceId, keys: Object.keys(workspace).sort() })
    const stops = [
      workspace.events.on('auth.login', (event) => {
        entries.push({ kind: 'auth.login', workspaceId, userId: event.userId })
      }),
      workspace.events.on('issue.created', (event) => {
        entries.push({ kind: 'issue.created', workspaceId, issueId: event.issueId })
      }),
    ]
    return () => {
      for (const stop of stops) stop()
      entries.push({ kind: 'workspaceEnd', workspaceId })
    }
  },
  onMachineWorkspace: (workspace) => {
    const workspaceId = workspace.id
    lastLive.set(workspaceId, workspace)
    entries.push({ kind: 'machineWorkspace', workspaceId, keys: Object.keys(workspace).sort() })
    const stop = workspace.bus.on('machine.connected', (event) => {
      entries.push({ kind: 'machine.connected', workspaceId, machineId: event.machineId })
    })
    return () => {
      stop()
      entries.push({ kind: 'machineWorkspaceEnd', workspaceId })
    }
  },
}

export function corePluginTrace(server: Server): CorePluginTrace {
  const sameParts: CorePluginTrace['sameParts'] = {}
  for (const id of server.hosts.data.loadedIds()) {
    const data = server.hosts.data.loaded(id)
    const given = lastData.get(id)
    const live = server.hosts.live?.loaded(id)
    const givenLive = lastLive.get(id)
    sameParts[id] = {
      data: given?.services === data?.services && given?.events === data?.events,
      live: live
        ? givenLive?.services === live.data.services &&
          givenLive?.live === live.live &&
          givenLive?.bus === live.live.bus
        : null,
    }
  }
  return { entries: [...entries], sameParts }
}
