import { writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { autorun } from 'mobx'
import { expect, it, vi } from 'vitest'
import { WorklistIssue } from './issue'
import { PhoneWorkSection } from './phone'
import { phoneQueryFixture, QUERY_STEPS } from './phone-query.test.fixture'

type Work = { calls: number; ms: number; selfMs: number; rows: number; selfRows: number }

function getter<T>(prototype: object, key: string): (this: unknown) => T {
  const get = Object.getOwnPropertyDescriptor(prototype, key)?.get
  if (!get) throw new Error(`Missing measurement boundary: ${key}`)
  return get
}

it('attributes a fixed large Work query across matching, counts, section IDs and filter snapshots', () => {
  const metrics: Record<string, Work> = {}
  const stack: { name: string; entry: Work; nestedMs: number }[] = []
  const measure = <T>(name: string, read: () => T): T => {
    metrics[name] ??= { calls: 0, ms: 0, selfMs: 0, rows: 0, selfRows: 0 }
    const entry = metrics[name]
    const frame = { name, entry, nestedMs: 0 }
    entry.calls++
    stack.push(frame)
    const start = performance.now()
    try {
      return read()
    } finally {
      const elapsed = performance.now() - start
      entry.ms += elapsed
      entry.selfMs += elapsed - frame.nestedMs
      stack.pop()
      const parent = stack.at(-1)
      if (parent) parent.nestedMs += elapsed
    }
  }
  let route = { lane: 'open', query: '' }
  const fixture = phoneQueryFixture((snapshot) =>
    measure('route snapshot', () => {
      route = JSON.parse(JSON.stringify(snapshot))
    }),
  )
  const { pool, worklist, phone } = fixture
  const restores: (() => void)[] = []
  const readRow = worklist.knownRow
  restores.push(
    vi.spyOn(worklist, 'knownRow').mockImplementation((id) => {
      for (const frame of stack) frame.entry.rows++
      const current = stack.at(-1)
      if (current) current.entry.selfRows++
      return readRow.call(worklist, id)
    }).mockRestore,
  )
  const matches = phone.matches
  restores.push(
    vi
      .spyOn(phone, 'matches')
      .mockImplementation((id) => measure('matches', () => matches.call(phone, id))).mockRestore,
  )
  for (const key of ['otherLaneHits', 'additionalHits', 'searchResults', 'sections'] as const) {
    const get = getter<(typeof phone)[typeof key]>(Object.getPrototypeOf(phone), key)
    restores.push(
      vi.spyOn(phone, key, 'get').mockImplementation(() => measure(key, () => get.call(phone)))
        .mockRestore,
    )
  }
  const getIds = getter<PhoneWorkSection['ids']>(PhoneWorkSection.prototype, 'ids')
  restores.push(
    vi.spyOn(PhoneWorkSection.prototype, 'ids', 'get').mockImplementation(function (
      this: PhoneWorkSection,
    ) {
      return measure('section IDs', () => getIds.call(this))
    }).mockRestore,
  )
  for (const key of ['searchText', 'statusWord', 'voice', 'progress', 'timing'] as const) {
    const get = getter<WorklistIssue[typeof key]>(WorklistIssue.prototype, key)
    restores.push(
      vi.spyOn(WorklistIssue.prototype, key, 'get').mockImplementation(function (
        this: WorklistIssue,
      ) {
        return measure(key, () => get.call(this))
      }).mockRestore,
    )
  }
  let shown: readonly string[] = []
  const stop = autorun(() => {
    shown = phone.sections.flatMap((section) => section.ids)
    void phone.otherLaneHits
    void phone.counts
  })
  try {
    for (const key of Object.keys(metrics)) delete metrics[key]
    const start = performance.now()
    for (const query of QUERY_STEPS) phone.setQuery(query)
    const elapsedMs = performance.now() - start
    expect(shown.length).toBe(96)
    expect(route).toEqual({ lane: 'open', query: 'reconnect' })
    expect(metrics['route snapshot']?.calls).toBe(QUERY_STEPS.length)
    expect(metrics['route snapshot']?.rows).toBe(0)
    expect(metrics.matches?.calls).toBeGreaterThan(0)
    if (process.env.PODIUM_WORK_QUERY_BASELINE !== '1') {
      expect(metrics.matches?.calls).toBeLessThan(10_000)
      expect(metrics.voice?.calls ?? 0).toBe(0)
    }
    const report = {
      fixture: {
        projects: 8,
        roots: 1600,
        children: 800,
        seats: 160,
        archived: 600,
        queries: QUERY_STEPS,
      },
      elapsedMs,
      shown: shown.length,
      otherLaneHits: phone.otherLaneHits,
      counts: phone.counts,
      metrics,
    }
    console.log('Work query attribution', JSON.stringify(report))
    if (process.env.PODIUM_WORK_QUERY_REPORT)
      writeFileSync(process.env.PODIUM_WORK_QUERY_REPORT, `${JSON.stringify(report, null, 2)}\n`)
  } finally {
    stop()
    for (const restore of restores.reverse()) restore()
    pool.dispose()
  }
}, 60_000)
