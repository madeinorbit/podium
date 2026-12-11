/**
 * THE CHECK BEFORE A LIVE LOAD (POD-8180): each outcome of the `holds` call on a fake pipe and
 * a fake clock, the bounded memory of holders that did not answer, the holder of a live-holder
 * mark (POD-8124), and its cost in statements on a real store.
 */
import { asMachineId, asWorkspaceId, type MachineId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import type { HoldsAnswer, HoldsCall } from '../modules/machine-queries/pipe'
import { PipeBroken } from '../modules/machine-queries/pipe'
import { RecentMap } from '../recent-map'
import type { SessionStore } from '../store'
import type { LiveHolderMark } from '../store/live-holder-mark'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { HostRefusal } from '../workspace-host'
import {
  HolderCheck,
  NOT_ANSWERING_ENTRIES,
  NOT_ANSWERING_TAKEOVER_MS,
  UNREADABLE_MARK,
} from './holder-check'

const A = asWorkspaceId('ws_a')
const ME = 'me'
const OTHER = 'other-process'
const ADDRESS = 'unix:/run/other.sock'

type Outcome = HoldsAnswer | 'refused' | 'timeout' | 'broken'

/** A pipe that answers each call with the next outcome of its script. */
function fakePipe(script: Outcome[]) {
  const calls: { address: string; call: HoldsCall }[] = []
  return {
    calls,
    async holds(address: string, call: HoldsCall): Promise<HoldsAnswer> {
      calls.push({ address, call })
      const next = script.shift()
      if (next === undefined) throw new Error('the test did not expect another call')
      if (next === 'refused') throw new PipeBroken('connect ECONNREFUSED', { code: 'ECONNREFUSED' })
      if (next === 'broken') throw new PipeBroken('the link holder answered 500')
      if (next === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError')
      return next
    },
  }
}

/** The rows of one workspace, held in memory. */
function fakeLinks(rows: { holder: string; address: string }[]) {
  const released: string[] = []
  return {
    released,
    async otherHolders(holder: string) {
      const seen = new Map<string, string>()
      for (const row of rows)
        if (row.holder !== holder && !seen.has(row.holder)) seen.set(row.holder, row.address)
      return [...seen].map(([other, address]) => ({ holder: other, address }))
    },
    async releaseAll(holder: string): Promise<MachineId[]> {
      released.push(holder)
      rows.splice(0, rows.length, ...rows.filter((row) => row.holder !== holder))
      // These rows name no machine, so no machine's row was released.
      return []
    },
  }
}

/** The workspace's live-holder mark, held in memory: none unless one is given. */
function fakeMark(initial?: { holder: string; address: string } | { stored: string }) {
  let current: LiveHolderMark | undefined =
    initial === undefined
      ? undefined
      : 'stored' in initial
        ? { holder: undefined, address: undefined, stored: initial.stored }
        : { ...initial, stored: JSON.stringify(initial) }
  const cleared: LiveHolderMark[] = []
  return {
    cleared,
    get current() {
      return current
    },
    async read() {
      return current
    },
    async clear(mark: LiveHolderMark) {
      cleared.push(mark)
      if (current?.stored === mark.stored) current = undefined
    },
  }
}

function harness(
  script: Outcome[],
  rows = [{ holder: OTHER, address: ADDRESS }],
  marked?: Parameters<typeof fakeMark>[0],
) {
  const clock = { now: 1_000_000 }
  const pipe = fakePipe(script)
  const links = fakeLinks(rows)
  const mark = fakeMark(marked)
  const check = new HolderCheck({ holder: ME, pipe, now: () => clock.now })
  return { clock, pipe, links, mark, check }
}

async function refusalOf(promise: Promise<unknown>): Promise<HostRefusal> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(HostRefusal)
  return error as HostRefusal
}

describe('the check before a live load', () => {
  it('no row of another process: no call, the load goes on clean', async () => {
    const { pipe, links, mark, check } = harness([], [{ holder: ME, address: 'unix:/run/me.sock' }])
    expect(await check.check(A, links, mark)).toEqual({ uncleanEnd: false, tookOver: [] })
    expect(pipe.calls).toEqual([])
    expect(links.released).toEqual([])
  })

  it('the holder answers loaded: refused with its id; nothing is deleted', async () => {
    const { pipe, links, mark, check } = harness([{ holder: OTHER, loaded: true }])
    const refusal = await refusalOf(check.check(A, links, mark))
    expect(refusal.code).toBe('workspace_held_elsewhere')
    expect(refusal.heldElsewhere).toEqual({ holder: OTHER, reason: 'workspace_held_elsewhere' })
    expect(pipe.calls).toEqual([{ address: ADDRESS, call: { workspaceId: A, holder: OTHER } }])
    expect(links.released).toEqual([])
  })

  it('another process answers at the address: the rows are left over', async () => {
    const { links, mark, check } = harness([{ holder: 'a-new-process', loaded: true }])
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: OTHER, why: 'left-over' }],
    })
    expect(links.released).toEqual([OTHER])
  })

  it('the holder answers not loaded: the rows are left over', async () => {
    const { links, mark, check } = harness([{ holder: OTHER, loaded: false }])
    expect((await check.check(A, links, mark)).uncleanEnd).toBe(true)
    expect(links.released).toEqual([OTHER])
  })

  it('refused twice in a row: the holder is gone', async () => {
    const { pipe, links, mark, check } = harness(['refused', 'refused'])
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: OTHER, why: 'gone' }],
    })
    expect(pipe.calls).toHaveLength(2)
    expect(links.released).toEqual([OTHER])
  })

  it('a single refused call followed by an answer does not take over (acceptance 6)', async () => {
    const { pipe, links, mark, check } = harness(['refused', { holder: OTHER, loaded: true }])
    const refusal = await refusalOf(check.check(A, links, mark))
    expect(refusal.heldElsewhere?.reason).toBe('workspace_held_elsewhere')
    expect(pipe.calls).toHaveLength(2)
    expect(links.released).toEqual([])
  })

  it('a timeout is not gone: refused as not answering, and its first time is kept', async () => {
    const { pipe, links, mark, check } = harness(['timeout'])
    const refusal = await refusalOf(check.check(A, links, mark))
    expect(refusal.heldElsewhere).toEqual({ holder: OTHER, reason: 'holder_not_answering' })
    // One call: a timeout is not asked again within the dial.
    expect(pipe.calls).toHaveLength(1)
    expect(links.released).toEqual([])
    expect(check.notAnswering.size).toBe(1)
  })

  it('a call that ignores its signal still ends at the time limit', async () => {
    const check = new HolderCheck({
      holder: ME,
      pipe: { holds: () => new Promise<never>(() => undefined) },
      callTimeoutMs: 50,
    })
    const links = fakeLinks([{ holder: OTHER, address: ADDRESS }])
    const started = performance.now()
    expect((await refusalOf(check.check(A, links, fakeMark()))).heldElsewhere?.reason).toBe(
      'holder_not_answering',
    )
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('a pipe broken in another way (not refused, not reset) counts as not answering', async () => {
    const { links, mark, check } = harness(['broken'])
    expect((await refusalOf(check.check(A, links, mark))).heldElsewhere?.reason).toBe(
      'holder_not_answering',
    )
    expect(links.released).toEqual([])
  })

  it('timeouts for less than 30 s are refused; the first dial after 30 s of them takes over', async () => {
    const { clock, links, mark, check } = harness(['timeout', 'timeout', 'timeout', 'timeout'])
    await refusalOf(check.check(A, links, mark))
    clock.now += 15_000
    await refusalOf(check.check(A, links, mark))
    clock.now += 15_000 - 1
    await refusalOf(check.check(A, links, mark))
    expect(links.released).toEqual([])
    clock.now += 1
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: OTHER, why: 'not-answering' }],
    })
    expect(links.released).toEqual([OTHER])
    expect(check.notAnswering.size).toBe(0)
  })

  it('a timeout long after the last one starts a new run: nobody asked in between', async () => {
    const { clock, links, mark, check } = harness(['timeout', 'timeout', 'timeout'])
    await refusalOf(check.check(A, links, mark))
    clock.now += NOT_ANSWERING_TAKEOVER_MS + 1
    await refusalOf(check.check(A, links, mark))
    clock.now += NOT_ANSWERING_TAKEOVER_MS - 1
    await refusalOf(check.check(A, links, mark))
    expect(links.released).toEqual([])
  })

  it('any answer clears the time of the first timeout', async () => {
    const { clock, links, mark, check } = harness([
      'timeout',
      { holder: OTHER, loaded: true },
      'timeout',
    ])
    await refusalOf(check.check(A, links, mark))
    clock.now += 20_000
    await refusalOf(check.check(A, links, mark))
    expect(check.notAnswering.size).toBe(0)
    // 20 s more of timeouts: 20 s since the last answer, not 40 s since the first timeout.
    clock.now += 20_000
    await refusalOf(check.check(A, links, mark))
    expect(links.released).toEqual([])
  })

  it('every holder found is asked; one that holds it refuses the load', async () => {
    const { pipe, links, mark, check } = harness(
      [
        { holder: 'third', loaded: false },
        { holder: OTHER, loaded: true },
      ],
      [
        { holder: 'third', address: 'unix:/run/third.sock' },
        { holder: OTHER, address: ADDRESS },
      ],
    )
    await refusalOf(check.check(A, links, mark))
    expect(pipe.calls.map((call) => call.call.holder)).toEqual(['third', OTHER])
    // The third process's rows were left over all the same.
    expect(links.released).toEqual(['third'])
  })
})

