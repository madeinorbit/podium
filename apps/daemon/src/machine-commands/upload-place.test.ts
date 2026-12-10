import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { asSessionId } from '@podium/model'
import { UploadPlaceCommandBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PortableStateFence } from '../portable-state-fence'
import { uploadFilePath } from '../upload'
import type { CommandRunContext } from './kinds'
import { uploadPlaceCommand } from './upload-place'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'upload-place-'))
  roots.push(root)
  const bytes = Buffer.from('image bytes')
  const body: UploadPlaceCommandBody = {
    sessionId: 'shell-1',
    filename: 'shot.png',
    mimeType: 'image/png',
    size: bytes.byteLength,
    fileId: randomUUID(),
  }
  const controller = new AbortController()
  const read = vi.fn(async () => bytes)
  const context: CommandRunContext = {
    commandId: 'effect:eff_upload',
    partition: 'upload:shell-1',
    repeated: false,
    signal: controller.signal,
    readFile: read,
    readFileTo: async () => {
      throw new Error('not used')
    },
  }
  const fence = new PortableStateFence()
  const kind = uploadPlaceCommand({ portableStateFence: fence, stateRoot: () => root })
  const path = uploadFilePath(
    root,
    asSessionId(body.sessionId!),
    body.fileId,
    body.mimeType,
    body.filename,
  )
  return { root, bytes, body, controller, context, read, fence, kind, path }
}

describe('upload.place', () => {
  it('places the staged bytes and returns the path before a prompt can use it', async () => {
    const f = await fixture()
    expect(await f.kind.run(f.body, f.context)).toEqual({
      state: 'succeeded',
      result: { path: f.path },
    })
    expect(await readFile(f.path)).toEqual(f.bytes)
    expect(f.read).toHaveBeenCalledWith('bytes', { signal: expect.any(AbortSignal) })
    expect(await readdir(dirname(f.path))).toEqual([`${f.body.fileId}.png`])
  })

  it('a duplicate delivery and a repeat after restart keep one name and never rewrite the completed file', async () => {
    const f = await fixture()
    await f.kind.run(f.body, f.context)
    const before = await stat(f.path)
    const restarted = uploadPlaceCommand({ portableStateFence: f.fence, stateRoot: () => f.root })
    expect(restarted.onRestart).toBe('repeat')
    expect(await restarted.run(f.body, { ...f.context, repeated: true })).toEqual({
      state: 'succeeded',
      result: { path: f.path },
    })
    await restarted.run(f.body, f.context)
    expect((await stat(f.path)).mtimeMs).toBe(before.mtimeMs)
    expect(f.read).toHaveBeenCalledTimes(1)
    expect(await readdir(dirname(f.path))).toEqual([`${f.body.fileId}.png`])
  })

  it('a restart after an interrupted write replaces its partial temporary file', async () => {
    const f = await fixture()
    await mkdir(dirname(f.path), { recursive: true })
    await writeFile(`${f.path}.upload`, 'partial')
    expect(await f.kind.run(f.body, { ...f.context, repeated: true })).toMatchObject({
      state: 'succeeded',
    })
    expect(await readFile(f.path)).toEqual(f.bytes)
    expect(await readdir(dirname(f.path))).toEqual([`${f.body.fileId}.png`])
  })

  it('cancel before execution reads and writes nothing', async () => {
    const f = await fixture()
    f.controller.abort()
    expect(await f.kind.run(f.body, f.context)).toEqual({ state: 'cancelled' })
    expect(f.read).not.toHaveBeenCalled()
    expect(await readdir(f.root)).toEqual([])
  })

  it('the portable-state fence refuses a new upload', async () => {
    const f = await fixture()
    await f.fence.pauseAndDrain()
    expect(await f.kind.run(f.body, f.context)).toMatchObject({
      state: 'failed',
      reason: 'write-failed',
      result: { error: expect.stringContaining('portable state writes are paused') },
    })
    expect(f.read).not.toHaveBeenCalled()
    expect(await readdir(f.root)).toEqual([])
  })

  it('the daemon read has its own post-handover limit and cannot write later', async () => {
    const f = await fixture()
    const context: CommandRunContext = {
      ...f.context,
      readFile: async (_name, options) =>
        await new Promise<Uint8Array>((_resolve, reject) => {
          options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), {
            once: true,
          })
        }),
    }
    const kind = uploadPlaceCommand({
      portableStateFence: f.fence,
      stateRoot: () => f.root,
      limitMs: 20,
    })
    expect(await kind.run(f.body, context)).toEqual({ state: 'failed', reason: 'timed-out' })
    expect(await readdir(f.root)).toEqual([])
  })

  it('a size mismatch or unreadable staged file is a named write failure', async () => {
    const f = await fixture()
    expect(await f.kind.run({ ...f.body, size: 1 }, f.context)).toMatchObject({
      state: 'failed',
      reason: 'write-failed',
    })
    expect(
      await f.kind.run(f.body, {
        ...f.context,
        readFile: async () => {
          throw new Error('command-ended')
        },
      }),
    ).toMatchObject({ state: 'failed', reason: 'write-failed' })
    expect(await readdir(f.root)).toEqual([])
  })

  it('path segments and file IDs are checked before the daemon runs the command', () => {
    const body = { filename: 'shot.png', mimeType: 'image/png', size: 1, fileId: randomUUID() }
    for (const sessionId of ['..', '.', '../other', 'a/b', 'a\\b']) {
      expect(UploadPlaceCommandBody.safeParse({ ...body, sessionId }).success).toBe(false)
    }
    expect(UploadPlaceCommandBody.safeParse({ ...body, fileId: '../other' }).success).toBe(false)
  })
})
