/**
 * POD-7602 — the lean gate's screen budget: the flight deck and the issue
 * page of a small workspace open with a fixed number of fetches and wire
 * instances. A screen that reads a relation per row costs a wire instance
 * per row at any size, so a small workspace catches it; the full set, on a
 * 1,000-issue workspace, is in `screen-loads.test.ts`.
 */
import { feedAgent } from '@podium/client-core/demo'
import { autorun, runInAction } from 'mobx'
import { afterEach, describe, expect, it } from 'vitest'
import { session } from '../../sync/src/conformance/collection-server'
import { liveFixture } from './live-fixture'
import { type Device, ISSUE, issueValue, openDevice } from './test-support/device.test.fixture'
import { BUDGETS, expectWithinBudget } from './test-support/screen-budgets.test.fixture'
import { worklistView } from './worklist/view-model'

const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose()
})

/** Thirty rows, each reading two relations: far more than any budget below, so a per-row read fails. */
const WORKSPACE = { issues: 30, open: 4 } as const

describe('the deck, the issue page and the Memory screen open with a fixed number of fetches (POD-7602)', () => {
  for (const screen of BUDGETS.filter(
    (entry) => entry.name === 'deck' || entry.name === 'issuePage' || entry.name === 'memory',
  ))
    it(`${screen.name}: at most ${screen.fetches} fetches and ${screen.wire} wire instances`, async () => {
      await expectWithinBudget(screen, WORKSPACE, async (world) => {
        const opened: Device = await openDevice({ world })
        disposers.push(() => opened.dispose())
        return opened
      })
    })
})

it('moving a session dot uses the existing feed and costs no subscription or fetch', async () => {
  const device = await openDevice({
    world(server) {
      server.put(ISSUE, 'root', issueValue('root'))
      server.put('session', 'seat', session('seat', { issueId: 'root', cwd: '/synthetic' }))
    },
  })
  disposers.push(() => device.dispose())
  const { pool, recorder } = device
  const { live } = liveFixture(pool)
  const seat = pool.sessionObject('seat')
  const row = worklistView(pool).row(pool.issueObject('root'))
  const dots: boolean[] = []
  disposers.push(
    autorun(() => {
      void seat.standing
      void row.visibleUnread
      dots.push(seat.unread)
    }),
  )
  await device.settle()
  expect(live.activityFeedWatched).toBe(true)
  const watched = live.watchedRecords()
  const loads = recorder.loads.length
  const at = '2026-10-08T12:05:00.000Z'
  runInAction(() =>
    live.applyActivityFeed([
      {
        kind: 'update',
        changed: [
          {
            id: 'seat',
            live: true,
            busy: false,
            activityAt: at,
            agent: feedAgent({ state: 'idle', outcome: 'done', turnFinishedAt: at, since: at }),
          },
        ],
        removed: [],
      },
    ]),
  )
  await device.settle()
  expect(dots[0]).toBe(false)
  expect(dots.at(-1)).toBe(true)
  expect(live.activityFeedWatched).toBe(true)
  expect(live.watchedRecords()).toEqual(watched)
  expect(live.watchedRecords().filter(({ kind }) => kind.startsWith('session.'))).toEqual([])
  expect(recorder.loads.length).toBe(loads)
})