describe('the live-holder mark (POD-8124)', () => {
  const MARKER = 'marker-process'
  const MARKER_ADDRESS = 'unix:/run/marker.sock'

  it('its holder with no row is asked; gone: the mark is deleted and the load is an unclean end', async () => {
    const { pipe, links, mark, check } = harness(['refused', 'refused'], [], {
      holder: MARKER,
      address: MARKER_ADDRESS,
    })
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: MARKER, why: 'gone' }],
    })
    expect(pipe.calls.map((call) => call.address)).toEqual([MARKER_ADDRESS, MARKER_ADDRESS])
    expect(mark.current).toBeUndefined()
  })

  it('its holder answers loaded (client sockets only, no row): refused; the mark stays', async () => {
    const { links, mark, check } = harness([{ holder: MARKER, loaded: true }], [], {
      holder: MARKER,
      address: MARKER_ADDRESS,
    })
    const refusal = await refusalOf(check.check(A, links, mark))
    expect(refusal.heldElsewhere).toEqual({ holder: MARKER, reason: 'workspace_held_elsewhere' })
    expect(mark.current?.holder).toBe(MARKER)
    expect(mark.cleared).toEqual([])
  })

  it('its holder answers not loaded (a close that failed): left over', async () => {
    const { links, mark, check } = harness([{ holder: MARKER, loaded: false }], [], {
      holder: MARKER,
      address: MARKER_ADDRESS,
    })
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: MARKER, why: 'left-over' }],
    })
    expect(mark.current).toBeUndefined()
  })

  it('its holder that also has rows is asked once; both the rows and the mark go', async () => {
    const { pipe, links, mark, check } = harness(['refused', 'refused'], undefined, {
      holder: OTHER,
      address: ADDRESS,
    })
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: OTHER, why: 'gone' }],
    })
    expect(pipe.calls).toHaveLength(2)
    expect(links.released).toEqual([OTHER])
    expect(mark.current).toBeUndefined()
  })

  it("this process's own mark is nobody else's: no call, clean, and it stays", async () => {
    const { pipe, links, mark, check } = harness([], [], {
      holder: ME,
      address: 'unix:/run/me.sock',
    })
    expect(await check.check(A, links, mark)).toEqual({ uncleanEnd: false, tookOver: [] })
    expect(pipe.calls).toEqual([])
    expect(mark.current?.holder).toBe(ME)
  })

  it('a mark it cannot read names nobody to ask: left over and deleted', async () => {
    const { pipe, links, mark, check } = harness([], [], { stored: 'not json' })
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: UNREADABLE_MARK, why: 'left-over' }],
    })
    expect(pipe.calls).toEqual([])
    expect(mark.current).toBeUndefined()
  })
})

