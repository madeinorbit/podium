import { autorun } from 'mobx'
import { beforeAll, expect, it } from 'vitest'
import { fullDevice } from './full-device-fixture'
import { liveFixture } from './live-fixture'
import { requireHere } from './lookup'
import { loadSyncedModels } from './models'
import { MobxPool } from './pool'

beforeAll(() => loadSyncedModels())

const at = '2026-12-03T12:00:00Z'

/** Why messages from before a session's stored ones are missing (POD-9195). */
it('follows the machine until the history is handled', () => {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(at) }))
  const live = liveFixture(pool)
  const rows = {
    host: { kind: 'machine', value: { id: 'host', name: 'studio', hostname: 'studio' } as object },
    s1: {
      kind: 'session',
      value: {
        sessionId: 's1',
        agentKind: 'claude-code',
        title: 't',
        cwd: '/w',
        status: 'hibernated',
        machineId: 'host',
      } as object,
    },
  }
  const write = (id: keyof typeof rows, over: object) =>
    pool.apply({
      type: 'update',
      rows: [{ kind: rows[id].kind, id, value: { ...rows[id].value, ...over } }],
    } as never)
  const machine = (over: object = {}) => write('host', over)
  const session = (over: object = {}) => write('s1', over)
  pool.apply({
    type: 'replace',
    rows: Object.entries(rows).map(([id, row]) => ({ ...row, id })),
  } as never)
  const model = requireHere(pool.model('session', 's1'))
  let seen: string | undefined
  const stop = autorun(() => {
    seen = model.olderMessages
  })
  const condition = (online: boolean, daemon = online) =>
    live.condition('host', {
      online,
      since: at,
      lastSeenAt: at,
      availability: { epoch: 'boot', daemon, supervisor: online, server: false },
    })
  try {
    // Not known whether the machine is online: nothing is claimed.
    expect(seen).toBeUndefined()
    condition(true)
    expect(seen).toBe('loading')
    expect(model.homeMachineName).toBe('studio')
    condition(false)
    expect(seen).toBe('machine-offline')
    // The supervisor answers for a daemon that is down: it still sends nothing.
    condition(true, false)
    expect(seen).toBe('machine-offline')
    // It keeps failing: said whether the machine is there or not, until it works.
    session({ historyProblem: 'unreadable' })
    expect(seen).toBe('unreadable')
    session({ historyProblem: 'not-sent', historyState: 'done' })
    expect(seen).toBeUndefined()
    session({ historyState: 'cannot-join' })
    expect(seen).toBe('lost')
    session({ historyState: 'none' })
    expect(seen).toBeUndefined()
    session({ historyState: 'done' })
    expect(seen).toBeUndefined()
    session({ agentKind: 'shell' })
    expect(seen).toBeUndefined()
    session()
    machine({ revokedAt: at })
    expect(seen).toBe('machine-gone')
  } finally {
    stop()
    pool.dispose()
  }
})
