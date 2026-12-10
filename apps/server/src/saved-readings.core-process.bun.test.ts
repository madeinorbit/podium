/**
 * A saved reading across two server processes on one database (POD-8050, acceptance 12; both
 * store engines). Process A saves a session's activity, as the report batch of its machine
 * does; process B reads the value, and a watcher B holds is sent each new value through the
 * workspace wake-up's `saved-reading` signal.
 *
 * "Live on B" is the machine's `machine_links` row (POD-8030): while A holds the machine's link,
 * B reads and watches the value live; when the link ends there, B's watcher is sent it last
 * known. A link change reaches B through the `machine-link` signal A's link rows announce. The
 * lags from A's announcement to B's frame are printed for the report.
 */
import { expect, test } from 'bun:test'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreSavedReadingFrame } from './test-support/core-test-saved-readings'

const MACHINE = 'core-test-saved-machine'
const SESSION = 'core-test-saved-session'
const at = (second: number) => `2026-12-09T12:00:${String(second).padStart(2, '0')}.000Z`

test.each([
  'sqlite',
  'pg',
] as const)('%s: a value saved through one process is read and watched through another', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const b = cluster.size - 1
    expect(b).toBeGreaterThan(0)
    const framesOnB = async () =>
      (await cluster.savedReadings(b, { op: 'frames' })) as CoreSavedReadingFrame[]
    /** B's frame number `n` (from 0), waited for; and the lag from `announcedAt` to it. */
    const frameOnB = async (n: number, announcedAt: number) => {
      const deadline = Date.now() + 10_000
      let frames = await framesOnB()
      while (frames.length <= n && Date.now() < deadline) {
        await Bun.sleep(5)
        frames = await framesOnB()
      }
      const frame = frames[n]
      return { frame, lag: frame === undefined ? undefined : frame.at - announcedAt }
    }
    const value = (busy: boolean, second: number) => ({
      busy,
      active: true,
      lastInputAt: at(second),
      lastHumanInputAt: null,
      lastOutputAt: null,
      activityAt: null,
      submittedAt: null,
      personSubmittedAt: null,
    })

    await cluster.savedReadings(0, { op: 'session', sessionId: SESSION, machineId: MACHINE })
    expect(await cluster.savedReadings(b, { op: 'read', sessionId: SESSION })).toBeNull()

    // A saves; B reads it at once (the database is the only copy). No process holds the
    // machine's link yet, so it is last known.
    expect(
      await cluster.savedReadings(0, {
        op: 'save',
        sessionId: SESSION,
        machineId: MACHINE,
        busy: true,
        observedAt: at(1),
      }),
    ).toMatchObject({ saved: true })
    expect(await cluster.savedReadings(b, { op: 'read', sessionId: SESSION })).toEqual({
      state: 'lastKnown',
      value: value(true, 1),
      observedAt: at(1),
    })

    // A watcher on B: the snapshot.
    expect(await cluster.savedReadings(b, { op: 'watch', sessionId: SESSION })).toEqual({
      state: 'lastKnown',
      observedAt: at(1),
      busy: true,
    })

    // The machine's link is held by A: B's watcher is sent the same value live, and B reads it
    // live, though B holds no link.
    const linked = (await cluster.savedReadings(0, { op: 'link', machineId: MACHINE })) as {
      announcedAt: number
    }
    const linkFrame = await frameOnB(0, linked.announcedAt)
    expect(linkFrame.frame).toMatchObject({ state: 'live', observedAt: at(1), busy: true })
    expect(await cluster.savedReadings(b, { op: 'read', sessionId: SESSION })).toEqual({
      state: 'live',
      value: value(true, 1),
      observedAt: at(1),
    })

    // Every value A saves after it reaches B's watcher, live.
    const lags: number[] = []
    for (const [n, busy] of [false, true, false].entries()) {
      const observedAt = at(2 + n)
      const { announcedAt } = (await cluster.savedReadings(0, {
        op: 'save',
        sessionId: SESSION,
        machineId: MACHINE,
        busy,
        observedAt,
      })) as { announcedAt: number }
      const { frame, lag } = await frameOnB(1 + n, announcedAt)
      expect(frame).toMatchObject({ sessionId: SESSION, state: 'live', busy, observedAt })
      lags.push(lag!)
    }
    // A late value from the same machine is saved nowhere and reaches no watcher.
    expect(
      await cluster.savedReadings(0, {
        op: 'save',
        sessionId: SESSION,
        machineId: MACHINE,
        busy: true,
        observedAt: at(1),
      }),
    ).toMatchObject({ saved: false })

    // A's link ends: B's watcher is sent the value last known, once.
    const unlinked = (await cluster.savedReadings(0, { op: 'unlink', machineId: MACHINE })) as {
      announcedAt: number
    }
    const unlinkFrame = await frameOnB(4, unlinked.announcedAt)
    expect(unlinkFrame.frame).toMatchObject({ state: 'lastKnown', observedAt: at(4), busy: false })
    await Bun.sleep(100)
    expect((await framesOnB()).map((f) => `${f.state} ${f.observedAt}`)).toEqual([
      `live ${at(1)}`,
      `live ${at(2)}`,
      `live ${at(3)}`,
      `live ${at(4)}`,
      `lastKnown ${at(4)}`,
    ])
    console.info(
      `[POD-8050] ${engine}: A announce -> B frame lag (ms): values ${lags.join(', ')}; ` +
        `link ${linkFrame.lag}, unlink ${unlinkFrame.lag}`,
    )
  } finally {
    await cluster.close()
  }
}, 120_000)
