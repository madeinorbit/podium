/**
 * READERS THAT ASK WHAT WAS SAID READ PAST THE AGENT'S THINKING (POD-9052).
 *
 * Every server reader that looks at a window of transcript rows for what was
 * said goes through `readConversation`: `podium session read` and the recap
 * (`SessionTranscriptReads.readTranscript`), the credential switch's tail, the
 * three answer deliveries and the interaction synthesis (`conversationReader`).
 * Each gives the same result with and without thinking rows recorded.
 */

import type { SessionId, TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { callInFlight } from '../concertmaster/labels/murmur-labels'
import { toMessageRows } from '../memory/transcript-indexer'
import { conversationReader, readConversation } from './transcript-conversation'
import type { TranscriptReadInput, TranscriptSlice } from './transcript-read'

const SESSION = 'session-1' as SessionId

/** A paged read over `items` the way the server pages a transcript: cursors are positions. */
function pagedRead(items: readonly TranscriptItem[]) {
  const reads: TranscriptReadInput[] = []
  const read = async (input: TranscriptReadInput): Promise<TranscriptSlice> => {
    reads.push(input)
    const at = input.anchor === undefined ? undefined : Number(input.anchor)
    const [from, to] =
      input.direction === 'before'
        ? [Math.max(0, (at ?? items.length) - input.limit), at ?? items.length]
        : [at === undefined ? 0 : at + 1, Math.min(items.length, (at ?? -1) + 1 + input.limit)]
    const page = items.slice(from, to)
    return {
      items: page,
      ...(page.length > 0 ? { head: String(from), tail: String(to - 1) } : {}),
      hasMore: input.direction === 'before' ? from > 0 : to < items.length,
      rev: items.length,
    }
  }
  return { read, reads }
}

let n = 0
const said = (role: 'user' | 'assistant' | 'tool', text: string): TranscriptItem => ({
  id: `said-${++n}`,
  role,
  text,
  ...(role === 'tool' ? { toolName: 'Bash', toolUseId: `call-${n}` } : {}),
})
const thought = (): TranscriptItem => ({
  id: `thought-${++n}`,
  role: 'thinking',
  text: 'weighing it',
  thinking: { visibility: 'summary' },
})

/** One conversation, and the same conversation with a thought before every said row. */
function conversation(): { plain: TranscriptItem[]; thinking: TranscriptItem[] } {
  const plain = [
    said('user', 'fix the guard'),
    said('assistant', 'Looking.'),
    said('tool', ''),
    said('assistant', 'Fixed.'),
    said('user', 'thanks'),
    said('assistant', 'Any time.'),
  ]
  return { plain, thinking: plain.flatMap((item) => [thought(), item]) }
}
const ids = (slice: TranscriptSlice) => slice.items.map((item) => item.id)

describe('readConversation (POD-9052)', () => {
  it('the newest window (session read, recap, credential tail) holds the same rows', async () => {
    const { plain, thinking } = conversation()
    const input = { sessionId: SESSION, direction: 'before', limit: 3 } as const
    const without = await readConversation(pagedRead(plain).read, input)
    const withThinking = await readConversation(pagedRead(thinking).read, input)
    expect(ids(withThinking)).toEqual(ids(without))
    expect(withThinking.hasMore).toBe(true)
  })

  it('paging on from the head continues where the window ended', async () => {
    const { thinking } = conversation()
    const { read } = pagedRead(thinking)
    const first = await readConversation(read, {
      sessionId: SESSION,
      direction: 'before',
      limit: 3,
    })
    const next = await readConversation(read, {
      sessionId: SESSION,
      direction: 'before',
      limit: 3,
      ...(first.head ? { anchor: first.head } : {}),
    })
    expect([...ids(next), ...ids(first)]).toEqual(
      thinking.filter((item) => item.role !== 'thinking').map((item) => item.id),
    )
  })

  it('a forward read holds the same rows', async () => {
    const { plain, thinking } = conversation()
    const without = await readConversation(pagedRead(plain).read, {
      sessionId: SESSION,
      direction: 'after',
      limit: 4,
    })
    const withThinking = await readConversation(pagedRead(thinking).read, {
      sessionId: SESSION,
      direction: 'after',
      limit: 4,
    })
    expect(ids(withThinking)).toEqual(ids(without))
  })

  it('answer delivery and interaction synthesis find the same call and answer', async () => {
    // These readers look back a fixed number of rows for the pending call and
    // the last answer; thinking rows never push either out of the window.
    const { plain, thinking } = conversation()
    const lookup = async (items: TranscriptItem[]) => {
      const slice = await conversationReader(pagedRead(items).read)({
        sessionId: SESSION,
        direction: 'before',
        limit: 4,
      })
      return {
        call: slice.items.findLast((item) => item.role === 'tool')?.id,
        answer: slice.items.findLast((item) => item.role === 'assistant')?.id,
      }
    }
    expect(await lookup(thinking)).toEqual(await lookup(plain))
    expect((await lookup(plain)).call).toBeDefined()
  })

  it('with no thinking recorded it is one read, unchanged', async () => {
    const { plain } = conversation()
    const { read, reads } = pagedRead(plain)
    const direct = await read({ sessionId: SESSION, direction: 'before', limit: 3 })
    reads.length = 0
    expect(
      await readConversation(read, { sessionId: SESSION, direction: 'before', limit: 3 }),
    ).toEqual(direct)
    expect(reads).toHaveLength(1)
  })
})

describe('role-gated readers give the same result with and without thinking (POD-9052)', () => {
  it('the murmur label finds the same call in flight', () => {
    const call = said('tool', '')
    const plain = [said('user', 'run it'), said('assistant', 'Running.'), call]
    const thinking = [plain[0]!, thought(), plain[1]!, thought(), call, thought()]
    expect(callInFlight(thinking)?.id).toBe(callInFlight(plain)?.id)
    expect(callInFlight(plain)?.id).toBe(call.id)
    // A thought after the reply does not bring back the call it moved past.
    const moved = [call, said('assistant', 'Done.')]
    expect(callInFlight([...moved, thought()])).toBe(callInFlight(moved))
  })

  it('the search indexer writes the same rows', () => {
    const { plain, thinking } = conversation()
    expect(toMessageRows(thinking)).toEqual(toMessageRows(plain))
  })
})
