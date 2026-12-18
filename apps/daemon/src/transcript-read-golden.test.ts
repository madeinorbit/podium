import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearTestManifests, registerTestManifest } from '@podium/harness'
import { fixtureManifest } from '@podium/harness/adapters/fixture'
import { type AgentKind, asSessionId, type TranscriptItem } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readTranscript, type TranscriptArchiveContext } from './control/transcripts.js'

/**
 * GOLDEN PAGES OF THE DAEMON'S TRANSCRIPT READ (POD-9056).
 *
 * Before the server stopped asking machines for history, these pages were recorded from the
 * daemon's `transcript.read` answer (`readTranscript`) over two harness transcripts written
 * here: the fixture harness and Claude Code, with tool calls. The server's store read is
 * compared with them (`apps/server/src/modules/sessions/transcript-read.golden.test.ts`).
 *
 * This test holds the daemon's reader to the recorded pages. `PODIUM_RECORD_GOLDEN=<file>`
 * writes the pages to that file instead, to be saved over the golden file.
 */

const GOLDEN = new URL(
  '../../server/src/modules/sessions/__fixtures__/transcript-read-golden.json',
  import.meta.url,
)

/** A paging run as the daemon answered it: each page's items and `hasMore`. */
interface GoldenPage {
  readonly direction: 'before' | 'after'
  readonly limit: number
  readonly items: TranscriptItem[]
  readonly hasMore: boolean
}

interface GoldenCase {
  readonly name: string
  /** Every item of the transcript, in the file's order: what the store is given. */
  readonly all: TranscriptItem[]
  /** Runs of pages: the newest page then each older one, or the oldest page then newer. */
  readonly runs: { readonly label: string; readonly pages: GoldenPage[] }[]
}

const T0 = Date.parse('2026-12-01T09:00:00.000Z')
const at = (second: number) => new Date(T0 + second * 1000).toISOString()

/** 237 fixture records: alternating turns, a few records with no item, one without a time. */
function fixtureRecords(): string[] {
  const lines: string[] = []
  for (let n = 0; n < 237; n++) {
    if (n % 41 === 40) {
      lines.push(JSON.stringify({ v: 1, id: `skip-${n}`, ts: at(n), role: 'reasoning', text: 'x' }))
      continue
    }
    const user = n % 2 === 0
    lines.push(
      JSON.stringify({
        v: 1,
        id: `f-${n}`,
        ...(n === 117 ? {} : { ts: at(n) }),
        role: user ? 'user' : 'agent',
        text: user ? `question ${n}` : `answer ${n}\n${'line '.repeat(n % 7)}`,
        ...(user ? {} : { model: 'fixture-model-1' }),
      }),
    )
  }
  return lines
}

/** A Claude Code session: prompts, answers and tool calls with their results. */
function claudeRecords(): string[] {
  const lines: string[] = []
  let second = 0
  const record = (type: 'user' | 'assistant', uuid: string, content: unknown) =>
    lines.push(
      JSON.stringify({
        type,
        uuid,
        sessionId: 'golden',
        timestamp: at(second++),
        message: { role: type, content },
      }),
    )
  for (let turn = 0; turn < 60; turn++) {
    record('user', `u-${turn}`, `prompt ${turn}`)
    if (turn % 3 === 0) {
      record('assistant', `t-${turn}`, [
        { type: 'tool_use', id: `tool-${turn}`, name: 'Bash', input: { command: `echo ${turn}` } },
      ])
      record('user', `r-${turn}`, [
        { type: 'tool_result', tool_use_id: `tool-${turn}`, content: `${turn}\n` },
      ])
    }
    record('assistant', `a-${turn}`, [{ type: 'text', text: `reply ${turn}` }])
  }
  return lines
}

describe('golden pages of the daemon transcript read', () => {
  let home: string
  let ctx: TranscriptArchiveContext
  let unregister: () => void
  let claudePath: string

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'transcript-golden-'))
    await mkdir(join(home, '.fixture', 'sessions'), { recursive: true })
    await writeFile(join(home, '.fixture', 'sessions', 'golden.jsonl'), fixtureRecords().join('\n'))
    claudePath = join(home, '.claude', 'projects', '-golden', 'golden.jsonl')
    await mkdir(join(claudePath, '..'), { recursive: true })
    await writeFile(claudePath, `${claudeRecords().join('\n')}\n`)
    ctx = { homeDir: home }
    unregister = registerTestManifest(fixtureManifest)
  })

  afterEach(async () => {
    unregister()
    clearTestManifests()
    await rm(home, { recursive: true, force: true })
  })

  const sessions = (): {
    name: string
    address: Parameters<typeof readTranscript>[1]
  }[] => [
    {
      name: 'fixture',
      address: {
        sessionId: asSessionId('golden-fixture'),
        agentKind: 'fixture' as AgentKind,
        cwd: '/work',
        resume: { kind: 'fixture-session', value: 'golden' },
        direction: 'before',
        limit: 0,
      },
    },
    {
      name: 'claude-code',
      address: {
        sessionId: asSessionId('golden-claude'),
        agentKind: 'claude-code',
        cwd: '/golden',
        resume: { kind: 'claude-session', value: 'golden' },
        pathHint: claudePath,
        direction: 'before',
        limit: 0,
      },
    },
  ]

  async function record(): Promise<GoldenCase[]> {
    const cases: GoldenCase[] = []
    for (const { name, address } of sessions()) {
      const read = async (direction: 'before' | 'after', limit: number, anchor?: string) =>
        await readTranscript(ctx, {
          ...address,
          direction,
          limit,
          ...(anchor ? { anchor } : {}),
        })
      const all = (await read('before', 4000)).items
      const runs: GoldenCase['runs'] = []
      for (const limit of [50, 80]) {
        const back: GoldenPage[] = []
        let page = await read('before', limit)
        back.push({ direction: 'before', limit, items: page.items, hasMore: page.hasMore })
        while (page.hasMore && page.head) {
          page = await read('before', limit, page.head)
          back.push({ direction: 'before', limit, items: page.items, hasMore: page.hasMore })
        }
        runs.push({ label: `newest to first, ${limit} a page`, pages: back })
        const forward: GoldenPage[] = []
        let tail = page.tail
        forward.push({ direction: 'before', limit, items: page.items, hasMore: page.hasMore })
        for (let n = 0; tail && n < 20; n++) {
          const next = await read('after', limit, tail)
          forward.push({ direction: 'after', limit, items: next.items, hasMore: next.hasMore })
          if (!next.hasMore) break
          tail = next.tail
        }
        runs.push({ label: `first to newest, ${limit} a page`, pages: forward })
      }
      cases.push({ name, all, runs })
    }
    return cases
  }

  it('answers the recorded pages', async () => {
    const cases = await record()
    for (const golden of cases) expect(golden.all.length).toBeGreaterThan(100)
    const out = process.env.PODIUM_RECORD_GOLDEN
    if (out) {
      await writeFile(out, `${JSON.stringify(cases, null, 1)}\n`)
      return
    }
    // Files are written fresh for each run: their byte offsets, not their paths, are in cursors.
    const recorded = JSON.parse(await readFile(GOLDEN, 'utf8')) as GoldenCase[]
    expect(cases).toEqual(recorded)
  })
})
