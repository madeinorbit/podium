import { expect, it } from 'vitest'
import {
  ProcessTranscriptBudget,
  resolveTranscriptProcessBytes,
  TRANSCRIPT_PROCESS_SETTING,
  TranscriptBuffer,
  WORKSPACE_TRANSCRIPT_BYTES,
  WorkspaceTranscriptBudget,
} from './transcript-buffer'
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

/**
 * EVERY WORKSPACE'S TRANSCRIPTS IN ONE PROCESS (POD-8714): past the process's budget, the workspace
 * updated least recently gives up its oldest rows first, though each is within its own window.
 */
it('trims the least recently updated workspace first when the process is past its budget', () => {
  // Every id is two characters, so every row is charged the same.
  const r = retainedTranscriptBytes(row('a1'))
  // Two workspaces of two rows, and one of one row; 1 byte for each buffer's array.
  const shared = new ProcessTranscriptBudget(2 * (1 + 2 * r) + (1 + r))
  const workspaces = [1, 2, 3].map(() => new WorkspaceTranscriptBudget(1024 * 1024, shared))
  const buffers = workspaces.map((workspace) => {
    const buffer = new TranscriptBuffer()
    buffer.setWorkspace(workspace)
    return buffer
  })
  const [w1, w2, w3] = buffers as [TranscriptBuffer, TranscriptBuffer, TranscriptBuffer]
  w1.apply([row('a1'), row('a2')], false, false)
  w2.apply([row('b1'), row('b2')], false, false)
  expect(shared.bytes).toBe(2 * (1 + 2 * r))
  // The third workspace's two rows pass the budget by one row: the first workspace, updated
  // least recently, gives up its oldest.
  w3.apply([row('c1'), row('c2')], false, false)
  expect(w1.items.map((item) => item.id)).toEqual(['a2'])
  expect(w2.items.map((item) => item.id)).toEqual(['b1', 'b2'])
  expect(w3.items.map((item) => item.id)).toEqual(['c1', 'c2'])
  expect(shared.bytes).toBe(shared.limit)
  expect(shared.reclaimed).toBe(r)
  // Updated again, the first is the newest: the second is trimmed next.
  w1.apply([row('a3')], false, false)
  expect(w1.items.map((item) => item.id)).toEqual(['a2', 'a3'])
  expect(w2.items.map((item) => item.id)).toEqual(['b2'])
  expect(shared.bytes).toBeLessThanOrEqual(shared.limit)
  // A workspace whose sessions left counts nothing.
  w2.setWorkspace(undefined)
  expect(workspaces[1]?.bytes).toBe(0)
  expect(shared.bytes).toBe((1 + 2 * r) * 2)
})

it('sizes the process budget to the machine, unless its setting says otherwise', () => {
  const GIB = 1024 * 1024 * 1024
  expect(resolveTranscriptProcessBytes({}, 16 * GIB)).toBe(2 * GIB)
  expect(resolveTranscriptProcessBytes({}, 1 * GIB)).toBe(256 * 1024 * 1024)
  expect(resolveTranscriptProcessBytes({}, 256 * GIB)).toBe(4 * GIB)
  expect(
    resolveTranscriptProcessBytes({ [TRANSCRIPT_PROCESS_SETTING]: ` ${GIB} ` }, 16 * GIB),
  ).toBe(GIB)
  for (const bad of ['0', '-1', '1.5', 'lots', String(WORKSPACE_TRANSCRIPT_BYTES - 1)])
    expect(() => resolveTranscriptProcessBytes({ [TRANSCRIPT_PROCESS_SETTING]: bad })).toThrow(
      /PODIUM_TRANSCRIPT_PROCESS_BYTES must be a whole number of bytes/,
    )
})
