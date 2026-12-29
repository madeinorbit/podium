/**
 * SETTINGS → CONNECTIONS WITH NO SERVER (POD-9279). `vite.connections-settings-harness.config.ts`
 * points the section's pool import here: a real, empty `MobxPool`. The section's calls are answered in
 * memory, so a change, a pause or a revoke can be driven.
 */
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import {
  type AssistantConnectionId,
  asAssistantConnectionId,
  asMachineId,
  asRepoId,
  type RepoId,
} from '@podium/model/browser'
import { useMemo, useSyncExternalStore } from 'react'
import type {
  AlertsApi,
  ConnectionAlerts,
} from '@/features/settings/sections/connection-alerts-view'
import type {
  Connection,
  ConnectionsApi,
  DefaultsChange,
  MachineOption,
} from '@/features/settings/sections/connections-view'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const at = (offset: number): string => new Date(Date.now() + offset).toISOString()

const REPOS = ['podium', 'website', 'infra'].map((name) => ({ id: asRepoId(`repo-${name}`), name }))
const [podium, website] = REPOS.map((repo) => repo.id) as [RepoId, RepoId]
const PROFILES = [
  { id: 'profile-review', name: 'Careful reviewer' },
  { id: 'profile-front', name: 'Frontend' },
]

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE = {
  id: 'claude-code',
  name: 'Claude Code',
  models: [
    { id: 'claude-opus-5-6', name: 'Opus 5.6', efforts: LEVELS },
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5', efforts: [] },
  ],
}
const CODEX = {
  id: 'codex',
  name: 'Codex',
  models: [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: LEVELS },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', efforts: LEVELS },
  ],
}
const MACHINES: readonly MachineOption[] = [
  { id: asMachineId('machine-desk'), name: 'workstation', online: true, agents: [CLAUDE, CODEX] },
  { id: asMachineId('machine-mac'), name: 'MacBook', online: false, agents: [CLAUDE] },
]
const NOTHING = { machine: null, agent: null, model: null, effort: null }

const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: Date.now() }))
export const useWorklistPool = (): MobxPool => pool

/** The real module's other reader, which components the frame imports name. */
export function useWorklistPoolProjection<T>(read: (pool: MobxPool) => T): T {
  const projection = useMemo(() => createPoolProjection(pool, read), [read])
  return useSyncExternalStore(projection.subscribe, projection.getSnapshot)
}

const connection = (name: string, over: Partial<Connection>): Connection => ({
  id: asAssistantConnectionId(`acn-${name}`),
  clientId: `https://${name.toLowerCase()}.example/client.json`,
  name,
  clientName: name,
  repos: null,
  agentProfileId: null,
  defaults: NOTHING,
  createdAt: at(-60 * DAY),
  lastUsedAt: null,
  allTasks: true,
  paused: false,
  signIn: { state: 'active', until: at(30 * DAY) },
  ...over,
})

const CONNECTIONS: readonly Connection[] = [
  connection('ChatGPT', { lastUsedAt: at(-12 * MINUTE) }),
  connection('Claude', {
    lastUsedAt: at(-6 * DAY),
    repos: [podium, website],
    agentProfileId: 'profile-review',
    signIn: { state: 'active', until: at(24 * DAY) },
  }),
  connection('Grok bot', {
    clientName: 'Cursor',
    defaults: {
      machine: { id: 'machine-desk', name: 'workstation' },
      agent: { id: 'codex', name: 'Codex' },
      model: { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
      effort: 'high',
    },
    lastUsedAt: at(-3 * DAY),
    paused: true,
    allTasks: false,
    signIn: { state: 'active', until: at(27 * DAY) },
  }),
  connection('Cursor', { lastUsedAt: at(-41 * DAY), signIn: { state: 'ended' } }),
]

/** What the server answers for a change of the remembered choices. */
function remembered(
  held: Connection['defaults'],
  change: DefaultsChange | null,
): Connection['defaults'] {
  if (change === null) return NOTHING
  const agents = MACHINES.flatMap((machine) => machine.agents)
  const models = agents.flatMap((agent) => agent.models)
  const pick = (
    asked: string | null | undefined,
    kept: { readonly id: string; readonly name: string } | null,
    from: readonly { readonly id: string; readonly name: string }[],
  ) => (asked === undefined ? kept : (asked && from.find((each) => each.id === asked)) || null)
  const agent = pick(change.agent, held.agent, agents)
  return {
    machine: pick(change.machine, held.machine, MACHINES),
    agent: agent && { id: agent.id, name: agent.name },
    model: pick(change.model, agent?.id === held.agent?.id ? held.model : null, models),
    effort: change.effort === undefined ? held.effort : change.effort,
  }
}

/** Claude has alerts that work, Grok's were switched off, the others have none (POD-9406). */
function fakeAlerts(): AlertsApi {
  const none: ConnectionAlerts = {
    available: true,
    on: false,
    url: null,
    hasKey: false,
    stopped: null,
    last: null,
  }
  const stored = new Map<string, ConnectionAlerts>([
    [
      'acn-Claude',
      {
        ...none,
        on: true,
        url: 'https://api.anthropic.com/v1/claude_code/routines/trig_01/fire',
        hasKey: true,
        last: { at: at(-9 * MINUTE), ok: true, result: 'Delivered.', task: 'POD-412' },
      },
    ],
    [
      'acn-Grok bot',
      {
        ...none,
        url: 'https://hooks.grok.example/routine/7',
        hasKey: true,
        stopped: 'Switched off after 5 failed deliveries in a row.',
        last: {
          at: at(-3 * 60 * MINUTE),
          ok: false,
          result: 'The server refused the key (401).',
          task: 'POD-398',
        },
      },
    ],
  ])
  const read = (id: string): ConnectionAlerts => stored.get(id) ?? none
  return {
    read: async (id) => read(id),
    change: async (id, { url, key, on }) => {
      const before = read(id)
      const next =
        url === null
          ? none
          : {
              ...before,
              ...(url === undefined ? {} : { url }),
              ...(key === undefined ? {} : { hasKey: key !== null }),
              ...(on === undefined ? {} : { on, stopped: null }),
            }
      stored.set(id, next)
      return next
    },
    test: async (id) => {
      stored.set(id, { ...read(id), last: { at: at(0), ok: true, result: 'Delivered.' } })
    },
  }
}

export function fakeConnections(empty: boolean): ConnectionsApi {
  let rows = empty ? [] : CONNECTIONS
  const find = (id: AssistantConnectionId): Connection => {
    const row = rows.find((each) => each.id === id)
    if (!row) throw new Error(`unknown assistant connection ${id}`)
    return row
  }
  return {
    list: async () => ({ connections: [...rows], repos: REPOS }),
    profiles: async () => PROFILES,
    choices: async () => MACHINES,
    update: async ({ id, name, repos, agentProfile, defaults, allTasks, paused }) => {
      const row = find(id)
      const next: Connection = {
        ...row,
        ...(name === undefined ? {} : { name: name?.trim() || row.clientName }),
        ...(repos === undefined ? {} : { repos: repos && [...repos] }),
        ...(agentProfile === undefined ? {} : { agentProfileId: agentProfile }),
        ...(defaults === undefined ? {} : { defaults: remembered(row.defaults, defaults) }),
        ...(allTasks === undefined ? {} : { allTasks }),
        ...(paused === undefined ? {} : { paused }),
      }
      rows = rows.map((each) => (each.id === id ? next : each))
      return next
    },
    revoke: async ({ id }) => {
      find(id)
      rows = rows.filter((each) => each.id !== id)
    },
    alerts: fakeAlerts(),
  }
}
