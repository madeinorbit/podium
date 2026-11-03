/**
 * SETTINGS → CONNECTIONS, REAL, WITH NO SERVER (POD-6317).
 *
 * The section reads each connection's home issue from the shared pool through
 * `useWorklistPool`; `vite.connections-settings-harness.config.ts` points that
 * import here. The pool is a real `MobxPool` holding the two home issues, one
 * open and one closed, so the row's issue link and its Paused badge are the
 * shipping ones. The connection calls themselves are the section's injected
 * `api` (see `connectionsApi`), answered the way the server answers them.
 *
 * `?scene=` picks the data: `list` (default) or `empty`.
 */
import { MobxPool } from '@podium/client-graph/pool'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import { useMemo, useSyncExternalStore } from 'react'
import type {
  AssistantConnectionsApi,
  ConnectionRow,
} from '@/features/settings/sections/connections'
import { makeIssue } from '@/lib/test-issue'

export type SceneName = 'list' | 'empty'

export const sceneName = (): SceneName =>
  new URLSearchParams(location.search).get('scene') === 'empty' ? 'empty' : 'list'

const HOURS = 60 * 60 * 1000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

// The repo row gives the home issues their `POD-` refs, as on a real board.
const REPO = 'repo-podium'

const HOME_ISSUES = [
  makeIssue({
    id: 'iss_home_chatgpt',
    seq: 6402,
    title: 'ChatGPT tasks',
    stage: 'in_progress',
    repoId: REPO,
  } as never),
  makeIssue({
    id: 'iss_home_claude',
    seq: 6388,
    title: 'Claude tasks',
    stage: 'in_progress',
    repoId: REPO,
  } as never),
  makeIssue({
    id: 'iss_home_cursor',
    seq: 6351,
    title: 'Cursor tasks',
    stage: 'done',
    closedReason: 'done',
    repoId: REPO,
  } as never),
]

const REPOS = ['/home/mgw/src/other/podium', '/home/mgw/src/podium.do', '/srv/git/infra.git']
const PROFILES = [
  { id: 'prof_reviewer', name: 'Reviewer (Opus, high)' },
  { id: 'prof_frontend', name: 'Frontend (Codex, xhigh)' },
]

const CONNECTIONS = [
  {
    id: 'acn_chatgpt',
    clientId: 'client-chatgpt',
    clientName: 'ChatGPT',
    homeIssueId: 'iss_home_chatgpt',
    repos: null,
    agentProfileId: null,
    createdAt: '2026-10-28T09:00:00.000Z',
    lastUsedAt: ago(12 * 60 * 1000),
  },
  {
    id: 'acn_claude',
    clientId: 'client-claude',
    clientName: 'Claude',
    homeIssueId: 'iss_home_claude',
    repos: ['/home/mgw/src/podium.do'],
    agentProfileId: 'prof_reviewer',
    createdAt: '2026-10-21T15:30:00.000Z',
    lastUsedAt: ago(26 * HOURS),
  },
  {
    id: 'acn_cursor',
    clientId: 'client-cursor',
    clientName: 'Cursor',
    homeIssueId: 'iss_home_cursor',
    repos: ['/home/mgw/src/other/podium', '/srv/git/infra.git'],
    agentProfileId: 'prof_frontend',
    createdAt: '2026-11-02T08:10:00.000Z',
    lastUsedAt: null,
  },
] as unknown as ConnectionRow[]

const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.now() })
pool.apply({
  type: 'replace',
  rows: [
    {
      kind: 'repo',
      id: REPO,
      value: { id: REPO, prefix: 'POD', path: '/home/mgw/src/other/podium' } as never,
    },
    ...HOME_ISSUES.map((row) => ({ kind: 'issue' as const, id: row.id, value: row as never })),
  ],
})

export const useWorklistPool = (): MobxPool | null => pool

/** The real module's other reader; shared components the section imports use it. */
export function useWorklistPoolProjection<T>(read: (pool: MobxPool) => T): T {
  const projection = useMemo(() => createPoolProjection(pool, read), [read])
  return useSyncExternalStore(projection.subscribe, projection.getSnapshot)
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 300))

/** The page's four calls, kept in memory so edits and revokes can be driven. */
export function connectionsApi(scene: SceneName): AssistantConnectionsApi {
  let rows = scene === 'empty' ? [] : CONNECTIONS
  return {
    list: async () => ({ connections: rows, repoPaths: REPOS }) as never,
    profiles: async () => PROFILES,
    update: async (input) => {
      await pause()
      rows = rows.map((row) =>
        row.id === input.id
          ? ({
              ...row,
              ...(input.repos !== undefined ? { repos: input.repos } : {}),
              ...(input.agentProfile !== undefined ? { agentProfileId: input.agentProfile } : {}),
            } as ConnectionRow)
          : row,
      )
      return {}
    },
    revoke: async (input) => {
      await pause()
      rows = rows.filter((row) => row.id !== input.id)
      return {}
    },
  }
}
