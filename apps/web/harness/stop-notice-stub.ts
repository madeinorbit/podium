import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { reportAgents } from '@podium/client-graph/live-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import '@podium/client-graph/synced-models'

export const at = '2026-12-14T06:00:00.000Z'
export const sessionId = 'stop-notice-session'
export const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(at) }))
reportAgents(pool)
const session = {
  sessionId,
  title: 'Workspace agent',
  cwd: '/project',
  status: 'live',
  agentKind: 'claude-code',
  createdAt: at,
  lastActiveAt: at,
  agentState: { state: 'working', since: at, turnStartedAt: at },
}
const stop = {
  id: 'eff_stop',
  kind: 'session.interrupt',
  sessionId,
  target: { kind: 'session', id: sessionId },
  input: { turn: at },
  cancelRequested: false,
  createdBy: null,
  createdAt: at,
  updatedAt: at,
  revision: 1,
}
export function scene(value: string) {
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'session',
        id: sessionId,
        value: {
          ...session,
          ...(value === 'working' ? { lastActiveAt: '2026-12-14T06:01:00.000Z' } : {}),
          ...(value === 'idle'
            ? { agentState: { ...session.agentState, state: 'idle', outcome: 'done' } }
            : {}),
        },
      },
      {
        kind: 'effect',
        id: 'eff_stop',
        value: {
          ...stop,
          effect: {
            status:
              value === 'pending' ? 'running' : value === 'succeeded' ? 'succeeded' : 'failed',
            error: { code: 'deadline', message: 'The agent did not stop within 30 s.' },
          },
        },
      },
    ],
  })
}
scene('timeout')
export const useWorklistPool = () => pool
export const useCommands = () => ({
  sessions: {
    stop: async () => scene('idle'),
    dismissEffect: async () =>
      pool.apply({ type: 'update', rows: [{ kind: 'effect', id: 'eff_stop' }] }),
    cancelEffect: async () => scene('succeeded'),
  },
})
