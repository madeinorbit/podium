/**
 * One authenticated machine's part. No bytes or hashes survive this frame in process memory.
 * Audit first, conditional object PUT second, one guarded workspace transaction last. A
 * reconnect may reach any machine process. The durable generation prevents mixing runs.
 */
import { createHash } from 'node:crypto'
import { BlobConditionFailed, type BlobStore, blobKey } from '@podium/blob-store'
import type { MachineId } from '@podium/model'
import {
  isMachineCommandEnded,
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  type MachineCommandFileWriteMessage,
  type MachineCommandFileWriteRefusal,
  type MachineCommandFileWrittenMessage,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { MachineCommandFileRow } from '../../store/machine-command-files'
import { scheduleFileAudit } from '../files/cleanup-refs'
import { COMMAND_FILES_ROOT, commandFilePartKey, deleteObjectsAfterCommit } from './command-files'
import { viewOf } from './commands'
import { type MachineCommandKinds, machineCommandKinds } from './kinds'

export interface CommandFileWriteDeps {
  readonly store: SessionStore
  readonly files: BlobStore
  readonly kinds?: MachineCommandKinds
}

/** Hash of the concatenated binary SHA-256 part digests; never a storage read. */
export function commandFileDigest(digests: readonly string[]): string {
  const hash = createHash('sha256')
  for (const digest of digests) hash.update(Buffer.from(digest, 'hex'))
  return hash.digest('hex')
}

export async function answerCommandFileWrite(
  deps: CommandFileWriteDeps,
  machineId: MachineId,
  msg: MachineCommandFileWriteMessage,
): Promise<MachineCommandFileWrittenMessage> {
  const { store, files } = deps
  const kinds = deps.kinds ?? machineCommandKinds
  const refuse = (reason: MachineCommandFileWriteRefusal): MachineCommandFileWrittenMessage => ({
    type: 'machineCommandFileWritten',
    requestId: msg.requestId,
    ok: false,
    reason,
  })
  const ok = (file: MachineCommandFileRow): MachineCommandFileWrittenMessage => ({
    type: 'machineCommandFileWritten',
    requestId: msg.requestId,
    ok: true,
    generation: file.generation,
    parts: file.parts ?? 0,
  })
  const checkCommand = async (): Promise<MachineCommandFileWriteRefusal | number> => {
    const command = await store.machineCommands.get(msg.commandId)
    if (command === undefined || command.machineId !== machineId) return 'not-yours'
    if (
      command.sentAt === null ||
      isMachineCommandEnded(viewOf(command).state) ||
      command.filesClosed
    )
      return 'command-ended'
    if (command.cancelRequested) return 'cancel-requested'
    const declared = kinds.get(command.kind)?.files?.out
    if (declared === undefined || !Object.hasOwn(declared, msg.name)) return 'not-declared'
    return declared[msg.name]!.maxBytes
  }
  const limit = await checkCommand()
  if (typeof limit === 'string') return refuse(limit)
  const bytes = Buffer.from(msg.dataBase64, 'base64')
  if (
    bytes.toString('base64') !== msg.dataBase64 ||
    bytes.length > MACHINE_COMMAND_FILE_CHUNK_BYTES ||
    (!msg.last && bytes.length !== MACHINE_COMMAND_FILE_CHUNK_BYTES) ||
    (bytes.length === 0 && (msg.part !== 0 || !msg.last)) ||
    createHash('sha256').update(bytes).digest('hex') !== msg.partSha256 ||
    (msg.restart && msg.part !== 0)
  )
    return refuse('bad-part')

  const previous = await store.machineCommandFiles.get(msg.commandId, msg.name)
  const checkPart = (
    file: MachineCommandFileRow | undefined,
  ): MachineCommandFileWrittenMessage | undefined => {
    if (file !== undefined && msg.generation < file.generation) return refuse('stale-generation')
    if (file?.generation === msg.generation) {
      if (file.parts === null) return refuse('bad-part')
      if (msg.part < file.parts && file.partDigests[msg.part] !== msg.partSha256)
        return refuse('bad-part')
      if (msg.last && msg.part < file.parts && file.sha256 === null) return refuse('bad-part')
      if (msg.part !== file.parts || file.sha256 !== null) return ok(file)
    } else {
      if (!msg.restart || msg.part !== 0)
        return file === undefined ? refuse('stale-generation') : ok(file)
      if (file !== undefined && msg.generation !== file.generation + 1)
        return refuse('stale-generation')
    }
    return undefined
  }
  const priorAnswer = checkPart(previous)
  if (priorAnswer !== undefined) return priorAnswer
  const continuing = previous?.generation === msg.generation
  const size = (continuing ? previous.size : 0) + bytes.length
  if (size > limit) return refuse('too-large')
  if (msg.last && msg.fileSize !== undefined && msg.fileSize !== size) return refuse('bad-part')
  // The generation's address is stable even if a process dies after its first PUT but before
  // the row commit. Another process can retry that PUT with ifAbsent, without reading it back.
  const storageKey = continuing
    ? previous.storageKey
    : `${COMMAND_FILES_ROOT}/${createHash('sha256')
        .update(JSON.stringify([store.workspaceId, msg.commandId, msg.name, msg.generation]))
        .digest('hex')}`
  await scheduleFileAudit(store.database, store.workspaceId)
  try {
    await files.put(blobKey(commandFilePartKey(storageKey, msg.part)), bytes, { ifAbsent: true })
  } catch (error) {
    // A lost acknowledgement/commit can leave this immutable part on disk. A run's durable
    // daemon digests make its retransmission identical; a different run names a new generation.
    if (!(error instanceof BlobConditionFailed)) throw error
  }
  return await store.transact(async () => {
    const currentLimit = await checkCommand()
    const current = await store.machineCommandFiles.get(msg.commandId, msg.name)
    const unused = async (): Promise<void> =>
      deleteObjectsAfterCommit(store, [{ storageKey, parts: msg.part + 1 }])
    if (typeof currentLimit === 'string') {
      await unused()
      return refuse(currentLimit)
    }
    const answer = checkPart(current)
    if (answer !== undefined) {
      if (current?.storageKey !== storageKey) await unused()
      return answer
    }
    // Another first part won while PUT was in flight. Its prefix owns the generation.
    if (
      continuing ? current?.storageKey !== storageKey : current?.generation !== previous?.generation
    ) {
      await unused()
      return current === undefined ? refuse('command-ended') : ok(current)
    }
    const digests = [...(continuing ? current!.partDigests : []), msg.partSha256]
    const written: MachineCommandFileRow = {
      commandId: msg.commandId,
      name: msg.name,
      size,
      storageKey,
      parts: msg.part + 1,
      chunkBytes: MACHINE_COMMAND_FILE_CHUNK_BYTES,
      generation: msg.generation,
      partDigests: digests,
      sha256: msg.last ? commandFileDigest(digests) : null,
      createdAt: Date.now(),
    }
    if (!(await store.machineCommandFiles.saveWritten(written, current))) {
      await unused()
      return refuse('stale-generation')
    }
    if (current !== undefined && current.storageKey !== storageKey)
      await deleteObjectsAfterCommit(store, [current])
    return ok(written)
  })
}
