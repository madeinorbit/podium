/**
 * THE ACTIVITY FEED ACROSS TWO SERVER PROCESSES on one database (POD-8049, acceptance 6; both
 * store engines). Process A saves sessions' activity as their machines' report batches do; a
 * connection on process B holds the feed, wired to B's wake-ups as the relay wires it.
 *
 * - A report saved through A reaches B's subscriber within 2 s, through the `saved-reading`
 *   signal and B's one-second batch.
 * - Two machines whose clocks are five minutes apart: the later report comes from the machine
 *   whose clock is behind, and it arrives.
 * - A lost signal (A saves and announces nothing): nothing arrives until B's signal transport
 *   reconnects; then the feed reads by the DATABASE's `saved_at`, so the value arrives, also from
 *   the machine whose clock is behind.
 *
 * The lags from A's save to B's frame are printed for the report.
 */
import { expect, test } from 'bun:test'
import type { ActivityFeedEntry, ActivityFeedServerMessage } from '@podium/protocol'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreFeedFrame } from './test-support/core-test-saved-readings'

const AHEAD = 'core-feed-machine-ahead'
const BEHIND = 'core-feed-machine-behind'
const ON_AHEAD = 'core-feed-session-ahead'
const ON_BEHIND = 'core-feed-session-behind'
const FIVE_MINUTES = 5 * 60_000

test.each([
  'sqlite',
  'pg',
] as const)('%s: a report saved through one process reaches a feed on another', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const b = cluster.size - 1
    expect(b).toBeGreaterThan(0)
    const framesOnB = async () =>
      (await cluster.savedReadings(b, { op: 'feedFrames' })) as CoreFeedFrame[]
    /** The first frame after `seen` frames that names `id` with `busy`, waited for. */
    const entryOnB = async (seen: number, id: string, busy: boolean, waitMs = 10_000) => {
      const deadline = Date.now() + waitMs
      for (;;) {
        const frames = await framesOnB()
        for (const { frame, at } of frames.slice(seen)) {
          const entry = entriesOf(frame).find((e) => e.id === id && e.busy === busy)
          if (entry) return { entry, at, count: frames.length }
        }
        if (Date.now() > deadline) return undefined
        await Bun.sleep(10)
      }
    }
    const save = async (
      sessionId: string,
      machineId: string,
      busy: boolean,
      observedMs: number,
      announce = true,
    ) => {
      const observedAt = new Date(observedMs).toISOString()
      const result = (await cluster.savedReadings(0, {
        op: 'save',
        sessionId,
        machineId,
        busy,
        observedAt,
        activityAt: observedAt,
        announce,
      })) as { saved: boolean; announcedAt: number }
      expect(result.saved).toBe(true)
      return result.announcedAt
    }

    await cluster.savedReadings(0, { op: 'session', sessionId: ON_AHEAD, machineId: AHEAD })
    await cluster.savedReadings(0, { op: 'session', sessionId: ON_BEHIND, machineId: BEHIND })
    await cluster.savedReadings(0, { op: 'link', machineId: AHEAD })
    await cluster.savedReadings(0, { op: 'link', machineId: BEHIND })

    const snapshot = (await cluster.savedReadings(b, { op: 'feed' })) as ActivityFeedServerMessage
    expect(snapshot.type).toBe('activityFeedSnapshot')
    expect(
      entriesOf(snapshot)
        .map((e) => e.id)
        .sort(),
    ).toEqual([ON_AHEAD, ON_BEHIND].sort())

    // Through the signal: within 2 s.
    const lags: number[] = []
    let seen = (await framesOnB()).length
    const now = Date.now()
    const savedA = await save(ON_AHEAD, AHEAD, true, now)
    const first = await entryOnB(seen, ON_AHEAD, true)
    expect(first).toBeDefined()
    lags.push(first!.at - savedA)
    seen = first!.count
    // The later report, from the machine whose clock is five minutes behind.
    const savedBehind = await save(ON_BEHIND, BEHIND, true, Date.now() - FIVE_MINUTES)
    const behind = await entryOnB(seen, ON_BEHIND, true)
    expect(behind).toBeDefined()
    expect(behind!.entry.live).toBe(true)
    lags.push(behind!.at - savedBehind)
    seen = behind!.count
    for (const lag of lags) expect(lag).toBeLessThan(2_000)

    // The signal is lost: nothing arrives …
    await save(ON_AHEAD, AHEAD, false, Date.now(), false)
    await save(ON_BEHIND, BEHIND, false, Date.now() - FIVE_MINUTES, false)
    expect(await entryOnB(seen, ON_AHEAD, false, 1_500)).toBeUndefined()
    // … until B's signal transport reconnects: both arrive, the behind clock's too.
    const reconnected = (
      (await cluster.savedReadings(b, { op: 'feedReconnect' })) as { announcedAt: number }
    ).announcedAt
    const healedAhead = await entryOnB(seen, ON_AHEAD, false)
    const healedBehind = await entryOnB(seen, ON_BEHIND, false)
    expect(healedAhead).toBeDefined()
    expect(healedBehind).toBeDefined()
    console.log(
      `${engine}: activity feed lag A→B ${lags.join(' ms, ')} ms; healed after the reconnect in ${
        Math.max(healedAhead!.at, healedBehind!.at) - reconnected
      } ms`,
    )
  } finally {
    await cluster.close()
  }
}, 60_000)

function entriesOf(frame: ActivityFeedServerMessage): readonly ActivityFeedEntry[] {
  if (frame.type === 'activityFeedSnapshot') return frame.entries
  if (frame.type === 'activityFeedUpdate') return frame.changed
  return []
}
