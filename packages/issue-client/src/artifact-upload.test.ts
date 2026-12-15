/**
 * POD-8214: the CLI uploads artifacts in bounded packets, and the server answers
 * a packet with CONFLICT "artifact upload is busy; send the packet again" when
 * its row advance keeps losing or another process holds the chunk key. That
 * answer is retryable: the client resends the SAME packet a bounded number of
 * times before aborting the upload.
 */
import type { ArtifactUploadPacket } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { artifactFromText, uploadArtifact } from './artifact-upload.js'
import type { IssueTrpc } from './client.js'

const BUSY = 'artifact upload is busy; send the packet again'

function client(mutate: (input: { upload: ArtifactUploadPacket }) => Promise<unknown>) {
  return { issues: { panelApply: { mutate: vi.fn(mutate) } } } as unknown as IssueTrpc
}

const noPause = { sleep: async () => {} }

describe('uploadArtifact busy packets', () => {
  it('resends a busy chunk packet unchanged and completes the upload', async () => {
    const uploads: ArtifactUploadPacket[] = []
    let chunkAttempts = 0
    const source = artifactFromText('note.md', 'hello')
    const result = await uploadArtifact(
      client(async ({ upload }) => {
        uploads.push(upload)
        if (upload.action === 'chunk') {
          chunkAttempts += 1
          if (chunkAttempts === 1)
            throw Object.assign(new Error(BUSY), { data: { code: 'CONFLICT' } })
        }
        return { seq: 1 }
      }),
      '7',
      source,
      undefined,
      noPause,
    )

    expect(result).toEqual({ seq: 1 })
    expect(uploads.map((packet) => packet.action)).toEqual(['begin', 'chunk', 'chunk', 'commit'])
    const chunks = uploads.filter((packet) => packet.action === 'chunk')
    expect(chunks[1]).toEqual(chunks[0])
  })

  it('gives up after a bounded number of busy resends and aborts the upload', async () => {
    const uploads: ArtifactUploadPacket[] = []
    let chunkAttempts = 0
    const c = client(async ({ upload }) => {
      uploads.push(upload)
      if (upload.action === 'chunk') {
        chunkAttempts += 1
        // The relay carries only the message, not the tRPC error code.
        throw new Error(BUSY)
      }
      return { seq: 1 }
    })

    await expect(
      uploadArtifact(c, '7', artifactFromText('note.md', 'hello'), undefined, noPause),
    ).rejects.toThrow(BUSY)
    expect(chunkAttempts).toBe(4)
    expect(uploads.map((packet) => packet.action)).toEqual([
      'begin',
      'chunk',
      'chunk',
      'chunk',
      'chunk',
      'abort',
    ])
    const chunks = uploads.filter((packet) => packet.action === 'chunk')
    for (const packet of chunks) expect(packet).toEqual(chunks[0])
    const begin = uploads[0]
    const abort = uploads.at(-1)
    expect(begin).toMatchObject({ action: 'begin' })
    expect(abort).toMatchObject({ action: 'abort' })
    if (begin?.action === 'begin' && abort?.action === 'abort')
      expect(abort.uploadId).toBe(begin.uploadId)
  })

  it('does not resend a CONFLICT with another message', async () => {
    const uploads: ArtifactUploadPacket[] = []
    let chunkAttempts = 0
    const c = client(async ({ upload }) => {
      uploads.push(upload)
      if (upload.action === 'chunk') {
        chunkAttempts += 1
        throw Object.assign(new Error('artifact chunk conflicts with previously uploaded bytes'), {
          data: { code: 'CONFLICT' },
        })
      }
      return { seq: 1 }
    })

    await expect(
      uploadArtifact(c, '7', artifactFromText('note.md', 'hello'), undefined, noPause),
    ).rejects.toThrow('conflicts')
    expect(chunkAttempts).toBe(1)
    expect(uploads.map((packet) => packet.action)).toEqual(['begin', 'chunk', 'abort'])
  })
})
