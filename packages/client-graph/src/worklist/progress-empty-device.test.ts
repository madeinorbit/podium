import { asUserId, pinRowId } from '@podium/model'
import { autorun } from 'mobx'
import { afterEach, expect, it } from 'vitest'
import { MissionScreen } from '../mission-screen'
import { attachMissionTestPreferences } from '../mission-screen.test.fixture'
import { closedValue, ISSUE, issueValue } from '../test-support/device.test.fixture'
import { type EmptyDevice, openEmptyDevice } from '../test-support/empty-device.test.fixture'
import { mobileWorkView } from './mobile'
import { LOADING } from './rollup'

const OLD = '2025-02-01T00:00:00.000Z'
const devices: EmptyDevice[] = []
afterEach(() => {
  for (const device of devices.splice(0)) device.dispose()
})

async function freshPhone() {
  const device = await openEmptyDevice({
    world: (server) => {
      server.put(ISSUE, 'root', issueValue('root', { stage: 'in_progress' }))
      const userId = asUserId('u-ada')
      server.put('pin', pinRowId(userId, 'issue', 'root'), {
        userId,
        kind: 'issue',
        entityId: 'root',
        pinnedAt: OLD,
      })
      server.put(
        ISSUE,
        'remaining',
        issueValue('remaining', { parentId: 'root', stage: 'backlog' }),
      )
      // These completed tasks are outside the startup policy's recent window.
      server.put(
        ISSUE,
        'phase',
        closedValue('phase', { parentId: 'root', type: 'phase', updatedAt: OLD }),
      )
      for (const id of ['done-a', 'done-b', 'done-c'])
        server.put(ISSUE, id, closedValue(id, { parentId: 'phase', updatedAt: OLD }))
      server.put(ISSUE, 'proposal', issueValue('proposal', { parentId: 'root', stage: 'proposed' }))
      server.put(
        ISSUE,
        'unaccepted',
        closedValue('unaccepted', { parentId: 'proposal', updatedAt: OLD }),
      )
      server.put(
        ISSUE,
        'archived',
        closedValue('archived', { parentId: 'root', archived: true, updatedAt: OLD }),
      )
      server.put(
        ISSUE,
        'archived-child',
        closedValue('archived-child', { parentId: 'archived', updatedAt: OLD }),
      )
    },
  })
  devices.push(device)
  attachMissionTestPreferences(device.pool)
  const row = mobileWorkView(device.pool).row(device.pool.issueObject('root'))
  return { device, row }
}

it('loads complete Work row progress on a fresh phone before the flight deck is opened', async () => {
  const { device, row } = await freshPhone()
  expect(device.pool.tables.issue.has('done-a')).toBe(false)
  expect(row.pinned).toBe(true)
  expect(row.ready).toBe('ready')
  expect(device.requestedKeys()).toEqual([])
  let progress = row.progress
  const stop = autorun(() => {
    progress = row.progress
  })
  device.onDispose(stop)

  // Never present the resident subset as a complete count while history loads.
  expect(progress).toBe(LOADING)
  await device.untilIdle()
  expect(progress).toEqual({ total: 4, done: 3, working: 0, waiting: 0, todo: 1 })
  expect(row.voice.sub).toBe('· 3/4')
  expect(
    device.requested().filter((instance) => instance.collection === 'issueProjection.tree'),
  ).toEqual([{ collection: 'issueProjection.tree', args: { root: 'root' }, part: 'main' }])

  const beforeDeck = progress
  const deck = device.observe(
    () => new MissionScreen(device.pool, 'root', { fullOnly: true }),
    (screen) => {
      if (screen.ready) void screen.progress
    },
  )
  await device.untilIdle()
  expect(deck.model.ready).toBe(true)
  expect(deck.model.progress).toEqual(beforeDeck)
  deck.close()
  expect(row.progress).toEqual(beforeDeck)

  const completed = device.server.put(
    ISSUE,
    'remaining',
    closedValue('remaining', { parentId: 'root' }),
  )
  await device.replica.receive(device.server.frameSince(completed.seq - 1))
  await device.untilIdle()
  expect(row.progress).toMatchObject({ total: 4, done: 4 })
  expect(row.voice.sub).toBe('4/4')
})

it('keeps fresh-phone Work progress pending while its complete tree is unavailable offline', async () => {
  const { device, row } = await freshPhone()
  device.offline()
  const opened = device.observe(
    () => row,
    (model) => {
      void model.progress
    },
  )
  await device.untilIdle()
  expect(opened.model.progress).toBe(LOADING)
  device.online()
  await device.untilIdle()
  expect(opened.model.progress).toMatchObject({ total: 4, done: 3 })
})

it('answers leaf Work progress without fetching a tree', async () => {
  const { device } = await freshPhone()
  const row = mobileWorkView(device.pool).row(device.pool.issueObject('remaining'))
  const opened = device.observe(
    () => row,
    (model) => {
      void model.progress
    },
  )
  await device.untilIdle()
  expect(opened.model.progress).toMatchObject({ total: 1, done: 0 })
  expect(device.requestedKeys()).toEqual([])
})
