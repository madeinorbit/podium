/**
 * A saved reading across two server processes on one database (POD-8050, acceptance 12; both
 * store engines). Process A saves a session's activity, as the report batch of its machine
 * does; process B reads the value, and a watcher B holds is sent each new value through the
 * workspace wake-up's `saved-reading` signal. The lag from A's announcement to B's frame is
 * printed for the report.
 *
 * "Live on B" needs B to know that the machine is linked to A: that is the `machine_links` row
 * (POD-8030), which this branch does not have yet. Until then B, which holds no daemon link,
 * reads the value last known, with its observation time.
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
    await cluster.savedReadings(0, { op: 'session', sessionId: SESSION, machineId: MACHINE })
    expect(await cluster.savedReadings(b, { op: 'read', sessionId: SESSION })).toBeNull()

    // A saves; B reads it at once (the database is the only copy).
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
      value: {
        busy: true,
        active: true,
        lastInputAt: at(1),
        lastHumanInputAt: null,
        lastOutputAt: null,
      },
      observedAt: at(1),
    })

    // A watcher on B: the snapshot, then every value A saves after it.
    expect(await cluster.savedReadings(b, { op: 'watch', sessionId: SESSION })).toEqual({
      state: 'lastKnown',
      observedAt: at(1),
      busy: true,
    })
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
      let frame: CoreSavedReadingFrame | undefined
      const deadline = Date.now() + 10_000
      while (frame === undefined && Date.now() < deadline) {
        const frames = (await cluster.savedReadings(b, { op: 'frames' })) as CoreSavedReadingFrame[]
        frame = frames.find((f) => f.observedAt === observedAt)
        if (frame === undefined) await Bun.sleep(5)
      }
      expect(frame).toMatchObject({ sessionId: SESSION, state: 'lastKnown', busy, observedAt })
      lags.push(frame!.at - announcedAt)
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
    const frames = (await cluster.savedReadings(b, { op: 'frames' })) as CoreSavedReadingFrame[]
    expect(frames.map((f) => f.observedAt)).toEqual([at(2), at(3), at(4)])
    console.info(`[POD-8050] ${engine}: A announce -> B frame lag (ms): ${lags.join(', ')}`)
  } finally {
    await cluster.close()
  }
}, 120_000)
