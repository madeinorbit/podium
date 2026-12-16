import { randomUUID } from 'node:crypto'
import { ARTIFACT_UPLOAD_CHUNK_BYTES, type ArtifactUploadPacket } from '@podium/model'
import type { IssueTrpc } from './client.js'

export interface ArtifactSource {
  path: string
  entry: string
  files: Array<{ path: string; size: number; chunks(): AsyncIterable<Uint8Array> }>
}

export interface IssueCommandEnvironment {
  /** Only the CLI supplies local file access. In-process MCP must never read
   * arbitrary paths on the server on behalf of its caller. */
  readArtifactSource?(path: string, name?: string): Promise<ArtifactSource>
}

export function artifactFromText(name: string, content: string): ArtifactSource {
  const bytes = Buffer.from(content)
  return {
    path: name,
    entry: name,
    files: [
      {
        path: name,
        size: bytes.length,
        async *chunks() {
          for (let offset = 0; offset < bytes.length; offset += ARTIFACT_UPLOAD_CHUNK_BYTES) {
            yield bytes.subarray(offset, offset + ARTIFACT_UPLOAD_CHUNK_BYTES)
          }
        },
      },
    ],
  }
}

/** The server's retryable answer when a chunk lost its row race or its blob key is busy. */
const UPLOAD_BUSY_MESSAGE = 'artifact upload is busy; send the packet again'
/** Attempts in all for one busy packet, the first send included. */
const UPLOAD_BUSY_ATTEMPTS = 4

export interface ArtifactUploadOptions {
  /** Attempts in all for one busy packet, the first send included. */
  attempts?: number
  /** Pause before the n-th resend (1-based). */
  pauseMs?: (resend: number) => number
  /** Injected in tests. */
  sleep?: (ms: number) => Promise<void>
}

function isBusyUpload(error: unknown): boolean {
  if (!(error instanceof Error) || error.message !== UPLOAD_BUSY_MESSAGE) return false
  // tRPC carries the code on `data.code`; an in-process TRPCError carries it
  // directly; the daemon relay carries only the message.
  const data = (error as { data?: unknown }).data
  const dataCode =
    typeof data === 'object' && data !== null && 'code' in data ? data.code : undefined
  const code = dataCode ?? (error as { code?: unknown }).code
  return code === undefined || code === 'CONFLICT'
}

export async function uploadArtifact(
  client: IssueTrpc,
  id: string,
  source: ArtifactSource,
  title?: string,
  options: ArtifactUploadOptions = {},
): Promise<unknown> {
  const uploadId = randomUUID()
  const attempts = options.attempts ?? UPLOAD_BUSY_ATTEMPTS
  const pauseMs = options.pauseMs ?? ((resend) => 500 * 2 ** (resend - 1))
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const sendOnce = async (upload: ArtifactUploadPacket) =>
    await client.issues.panelApply.mutate({ id, op: 'artifact-upload', upload })
  const send = async (upload: ArtifactUploadPacket): Promise<unknown> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await sendOnce(upload)
      } catch (error) {
        if (!isBusyUpload(error) || attempt >= attempts) throw error
        await sleep(pauseMs(attempt))
      }
    }
  }
  await send({
    action: 'begin',
    uploadId,
    path: source.path,
    entry: source.entry,
    files: source.files.map(({ path, size }) => ({ path, size })),
    ...(title !== undefined ? { title } : {}),
  })
  try {
    for (const file of source.files) {
      let offset = 0
      for await (const chunk of file.chunks()) {
        for (let start = 0; start < chunk.length; start += ARTIFACT_UPLOAD_CHUNK_BYTES) {
          const bytes = chunk.subarray(start, start + ARTIFACT_UPLOAD_CHUNK_BYTES)
          await send({
            action: 'chunk',
            uploadId,
            file: file.path,
            offset,
            dataBase64: Buffer.from(bytes).toString('base64'),
          })
          offset += bytes.length
        }
      }
      if (offset !== file.size)
        throw new Error(`artifact source changed while reading ${file.path}`)
    }
    return await send({ action: 'commit', uploadId })
  } catch (error) {
    await sendOnce({ action: 'abort', uploadId }).catch(() => {})
    throw error
  }
}
