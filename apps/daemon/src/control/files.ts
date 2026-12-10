import { FILE_READ_TOO_LARGE, MACHINE_QUERY_KINDS } from '@podium/protocol'
import { listDirSandboxed, readAssetSandboxed, readFileSandboxed } from '../file-access'
import { QueryFailure, registerQueryKind } from '../machine-queries/kinds'
import type { ControlHandlers } from './context'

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

/**
 * A slice of a file's bytes (POD-8194). The server filled the sandbox from its rows; the daemon
 * checks it again here, as for `file.read`, and changes nothing.
 */
registerQueryKind(MACHINE_QUERY_KINDS.fileAsset, async (request) => {
  if (request.cwd === undefined || request.knownPath === undefined) {
    throw new QueryFailure('The server did not supply the file sandbox.', 'forbidden')
  }
  if ('root' in request && request.repoRoot === undefined) {
    throw new QueryFailure('repository root required', 'forbidden')
  }
  const result = await readAssetSandboxed({
    cwd: request.cwd,
    path: request.path,
    knownPath: request.knownPath,
    ...(request.repoRoot !== undefined ? { repoRoot: request.repoRoot } : {}),
    offset: request.offset,
    length: request.length,
  })
  if (!result.ok || result.dataBase64 === undefined || result.size === undefined) {
    fileRefusal(result.error)
    throw new QueryFailure(result.error ?? 'not found')
  }
  return {
    size: result.size,
    contentType: result.contentType ?? 'application/octet-stream',
    dataBase64: result.dataBase64,
  }
})

registerQueryKind(MACHINE_QUERY_KINDS.fileList, async (request) => {
  const result = await listDirSandboxed(request)
  fileRefusal(result.error)
  return result
})

/** Directory listing must answer even when its sandbox or filesystem refuses it. */
export const fileHandlers: Pick<ControlHandlers, 'dirListRequest'> = {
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
