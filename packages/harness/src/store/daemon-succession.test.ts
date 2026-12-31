import type { ProviderCursor } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { claudeTranscriptSegmentId } from '../adapters/claude-code/state-provider'
import { compareAcrossDaemons, leavesFileNotYetWritten } from './daemon-succession'

const claude = (
  components: Record<string, number>,
  { inode = '7', path = '/a.jsonl', suffix = '' } = {},
): ProviderCursor => ({
  segmentId: claudeTranscriptSegmentId('native', { path, device: '1', inode }) + suffix,
  components,
})
const file = (
  segmentId: string,
  components: Record<string, number>,
  over: Partial<ProviderCursor> = {},
): ProviderCursor => ({
  segmentId,
  device: '1',
  inode: '7',
  pathHint: '/rollout.jsonl',
  components,
  ...over,
})

describe('what a new daemon process says about the agent’s file (POD-9567)', () => {
  it.each([
    ['Claude', claude({ transcript: 450135, hook: 80, seq: 9 }), claude({ transcript: 499072 })],
    [
      'Codex',
      file('codex-rollout:1:7:after:abc', { file: 100, seq: 9 }),
      file('codex-rollout:1:7', { file: 100, seq: 1 }),
    ],
    [
      'Grok',
      file('a successor’s hash', { updates: 50, integrityBytes: 50, hook: 9, transition: 3 }),
      file('grok:native:1:7:/rollout.jsonl', { updates: 60, integrityBytes: 60 }),
    ],
    [
      'a program that names no file',
      { segmentId: 'driver:s', components: { seq: 900 } },
      { segmentId: 'driver:s', components: { seq: 1 } },
    ],
  ])('goes on whatever its own counts say: %s', (_name, before, after) => {
    expect(compareAcrossDaemons(before, after)).toBe('goes-on')
  })

  it('went back when the offset in the same file is lower, whatever the file is called', () => {
    const before = claude({ transcript: 100, hook: 1 }, { suffix: ':after:abc' })
    expect(compareAcrossDaemons(before, claude({ transcript: 99, hook: 9 }))).toBe('went-back')
    expect(
      compareAcrossDaemons(before, claude({ transcript: 99, hook: 9 }, { path: '/moved.jsonl' })),
    ).toBe('went-back')
  })

  it('a file at the same path is the same file on a restored disk, unless it is shorter', () => {
    // A live Codex session of the lab, after its machine was rebuilt.
    const was = file('codex-rollout:1048596:17628344', { file: 392158 }, { device: '1048596' })
    const is = (offset: number) =>
      file('codex-rollout:47:2780232', { file: offset }, { device: '47', inode: '2780232' })
    expect(compareAcrossDaemons(was, is(406555))).toBe('goes-on')
    expect(compareAcrossDaemons(was, is(100))).toBe('went-back')
    expect(compareAcrossDaemons(was, { ...is(406555), pathHint: '/other.jsonl' })).toBe('unproven')
  })

  it('another file needs its link', () => {
    const before = claude({ transcript: 100 })
    const other = claude({ transcript: 200 }, { inode: '8', path: '/b.jsonl' })
    expect(compareAcrossDaemons(before, other)).toBe('unproven')
    expect(compareAcrossDaemons(before, { ...other, predecessorSegmentId: before.segmentId })).toBe(
      'goes-on',
    )
  })

  it('a place noted before the file existed gives way to the conversation’s file only', () => {
    const before = claude({ transcript: 0, hook: 1 }, { inode: 'missing' })
    const other = claudeTranscriptSegmentId('another', { path: '/a.jsonl', device: '1', inode: '7' })
    expect(leavesFileNotYetWritten(before, claude({ transcript: 9 }))).toBe(true)
    expect(leavesFileNotYetWritten(before, { segmentId: other })).toBe(false)
    expect(leavesFileNotYetWritten(claude({ transcript: 9 }), before)).toBe(false)
    expect(leavesFileNotYetWritten({ segmentId: 'driver:s' }, before)).toBe(false)
  })

  it('two files that could not be read are not one file', () => {
    const gone = (path: string) => claude({ transcript: 0 }, { inode: 'missing', path })
    expect(compareAcrossDaemons(gone('/a.jsonl'), gone('/b.jsonl'))).toBe('unproven')
  })
})
