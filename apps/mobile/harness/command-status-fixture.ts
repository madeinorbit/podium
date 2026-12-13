import { knownReading, LiveStore } from '@podium/client-core/live'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import '@podium/client-graph/synced-models'
import type { CommandStatusInput } from '@podium/protocol/command-status'

export const commandStates = [
  'offline',
  'queued',
  'running',
  'failed',
  'cancelling',
  'cancelled',
  'expired',
  'unknown',
  'succeeded',
  'idle',
] as const
export type CommandScene = (typeof commandStates)[number]
export const stamp = '2026-12-11T09:00:00.000Z'
export const issueRow = {
  id: 'task',
  seq: 42,
  title: 'Search index',
  stage: 'done',
  closedReason: 'done',
  repoPath: '/repo',
  worktreePath: '/repo/.worktrees/search-index',
  createdAt: stamp,
  updatedAt: stamp,
}
export const sessionRow = {
  sessionId: 'seat',
  title: 'Search index agent',
  agentKind: 'codex',
  cwd: '/repo/.worktrees/search-index',
  issueId: 'task',
  machineId: 'build-box',
  status: 'live',
  archived: false,
  createdAt: stamp,
  lastActiveAt: stamp,
}

export function commandSceneInput(
  scene: CommandScene,
  target: 'issue' | 'session' = 'issue',
): CommandStatusInput {
  return {
    kind: target === 'issue' ? 'worktree.free' : 'session.configure',
    status:
      scene === 'offline' || scene === 'queued' || scene === 'cancelling' || scene === 'idle'
        ? 'pending'
        : scene,
    cancelRequested: scene === 'cancelling',
    machineOnline: scene !== 'offline',
    machineName: 'build-box',
    ...(scene === 'failed'
      ? {
          error:
            target === 'issue'
              ? { code: 'kept-dirty', message: 'The worktree has unsaved changes.' }
              : { code: 'refused', message: 'The agent program refused the change.' },
          result:
            target === 'issue'
              ? { outcome: 'kept-dirty', changes: [' M src/search.ts', '?? notes.md'] }
              : { detail: 'The agent could not apply the requested model.' },
        }
      : {}),
  }
}

export function commandEffect(scene: CommandScene, target: 'issue' | 'session' = 'issue') {
  const input = commandSceneInput(scene, target)
  return {
    id: 'eff_free',
    kind: input.kind,
    target: { kind: target, id: target === 'issue' ? 'task' : 'seat' },
    machineId: 'build-box',
    input: {},
    cancelRequested: input.cancelRequested,
    effect: { status: input.status, attempts: 1, ...(input.error ? { error: input.error } : {}) },
    ...(input.result ? { result: input.result } : {}),
    createdBy: 'user:test',
    createdAt: stamp,
    updatedAt: stamp,
    revision: 1,
  }
}

/** Resident layout fixture: real shared models and live readings, with no server. */
export function commandStatusFixture(
  scene: CommandScene = 'offline',
  target: 'issue' | 'session' = 'issue',
) {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) }))
  const live = new LiveStore({ now: () => Date.parse(stamp) })
  pool.bindLive(live)
  const setOnline = (online: boolean) =>
    live.applyTopic(
      'machine.condition',
      'build-box',
      knownReading({ online, since: null }, Date.parse(stamp)),
    )
  const setState = (next: CommandScene) => {
    const record = commandEffect(next, target)
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'effect',
          id: record.id,
          value:
            next === 'idle'
              ? undefined
              : {
                  ...record,
                  ...(target === 'issue' ? { issueId: 'task' } : { sessionId: 'seat' }),
                },
        },
      ],
    })
    setOnline(commandSceneInput(next).machineOnline === true)
  }
  pool.apply({
    type: 'replace',
    rows: [
      { kind: 'issue', id: 'task', value: issueRow },
      { kind: 'session', id: 'seat', value: sessionRow },
      {
        kind: 'machine',
        id: 'build-box',
        value: { id: 'build-box', name: 'build-box', hostname: 'build-box' },
      },
    ],
  })
  setState(scene)
  return {
    pool,
    live,
    setState,
    setOnline,
    issue: pool.issueObject('task'),
    session: pool.sessionObject('seat'),
    dispose() {
      pool.dispose()
      live.dispose()
    },
  }
}
