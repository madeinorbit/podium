import { boardTextMatcher } from '@podium/client-core/values'
import { autorun, runInAction } from 'mobx'
import { expect, it, vi } from 'vitest'
import { PhoneWorkFilters, type PhoneWorkLane, type PhoneWorklist } from './phone'
import { phoneQueryFixture, QUERY_STAMP } from './phone-query.test.fixture'

const lanes = ['open', 'snoozed', 'closed'] as const

/** The former predicate and counting loop, retained as an independent oracle. */
function beforeMatches(phone: PhoneWorklist, id: string): boolean {
  if (!phone.needle) return true
  const row = phone.worklist.knownRow(id)
  return (
    row?.ready === 'ready' &&
    (Boolean(boardTextMatcher(phone.query)?.(row.issue)) ||
      row.searchText.includes(phone.needle) ||
      phone.searchIds.has(id) ||
      phone.childHit(id) !== null)
  )
}
function beforeCounts(phone: PhoneWorklist) {
  const hits = { open: 0, snoozed: 0, closed: 0 }
  if (!phone.needle) return hits
  const count = (ids: readonly string[]) =>
    ids.reduce((n, id) => n + Number(beforeMatches(phone, id)), 0)
  for (const lane of lanes) hits[lane] = count(phone.pinnedLanes[lane])
  for (const band of phone.worklist.sections().bands) {
    hits.open += count(band.rowIds)
    hits.snoozed += count(band.snoozedIds)
    hits.closed += count(band.closedIds.filter((id) => phone.recentClosure(id)))
  }
  for (const lane of lanes) hits[lane] += phone.additionalHits[lane].length
  hits[phone.lane] = 0
  return hits
}
function assertParity(phone: PhoneWorklist) {
  expect(phone.otherLaneHits).toEqual(beforeCounts(phone))
  for (const section of phone.sections) {
    expect(section.ids).toEqual(section.allIds.filter((id) => beforeMatches(phone, id)))
    expect(section.listSection.data.map((ref) => ref.id)).toEqual(section.ids)
    expect(section.listSection.total).toBe(section.ids.length)
  }
}

it('preserves large grouped results and counts through text, status, reference, lane and route restore changes', () => {
  const routes: { lane: PhoneWorkLane; query: string }[] = []
  const { pool, phone } = phoneQueryFixture((snapshot) =>
    routes.push(JSON.parse(JSON.stringify(snapshot))),
  )
  // Match a mounted list: preserve the same dependencies between query edits.
  const stop = autorun(() => {
    void phone.sections.flatMap((section) => section.ids)
    void phone.otherLaneHits
    void phone.counts
  })
  try {
    const counts = { ...phone.counts }
    const sectionOrder = phone.sections.map((section) => section.key)
    phone.toggleQuiet()
    for (const query of [
      'Reconnect',
      '  RECONNECT  ',
      'needs review',
      'snoozed',
      'closed',
      'POD 14',
      'POD-14',
      '#14',
      '14',
      'not found anywhere',
      '',
    ]) {
      phone.setQuery(query)
      for (const lane of lanes) {
        phone.setLane(lane)
        assertParity(phone)
        expect(phone.counts).toEqual(counts)
      }
    }
    phone.setLane('open')
    expect(phone.sections.map((section) => section.key)).toEqual(sectionOrder)
    expect(phone.quietExpanded).toBe(true)
    phone.setQuery('  POD 14  ')
    phone.setLane('snoozed')
    const snapshot = routes.at(-1)
    expect(snapshot).toBeDefined()
    const shown = phone.sections.map((section) => [section.key, [...section.ids]])
    phone.setFilters(new PhoneWorkFilters(snapshot))
    expect(phone.query).toBe('  POD 14  ')
    expect(phone.lane).toBe('snoozed')
    expect(phone.sections.map((section) => [section.key, [...section.ids]])).toEqual(shown)
    assertParity(phone)
    phone.setQuery('')
    expect(phone.query).toBe('')
    expect(phone.otherLaneHits).toEqual({ open: 0, snoozed: 0, closed: 0 })
  } finally {
    stop()
    pool.dispose()
  }
}, 60_000)

it('does no selected-lane matching for discovery counts and keeps retained membership live', () => {
  const { pool, phone } = phoneQueryFixture()
  phone.setQuery('reconnect')
  const matches = vi.spyOn(phone, 'matches')
  const stop = autorun(() => void phone.otherLaneHits)
  try {
    for (const lane of lanes) {
      matches.mockClear()
      phone.setLane(lane)
      void phone.otherLaneHits
      const current = new Set([
        ...phone.pinnedLanes[lane],
        ...phone.worklist
          .sections()
          .bands.flatMap((band) =>
            lane === 'open' ? band.rowIds : lane === 'snoozed' ? band.snoozedIds : band.closedIds,
          ),
      ])
      // Only count the other lanes, including when there are no result-list readers.
      expect(matches.mock.calls.filter(([id]) => current.has(id))).toEqual([])
      expect(phone.otherLaneHits).toEqual(beforeCounts(phone))
    }
    phone.setLane('open')
    const id = 'task-14'
    expect(phone.section('project-0').ids).toContain(id)
    runInAction(() =>
      pool.apply({
        type: 'update',
        rows: [
          {
            kind: 'pin',
            id: `issue:${id}`,
            value: { userId: 'viewer', kind: 'issue', entityId: id, pinnedAt: QUERY_STAMP },
          },
        ] as never,
      }),
    )
    expect(phone.pinned.ids).toContain(id)
    expect(phone.section('project-0').ids).not.toContain(id)
    expect(phone.additionalHits.open).not.toContain(id)
    assertParity(phone)
    runInAction(() =>
      pool.apply({
        type: 'update',
        rows: [
          {
            kind: 'issue',
            id,
            value: {
              ...pool.tables.issue.get(id),
              title: 'Renamed transport',
              deferUntil: 'next-message',
            },
          },
        ] as never,
      }),
    )
    expect(phone.otherLaneHits.snoozed).toBe(beforeCounts(phone).snoozed)
    phone.setQuery('renamed transport')
    expect(phone.otherLaneHits.snoozed).toBe(1)
    phone.setLane('snoozed')
    expect(phone.section('project-0').ids).toContain(id)
    expect(phone.additionalHits.snoozed).not.toContain(id)
    assertParity(phone)
    phone.setQuery('reconnect')
    phone.setLane('closed')
    expect(phone.section('project-0').ids).toContain('task-66')
    pool.ownedClock?.advance(Date.parse(QUERY_STAMP) + 8 * 24 * 60 * 60 * 1000)
    expect(phone.counts.closed).toBe(0)
    expect(phone.section('project-0').ids).not.toContain('task-66')
    expect(phone.additionalHits.closed).toContain('task-66')
    assertParity(phone)
  } finally {
    stop()
    matches.mockRestore()
    pool.dispose()
  }
}, 60_000)
