import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AgentKind, asSessionId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkTranscriptPaths,
  conversationResumable,
  readTranscriptMirror,
  sourceForRead,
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
    const source = await sourceForRead(ctx, {
      sessionId: asSessionId('parked'),
      agentKind: 'claude-code',
      cwd: '/moved/workspace',
      resume: { kind: 'claude-session', value: 'external' },
      ...(hint === 'absent'
        ? {}
        : { pathHint: hint === 'recorded' ? path : join(homeDir, 'gone.jsonl') }),
    })
    const page = await source.readSlice({ direction: 'before', limit: 10 })
    expect(page).toEqual(
      expect.objectContaining({
        items: [expect.objectContaining({ text: 'history without a process' })],
        hasMore: false,
      }),
    )
  })

  it('says whether a parked session could take its conversation up again (POD-9290)', async () => {
    const session = (agentKind: AgentKind, kind: string, value: string) => ({
      sessionId: asSessionId('to-park'),
      agentKind,
      cwd: '/moved/workspace',
      resume: { kind, value },
    })
    const claude = session('claude-code', 'claude-session', 'external')
    expect(await conversationResumable(ctx, claude)).toBe(true)
    await rm(path)
    expect(await conversationResumable(ctx, claude)).toBe(false)
    expect(await conversationResumable(ctx, session('codex', 'codex-thread', 'gone'))).toBe(false)
    expect(await conversationResumable(ctx, session('grok', 'grok-session', 'gone'))).toBe(false)
    expect(await conversationResumable(ctx, session('pi', 'pi-session', 'gone'))).toBe(false)
    // OpenCode keeps its conversations in a store of its own: there is no file to miss.
    expect(await conversationResumable(ctx, session('opencode', 'opencode-session', 'x'))).toBe(true)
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
