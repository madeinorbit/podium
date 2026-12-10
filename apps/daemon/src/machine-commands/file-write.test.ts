/**
 * `file.write` on the machine (POD-8060): the save reads its text from the server, writes it with
 * the sandboxed write, and ends with the new base, a conflict with the file's base, a refusal, or
 * after its own 120 s (here shortened) `timed-out` with nothing written. A daemon restart in the
 * middle ends it by `check`: written, not written, or `unknown`.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FileWriteCommandBody } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import { fileWriteCommand } from './file-write'
import { type CommandRunContext, NO_COMMAND_FILES } from './kinds'

const sig = (path: string) => {
  const st = statSync(path)
  return `${st.mtimeMs}:${st.size}`
}

/** A folder with one file, `a.txt`. */
function folder(text = 'old text\n') {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'file-write-')))
  const path = join(cwd, 'a.txt')
  writeFileSync(path, text)
  return { cwd, path }
}

/** A run context whose file `text` holds `text`; `read: 'hang'` never answers. */
function context(
  text: string,
  opts: { aborted?: boolean; read?: 'hang' | 'refused' } = {},
): CommandRunContext & { reads: number } {
  const controller = new AbortController()
  if (opts.aborted) controller.abort()
  const ctx = {
    ...NO_COMMAND_FILES,
    commandId: 'effect:eff_1',
    partition: 'file:/x',
    signal: controller.signal,
    repeated: false,
    reads: 0,
    readFile: async (name: string, o?: { signal?: AbortSignal }) => {
      ctx.reads++
      expect(name).toBe('text')
      if (opts.read === 'refused') throw new Error('the server refused the file: command-ended')
      if (opts.read === 'hang') {
        return await new Promise<Uint8Array>((_resolve, reject) => {
          const stop = () => reject(new Error('stopped'))
          o?.signal?.addEventListener('abort', stop, { once: true })
          controller.signal.addEventListener('abort', stop, { once: true })
        })
      }
      return Buffer.from(text, 'utf8')
    },
    readFileTo: async () => {
      throw new Error('not used')
    },
  }
  return ctx
}

const body = (
  f: { cwd: string; path: string },
  text: string,
  extra: Partial<FileWriteCommandBody> = {},
): FileWriteCommandBody => ({
  cwd: f.cwd,
  path: f.path,
  size: Buffer.byteLength(text),
  ...extra,
})

describe('file.write runs', () => {
  it('writes the text read from the server and ends with the new base', async () => {
    const f = folder()
    const kind = fileWriteCommand()
    const text = 'new text\n'
    const outcome = await kind.run(body(f, text, { baseHash: sig(f.path) }), context(text))
    expect(readFileSync(f.path, 'utf8')).toBe(text)
    expect(outcome).toEqual({ state: 'succeeded', result: { baseHash: sig(f.path) } })
  })

  it('writes bytes as they are (a 5 MiB file)', async () => {
    const f = folder()
    const text = 'ü'.repeat(5 * 512 * 1024)
    const outcome = await fileWriteCommand().run(body(f, text), context(text))
    expect(outcome.state).toBe('succeeded')
    expect(readFileSync(f.path, 'utf8')).toBe(text)
  })

  it('a file changed since it was opened ends failed conflict with its base, untouched', async () => {
    const f = folder()
    const opened = sig(f.path)
    writeFileSync(f.path, 'changed on the machine, longer\n')
    const outcome = await fileWriteCommand().run(
      body(f, 'mine\n', { baseHash: opened }),
      context('mine\n'),
    )
    expect(outcome).toEqual({
      state: 'failed',
      reason: 'conflict',
      result: { baseHash: sig(f.path) },
    })
    expect(readFileSync(f.path, 'utf8')).toBe('changed on the machine, longer\n')
  })

  it('a path into .git of a repository root is refused', async () => {
    const f = folder()
    mkdirSync(join(f.cwd, '.git'))
    const path = join(f.cwd, '.git', 'config')
    const outcome = await fileWriteCommand().run(
      { cwd: f.cwd, repoRoot: f.cwd, path, size: 2 },
      context('x\n'),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'refused' })
  })

  it('a path outside the folder is refused', async () => {
    const f = folder()
    const other = folder()
    const outcome = await fileWriteCommand().run(
      { cwd: f.cwd, path: other.path, size: 2 },
      context('x\n'),
    )
    expect(outcome).toMatchObject({
      state: 'failed',
      reason: 'refused',
      result: { error: 'outside workspace' },
    })
    expect(readFileSync(other.path, 'utf8')).toBe('old text\n')
  })

  it('a text the server will not give ends not-written; a cancel ends cancelled', async () => {
    const f = folder()
    expect(
      await fileWriteCommand().run(body(f, 'x'), context('x', { read: 'refused' })),
    ).toMatchObject({
      state: 'failed',
      reason: 'not-written',
    })
    expect(await fileWriteCommand().run(body(f, 'x'), context('x', { aborted: true }))).toEqual({
      state: 'cancelled',
    })
    expect(readFileSync(f.path, 'utf8')).toBe('old text\n')
  })

  it('(C) after the hand-over it ends itself after its own limit, timed-out, nothing written', async () => {
    const f = folder()
    const started = Date.now()
    const outcome = await fileWriteCommand({ limitMs: 50 }).run(
      body(f, 'x'),
      context('x', { read: 'hang' }),
    )
    expect(outcome).toEqual({ state: 'failed', reason: 'timed-out' })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(readFileSync(f.path, 'utf8')).toBe('old text\n')
  })

  it('the limit is 120 s', async () => {
    const { FILE_WRITE_LIMIT_MS } = await import('./file-write')
    expect(FILE_WRITE_LIMIT_MS).toBe(120_000)
  })
})

describe('a daemon restart in the middle of a save ends by check', () => {
  const check = () => {
    const rule = fileWriteCommand().onRestart
    if (typeof rule !== 'object') throw new Error('file.write restarts by check')
    return rule.check
  }

  it('written: succeeded with the file’s base', async () => {
    const f = folder()
    const base = sig(f.path)
    writeFileSync(f.path, 'saved\n')
    const ctx = context('saved\n')
    expect(await check()(body(f, 'saved\n', { baseHash: base }), ctx)).toEqual({
      state: 'succeeded',
      result: { baseHash: sig(f.path) },
    })
    // The check read the text again.
    expect(ctx.reads).toBe(1)
  })

  it('untouched: failed not-written', async () => {
    const f = folder()
    expect(
      await check()(body(f, 'saved\n', { baseHash: sig(f.path) }), context('saved\n')),
    ).toEqual({
      state: 'failed',
      reason: 'not-written',
    })
    const absent = { cwd: f.cwd, path: join(f.cwd, 'new.txt'), size: 6 }
    expect(await check()(absent, context('saved\n'))).toEqual({
      state: 'failed',
      reason: 'not-written',
    })
  })

  it('changed by someone else, or the text unreadable: unknown, check the file', async () => {
    const f = folder()
    const base = sig(f.path)
    writeFileSync(f.path, 'someone else, longer text\n')
    expect(await check()(body(f, 'saved\n', { baseHash: base }), context('saved\n'))).toEqual({
      state: 'unknown',
      reason: 'check-file',
    })
    expect(
      await check()(
        body(f, 'saved\n', { baseHash: base }),
        context('saved\n', { read: 'refused' }),
      ),
    ).toEqual({ state: 'unknown', reason: 'check-file' })
  })
})
