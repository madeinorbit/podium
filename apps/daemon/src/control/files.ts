import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createLogger } from '@podium/logger'
import { FILE_READ_TOO_LARGE, MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import {
  listDirSandboxed,
  readAssetSandboxed,
  readFileSandboxed,
  writeFileSandboxed,
} from '../file-access'
import { QueryFailure, registerQueryKind } from '../machine-queries/kinds'
import { uploadFilePath } from '../upload'
import type { ControlHandlers, DaemonContext } from './context'

const log = createLogger('daemon:files')

function fileRefusal(error: string | undefined): void {
  if (
    error === 'outside workspace' ||
    error === 'outside repository' ||
    error === 'repository root required'
  ) {
    throw new QueryFailure(error, 'forbidden')
  }
}

registerQueryKind(MACHINE_QUERY_KINDS.fileRead, async (request, { signal }) => {
  if (request.cwd === undefined || request.knownPath === undefined) {
    throw new QueryFailure('The server did not supply the file sandbox.', 'forbidden')
  }
  if ('root' in request && request.repoRoot === undefined) {
    throw new QueryFailure('repository root required', 'forbidden')
  }
  const result = await readFileSandboxed({
    ...request,
    cwd: request.cwd,
    knownPath: request.knownPath,
    signal,
  })
  if (result.tooLarge) throw new QueryFailure(FILE_READ_TOO_LARGE, 'result-too-large')
  fileRefusal(result.error)
  return result
})

registerQueryKind(MACHINE_QUERY_KINDS.fileList, async (request) => {
  const result = await listDirSandboxed(request)
  fileRefusal(result.error)
  return result
})

async function handleImageUpload(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'imageUploadRequest' }>,
): Promise<void> {
  // Session ownership is intentionally NOT validated here: a client may upload
  // an image before the agent PTY is live (e.g. pre-spawn or during reconnect).
  // Async fs: decoding+writing a multi-MB base64 image synchronously blocked the
  // whole daemon loop for the duration of the write (audit P0-4).
  try {
    const filePath = await ctx.portableStateFence.run(async () => {
      const id = randomUUID()
      const path = uploadFilePath(stateDir(), msg.sessionId, id, msg.mimeType, msg.filename)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, Buffer.from(msg.dataBase64, 'base64'))
      return path
    })
    ctx.send({
      type: 'imageUploadResult',
      requestId: msg.requestId,
      path: filePath,
    })
  } catch (err) {
    // Return an empty path + error so the router can throw INTERNAL_SERVER_ERROR
    // (a write failure, not a timeout).
    log.warn('image upload failed', { err, requestId: msg.requestId })
    ctx.send({
      type: 'imageUploadResult',
      requestId: msg.requestId,
      path: '',
      error: String(err),
    })
  }
}

/** Sandboxed file access + image uploads. The read/write/list handlers all share
 *  the must-answer posture: a reject (ENOENT race, EACCES, decode failure) would
 *  otherwise be an unhandled rejection AND leave the server's pending resolver
 *  hanging until its 10s timeout (audit P0-1) — reply with an error result. */
export const fileHandlers: Pick<
  ControlHandlers,
  'fileAssetRequest' | 'fileWriteRequest' | 'dirListRequest' | 'imageUploadRequest'
> = {
  imageUploadRequest: (ctx, msg) => {
    void handleImageUpload(ctx, msg)
  },
  fileAssetRequest: (ctx, msg) => {
    void readAssetSandboxed({
      cwd: msg.cwd,
      path: msg.path,
      knownPath: msg.knownPath,
      ...(msg.repoRoot !== undefined ? { repoRoot: msg.repoRoot } : {}),
      ...(msg.offset !== undefined ? { offset: msg.offset } : {}),
      ...(msg.length !== undefined ? { length: msg.length } : {}),
    })
      .then((r) => ctx.send({ type: 'fileAssetResult', requestId: msg.requestId, ...r }))
      .catch((err) =>
        ctx.send({
          type: 'fileAssetResult',
          requestId: msg.requestId,
          ok: false,
          path: msg.path,
          error: String(err),
        }),
      )
  },
  fileWriteRequest: (ctx, msg) => {
    void writeFileSandboxed({
      cwd: msg.cwd,
      path: msg.path,
      content: msg.content,
      ...(msg.baseHash ? { baseHash: msg.baseHash } : {}),
      ...(msg.repoRoot !== undefined ? { repoRoot: msg.repoRoot } : {}),
    })
      .then((r) => ctx.send({ type: 'fileWriteResult', requestId: msg.requestId, ...r }))
      .catch((err) =>
        ctx.send({
          type: 'fileWriteResult',
          requestId: msg.requestId,
          ok: false,
          error: String(err),
        }),
      )
  },
  dirListRequest: (ctx, msg) => {
    void listDirSandboxed({
      root: msg.root,
      path: msg.path,
      ...(msg.repoRoot !== undefined ? { repoRoot: msg.repoRoot } : {}),
    })
      .then((r) => ctx.send({ type: 'dirListResult', requestId: msg.requestId, ...r }))
      .catch((err) =>
        ctx.send({
          type: 'dirListResult',
          requestId: msg.requestId,
          ok: false,
          path: msg.path,
          entries: [],
          error: String(err),
        }),
      )
  },
}