describe('the memory of holders that did not answer', () => {
  it('keeps at most its limit, dropping the least recently used', () => {
    const map = new RecentMap<string, number>(3)
    map.set('a', 1)
    map.set('b', 2)
    map.set('c', 3)
    expect(map.get('a')).toBe(1)
    map.set('d', 4)
    expect(map.size).toBe(3)
    expect(map.get('b')).toBeUndefined()
    expect(map.get('a')).toBe(1)
    expect(map.get('d')).toBe(4)
  })

  it('the check keeps at most 1,000 (workspace, holder) pairs', async () => {
    const clock = { now: 0 }
    const check = new HolderCheck({
      holder: ME,
      pipe: {
        holds: async () => {
          throw new DOMException('The operation timed out.', 'TimeoutError')
        },
      },
      now: () => clock.now,
    })
    for (let index = 0; index < NOT_ANSWERING_ENTRIES + 5; index++) {
      const links = fakeLinks([{ holder: `holder-${index}`, address: ADDRESS }])
      await refusalOf(check.check(A, links, fakeMark()))
    }
    expect(check.notAnswering.size).toBe(NOT_ANSWERING_ENTRIES)
  })
})

describe('its cost on a store (acceptance 7)', () => {
  let store: SessionStore | undefined
  afterEach(async () => {
    await store?.close()
    store = undefined
  })

  it('two statements when no other row or mark exists; two and one call per holder that holds it', async () => {
    store = await openTestStore(':memory:')
    const opened = store
    const pipe = fakePipe([{ holder: OTHER, loaded: true }])
    const check = new HolderCheck({ holder: ME, pipe })
    await opened.machineLinks.hold(asMachineId('own-machine'), ME, 'unix:/run/me.sock', 1)
    const clean = await countStatements(opened, () =>
      check.check(A, opened.machineLinks, opened.liveHolderMark),
    )
    expect(clean.result.uncleanEnd).toBe(false)
    // The rows of other holders and the mark: one read each.
    expect(clean.statements).toBe(2)
    expect(pipe.calls).toHaveLength(0)

    await opened.machineLinks.hold(asMachineId('laptop'), OTHER, ADDRESS, 2)
    await opened.machineLinks.hold(asMachineId('desktop'), OTHER, ADDRESS, 3)
    const held = await countStatements(opened, () =>
      check.check(A, opened.machineLinks, opened.liveHolderMark).then(
        () => 'loaded',
        (error: unknown) => (error instanceof HostRefusal ? error.code : String(error)),
      ),
    )
    expect(held.result).toBe('workspace_held_elsewhere')
    expect(held.statements).toBe(2)
    expect(pipe.calls).toHaveLength(1)
  })
})
