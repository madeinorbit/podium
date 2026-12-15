/**
 * THE CHECK BEFORE A LIVE LOAD (POD-8180): each outcome of the `holds` call on a fake pipe and
 * a fake clock, the bounded memory of holders that did not answer, the live holder on the
 * workspace's lock row (POD-8124, POD-8469), and its cost in statements on a real store.
 */
import { asMachineId, asWorkspaceId, type MachineId, type WorkspaceId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HoldsAnswer, HoldsCall } from '../modules/machine-queries/pipe'
import { PipeBroken } from '../modules/machine-queries/pipe'
import { RecentMap } from '../recent-map'
import { runtimeCounters } from '../runtime-health'
import type { SessionStore } from '../store'
import type { LiveHolderRow } from '../store/live-holder'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { HostRefusal } from '../workspace-host'
import { HolderCheck, NOT_ANSWERING_ENTRIES, NOT_ANSWERING_TAKEOVER_MS } from './holder-check'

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
function fakeLinks(rows: { holder: string; address: string; machineId?: MachineId }[]) {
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
      const machineIds = rows.flatMap((row) =>
        row.holder === holder && row.machineId !== undefined ? [row.machineId] : [],
      )
      rows.splice(0, rows.length, ...rows.filter((row) => row.holder !== holder))
      return machineIds
    },
  }
}

/** The workspace's live holder (`sync_feed`), held in memory: none unless one is given. */
function fakeMark(initial?: { holder: string; address: string }) {
  const current: LiveHolderRow = initial
    ? { holder: initial.holder, address: initial.address, epoch: 1 }
    : { holder: null, address: null, epoch: 0 }
  return {
    get current() {
      return current
    },
    async read() {
      return current
    },
  }
}

function harness(
  script: Outcome[],
  rows: Parameters<typeof fakeLinks>[0] = [{ holder: OTHER, address: ADDRESS }],
  marked?: Parameters<typeof fakeMark>[0],
) {
  const clock = { now: 1_000_000 }
  const pipe = fakePipe(script)
  const links = fakeLinks(rows)
  const mark = fakeMark(marked)
  const written = vi.fn()
  const options = { holder: ME, pipe, written, now: () => clock.now }
  const check = new HolderCheck(options)
  return { clock, pipe, links, mark, check, written }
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
    const { pipe, links, mark, check, written } = harness(
      [],
      [{ holder: ME, address: 'unix:/run/me.sock' }],
    )
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: false,
      tookOver: [],
      seen: null,
    })
    expect(pipe.calls).toEqual([])
    expect(links.released).toEqual([])
    expect(written).not.toHaveBeenCalled()
  })

  it('the holder answers loaded: refused with its id; nothing is deleted', async () => {
    const before = runtimeCounters.figures().holderChecks.refusals.workspace_held_elsewhere
    const { pipe, links, mark, check, written } = harness([{ holder: OTHER, loaded: true }])
    const refusal = await refusalOf(check.check(A, links, mark))
    expect(refusal.code).toBe('workspace_held_elsewhere')
    expect(refusal.heldElsewhere).toEqual({ holder: OTHER, reason: 'workspace_held_elsewhere' })
    expect(pipe.calls).toEqual([{ address: ADDRESS, call: { workspaceId: A, holder: OTHER } }])
    expect(links.released).toEqual([])
    expect(written).not.toHaveBeenCalled()
    expect(runtimeCounters.figures().holderChecks.refusals.workspace_held_elsewhere).toBe(
      before + 1,
    )
  })

  it('another process answers at the address: the rows are left over', async () => {
    const before = runtimeCounters.figures().holderChecks.takeovers['left-over']
    const { links, mark, check } = harness([{ holder: 'a-new-process', loaded: true }])
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: OTHER, why: 'left-over' }],
      seen: null,
    })
    expect(links.released).toEqual([OTHER])
    expect(runtimeCounters.figures().holderChecks.takeovers['left-over']).toBe(before + 1)
  })

  it('the holder answers not loaded: the rows are left over', async () => {
    const { links, mark, check } = harness([{ holder: OTHER, loaded: false }])
    expect((await check.check(A, links, mark)).uncleanEnd).toBe(true)
    expect(links.released).toEqual([OTHER])
  })

  it('refused twice in a row: the holder is gone', async () => {
    const before = runtimeCounters.figures().holderChecks.takeovers.gone
    const { pipe, links, mark, check } = harness(['refused', 'refused'])
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: OTHER, why: 'gone' }],
      seen: null,
    })
    expect(pipe.calls).toHaveLength(2)
    expect(links.released).toEqual([OTHER])
    expect(runtimeCounters.figures().holderChecks.takeovers.gone).toBe(before + 1)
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
      written: vi.fn(),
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
    const before = runtimeCounters.figures().holderChecks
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
      seen: null,
    })
    expect(links.released).toEqual([OTHER])
    expect(check.notAnswering.size).toBe(0)
    const after = runtimeCounters.figures().holderChecks
    expect(after.refusals.holder_not_answering).toBe(before.refusals.holder_not_answering + 3)
    expect(after.takeovers['not-answering']).toBe(before.takeovers['not-answering'] + 1)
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
    const machine = asMachineId('third-machine')
    const { pipe, links, mark, check, written } = harness(
      [
        { holder: 'third', loaded: false },
        { holder: OTHER, loaded: true },
      ],
      [
        { holder: 'third', address: 'unix:/run/third.sock', machineId: machine },
        { holder: OTHER, address: ADDRESS },
      ],
    )
    await refusalOf(check.check(A, links, mark))
    expect(pipe.calls.map((call) => call.call.holder)).toEqual(['third', OTHER])
    // The third process's rows were left over all the same.
    expect(links.released).toEqual(['third'])
    expect(written).toHaveBeenCalledExactlyOnceWith(A, [machine])
  })
})

