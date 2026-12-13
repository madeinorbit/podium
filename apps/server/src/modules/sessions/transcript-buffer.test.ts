import { expect, it } from 'vitest'
import { TranscriptBuffer, WorkspaceTranscriptBudget } from './transcript-buffer'
import { retainedTranscriptBytes } from './transcript-merge'

const row = (id: string) => ({ id, role: 'assistant' as const, text: '界'.repeat(100) })

it('charges restored buffers, releases replacements and trims the least recently updated session', () => {
  const [a, b, c] = [row('a'), row('b'), row('c')] as const
  const budget = new WorkspaceTranscriptBudget(2 * retainedTranscriptBytes(a) + 2)
  const first = new TranscriptBuffer()
  first.apply([a, b], false, false)
  first.setWorkspace(budget)
  const second = new TranscriptBuffer()
  second.setWorkspace(budget)
  second.apply([c], false, false)
  expect(first.items).toEqual([b])
  expect(second.items).toEqual([c])
  second.apply([c], false, false)
  expect(first.items).toEqual([b])
  second.setWorkspace(undefined)
  first.apply([row('c')], false, false)
  expect(first.items).toEqual([b, c])
  first.apply([], true, false)
  second.setWorkspace(budget)
  second.apply([row('a')], false, false)
  expect(second.items).toEqual([c, a])
})

it('keeps only bounded, charged aliases when the same item rotates its cursor', () => {
  const buffer = new TranscriptBuffer()
  const item = row('a')
  for (let i = 0; i < 100; i++) {
    buffer.apply([{ ...item, cursor: String(i).padStart(4096, '0') }], false, false)
  }
  expect(buffer.items).toHaveLength(1)
  const retained = buffer.items[0]!
  const extra = retainedTranscriptBytes(retained) - Buffer.byteLength(JSON.stringify(retained)) - 1
  expect(extra).toBeGreaterThan(0)
  expect(extra).toBeLessThanOrEqual(8 * 4096)
})
