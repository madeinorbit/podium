/**
 * COMMAND FILES, THE READ SIDE (POD-8060): a machine command can name bytes too large for its
 * row, and the daemon reads them over its link while the command runs.
 *
 * A kind declares its files (`ServerCommandKind.files.in`), each with its largest size and
 * when its rows go. A file comes from one of two sources:
 * - STAGED (no `from`): bytes a request brought. {@link stageCommandFile} writes them to the
 *   workspace's file storage as one whole object under `machine-command-files/<random id>`,
 *   BEFORE any transaction (storage I/O never runs inside one), after it made sure the orphan
 *   audit is owed. The creation then only inserts a row naming the object
 *   (`CreateMachineCommandInput.files`).
 * - RESOLVED (`from`): nothing is copied. The process holding the link asks the kind's `from`
 *   when the daemon reads, and reads from what the server already stores.
 *
 * REMOVAL. `removeAt: 'command-end'` (the default): the rows go in the transaction that ends the
 * command, wherever that is (the machine's report, a cancel, a deleted machine, the background
 * worker's expiry job), after its `onCommandEnded` handlers ran. `removeAt: 'flow-end'`: the rows
 * stay until the flow's ending transaction calls {@link deleteCommandFiles}; the purge of an
 * ended command past retention deletes any row still left. The objects go after the commit,
 * outside any transaction, each only when no row names its key any more: best effort, and an
 * object a crash left behind is removed by the orphan audit's root `machine-command-files`.
 *
 * ONE FILE STORAGE FOR EVERY PROCESS: an api process stages the bytes and a machine process
 * answers the daemon's reads, so both must reach the same storage (docs/configuration.md,
 * "PODIUM_FILE_STORAGE_*"). Encryption at rest is the configured storage's own.
 */