describe('the machine-link wake-up after a takeover', () => {
  it.each<Outcome[]>([
    [{ holder: OTHER, loaded: false }],
    ['refused', 'refused'],
    ['timeout', 'timeout'],
  ])('announces only the deleted rows for outcome %j', async (...script) => {
    const machine = asMachineId('other-machine')
    const timedOut = script[0] === 'timeout'
    const { clock, links, mark, check, written } = harness(script, [
      { holder: OTHER, address: ADDRESS, machineId: machine },
      { holder: ME, address: 'unix:/run/me.sock', machineId: asMachineId('own-machine') },
    ])
    if (timedOut) {
      await refusalOf(check.check(A, links, mark))
      expect(written).not.toHaveBeenCalled()
      clock.now += NOT_ANSWERING_TAKEOVER_MS
    }
    await check.check(A, links, mark)
    expect(written).toHaveBeenCalledExactlyOnceWith(A, [machine])
  })

  it('does not announce a failed deletion', async () => {
    const { links, mark, check, written } = harness(['refused', 'refused'])
    const error = new Error('delete failed')
    vi.spyOn(links, 'releaseAll').mockRejectedValueOnce(error)
    await expect(check.check(A, links, mark)).rejects.toBe(error)
    expect(written).not.toHaveBeenCalled()
  })
})

