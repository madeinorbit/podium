import { fullDevice } from '@podium/client-graph/full-device-fixture'
/** Isolated machine records for the shipping first-run screens. No live requests. */
import '@podium/client-graph/synced-models'
import { seedFixtureMachines } from '@podium/client-graph/live-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import {
  type AgentInventory,
  asMachineId,
  asUserId,
  BUILTIN_HARNESS_KINDS,
  resolveUserPreferences,
} from '@podium/model'
import { observable, runInAction } from 'mobx'
import { useMemo, useSyncExternalStore } from 'react'

const scene = new URLSearchParams(location.search).get('scene') ?? 'missing'
const signedOut = scene === 'codex-signed-out' || scene === 'signed-out'
const installedKinds =
  scene === 'signed-out'
    ? ['codex', 'claude-code', 'grok']
    : scene === 'mixed'
      ? ['codex', 'claude-code']
      : scene === 'installed' || scene === 'codex-signed-out'
        ? ['codex']
        : []
const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
const machine = {
  id: asMachineId('setup-machine'),
  name: 'Project server',
  hostname: 'project-server.example.com',
  online: true,
  serviceAssignment: { server: true, agentExecution: true },
  availability: { epoch: 'setup-boot', server: true, daemon: true, supervisor: true },
  lastSeenAt: new Date(0).toISOString(),
  inventory: {
    os: 'linux' as const,
    arch: 'x64' as const,
    agents: BUILTIN_HARNESS_KINDS.map(
      (kind): AgentInventory => ({
        kind,
        installed: installedKinds.includes(kind),
        login: { state: kind === 'codex' && !signedOut && scene !== 'missing' ? 'in' : 'out' },
        install:
          signedOut && installedKinds.includes(kind)
            ? {
                managed: {
                  paused: false,
                  active: { path: `/state/harnesses/${kind}/1/tool`, version: '1.0.0', release: 1 },
                },
              }
            : undefined,
        management:
          scene === 'mixed' && kind === 'cursor'
            ? { installable: false, reason: 'Install Cursor on a desktop machine.' }
            : { installable: true },
      }),
    ),
    tools: [],
  },
}
function publishMachine() {
  pool.apply({ type: 'update', rows: seedFixtureMachines(pool, [structuredClone(machine)]) })
}
publishMachine()
pool.apply({
  type: 'update',
  rows: [
    {
      kind: 'userPreferences',
      id: 'demo',
      value: { ...resolveUserPreferences(undefined, asUserId('demo')), id: 'demo' } as never,
    },
  ],
})
const repo = {
  path: '/workspace/project',
  kind: 'repository' as const,
  branch: 'main',
  worktrees: [],
  machineId: machine.id,
}
const values = observable.map<string, string | null>()
const uiState = {
  get: (key: string) => values.get(key) ?? null,
  set: (key: string, value: string | null) => runInAction(() => values.set(key, value)),
}
pool.sources.register(['settingsCatalog', 'settingsRepository', 'preference'], {
  read(entity, id) {
    if (entity === 'settingsCatalog') return { machines: [machine.id], repositories: [repo.path] }
    if (entity === 'settingsRepository') return repo
    if (entity === 'preference') return { value: uiState.get(id) }
    return undefined
  },
  dispose() {},
})
const trpc = {
  machineQueries: {
    ask: {
      query: async () => ({
        ok: true,
        answer: { ok: true, homeExists: false, conversations: [], changes: [] },
      }),
    },
  },
  credentials: { list: { query: async () => [] } },
  // Every harness action is a machine command (POD-8074): its record shows on the machine
  // and ends once the fixture's install has.
  sync: {
    submit: {
      async mutate({ command, input }: { command: string; input: CommandCreate }) {
        if (command !== 'effects.create' || input.kind !== 'harness.install')
          return { outcome: 'applied', result: null, receipt, replayed: false }
        const harness = input.input.harness
        const agent = machine.inventory.agents.find((agent) => agent.kind === harness)
        if (!agent) throw new Error('Unknown harness')
        publishCommand(input, 'running')
        agent.install = { managed: { paused: false, installing: { version: '1.0.0' } } }
        publishMachine()
        void (async () => {
          await new Promise((resolve) => setTimeout(resolve, 1800))
          agent.installed = true
          agent.install = {
            managed: {
              paused: false,
              active: { path: `/state/harnesses/${harness}/1/tool`, version: '1.0.0', release: 1 },
            },
          }
          publishMachine()
          publishCommand(input, 'succeeded', { outcome: 'installed', version: '1.0.0' })
        })()
        return { outcome: 'applied', result: null, receipt, replayed: false }
      },
    },
  },
}
interface CommandCreate {
  readonly id: string
  readonly kind: string
  readonly target: { readonly kind: string; readonly id: string }
  readonly input: { readonly harness: string }
}
const receipt = { feedId: 'fixture', epoch: 'fixture', seq: 0 }
let commandRevision = 0
function publishCommand(create: CommandCreate, status: 'running' | 'succeeded', result?: unknown) {
  const at = new Date().toISOString()
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'effect',
        id: create.id,
        value: {
          id: create.id,
          kind: create.kind,
          target: create.target,
          input: create.input,
          ...(result === undefined ? {} : { result }),
          cancelRequested: false,
          effect: { status, attempts: 1 },
          machineId: machine.id,
          createdBy: 'demo',
          createdAt: at,
          updatedAt: at,
          revision: ++commandRevision,
        } as never,
      },
    ],
  })
}
export const useSettingsClient = () => ({ trpc, uiState }) as never
export const useSettingsTrpc = () => trpc as never
export const useRequestClient = useSettingsTrpc
export const useWorklistPool = () => pool
export function useWorklistPoolProjection<T>(read: (pool: MobxPool) => T) {
  const projection = useMemo(() => createPoolProjection(pool, read), [read])
  return useSyncExternalStore(projection.subscribe, projection.getSnapshot)
}
export const useHarnessDescriptors = () => ({ served: undefined, status: 'unavailable' })

export const useClientRuntime = () => ({})
export const useCommands = () => ({ sessions: {}, preferences: {}, instancePreferences: {} })
export const useDeviceState = () => uiState
export const useUi = () => ({})
