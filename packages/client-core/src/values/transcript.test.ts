import type { TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  dedupeTranscriptItems,
  freshOlderTranscriptPage,
  mergeTranscriptFrame,
  prependTranscriptItems,
  reconcileNewestPage,
  sameTranscriptItems,
} from '../transcript/contracts'
import { transcriptDisplayText } from './transcript'

function item(overrides: Partial<TranscriptItem> & { id: string }): TranscriptItem {
  return {
    role: 'assistant',
    text: '',
    ...overrides,
  }
}

/** A real Podium cursor: base64url `[fileId, offset, uuid, sub]`, the encoding
 *  packages/harness/src/store/cursor-codec.ts stamps every item with. */
function cursor(fileId: string, offset: number, sub = 0): string {
  return Buffer.from(JSON.stringify([fileId, offset, null, sub]), 'utf8').toString('base64url')
}

describe('shared transcript helpers', () => {
  it('merges live transcript deltas without duplicating ids', () => {
    const merged = mergeTranscriptFrame(
      [
        item({ id: 'a', cursor: 'c1', text: 'old' }),
        item({ id: 'b', cursor: 'c2', text: 'current' }),
      ],
      [
        item({ id: 'b', cursor: 'c2', text: 'current duplicate' }),
        item({ id: 'c', cursor: 'c3', text: 'new' }),
      ],
    )

    expect(merged.map((entry) => entry.text)).toEqual(['old', 'current duplicate', 'new'])
  })

  // POD-343, POD-9057: a frame is not always newer (a catch-up sends items in rev order, and a
  // changed item keeps its place). An item goes where its seq, its place in the server's item
  // store, puts it; appending showed a reply above the message that produced it.
  it('places an OLDER item at its seq, not on the end', () => {
    const merged = mergeTranscriptFrame(
      [item({ id: 'answer', cursor: cursor('f1', 900), text: 'answer', seq: 9 })],
      [
        item({ id: 'prompt', cursor: cursor('f1', 100), text: 'prompt', seq: 1 }),
        item({ id: 'tool', cursor: cursor('f1', 400), text: 'tool', seq: 4 }),
      ],
    )
    expect(merged.map((entry) => entry.text)).toEqual(['prompt', 'tool', 'answer'])
  })

  it('appends an item without a seq, and passes over held items without one', () => {
    const merged = mergeTranscriptFrame(
      [
        item({ id: 'saved', text: 'saved before seq' }),
        item({ id: 'b', text: 'b', seq: 5 }),
      ],
      [item({ id: 'a', text: 'a', seq: 2 }), item({ id: 'x', text: 'no seq' })],
    )
    expect(merged.map((entry) => entry.text)).toEqual(['saved before seq', 'a', 'b', 'no seq'])
  })

  it('prepends older pages without duplicating the overlap', () => {
    const prepended = prependTranscriptItems(
      [item({ id: 'b', cursor: 'c2', text: 'current' })],
      [
        item({ id: 'a', cursor: 'c1', text: 'older' }),
        item({ id: 'b', cursor: 'c2', text: 'dup' }),
      ],
    )
    expect(prepended.map((entry) => entry.text)).toEqual(['older', 'current'])
    // No fresh items → the same array back (no re-render churn).
    expect(prependTranscriptItems(prepended, [item({ id: 'a', cursor: 'c1', text: 'x' })])).toBe(
      prepended,
    )
  })

  it('renders tool transcript rows with the useful human-facing text', () => {
    expect(
      transcriptDisplayText(
        item({
          id: 'tool',
          role: 'tool',
          toolTitle: 'Run typecheck',
          toolInput: 'bun run typecheck',
          toolResult: 'passed',
        }),
      ),
    ).toBe('Run typecheck')
    expect(
      transcriptDisplayText(item({ id: 'result', role: 'tool', toolResult: 'all good' })),
    ).toBe('all good')
    expect(transcriptDisplayText(item({ id: 'empty', role: 'system' }))).toBe('Event')
  })
})

