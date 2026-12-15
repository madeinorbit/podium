import { describe, expect, it } from 'vitest'
import { type AuditRow, liveIntervals, liveLoads, overlaps } from './audit'

const ids = new Set(['ws_a', 'ws_b'])

function row(
  seq: number,
  what: AuditRow['what'],
  holder: string,
  extra: Partial<Pick<AuditRow, 'workspaceId' | 'previous' | 'atMs'>> = {},
): AuditRow {
  return { seq, atMs: seq * 10, workspaceId: 'ws_a', what, holder, previous: null, ...extra }
}

describe('the live ownership timeline', () => {
  it('ends a killed holder at its confirmed exit, preserving its stale mark replacement', () => {
    const rows = [
      row(1, 'mark-written', 'old'),
      row(2, 'process-exited', 'old'),
      row(3, 'link-deleted', 'old'),
      row(4, 'mark-replaced', 'new', { previous: 'old' }),
    ]
    expect(liveIntervals(rows).get('ws_a')).toEqual([
      { workspaceId: 'ws_a', holder: 'old', from: 10, to: 20, ended: 'exited' },
      { workspaceId: 'ws_a', holder: 'new', from: 40, to: undefined, ended: 'open' },
    ])
    expect(overlaps(rows, ids)).toEqual([])
    expect(liveLoads(rows).get('ws_a')).toBe(2)
  })

  it('still fails an unconfirmed replacement even after the old link rows were deleted', () => {
    const rows = [
      row(1, 'mark-written', 'old'),
      row(2, 'link-deleted', 'old'),
      row(3, 'mark-replaced', 'new', { previous: 'old' }),
    ]
    expect(overlaps(rows, ids)).toEqual([
      "ws_a: old's mark was replaced by another holder's while open",
    ])
    expect(liveIntervals(rows).get('ws_a')?.[0]?.ended).toBe('replaced')
  })

  it('does not excuse an earlier overlap when the replaced process exits later', () => {
    const rows = [
      row(1, 'mark-written', 'old'),
      row(2, 'mark-replaced', 'new', { previous: 'old' }),
      row(3, 'process-exited', 'old'),
      row(4, 'mark-replaced', 'third', { previous: 'new' }),
    ]
    expect(overlaps(rows, ids)).toHaveLength(2)
    expect(
      liveIntervals(rows)
        .get('ws_a')
        ?.map((interval) => interval.ended),
    ).toEqual(['replaced', 'replaced', 'open'])
  })

  it.each([
    'process-exited',
    'mark-cleared',
  ] as const)('a different holder’s %s cannot end the current holder’s interval', (what) => {
    const rows = [
      row(1, 'mark-written', 'old'),
      row(2, what, 'someone-else'),
      row(3, 'mark-replaced', 'new', { previous: 'old' }),
    ]
    expect(overlaps(rows, ids)).toHaveLength(1)
  })

  it('an exit observed for another workspace cannot excuse this workspace’s replacement', () => {
    const rows = [
      row(1, 'mark-written', 'old'),
      row(2, 'mark-written', 'old', { workspaceId: 'ws_b' }),
      row(3, 'process-exited', 'old', { workspaceId: 'ws_b' }),
      row(4, 'mark-replaced', 'new', { previous: 'old' }),
      row(5, 'mark-replaced', 'new', { workspaceId: 'ws_b', previous: 'old' }),
    ]
    expect(overlaps(rows, ids)).toEqual([
      "ws_a: old's mark was replaced by another holder's while open",
    ])
    expect(overlaps(rows, new Set(['ws_b']))).toEqual([])
  })

  it.each([
    true,
    false,
  ])('uses database sequence when exit and replacement share a timestamp (exit first: %s)', (exitFirst) => {
    const rows = [
      row(1, 'mark-written', 'old'),
      ...(exitFirst
        ? [
            row(2, 'process-exited', 'old', { atMs: 20 }),
            row(3, 'mark-replaced', 'new', { previous: 'old', atMs: 20 }),
          ]
        : [
            row(2, 'mark-replaced', 'new', { previous: 'old', atMs: 20 }),
            row(3, 'process-exited', 'old', { atMs: 20 }),
          ]),
    ]
    expect(overlaps(rows, ids)).toHaveLength(exitFirst ? 0 : 1)
  })

  it('keeps detecting a live replacement after the killed holder’s safe takeover', () => {
    const rows = [
      row(1, 'mark-written', 'old'),
      row(2, 'process-exited', 'old'),
      row(3, 'mark-replaced', 'new', { previous: 'old' }),
      row(4, 'mark-replaced', 'third', { previous: 'new' }),
    ]
    expect(overlaps(rows, ids)).toEqual([
      "ws_a: new's mark was replaced by another holder's while open",
    ])
  })

  it('preserves clean drain intervals and ignores unrelated link activity', () => {
    const rows = [
      row(1, 'mark-written', 'old'),
      row(2, 'link-written', 'old'),
      row(3, 'link-updated', 'old'),
      row(4, 'link-deleted', 'old'),
      row(5, 'mark-cleared', 'old'),
      row(6, 'mark-written', 'new'),
    ]
    expect(liveIntervals(rows).get('ws_a')).toEqual([
      { workspaceId: 'ws_a', holder: 'old', from: 10, to: 50, ended: 'cleared' },
      { workspaceId: 'ws_a', holder: 'new', from: 60, to: undefined, ended: 'open' },
    ])
    expect(overlaps(rows, ids)).toEqual([])
    expect(liveLoads(rows).get('ws_a')).toBe(2)
  })
})