describe('the live holder (POD-8124, POD-8469)', () => {
  const MARKER = 'marker-process'
  const MARKER_ADDRESS = 'unix:/run/marker.sock'

  it('its holder with no row is asked; gone: the load is an unclean end and takes it from it', async () => {
    const { pipe, links, mark, check, written } = harness(['refused', 'refused'], [], {
      holder: MARKER,
      address: MARKER_ADDRESS,
    })
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: MARKER, why: 'gone' }],
      seen: MARKER,
    })
    expect(pipe.calls.map((call) => call.address)).toEqual([MARKER_ADDRESS, MARKER_ADDRESS])
    expect(written).not.toHaveBeenCalled()
  })

  it('its holder answers loaded (client sockets only, no row): refused', async () => {
    const { links, mark, check } = harness([{ holder: MARKER, loaded: true }], [], {
      holder: MARKER,
      address: MARKER_ADDRESS,
    })
    const refusal = await refusalOf(check.check(A, links, mark))
    expect(refusal.heldElsewhere).toEqual({ holder: MARKER, reason: 'workspace_held_elsewhere' })
    expect(mark.current.holder).toBe(MARKER)
  })

  it('its holder answers not loaded (a close that failed): left over', async () => {
    const { links, mark, check } = harness([{ holder: MARKER, loaded: false }], [], {
      holder: MARKER,
      address: MARKER_ADDRESS,
    })
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: MARKER, why: 'left-over' }],
      seen: MARKER,
    })
  })

  it('its holder that also has rows is asked once; its rows go', async () => {
    const { pipe, links, mark, check } = harness(['refused', 'refused'], undefined, {
      holder: OTHER,
      address: ADDRESS,
    })
    expect(await check.check(A, links, mark)).toEqual({
      uncleanEnd: true,
      tookOver: [{ holder: OTHER, why: 'gone' }],
      seen: OTHER,
    })
    expect(pipe.calls).toHaveLength(2)
    expect(links.released).toEqual([OTHER])
  })

  it("this process's own holder is nobody else's: no call, clean", async () => {
    const { pipe, links, mark, check } = harness([], [], {
      holder: ME,
      address: 'unix:/run/me.sock',
    })
    expect(await check.check(A, links, mark)).toEqual({ uncleanEnd: false, tookOver: [], seen: ME })
    expect(pipe.calls).toEqual([])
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
      written: vi.fn(),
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

  it('announces the machines released by a takeover in their workspace', async () => {
    store = await openTestStore(':memory:', undefined, undefined, { workspace: A })
    const opened = store
    const own = asMachineId('own-machine')
    const laptop = asMachineId('laptop')
    const desktop = asMachineId('desktop')
    await opened.machineLinks.hold(own, ME, 'unix:/run/me.sock', 1)
    await opened.machineLinks.hold(laptop, OTHER, ADDRESS, 2)
    await opened.machineLinks.hold(desktop, OTHER, ADDRESS, 3)
    const announced: string[] = []
    const foreign: string[] = []
    const unsubscribe = opened.database.wakeUps.subscribeMachineLinks(A, (ids) =>
      announced.push(...(ids ?? [])),
    )
    const unsubscribeForeign = opened.database.wakeUps.subscribeMachineLinks(
      asWorkspaceId('ws_other'),
      (ids) => foreign.push(...(ids ?? [])),
    )
    const options = {
      holder: ME,
      pipe: fakePipe(['refused', 'refused']),
      written: (workspaceId: WorkspaceId, machineIds: readonly MachineId[]) =>
        opened.database.wakeUps.publishMachineLinks(workspaceId, machineIds),
    }
    const check = new HolderCheck(options)
    try {
      expect((await check.check(A, opened.machineLinks, opened.liveHolder)).tookOver).toEqual([
        { holder: OTHER, why: 'gone' },
      ])
      expect(await opened.machineLinks.of(laptop)).toBeUndefined()
      expect(await opened.machineLinks.of(desktop)).toBeUndefined()
      expect((await opened.machineLinks.of(own))?.holder).toBe(ME)
      await opened.database.wakeUps.settled()
      await vi.waitFor(() => expect(announced.sort()).toEqual([desktop, laptop]))
      expect(foreign).toEqual([])
    } finally {
      unsubscribe()
      unsubscribeForeign()
    }
  })

  it('two statements when no other row or live holder exists; two and one call per holder that holds it', async () => {
    store = await openTestStore(':memory:')
    const opened = store
    const pipe = fakePipe([{ holder: OTHER, loaded: true }])
    const check = new HolderCheck({ holder: ME, pipe, written: vi.fn() })
    await opened.machineLinks.hold(asMachineId('own-machine'), ME, 'unix:/run/me.sock', 1)
    const clean = await countStatements(opened, () =>
      check.check(A, opened.machineLinks, opened.liveHolder),
    )
    expect(clean.result.uncleanEnd).toBe(false)
    // The rows of other holders and the live holder: one read each.
    expect(clean.statements).toBe(2)
    expect(pipe.calls).toHaveLength(0)

    await opened.machineLinks.hold(asMachineId('laptop'), OTHER, ADDRESS, 2)
    await opened.machineLinks.hold(asMachineId('desktop'), OTHER, ADDRESS, 3)
    const held = await countStatements(opened, () =>
      check.check(A, opened.machineLinks, opened.liveHolder).then(
        () => 'loaded',
        (error: unknown) => (error instanceof HostRefusal ? error.code : String(error)),
      ),
    )
    expect(held.result).toBe('workspace_held_elsewhere')
    expect(held.statements).toBe(2)
    expect(pipe.calls).toHaveLength(1)
  })
})