const it_ = (id: string, cursor?: string): TranscriptItem => ({
  id,
  ...(cursor !== undefined ? { cursor } : {}),
  role: 'assistant',
  text: id,
})

describe('mergeTranscriptFrame', () => {
  it('appends delta items not already present (by id)', () => {
    const prev = [it_('a', 'c1'), it_('b', 'c2')]
    const merged = mergeTranscriptFrame(prev, [it_('c', 'c3')])
    expect(merged.map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  it('dedupes a delta item whose id is already in prev (live repeats read window)', () => {
    const prev = [it_('a', 'c1'), it_('b', 'c2')]
    // c2 repeats the last read-window item; only the genuinely new c3 appends.
    const merged = mergeTranscriptFrame(prev, [it_('b', 'c2'), it_('c', 'c3')])
    expect(merged.map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  it('keeps distinct positional rows when provider UUID is null', () => {
    const first = it_('first', cursor('same-file', 10))
    const second = it_('second', cursor('same-file', 20))

    const merged = mergeTranscriptFrame([first], [second])

    expect(merged.map((item) => item.id)).toEqual(['first', 'second'])
  })

  it('returns prev unchanged when every delta item is a duplicate', () => {
    const prev = [it_('a', 'c1'), it_('b', 'c2')]
    const merged = mergeTranscriptFrame(prev, [it_('b', 'c2')])
    expect(merged).toBe(prev)
  })

  it('uses id when a cursor is missing', () => {
    const prev = [it_('a')]
    const merged = mergeTranscriptFrame(prev, [it_('a'), it_('b')])
    expect(merged.map((i) => i.id)).toEqual(['a', 'b'])
  })

  it('replaces a same-id item in place when its content grew (truncated→complete)', () => {
    // The tailer flushes an unterminated trailing record, then re-emits it at the
    // SAME cursor with the completed (longer) content once its newline lands.
    const prev = [
      it_('a', 'c1'),
      { id: 'b', cursor: 'c2', role: 'assistant' as const, text: 'partial' },
    ]
    const merged = mergeTranscriptFrame(prev, [
      { id: 'b', cursor: 'c2', role: 'assistant' as const, text: 'partial then complete' },
    ])
    expect(merged.map((i) => i.text)).toEqual(['a', 'partial then complete'])
    expect(merged).not.toBe(prev) // content changed → fresh array (re-render)
  })

  it('returns prev unchanged when a same-id re-emit is byte-identical (no re-render)', () => {
    const prev = [it_('a', 'c1'), it_('b', 'c2')]
    const merged = mergeTranscriptFrame(prev, [it_('b', 'c2'), it_('c', 'c3')])
    // c2 is identical → no replace; only c3 is genuinely new.
    expect(merged.map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  // POD-341: a delta is not always newer. The server replays its WHOLE per-session
  // transcript cache to a (re)subscribing client whose `since` cursor it can't find
  // — routine after a file roll or a socket drop — so a frame can carry items that

  // above the prompt that produced it.
  it('inserts an item that is OLDER than the held tail at its cursor position', () => {
    const prev = [it_('answer', cursor('f1', 900))]
    const merged = mergeTranscriptFrame(prev, [
      it_('prompt', cursor('f1', 100)),
      it_('tool', cursor('f1', 400)),
    ])
    expect(merged.map((i) => i.id)).toEqual(['prompt', 'tool', 'answer'])
  })

  it('keeps a replayed run in transcript order around held items', () => {
    const prev = [it_('b', cursor('f1', 200)), it_('d', cursor('f1', 400))]
    const merged = mergeTranscriptFrame(prev, [
      it_('a', cursor('f1', 100)),
      it_('c', cursor('f1', 300)),
      it_('e', cursor('f1', 500)),
    ])
    expect(merged.map((i) => i.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('orders by sub-index within one record (parallel tool results)', () => {
    const prev = [it_('r2', cursor('f1', 100, 2))]
    const merged = mergeTranscriptFrame(prev, [it_('r1', cursor('f1', 100, 1))])
    expect(merged.map((i) => i.id)).toEqual(['r1', 'r2'])
  })

  it('appends across a file roll — a new file is newer, whatever its offsets', () => {
    // Post-roll cursors restart at offset 0 in a DIFFERENT file; they must not sort
    // themselves in among the previous file's items.
    const prev = [it_('old', cursor('f1', 9000))]
    const merged = mergeTranscriptFrame(prev, [it_('new', cursor('f2', 0))])
    expect(merged.map((i) => i.id)).toEqual(['old', 'new'])
  })
})

describe('dedupeTranscriptItems', () => {
  it('merges UUID-less replay overlap while retaining distinct file positions', () => {
    const at = (offset: number, sub: number) => {
      const position = cursor('claude-file', offset, sub)
      return it_(position, position)
    }
    const first = [at(0, 0), at(100, 0), at(100, 1)]
    const replay = [at(100, 0), at(100, 1), at(200, 0)]
    expect(dedupeTranscriptItems([...first, ...replay])).toEqual([...first, at(200, 0)])
  })

  it('drops later items sharing an id with an earlier one (paging/live seam)', () => {
    // [...older, ...items] where the boundary item overlaps.
    const seam = [it_('a', 'c1'), it_('b', 'c2'), it_('b', 'c2'), it_('c', 'c3')]
    expect(dedupeTranscriptItems(seam).map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  it('preserves order and items without cursors (dedupes by id)', () => {
    const list = [it_('a'), it_('a'), it_('b', 'c2')]
    expect(dedupeTranscriptItems(list).map((i) => i.id)).toEqual(['a', 'b'])
  })
})

describe('freshOlderTranscriptPage', () => {
  it('keeps a genuinely older page (only the one-item seam overlap is dropped)', () => {
    const held = [it_('b', 'c2'), it_('c', 'c3')]
    const page = [it_('a', 'c1'), it_('b', 'c2')]
    expect(freshOlderTranscriptPage(page, held).map((i) => i.id)).toEqual(['a'])
  })

  // POD-341: an anchored `before` read whose anchor names a rolled-away file comes
  // back as the NEWEST window instead of an older page. Every item in it is already
  // held, so the page is empty and nothing gets prepended above older content.
  it('drops a fully-held page (the reader is echoing the newest window back)', () => {
    const held = [it_('a', 'c1'), it_('b', 'c2'), it_('c', 'c3')]
    expect(freshOlderTranscriptPage([it_('b', 'c2'), it_('c', 'c3')], held)).toEqual([])
  })

  it('passes an empty page straight through', () => {
    expect(freshOlderTranscriptPage([], [it_('a', 'c1')])).toEqual([])
  })
})

describe('reconcileNewestPage (POD-9057)', () => {
  const at = (id: string, seq?: number): TranscriptItem => ({
    id,
    role: 'assistant',
    text: id,
    ...(seq !== undefined ? { seq } : {}),
  })

  it('keeps a held item placed after the page (pushed while the page was read)', () => {
    const held = [at('a', 1), at('b', 2), at('c', 3)]
    expect(reconcileNewestPage(held, [at('a', 1), at('b', 2)]).map((i) => i.id)).toEqual([
      'a',
      'b',
      'c',
    ])
  })

  it('does NOT wipe the view when the page is empty', () => {
    const held = [at('a', 1), at('b', 2)]
    expect(reconcileNewestPage(held, [])).toBe(held)
  })

  it('replaces held items saved before items carried a seq', () => {
    const held = [at('old1'), at('old2')]
    expect(reconcileNewestPage(held, [at('new1', 1), at('new2', 2)]).map((i) => i.id)).toEqual([
      'new1',
      'new2',
    ])
  })

  it('adopts the page when it holds everything the window held', () => {
    const held = [at('a', 1), at('b', 2)]
    expect(
      reconcileNewestPage(held, [at('a', 1), at('b', 2), at('c', 3)]).map((i) => i.id),
    ).toEqual(['a', 'b', 'c'])
  })
})

describe('sameTranscriptItems', () => {
  it('holds for a re-read that returned the identical transcript in a fresh array', () => {
    // The guard that makes a newest page free: reconcileNewestPage hands back a NEW array
    // for an unchanged transcript, and without this every page would re-derive rows and
    // re-render the feed.
    expect(
      sameTranscriptItems([it_('a', 'c1'), it_('b', 'c2')], [it_('a', 'c1'), it_('b', 'c2')]),
    ).toBe(true)
  })

  it('fails on a grown window, so a genuinely new item still lands', () => {
    expect(sameTranscriptItems([it_('a', 'c1')], [it_('a', 'c1'), it_('b', 'c2')])).toBe(false)
  })

  it('fails when a same-id record grew — the re-emitted complete text', () => {
    const partial: TranscriptItem = { id: 'a', cursor: 'c1', role: 'assistant', text: 'Hel' }
    const complete: TranscriptItem = { id: 'a', cursor: 'c1', role: 'assistant', text: 'Hello' }
    expect(sameTranscriptItems([partial], [complete])).toBe(false)
  })

  it('fails when the same length holds different items', () => {
    expect(sameTranscriptItems([it_('a', 'c1')], [it_('b', 'c2')])).toBe(false)
  })
})

describe('item identity is independent of its position anchor', () => {
  it('keeps a growing streamed message in place when its cursor changes', () => {
    const partial = item({ id: 'message', cursor: cursor('f', 10), text: 'Hel' })
    const complete = { ...partial, cursor: cursor('f', 30), text: 'Hello' }
    const held = [partial, item({ id: 'next', cursor: cursor('f', 20) })]
    expect(mergeTranscriptFrame(held, [complete])).toEqual([complete, held[1]])
    expect(held[0]).toBe(partial)
  })

  it('keeps distinct ids even when cursors are equal', () => {
    const first = it_('first', 'shared-position')
    const second = it_('second', 'shared-position')
    expect(mergeTranscriptFrame([first], [second])).toEqual([first, second])
    expect(dedupeTranscriptItems([first, second])).toEqual([first, second])
    expect(freshOlderTranscriptPage([first], [second])).toEqual([first])
  })

  it('uses the latest value of a repeated new id within one frame', () => {
    const partial = it_('new', 'c1')
    const complete = { ...partial, text: 'complete', cursor: 'c2' }
    expect(mergeTranscriptFrame([], [partial, complete])).toEqual([complete])
  })

  it('dedupes ids with different or absent cursors, preserving the first value', () => {
    const first = it_('a', 'c1')
    expect(dedupeTranscriptItems([first, it_('a', 'c2'), it_('a')])).toEqual([first])
  })

  it('prepends an overlapping page only once and retains the held live content', () => {
    const held = [item({ id: 'b', cursor: 'live', text: 'complete' })]
    const older = it_('a', 'older')
    const page = [older, it_('a', 'replay'), it_('b', 'history')]
    expect(prependTranscriptItems(held, page)).toEqual([older, ...held])
    expect(prependTranscriptItems(held, [it_('b', 'history')])).toBe(held)
  })

  it('keeps one OpenCode part seen as delta then history across repeated wire parses', () => {
    // IDs arrive from the provider contract. This client neither mints them nor
    // decodes them; two parses of the same wire bytes must merge identically.
    const bytes = JSON.stringify({
      id: 'opencode:session:part',
      role: 'assistant',
      text: 'complete',
      cursor: cursor('opencode-session', 100),
    })
    const first: TranscriptItem = JSON.parse(bytes)
    const second: TranscriptItem = JSON.parse(bytes)
    expect(first.id).toBe(second.id)
    const live = { ...first, text: 'partial', cursor: cursor('opencode-session', 90) }
    const merged = mergeTranscriptFrame([live], [first])
    expect(merged).toEqual([first])
    expect(mergeTranscriptFrame(merged, [second])).toBe(merged)
    expect(prependTranscriptItems(merged, [second])).toBe(merged)
  })

  it('treats a changed cursor as changed content while keeping row identity', () => {
    expect(sameTranscriptItems([it_('a', 'before')], [it_('a', 'after')])).toBe(false)
  })
})
