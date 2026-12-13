/**
 * THE DAEMON READS A COMMAND'S FILE (POD-8060): the answer to `machineCommandFileRead`, given by
 * the process that holds the machine's link.
 *
 * Each frame is answered from the database and file storage (a ranged read of a staged file) or
 * the kind's `from` (a resolved file), and nothing is kept between two frames: a read the link
 * lost is asked again after the next connect, possibly of another process. The checks, in order:
 * the command exists (`no-such-file`), it is the ASKING machine's, the machine taken from the
 * authenticated link and never from the frame (`not-yours`), it was handed over and has not
 * ended (`command-ended`), its kind declares the name (`not-declared`), and the file is there
 * (`no-such-file`). No database transaction is open while storage is read.
 */
import { type BlobStore, blobKey } from '@podium/blob-store'
import type { MachineId } from '@podium/model'
import {
  isMachineCommandEnded,
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  type MachineCommandFileDataMessage,
  type MachineCommandFileReadMessage,
  type MachineCommandFileRefusal,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { commandFilePartKey, declaredCommandFile } from './command-files'
import { viewOf } from './commands'
import { type MachineCommandKinds, machineCommandKinds } from './kinds'

export interface CommandFileReadDeps {
  readonly store: SessionStore
  /** The workspace's file storage: the same storage every process of the workspace reaches. */
  readonly files: BlobStore
  readonly kinds?: MachineCommandKinds
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

/** The answer to one `machineCommandFileRead` of `machineId`. */
export async function answerCommandFileRead(
  deps: CommandFileReadDeps,
  machineId: MachineId,
  msg: MachineCommandFileReadMessage,
): Promise<MachineCommandFileDataMessage> {
  const refuse = (reason: MachineCommandFileRefusal): MachineCommandFileDataMessage => ({
    type: 'machineCommandFileData',
    requestId: msg.requestId,
    ok: false,
    reason,
  })
  const data = (
    size: number,
    sha256: string | undefined,
    bytes: Uint8Array,
  ): MachineCommandFileDataMessage => ({
    type: 'machineCommandFileData',
    requestId: msg.requestId,
    ok: true,
    size,
    ...(sha256 === undefined ? {} : { sha256 }),
    dataBase64: Buffer.from(bytes).toString('base64'),
  })
  const row = await deps.store.machineCommands.get(msg.commandId)
  if (row === undefined) return refuse('no-such-file')
  if (row.machineId !== machineId) return refuse('not-yours')
  const command = viewOf(row)
  if (!command.handedOver || isMachineCommandEnded(command.state)) return refuse('command-ended')
  const declared = declaredCommandFile(deps.kinds ?? machineCommandKinds, row.kind, msg.name)
  if (declared === undefined) return refuse('not-declared')
  const length = Math.min(msg.length, MACHINE_COMMAND_FILE_CHUNK_BYTES)
  if (declared.from !== undefined) {
    const source = await declared.from(deps.store, command)
    if (source === undefined) return refuse('no-such-file')
    const take = Math.max(0, Math.min(length, source.size - msg.offset))
    const bytes = take === 0 ? new Uint8Array(0) : await source.read(msg.offset, take)
    return data(source.size, source.sha256, bytes)
  }
  const file = await deps.store.machineCommandFiles.get(msg.commandId, msg.name)
  if (file === undefined || file.sha256 === null) return refuse('no-such-file')
  if (msg.offset >= file.size) return data(file.size, file.sha256, new Uint8Array(0))
  if (file.parts !== null && file.chunkBytes !== null) {
    // A read may straddle a part boundary. Its total is still at most one read-frame chunk.
    const chunks: Uint8Array[] = []
    let offset = msg.offset
    const end = Math.min(file.size, offset + length)
    while (offset < end) {
      const part = Math.floor(offset / file.chunkBytes)
      const at = offset % file.chunkBytes
      const take = Math.min(end - offset, file.chunkBytes - at)
      const got = await deps.files.get(blobKey(commandFilePartKey(file.storageKey, part)), {
        offset: at,
        length: take,
      })
      if (got === undefined) return refuse('no-such-file')
      const bytes = await bytesOf(got.body)
      if (bytes.length !== take) return refuse('no-such-file')
      chunks.push(bytes)
      offset += take
    }
    return data(file.size, file.sha256, Buffer.concat(chunks))
  }
  const got = await deps.files.get(blobKey(file.storageKey), { offset: msg.offset, length })
  if (got === undefined) return refuse('no-such-file')
  return data(file.size, file.sha256, await bytesOf(got.body))
}
