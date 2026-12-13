import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import { MACHINE_QUERY_MAX_ANSWER_BYTES, machineQueryAnswerBytes } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkTranscriptPaths,
  readTranscript,
  readTranscriptMirror,
  type TranscriptArchiveContext,
} from './transcripts'

describe('retained native archive boundary', () => {
  let homeDir: string
  let path: string
  let bytes: string
  let ctx: TranscriptArchiveContext

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'archive-owner-'))
    path = join(homeDir, '.claude', 'projects', '-old-workspace', 'external.jsonl')
    await mkdir(join(path, '..'), { recursive: true })
    bytes = `${JSON.stringify({
      type: 'user',
      uuid: 'external-message',
      sessionId: 'external',
      message: { role: 'user', content: 'history without a process' },
    })}\n`
    await writeFile(path, bytes)
    // No runtime, bridge map, process, or daemon connection in this service context.
    ctx = { homeDir }
  })
  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it.each([
    'recorded',
    'stale',
    'absent',
  ])('reads a moved workspace with %s path evidence', async (hint) => {
    const page = await readTranscript(ctx, {
      sessionId: asSessionId('parked'),
      agentKind: 'claude-code',
      cwd: '/moved/workspace',
      resume: { kind: 'claude-session', value: 'external' },
      ...(hint === 'absent'
        ? {}
        : { pathHint: hint === 'recorded' ? path : join(homeDir, 'gone.jsonl') }),
      direction: 'before',
      limit: 10,
    })
    expect(page).toEqual(
      expect.objectContaining({
        items: [expect.objectContaining({ text: 'history without a process' })],
        hasMore: false,
      }),
    )
  })

  it('cuts a page over the answer limit, and the next page goes on where it ends', async () => {
    // Twelve messages of 512 KiB: six MiB, over the four MiB a `transcript.read` answer may hold.
    const text = (n: number) => `${String(n).padStart(2, '0')} ${'x'.repeat(512 * 1024)}`
    const lines = Array.from({ length: 12 }, (_, n) =>
      JSON.stringify({
        type: 'user',
        uuid: `big-${n}`,
        sessionId: 'big',
        message: { role: 'user', content: text(n) },
      }),
    )
    const big = join(path, '..', 'big.jsonl')
    await writeFile(big, `${lines.join('\n')}\n`)
    const read = async (anchor?: string) =>
      await readTranscript(ctx, {
        sessionId: asSessionId('big'),
        agentKind: 'claude-code',
        cwd: '/moved/workspace',
        resume: { kind: 'claude-session', value: 'big' },
        pathHint: big,
        ...(anchor ? { anchor } : {}),
        direction: 'before',
        limit: 100,
      })
    const seen: string[] = []
    let page = await read()
    for (let pages = 0; ; pages++) {
      expect(pages).toBeLessThan(12)
      // The answer the runner would send fits its kind's limit.
      expect(machineQueryAnswerBytes(page)).toBeLessThanOrEqual(MACHINE_QUERY_MAX_ANSWER_BYTES)
      seen.unshift(...page.items.map((item) => item.text.slice(0, 2)))
      if (!page.hasMore) break
      expect(page.head).toBeDefined()
      page = await read(page.head)
    }
    // The first page was cut (it could not hold all twelve), and every message was read once.
    expect(seen).toEqual(Array.from({ length: 12 }, (_, n) => String(n).padStart(2, '0')))
  })

  it('mirrors byte ranges with the native inode, including EOF identity', async () => {
    const identity = await stat(path, { bigint: true })
    for (const offset of [0, 7, Buffer.byteLength(bytes)]) {
      const chunk = await readTranscriptMirror(ctx, { path, offset, maxBytes: 7 })
      expect(chunk).toEqual({
        data: Buffer.from(bytes)
          .subarray(offset, offset + 7)
          .toString('base64'),
        fileSize: Buffer.byteLength(bytes),
        eof: offset + 7 >= Buffer.byteLength(bytes),
        device: identity.dev.toString(),
        inode: identity.ino.toString(),
      })
    }
  })

  it('refuses files outside discovery roots, including symlink escapes', async () => {
    const privatePath = join(homeDir, 'private.txt')
    await writeFile(privatePath, 'private bytes')
    const link = join(path, '..', 'escape.jsonl')
    await symlink(privatePath, link)
    for (const denied of [privatePath, link]) {
      const chunk = await readTranscriptMirror(ctx, { path: denied, offset: 0, maxBytes: 100 })
      expect(chunk).toEqual({
        data: '',
        fileSize: 0,
        eof: false,
        error: 'denied',
      })
    }
  })

  it('checks distinct registry paths and reports only confirmed missing files', async () => {
    const missing = join(path, '..', 'pruned.jsonl')
    const notDirectory = join(path, 'child.jsonl')
    const result = await checkTranscriptPaths([path, missing, missing, notDirectory, '\u0000'])
    expect(result.missingPaths).toEqual(expect.arrayContaining([missing, notDirectory]))
    expect(result.missingPaths).toHaveLength(2)
  })

  it('answers an empty transcript presence batch', async () => {
    expect(await checkTranscriptPaths([])).toEqual({ missingPaths: [] })
  })
})
