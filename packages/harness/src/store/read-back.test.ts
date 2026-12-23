import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { claudeRecordToItems } from '../adapters/claude-code/transcript'
import { codexRecordToItems } from '../adapters/codex/transcript'
import { grokRecordToItems } from '../adapters/grok/transcript'
import type { ByteSource } from './byte-source'
import type { ChainEntry } from './file-chain'
import { readChainNewestFirst, SourceShort } from './read-back'
import { readFileItems } from './slice'

/** A source in memory that counts what is read, and how much of it at once. */
function memory(text: string | Buffer, id = 'f') {
  const bytes = Buffer.from(text)
  const reads = { bytes: 0, largest: 0 }
  const source: ByteSource = {
    id,
    size: async () => bytes.length,
    read: async (offset, length) => {
      reads.bytes += length
      reads.largest = Math.max(reads.largest, length)
      return bytes.subarray(offset, offset + length)
    },
    version: async () => 'v',
  }
  return { source, reads }
}

async function back(chain: ChainEntry[], mapper: typeof grokRecordToItems, windowBytes?: number) {
  const out: TranscriptItem[] = []
  for await (const { items } of readChainNewestFirst(chain, mapper, windowBytes))
    out.unshift(...items)
  return out
}

const line = (record: unknown) => `${JSON.stringify(record)}\n`
const update = (fields: Record<string, unknown>, n: number) =>
  line({
    method: 'session/update',
    params: {
      update: fields,
      _meta: { eventId: `e-${n}`, agentTimestampMs: 1_790_000_000_000 + n },
    },
  })
const chunk = (sessionUpdate: string, text: string, n: number) =>
  update({ sessionUpdate, content: { type: 'text', text } }, n)

/** Grok turns: a prompt, narration, a reply, a thought and bookkeeping, then the turn's end. */
function grokFile(turns: number): string {
  let n = 0
  let out = ''
  for (let turn = 0; turn < turns; turn++) {
    out += update(
      { sessionUpdate: 'hook_execution', event_name: 'user_prompt_submit', prompt_id: `p-${turn}` },
      n++,
    )
    out += chunk('user_message_chunk', `prompt ${turn}`, n++)
    out += chunk('agent_message_chunk', `reply ${turn}`, n++)
    out += chunk('agent_thought_chunk', `thought ${turn}`, n++)
    for (let k = 0; k < turn % 5; k++)
      out += update({ sessionUpdate: 'usage', k: 'x'.repeat(40) }, n++)
    out += update(
      { sessionUpdate: 'turn_completed', stop_reason: turn % 4 === 3 ? 'cancelled' : 'end_turn' },
      n++,
    )
  }
  return out
}

function claudeFile(records: number): string {
  let out = ''
  for (let n = 0; n < records; n++) {
    const common = { uuid: `u-${n}`, timestamp: new Date(1_790_000_000_000 + n).toISOString() }
    if (n % 7 === 5)
      out += line({
        ...common,
        type: 'attachment',
        attachment: { type: 'edited_text_file', filename: `/w/${n}.ts` },
      })
    else if (n % 7 === 4)
      out += line({
        ...common,
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `t-${n}`, content: 'ok' }],
        },
      })
    else if (n % 2 === 0)
      out += line({
        ...common,
        type: 'user',
        message: { role: 'user', content: `question ${n} — ünïcode` },
      })
    else
      out += line({
        ...common,
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }] },
      })
  }
  return out
}

const codexFile = readFileSync(
  fileURLToPath(new URL('./__fixtures__/codex-rollout.jsonl', import.meta.url)),
  'utf8',
)

describe('a chain read back, newest first', () => {
  const files = {
    claude: { text: claudeFile(60), mapper: claudeRecordToItems },
    codex: { text: codexFile, mapper: codexRecordToItems },
    grok: { text: grokFile(20), mapper: grokRecordToItems },
    'no last newline': { text: claudeFile(9).trimEnd(), mapper: claudeRecordToItems },
    'a torn line': {
      text: `${claudeFile(5)}{"type":"us\n${claudeFile(3)}`,
      mapper: claudeRecordToItems,
    },
    empty: { text: '', mapper: claudeRecordToItems },
  }
  for (const [name, { text, mapper }] of Object.entries(files)) {
    it(`${name}: the items of the whole file at any window size`, async () => {
      const { source } = memory(text)
      const whole = await readFileItems(source, 'f', mapper)
      if (text !== '') expect(whole.length).toBeGreaterThan(0)
      for (const windowBytes of [1, 7, 64, 200, 333, 1024, 4096, 1 << 20])
        expect(await back([{ source, fileId: 'f' }], mapper, windowBytes)).toEqual(whole)
    })
  }

  it('grok marks the answer of a turn whose end lies in a newer window', async () => {
    const { source } = memory(grokFile(8))
    const items = await back([{ source, fileId: 'f' }], grokRecordToItems, 100)
    expect(items.filter((i) => i.answer).map((i) => i.text)).toEqual(
      [0, 1, 2, 4, 5, 6].map((n) => `reply ${n}`),
    )
  })

  it('reads the files of a chain newest first, each under its own file id', async () => {
    const old = memory(claudeFile(3), 'old')
    const now = memory(claudeFile(2), 'now')
    const entries: number[] = []
    const chain = [
      { source: old.source, fileId: 'a' },
      { source: now.source, fileId: 'b' },
    ]
    for await (const window of readChainNewestFirst(chain, claudeRecordToItems))
      entries.push(window.entry)
    expect(entries).toEqual([1, 0])
  })

  it('reads a long file in bounded windows, every byte once', async () => {
    // Most of it makes no item: a paged read would widen its window over all of it.
    const text = line({ type: 'progress', data: 'x'.repeat(200) }).repeat(20_000) + claudeFile(10)
    const { source, reads } = memory(text)
    let yields = 0
    for await (const _ of readChainNewestFirst(
      [{ source, fileId: 'f' }],
      claudeRecordToItems,
      64 * 1024,
    ))
      yields += 1
    expect(reads.largest).toBe(64 * 1024)
    // Each window reads the record its edge falls in again.
    expect(reads.bytes).toBeLessThan(text.length * 1.01)
    expect(yields).toBeGreaterThan(60)
  })

  it('a source shorter than its size is an error, never fewer items', async () => {
    const { source } = memory(claudeFile(30))
    const short: ByteSource = {
      ...source,
      read: async (at, n) => (await source.read(at, n)).subarray(0, 10),
    }
    await expect(back([{ source: short, fileId: 'f' }], claudeRecordToItems)).rejects.toThrow(
      SourceShort,
    )
  })
})