import { createHash, randomUUID } from 'node:crypto'
import { type BlobStore, blobKey } from '@podium/blob-store'
import { createLogger, describeError } from '@podium/logger'
import {
  MACHINE_COMMAND_FILE_MAX_BYTES,
  MACHINE_COMMAND_FILE_NAME,
  type MachineCommandKind,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { CommandFileObjects } from '../../store/machine-command-files'
import type { MachineCommandRow } from '../../store/machine-commands'
import { scheduleFileAudit } from '../files/cleanup-refs'
import { deleteBlobsLater } from '../files/delete-blobs-later'
import { putUpload, type UploadBytes } from '../files/stored-bytes'
import type { MachineCommandKinds, MachineCommandView } from './kinds'

const log = createLogger('server:machine-command-files')

/** The storage root of staged command files, audited by the orphan audit. */
export const COMMAND_FILES_ROOT = 'machine-command-files'

/** When a declared file's rows go. */
export type CommandFileRemoval = 'command-end' | 'flow-end'

/** A file the process holding the link reads from what the server already stores. */
export interface CommandFileSource {
  readonly size: number
  /** Hex SHA-256 of the whole file, when known. */
  readonly sha256?: string
  read(offset: number, length: number): Promise<Uint8Array>
}

/** One file a kind declares. */
export interface CommandFileDeclaration {
  /** The largest size, in bytes; at most {@link MACHINE_COMMAND_FILE_MAX_BYTES}. */
  readonly maxBytes: number
  /**
   * A RESOLVED file: read from what the server stores, when the daemon reads. `undefined` when
   * the command names nothing there (`no-such-file`). Absent: a STAGED file.
   */
  readonly from?: (
    store: SessionStore,
    command: MachineCommandView,
  ) => Promise<CommandFileSource | undefined>
  /** When the rows of a staged file go. Default `command-end`. */
  readonly removeAt?: CommandFileRemoval
  /** Any number of files, `<name>-1`, `<name>-2`, …: what a sandbox's save holds (POD-9333). */
  readonly numbered?: true
}

/** The files a kind declares, by name. */
export interface CommandFilesDeclaration {
  readonly in?: Readonly<Record<string, CommandFileDeclaration>>
  readonly out?: Readonly<
    Record<
      string,
      {
        readonly maxBytes: number
        readonly removeAt: CommandFileRemoval
        readonly numbered?: true
      }
    >
  >
}

/** The declaration a file of this name has: by its own name, or as one of a numbered kind. */
export function declarationOf<D extends { readonly numbered?: true }>(
  declared: Readonly<Record<string, D>> | undefined,
  name: string,
): D | undefined {
  if (declared === undefined) return undefined
  if (Object.hasOwn(declared, name)) return declared[name]?.numbered ? undefined : declared[name]
  const kind = /^(.+)-[1-9]\d{0,3}$/.exec(name)?.[1]
  const of = kind !== undefined && Object.hasOwn(declared, kind) ? declared[kind] : undefined
  return of?.numbered ? of : undefined
}

/** Bytes staged in file storage, to be named by a command at its creation. */
export interface StagedFile {
  readonly storageKey: string
  readonly size: number
  /** Hex SHA-256 of the bytes. */
  readonly sha256: string
}

/** Check a declaration once, at module load. A broken one is a programming fault. */
export function checkCommandFilesDeclaration(
  kind: string,
  files: CommandFilesDeclaration | undefined,
): void {
  for (const [name, declared] of [
    ...Object.entries(files?.in ?? {}),
    ...Object.entries(files?.out ?? {}),
  ]) {
    if (!MACHINE_COMMAND_FILE_NAME.test(name)) {
      throw new Error(`machine command kind '${kind}': '${name}' is not a command file name`)
    }
    if (
      !Number.isInteger(declared.maxBytes) ||
      declared.maxBytes < 0 ||
      declared.maxBytes > MACHINE_COMMAND_FILE_MAX_BYTES
    ) {
      throw new Error(
        `machine command kind '${kind}': file '${name}' may hold at most ${MACHINE_COMMAND_FILE_MAX_BYTES} bytes`,
      )
    }
    if ('from' in declared && declared.from !== undefined && declared.removeAt !== undefined) {
      throw new Error(`machine command kind '${kind}': resolved file '${name}' has no rows`)
    }
  }
}

/**
 * Stage `bytes` as one object of the workspace's file storage. Call it OUTSIDE any transaction,
 * before the command's: it first makes sure the orphan audit is owed, then writes, so an object
 * whose command is never created is found and removed.
 */
export async function stageCommandFile(
  store: SessionStore,
  files: BlobStore,
  bytes: Uint8Array,
  uploadBytes?: UploadBytes,
  memberStarted = true,
): Promise<StagedFile> {
  if (bytes.byteLength > MACHINE_COMMAND_FILE_MAX_BYTES) {
    throw new RangeError(
      `a command file holds at most ${MACHINE_COMMAND_FILE_MAX_BYTES} bytes; this one has ${bytes.byteLength}`,
    )
  }
  const storageKey = `${COMMAND_FILES_ROOT}/${randomUUID()}`
  await scheduleFileAudit(store.database, store.workspaceId)
  await putUpload(files, uploadBytes, blobKey(storageKey), bytes, { ifAbsent: true }, memberStarted)
  return {
    storageKey,
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/**
 * Delete staged objects no command was created for (a refused request), best effort, outside
 * any transaction. One that stays is removed by the orphan audit.
 */
export async function discardStagedFiles(
  files: BlobStore,
  staged: Readonly<Record<string, StagedFile>>,
  uploadBytes?: UploadBytes,
): Promise<void> {
  for (const file of Object.values(staged)) {
    await files.delete(blobKey(file.storageKey)).catch((error: unknown) => {
      log.warn('a staged command file was not deleted; the orphan audit removes it', {
        err: describeError(error),
      })
    })
    await uploadBytes?.releaseUploadBytes(file.size, [blobKey(file.storageKey)])
  }
}

/** Why the files of a creation do not fit its kind, or `undefined`. */
export function commandFilesProblem(
  declared: CommandFilesDeclaration | undefined,
  files: Readonly<Record<string, StagedFile>> | undefined,
): { readonly refusal: 'invalid-body' | 'body-too-large'; readonly why: string } | undefined {
  for (const [name, file] of Object.entries(files ?? {})) {
    const declaration = declarationOf(declared?.in, name)
    if (declaration === undefined || declaration.from !== undefined) {
      return { refusal: 'invalid-body', why: `the kind declares no staged file '${name}'` }
    }
    if (file.size > declaration.maxBytes) {
      return {
        refusal: 'body-too-large',
        why: `file '${name}' has ${file.size} bytes; its kind allows ${declaration.maxBytes}`,
      }
    }
  }
  return undefined
}

/** Name a new command's staged files, in its creating transaction. */
export async function insertCommandFiles(
  store: SessionStore,
  commandId: string,
  files: Readonly<Record<string, StagedFile>> | undefined,
  now: number,
): Promise<void> {
  const entries = Object.entries(files ?? {})
  if (entries.length === 0) return
  await store.machineCommandFiles.insert(
    commandId,
    entries.map(([name, file]) => ({ name, ...file })),
    now,
  )
}

/**
 * Delete these objects once the current transaction commits, each only when no row names its
 * key any more. Best effort: a failure is logged, and the orphan audit removes the object.
 */
export async function deleteObjectsAfterCommit(
  store: SessionStore,
  objects: readonly CommandFileObjects[],
): Promise<void> {
  if (objects.length === 0) return
  await store.transact(async () => {
    const named = await store.machineCommandFiles.keysStillNamed(
      objects.map((file) => file.storageKey),
    )
    const keys = []
    for (const file of objects) {
      if (named.has(file.storageKey)) continue
      if (file.parts === null) keys.push(blobKey(file.storageKey))
      else {
        // Include one uncommitted part left by a crash between PUT and the row's advance.
        for (let part = 0; part <= Math.min(file.parts, 63); part++) {
          keys.push(blobKey(commandFilePartKey(file.storageKey, part)))
        }
      }
    }
    await deleteBlobsLater(store, store.workspaceId, keys)
  })
}

/**
 * A FLOW'S END (`removeAt: 'flow-end'`): delete the file rows of these commands in the caller's
 * transaction; their objects go after it commits.
 */
export async function deleteCommandFiles(
  store: SessionStore,
  commandIds: readonly string[],
): Promise<void> {
  // A running export may answer late. Deleting its row alone would let its next part recreate it.
  await store.machineCommandFiles.close(commandIds)
  await deleteObjectsAfterCommit(
    store,
    await store.machineCommandFiles.deleteOfCommands(commandIds),
  )
}

/** Share complete bytes with a later command, without copying objects. Call in the ending transaction. */
export async function shareCommandFile(
  store: SessionStore,
  input: {
    readonly from: { readonly commandId: string; readonly name: string }
    readonly to: { readonly commandId: string; readonly name: string }
  },
): Promise<boolean> {
  const file = await store.machineCommandFiles.get(input.from.commandId, input.from.name)
  if (file === undefined || file.sha256 === null) return false
  const command = await store.machineCommands.get(input.to.commandId)
  if (command === undefined || command.filesClosed || command.endedAt !== null) return false
  await store.machineCommandFiles.insert(
    input.to.commandId,
    [{ ...file, name: input.to.name }],
    file.createdAt,
  )
  const shared = await store.machineCommandFiles.get(input.to.commandId, input.to.name)
  return shared?.storageKey === file.storageKey && shared.generation === file.generation
}

/**
 * KEEP A COMMAND'S FILE BEYOND ITS COMMAND (POD-9345): its bytes, named under `holdId`, stay until
 * `deleteCommandFiles([holdId])` or the next hold under that id. This is how work of a sandbox is saved in
 * Podium: the export's pack is held, and shared (`shareCommandFile`) with each import that brings
 * it somewhere. `holdId` is no command's id, so no command's end or removal touches it. `false`:
 * the command wrote no complete file, and what was held before stays. In the ending transaction.
 */
export async function holdCommandFile(
  store: SessionStore,
  from: { readonly commandId: string; readonly name: string },
  holdId: string,
): Promise<boolean> {
  const file = await store.machineCommandFiles.get(from.commandId, from.name)
  if (file === undefined || file.sha256 === null) return false
  const before = await store.machineCommandFiles.deleteOfCommands([holdId])
  await store.machineCommandFiles.insert(holdId, [file], file.createdAt)
  await deleteObjectsAfterCommit(store, before)
  return true
}

/** The staged files of `kind` that go when its command ends. */
function removedAtCommandEnd(kinds: MachineCommandKinds, kind: string): string[] {
  return Object.entries({ ...kinds.get(kind)?.files?.in, ...kinds.get(kind)?.files?.out })
    .filter(
      ([, file]) =>
        // A numbered file goes with its flow, which knows how many there are.
        !file.numbered &&
        !('from' in file && file.from !== undefined) &&
        (file.removeAt ?? 'command-end') === 'command-end',
    )
    .map(([name]) => name)
}

/**
 * The end of these commands, after their `onCommandEnded` handlers ran, in the ending
 * transaction: the `command-end` file rows go by name (their objects after the commit; a
 * `flow-end` file of the same command stays), and a
 * `scrubOnEnd` kind's body is emptied.
 */
export async function commandFilesEnded(
  store: SessionStore,
  kinds: MachineCommandKinds,
  rows: readonly MachineCommandRow[],
): Promise<void> {
  // By name: a `flow-end` file of the same command stays for the commands after it.
  const files = rows.flatMap((row) =>
    removedAtCommandEnd(kinds, row.kind).map((name) => ({ commandId: row.id, name })),
  )
  if (files.length > 0) {
    await deleteObjectsAfterCommit(store, await store.machineCommandFiles.deleteFiles(files))
  }
  for (const row of rows) {
    // Failed/cancelled/incomplete exports cannot leave readable partial work. A successful
    // flow-end file is kept for the next command; flow closure already fenced late writers.
    for (const [name, { numbered }] of Object.entries(kinds.get(row.kind)?.files?.out ?? {})) {
      if (numbered) continue
      const file = await store.machineCommandFiles.get(row.id, name)
      if (
        row.state !== 'succeeded' ||
        row.cancelRequested ||
        row.filesClosed ||
        file?.sha256 === null
      ) {
        await deleteObjectsAfterCommit(
          store,
          await store.machineCommandFiles.deleteFiles([{ commandId: row.id, name }]),
        )
      }
    }
    if (kinds.get(row.kind)?.scrubOnEnd) await store.machineCommands.scrubBody(row.id)
  }
}

/** The purge removed these ended commands: any file row still naming one goes too. */
export async function purgedCommandFiles(
  store: SessionStore,
  commandIds: readonly string[],
): Promise<void> {
  await deleteObjectsAfterCommit(
    store,
    await store.machineCommandFiles.deleteOfCommands(commandIds),
  )
}

/** The declared file `name` of `kind`, or `undefined`. */
export function declaredCommandFile(
  kinds: MachineCommandKinds,
  kind: MachineCommandKind | string,
  name: string,
): CommandFileDeclaration | undefined {
  return declarationOf(kinds.get(kind)?.files?.in, name)
}

/** Object address of one part, shared by writes, ranged reads and removal. */
export function commandFilePartKey(storageKey: string, part: number): string {
  return `${storageKey}/${String(part).padStart(8, '0')}`
}
