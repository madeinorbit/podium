import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContextObservation } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { contextFromTranscript } from './transcript-context.js'

const dirs: string[] = []
async function file(name: string, lines: unknown[], tail = '\n'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ctx-transcript-'))
  dirs.push(dir)
  const path = join(dir, name)
  await writeFile(path, lines.map((line) => JSON.stringify(line)).join('\n') + tail)
  return path
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const SESSION = '11111111-2222-4333-8444-555555555555'
const assistant = (n: number, input: number, at: string) => ({
  type: 'assistant',
  sessionId: SESSION,
  uuid: `aaaaaaaa-0000-4000-8000-00000000000${n}`,
  timestamp: at,
  message: {
    id: `msg_${n}`,
    role: 'assistant',
    model: 'claude-opus-4-5',
    content: [{ type: 'text', text: 'hi' }],
    usage: {
      input_tokens: input,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 0,
      output_tokens: 10,
    },
  },
})

describe('contextFromTranscript', () => {
  it('reads the last Claude main request as a stale measurement', async () => {
    const path = await file('s.jsonl', [
      {
        type: 'user',
        sessionId: SESSION,
        timestamp: '2026-11-30T10:00:00.000Z',
        uuid: 'u1',
        message: { role: 'user', content: 'a' },
      },
      assistant(1, 500, '2026-11-30T10:00:01.000Z'),
      assistant(2, 700, '2026-11-30T10:00:02.000Z'),
    ])
    const observation = await contextFromTranscript({
      harness: 'claude-code',
      nativeSessionId: SESSION,
      paths: [path],
    })
    // The answer travels as a context-read observation: it must be one.
    expect(ContextObservation.safeParse(observation).success).toBe(true)
    const context = observation?.context
    expect(context).toMatchObject({
      status: 'stale',
      reason: { code: 'not-running' },
      occupancy: { usedTokens: { value: 1700 } },
    })
  })

  it('answers nothing for a harness or transcript with no reading', async () => {
    const path = await file('s.jsonl', [
      {
        type: 'user',
        sessionId: SESSION,
        timestamp: '2026-11-30T10:00:00.000Z',
        uuid: 'u1',
        message: { role: 'user', content: 'a' },
      },
    ])
    expect(
      await contextFromTranscript({
        harness: 'claude-code',
        nativeSessionId: SESSION,
        paths: [path],
      }),
    ).toBeUndefined()
    expect(
      await contextFromTranscript({ harness: 'shell', nativeSessionId: SESSION, paths: [path] }),
    ).toBeUndefined()
    expect(
      await contextFromTranscript({ harness: 'claude-code', nativeSessionId: SESSION, paths: [] }),
    ).toBeUndefined()
  })

  it('reads a tail from the middle of a file and skips an unfinished last line', async () => {
    const filler = Array.from({ length: 200 }, (_, i) => ({
      type: 'noise',
      i,
      pad: 'x'.repeat(100),
    }))
    const path = await file(
      's.jsonl',
      [...filler, assistant(3, 900, '2026-11-30T10:00:03.000Z')],
      '\n{"type":"assistant","unfinished',
    )
    const context = (
      await contextFromTranscript({
        harness: 'claude-code',
        nativeSessionId: SESSION,
        paths: [path],
        tailBytes: 4096,
      })
    )?.context
    expect(context).toMatchObject({ status: 'stale', occupancy: { usedTokens: { value: 1900 } } })
  })
})
