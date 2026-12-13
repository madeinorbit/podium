import { expect, it } from 'vitest'
import { readWorklistViewport, saveWorklistViewport, worklistViewport } from './warm-worklist'

function preferences() {
  let value: string | null = null
  return {
    getDevicePref: () => value,
    setDevicePref: (_key: string, next: string | null) => {
      value = next
    },
  }
}

it('remembers bounded ordered identities without row facts or duplicate ids', () => {
  const ui = preferences()
  saveWorklistViewport(ui, [
    { key: 'pinned', ids: ['one'] },
    { key: 'project', ids: ['one', ...Array.from({ length: 60 }, (_, at) => `task-${at}`)] },
  ])
  const value = readWorklistViewport(ui)!
  expect(value.sections[0]).toEqual({ key: 'pinned', ids: ['one'] })
  expect(value.sections.flatMap((section) => section.ids)).toHaveLength(40)
  expect(Object.keys(value.sections[1]!)).toEqual(['key', 'ids'])
})

it('keeps separate principal preference owners isolated and handles erased state', () => {
  const first = preferences(),
    second = preferences()
  saveWorklistViewport(first, [{ key: 'project', ids: ['private-task'] }])
  expect(readWorklistViewport(second)).toBeUndefined()
  first.setDevicePref('', null)
  expect(readWorklistViewport(first)).toBeUndefined()
})

it.each([
  '',
  'broken',
  '{}',
  '{"version":2,"sections":[]}',
  '{"version":1,"sections":[{"key":"project","ids":[{}]}]}',
  '{"version":1,"sections":[null]}',
  'x'.repeat(16385),
])('ignores malformed or incompatible cursors', (raw) => {
  const ui = preferences()
  ui.setDevicePref('', raw)
  expect(readWorklistViewport(ui)).toBeUndefined()
})

it('does not save an empty viewport', () => {
  expect(worklistViewport([{ key: 'project', ids: [] }])).toBeUndefined()
})
