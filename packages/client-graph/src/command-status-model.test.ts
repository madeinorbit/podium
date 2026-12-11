import { afterEach, expect, it } from 'vitest'
import { fullDevice } from './full-device-fixture'
import { requireHere } from './lookup'
import { MobxPool } from './pool'
import './synced-models'

const pools: MobxPool[] = []
afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose()
})

function fixture(target: 'issue' | 'session') {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
  pools.push(pool)
  const id = target === 'issue' ? 'task' : 'seat'
  pool.apply({
    type: 'replace',
    rows: [
      {
        kind: 'issue',
        id: 'task',
        value: { id: 'task', title: 'Task', repoPath: '/repo', stage: 'done' },
      },
      {
        kind: 'session',
        id: 'seat',
        value: { sessionId: 'seat', title: 'Agent', cwd: '/repo', status: 'live' },
      },
      {
        kind: 'machine',
        id: 'machine',
        value: { id: 'machine', name: 'build-box', hostname: 'build-box' },
      },
    ],
  })
  const publish = (
    recordId: string,
    kind: string,
    status: string,
    seconds: number,
    machine = true,
  ) =>
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'effect',
          id: recordId,
          value: {
            id: recordId,
            kind,
            target: { kind: target, id },
            ...(target === 'issue' ? { issueId: id } : { sessionId: id }),
            ...(machine ? { machineId: 'machine' } : {}),
            input: {},
            cancelRequested: false,
            effect: { status, attempts: 1 },
            createdAt: `2026-12-11T09:00:0${seconds}.000Z`,
            updatedAt: '2026-12-11T09:00:00.000Z',
            revision: 1,
          },
        },
      ],
    })
  return {
    pool,
    publish,
    about: target === 'issue' ? pool.issueObject(id) : pool.sessionObject(id),
  }
}

it.each([
  'issue',
  'session',
] as const)('%s shows newest per kind, hides successes and retains the underlying records', (target) => {
  const f = fixture(target)
  f.publish('old', 'worktree.free', 'failed', 0)
  f.publish('new', 'worktree.free', 'pending', 1)
  f.publish('other', 'repo.clone', 'failed', 2)
  f.publish('server-action', 'issue.assistant', 'pending', 3, false)
  expect(f.about.commandStatuses.map((record) => record.id)).toEqual(['other', 'new'])
  f.publish('new', 'worktree.free', 'succeeded', 1)
  expect(f.about.commandStatuses.map((record) => record.id)).toEqual(['other'])
  expect(f.about.commandStatus('worktree.free')?.id).toBe('new')
  expect(f.about.commandStatus('worktree.free')?.status).toBe('succeeded')
  expect(f.pool.row('effect', 'old')).toMatchObject({ effect: { status: 'failed' } })
  // Machine consumers await results by id and may run the same kind for different inputs.
  const machine = requireHere(f.pool.model('machine', 'machine'))
  expect(machine.commandStatuses.map((record) => record.id)).toEqual(['other', 'new', 'old'])
})

it('an unsuccessful end remains dismissible while running and cancelling records do not', () => {
  const f = fixture('issue')
  for (const status of ['failed', 'cancelled', 'expired', 'unknown']) {
    f.publish('command', 'worktree.free', status, 1)
    expect(f.about.commandStatuses[0]?.canDismiss).toBe(true)
  }
  for (const status of ['pending', 'running']) {
    f.publish('command', 'worktree.free', status, 1)
    expect(f.about.commandStatuses[0]?.canDismiss).toBe(false)
  }
})
