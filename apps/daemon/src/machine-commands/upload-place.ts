/**
 * Place a shell image from the staged command file `bytes` (POD-8063). One server-minted UUID
 * names the destination across reconnects and daemon restarts. The rename publishes a complete
 * file; a repeat that finds it returns the same path without fetching or writing the bytes.
 * The portable-state fence covers the entire operation, including cleanup of an interrupted
 * write. The daemon's own limit is 60 s after hand-over.
 */
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { asSessionId } from '@podium/model'
import { UPLOAD_PLACE_BYTES_FILE, UploadPlaceCommandBody } from '@podium/protocol/daemon'
import type { PortableStateFence } from '../portable-state-fence'
import { uploadFilePath } from '../upload'
import type { CommandKindDefinition, CommandRunOutcome } from './kinds'

export const UPLOAD_PLACE_LIMIT_MS = 60_000

export interface UploadPlaceDeps {
  readonly portableStateFence: Pick<PortableStateFence, 'run'>
  readonly stateRoot: () => string
  readonly limitMs?: number
}

export function uploadPlaceCommand(
  deps: UploadPlaceDeps,
): CommandKindDefinition<UploadPlaceCommandBody> {
  return {
    schema: UploadPlaceCommandBody,
    onRestart: 'repeat',
    run: async (body, context): Promise<CommandRunOutcome> => {
      const limit = AbortSignal.timeout(deps.limitMs ?? UPLOAD_PLACE_LIMIT_MS)
      const signal = AbortSignal.any([context.signal, limit])
      const failed = (error?: unknown): CommandRunOutcome => {
        if (context.signal.aborted) return { state: 'cancelled' }
        if (limit.aborted) return { state: 'failed', reason: 'timed-out' }
        return {
          state: 'failed',
          reason: 'write-failed',
          ...(error === undefined ? {} : { result: { error: String(error).slice(0, 2000) } }),
        }
      }
      if (signal.aborted) return failed()
      try {
        return await deps.portableStateFence.run(async () => {
          signal.throwIfAborted()
          const path = uploadFilePath(
            deps.stateRoot(),
            asSessionId(body.sessionId ?? 'pending'),
            body.fileId,
            body.mimeType,
            body.filename,
          )
          const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined
            throw error
          })
          signal.throwIfAborted()
          if (existing !== undefined) {
            return existing.isFile() && existing.size === body.size
              ? { state: 'succeeded', result: { path } }
              : failed('The image destination is not the expected file.')
          }
          const bytes = await context.readFile(UPLOAD_PLACE_BYTES_FILE, { signal })
          signal.throwIfAborted()
          if (bytes.byteLength !== body.size) return failed('The image size did not match.')
          await mkdir(dirname(path), { recursive: true })
          signal.throwIfAborted()
          const temporary = `${path}.upload`
          try {
            await writeFile(temporary, bytes, { signal })
            signal.throwIfAborted()
            await rename(temporary, path)
            return { state: 'succeeded', result: { path } }
          } finally {
            await rm(temporary, { force: true })
          }
        })
      } catch (error) {
        return failed(error)
      }
    },
  }
}
