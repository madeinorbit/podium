import { expect, it } from 'vitest'
import { isWorkRunChild, projectWorkRunRows } from './transcript-work-run'

it('projects only opened children in source order without shaping content', () => {
  const rows = ['before', 'run-a', 'between', 'run-b', 'after']
  const projected = projectWorkRunRows(rows, [
    { key: 'run-b', index: 3, ids: ['b1'] },
    { key: 'run-a', index: 1, ids: ['a1', 'a2'] },
  ])
  expect(projected.data.map((entry) => (isWorkRunChild(entry) ? entry.id : entry))).toEqual([
    'before',
    'run-a',
    'a1',
    'a2',
    'between',
    'run-b',
    'b1',
    'after',
  ])
  expect(rows.map((_, at) => projected.viewIndex(at))).toEqual([0, 1, 4, 5, 7])
  expect(projected.data.map((_, at) => projected.sourceIndex(at))).toEqual([0, 1, 1, 1, 2, 3, 3, 4])
  expect(projected.childIndex('a2')).toBe(3)
  expect(projected.childIndex('missing')).toBeUndefined()
  expect(projected.data[2]).toMatchObject({ first: true, last: false, ordinal: 0 })
  expect(projected.data[6]).toMatchObject({ first: true, last: true, ordinal: 0 })
})

it('retains the original source array while closed and stable child keys after a prefix rekey', () => {
  const rows = ['run']
  expect(projectWorkRunRows(rows, []).data).toBe(rows)
  const before = projectWorkRunRows(rows, [{ key: 'run', index: 0, ids: ['one', 'two'] }])
  const after = projectWorkRunRows(
    ['older'],
    [{ key: 'older', index: 0, ids: ['zero', 'one', 'two'] }],
  )
  expect(after.data.at(-1)).toMatchObject({ key: (before.data.at(-1) as { key: string }).key })
  expect(after.childIndex('two')).toBe(3)
})
