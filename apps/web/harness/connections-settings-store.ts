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
  asRepoId,
  type RepoId,
} from '@podium/model/browser'
import { useMemo, useSyncExternalStore } from 'react'
import type { Connection, ConnectionsApi } from '@/features/settings/sections/connections-view'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const at = (offset: number): string => new Date(Date.now() + offset).toISOString()

const REPOS = ['podium', 'website', 'infra'].map((name) => ({ id: asRepoId(`repo-${name}`), name }))
const [podium, website] = REPOS.map((repo) => repo.id) as [RepoId, RepoId]
const PROFILES = [
  { id: 'profile-review', name: 'Careful reviewer' },
  { id: 'profile-front', name: 'Frontend' },
]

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
    lastUsedAt: at(-3 * DAY),
    paused: true,
    allTasks: false,
    signIn: { state: 'active', until: at(27 * DAY) },
  }),
  connection('Cursor', { lastUsedAt: at(-41 * DAY), signIn: { state: 'ended' } }),
]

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
    update: async ({ id, name, repos, agentProfile, allTasks, paused }) => {
      const row = find(id)
      const next: Connection = {
        ...row,
        ...(name === undefined ? {} : { name: name?.trim() || row.clientName }),
        ...(repos === undefined ? {} : { repos: repos && [...repos] }),
        ...(agentProfile === undefined ? {} : { agentProfileId: agentProfile }),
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
  }
}
