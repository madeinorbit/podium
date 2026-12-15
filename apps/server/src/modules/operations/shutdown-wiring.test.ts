import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * THE ENGINE'S TIMERS MUST STOP BEFORE THE STORE CLOSES (POD-2136 review).
 *
 * `engine.stop()` disarming its timers is unit-tested next door; what THIS
 * asserts is the thing a unit test structurally cannot see — that the shutdown
 * path actually calls it, and calls it early enough. An armed deadline that
 * outlives the server wakes into a closed database and tries to persist a
 * stall against it.
 *
 * Read from the source rather than by booting a server: the claim is about the
 * ORDER of the live and data closes, which is a fact about their composition, and the
 * alternative (start a real server, kill it, catch the throw) makes a
 * shutdown-ordering regression show up as a flake in an integration lane.
 */

const serverSource = () => readFileSync(join(import.meta.dirname, '../../server.ts'), 'utf8')
/** Where the workspace's shutdown steps and the installation's boot adoption live (POD-8101). */
const liveCompositionSource = () =>
  readFileSync(join(import.meta.dirname, '../../live/live-composition.ts'), 'utf8')
const installationSource = () =>
  readFileSync(join(import.meta.dirname, '../../installation.ts'), 'utf8')

/**
 * The OTHER close path. `failListen` closes the store on a listen failure — a
 * port-in-use start, which is the routine outcome with a stale backend on
 * :18787 — and boot adoption has already run by then, so this server may hold
 * armed deadlines and drives in flight over the database it is about to close.
 * It called neither `stop()` nor anything that reached it (POD-2148).
 */
const failListenBody = (): string => {
  const source = serverSource()
  const start = source.indexOf('const failListen =')
  expect(start).toBeGreaterThan(-1)
  const end = source.indexOf('\n    }\n', start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('operation timers in the shutdown path', () => {
  it('are stopped, by name, in the live composition close steps', () => {
    expect(liveCompositionSource()).toContain('operations.stopTimers')
  })

  // Store close now owns the persistence callback, rather than appearing as a
  // step beside stopTimers. shutdown.test.ts exercises that drain/persist/close
  // order, and engine.test.ts proves stop fences pending timer work.
  it('are stopped through the module seam, not a captured local', () => {
    // A local reference would silently keep pointing at a replaced engine.
    expect(liveCompositionSource()).toContain(
      "['operations.stopTimers', () => registry.live.operations.engine.stop()]",
    )
  })

  it('awaits those steps before releasing the data hold', () => {
    const source = liveCompositionSource()
    const close = source.slice(source.indexOf('close: () => {'))
    const stop = close.indexOf('await runPersistenceSteps(closing)')
    const release = close.indexOf('holds.releaseData()')
    expect(stop).toBeGreaterThan(-1)
    expect(release).toBeGreaterThan(stop)
  })
})

describe('the listen-failure close path (POD-2148)', () => {
  it('awaits the live compositions that stop their engines', () => {
    expect(failListenBody()).toContain('await liveHost?.close()')
  })

  it('stops it BEFORE closing the store', () => {
    const body = failListenBody()
    const stop = body.indexOf('await liveHost?.close()')
    const close = body.indexOf('await dataHost.close()')
    expect(stop).toBeGreaterThan(-1)
    expect(close).toBeGreaterThan(-1)
    expect(stop).toBeLessThan(close)
  })
})

describe('boot adoption runs before the server binds (POD-2147)', () => {
  it('is awaited ahead of the listen', () => {
    // WHY THIS IS THE ONLY CLAIM LEFT HERE. `startServer` awaits adoption
    // before `serveNative`, so a rejection there is a server that does not boot
    // — on the machine whose updater is the broken thing. That is fixed in the
    // ENGINE, which contains every throw and resolves regardless, and it is
    // tested as behaviour in `engine.test.ts` rather than as a shape here: a
    // source scrape for a `.catch(` could only ever assert the presence of one
    // spelling of the guard, and would fail on a reformat that changed nothing.
    // What a unit test structurally cannot see is the ORDER, so that is what
    // this file keeps.
    // The adoption is the installation's live half (POD-8101), which the start awaits.
    expect(installationSource()).toContain('.adoptOnBoot(')
    const source = serverSource()
    const adopt = source.indexOf('await startLiveInstallation(')
    const listen = source.indexOf('serveNative({')
    expect(adopt).toBeGreaterThan(-1)
    expect(listen).toBeGreaterThan(-1)
    expect(adopt).toBeLessThan(listen)
  })
})
