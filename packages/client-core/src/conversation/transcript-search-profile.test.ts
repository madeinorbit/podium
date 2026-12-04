import { autorun, runInAction } from 'mobx'
import { expect, it } from 'vitest'
import { TranscriptSearchIndex } from './transcript-search-index'

it('profiles a cold Find, warm query, and older 80-item pages over long histories', () => {
  for (const count of [1280, 5120]) {
    const index = new TranscriptSearchIndex(Number)
    const source = index as unknown as {
      texts: Map<string, string>
      matchesByQuery: Map<string, Set<string>>
      scan: (query: string) => Set<string>
    }
    let scans = 0
    const scan = source.scan.bind(index)
    source.scan = (query) => {
      scans++
      return scan(query)
    }
    // Mixed repeated prose, tool names, paths, and varying output. No user data.
    const text = (at: number) =>
      `Message ${at}: ${at % 7 === 0 ? 'work' : 'status'}\n` +
      Array.from(
        { length: 32 },
        (_, line) =>
          `src/module-${at % 127}/file-${line}.ts:${line} ${((at + 1) * (line + 1)).toString(16)} ${'compile output '.repeat(2)}`,
      ).join('\n')
    for (let at = 0; at < count; at++) index.set(String(at), text(at))
    const startHeap = process.memoryUsage().heapUsed
    const coldStart = performance.now()
    let matches: string[] = []
    const stop = autorun(() => {
      matches = index.find('work')
    })
    const coldMs = performance.now() - coldStart
    const afterHeap = process.memoryUsage().heapUsed
    const warmStart = performance.now()
    const warmStop = autorun(() => {
      index.find('module-12')
    })
    const warmMs = performance.now() - warmStart
    const pageStart = performance.now()
    runInAction(() => {
      for (let at = -80; at < 0; at++) index.set(String(at), text(at))
    })
    const pageMs = performance.now() - pageStart
    const expected = Array.from({ length: count + 80 }, (_, at) => at - 80)
      .filter((at) => at % 7 === 0)
      .map(String)
    expect(matches).toEqual(expected)
    // Two new queries scan history exactly once each; a page never rescans it.
    expect(scans).toBe(2)
    const retainedMembers = [...source.matchesByQuery.values()].reduce(
      (sum, ids) => sum + ids.size,
      0,
    )
    expect(retainedMembers).toBeLessThan((count + 80) * 2)
    console.log(
      '[find-allocation-candidate]',
      JSON.stringify({
        count,
        chars: [...source.texts.values()].reduce((sum, value) => sum + value.length, 0),
        scans,
        coldMs,
        warmMs,
        pageMs,
        heapDelta: afterHeap - startHeap,
        queries: source.matchesByQuery.size,
        retainedMembers,
      }),
    )
    stop()
    warmStop()
    expect(source.matchesByQuery.size).toBe(0)
  }
}, 60_000)
