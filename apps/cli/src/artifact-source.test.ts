import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IssueTrpc } from '@podium/issue-client'
import { ARTIFACT_UPLOAD_CHUNK_BYTES, type ArtifactUploadPacket } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readArtifactSource } from './artifact-source'
import { runIssueCli } from './issue-cli'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-source-'))
  dirs.push(dir)
  return dir
}

describe('CLI artifact sources', () => {
  it('accepts piped content without creating an intermediate source file', async () => {
    const source = await readArtifactSource(
      '-',
      'findings.md',
      Readable.from([Buffer.from('# Findings')]),
    )
    const chunks: Uint8Array[] = []
    for await (const chunk of source.files[0]!.chunks()) chunks.push(chunk)
    expect(source).toMatchObject({ path: 'findings.md', entry: 'findings.md' })
    expect(Buffer.concat(chunks).toString()).toBe('# Findings')
    await expect(readArtifactSource('-', undefined, Readable.from([]))).rejects.toThrow('--name')
  })
  it('reads a file outside any worktree and sends bounded packets through the command table', async () => {
    const dir = await temp()
    const file = join(dir, 'shot.png')
    const bytes = Buffer.alloc(ARTIFACT_UPLOAD_CHUNK_BYTES * 3 + 3, 7)
    await writeFile(file, bytes)
    const mutate = vi.fn(async (_input: { upload: ArtifactUploadPacket }) => ({
      seq: 1,
      panel: { artifacts: [{ path: 'shot.png' }] },
    }))
    await runIssueCli(['artifact', '1', '--add', file, '--title', 'Screenshot'], {
      issues: { panelApply: { mutate } },
    } as unknown as IssueTrpc)
    const packets = mutate.mock.calls.map(([input]) => input.upload)
    expect(packets[0]).toMatchObject({
      action: 'begin',
      path: 'shot.png',
      title: 'Screenshot',
      files: [{ path: 'shot.png', size: bytes.length }],
    })
    expect(packets.at(-1)?.action).toBe('commit')
    expect(
      Buffer.concat(
        packets
          .filter((packet) => packet.action === 'chunk')
          .map((packet) => Buffer.from(packet.dataBase64, 'base64')),
      ),
    ).toEqual(bytes)
    for (const packet of packets)
      expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThan(1024 * 1024)
  })

  it('preserves bundle paths and refuses symlinks, including links outside the bundle', async () => {
    const dir = await temp()
    await mkdir(join(dir, 'assets'))
    await writeFile(join(dir, 'index.html'), '<img src="assets/a.png">')
    await writeFile(join(dir, 'assets', 'a.png'), 'png')
    const source = await readArtifactSource(dir, 'mockup')
    expect(source.path).toBe('mockup')
    expect(source.entry).toBe('index.html')
    expect(source.files.map((file) => file.path)).toEqual(['assets/a.png', 'index.html'])
    await symlink(join(dir, 'index.html'), join(dir, 'link.html'))
    await expect(readArtifactSource(dir)).rejects.toThrow('symbolic links')
  })

  it('attaches a page with the files it shows and links to, and nothing else beside it', async () => {
    const dir = await temp()
    await mkdir(join(dir, 'site', 'img'), { recursive: true })
    const page = join(dir, 'site', 'report.html')
    await writeFile(
      page,
      `<link rel="stylesheet" href="style.css?v=2"><script src='./app.js'></script>
       <img src="img/a%20b.png" srcset="img/a.png 1x, img/c.png 2x"><a href="detail.html#top">d</a>
       <a href="https://example.com/x.html">e</a><a href="../outside.html">o</a><a href=".env.json">s</a>
       <img src="img/missing.png"><script>const t = '<img src="img/unused.png">'</script>`,
    )
    await writeFile(
      join(dir, 'site', 'style.css'),
      '@import "base.css";a{background:url(img/bg.svg)}',
    )
    await writeFile(join(dir, 'site', 'detail.html'), '<img src="/img/d.png">')
    for (const file of [
      'base.css',
      'app.js',
      '.env.json',
      'notes.md',
      'img/a b.png',
      'img/a.png',
      'img/c.png',
      'img/bg.svg',
      'img/d.png',
      'img/unused.png',
    ])
      await writeFile(join(dir, 'site', file), 'x')
    await writeFile(join(dir, 'outside.html'), 'x')
    const source = await readArtifactSource(page)
    expect(source.path).toBe('report.html')
    expect(source.entry).toBe('report.html')
    expect(source.files.map((file) => file.path)).toEqual([
      'report.html',
      'app.js',
      'base.css',
      'detail.html',
      'img/a b.png',
      'img/a.png',
      'img/bg.svg',
      'img/c.png',
      'img/d.png',
      'style.css',
    ])
  })

  it('detects a changed source and aborts the unpublished upload', async () => {
    const dir = await temp()
    const file = join(dir, 'report.md')
    await writeFile(file, 'old')
    const source = await readArtifactSource(file)
    await writeFile(file, 'changed')
    const { uploadArtifact } = await import('@podium/issue-client')
    const mutate = vi.fn(async (_input: { upload: ArtifactUploadPacket }) => ({}))
    await expect(
      uploadArtifact({ issues: { panelApply: { mutate } } } as unknown as IssueTrpc, '1', source),
    ).rejects.toThrow('changed')
    expect(mutate.mock.calls.map(([input]) => input.upload.action)).toEqual(['begin', 'abort'])
  })
})
