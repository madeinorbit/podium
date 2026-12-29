import { expect, it } from 'vitest'
import { type CloudMachineWire, sandboxNotices } from './cloud-machine'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-28T12:00:00.000Z')
const box = (fields: Partial<CloudMachineWire>) => fields as CloudMachineWire

it('says the date of the end in its last three days, and what is not saved', () => {
  const at = (days: number) => new Date(NOW + days * DAY).toISOString()
  expect(sandboxNotices(box({ deleteAt: at(4) }), NOW)).toEqual([])
  expect(sandboxNotices(box({ deleteAt: at(3) }), NOW)).toEqual([
    expect.stringContaining('unless it is used'),
  ])
  const failed = 'Its work could not be saved.'
  expect(
    sandboxNotices(
      box({ failureCode: 'save-failed', failureReason: failed, saveProblem: failed }),
      NOW,
    ),
  ).toEqual([failed])
  expect(
    sandboxNotices(box({ failureCode: 'timeout', failureReason: 'x', saveProblem: 'y' }), NOW),
  ).toEqual(['y'])
})
