/**
 * SAVING A FILE FROM THE EDITOR IS THE MACHINE COMMAND `file.write` (POD-8060).
 *
 * A person's save is a request for the kind (`effects.create` with the kind `file.write`; the
 * `files.write` route is an adapter over it, `trpc.ts`). The text is not in the body: the request
 * STAGES it as the command's file `text` in the workspace's file storage before its unit of work,
 * and the daemon reads it over its link while it runs the command
 * (`apps/daemon/src/machine-commands/file-write.ts`). The body says where and against what:
 * `{ sessionId?, cwd, repoRoot?, path, baseHash?, size }`.
 *
 * - TARGET (`about`): the session a session-addressed save names, else the machine.
 * - CHECKS, at creation, from rows (an api process holds no session object and no link): the
 *   session's owner, its `cwd` and `machine_id` from its row, and a session under an open handoff
 *   is refused `handoff-open`; for a root, the caller's use of the machine, the root's registered
 *   repository on that machine and the `.git` refusal. The daemon judges the resolved path again.
 * - RECHECK: the member who saves must still use the machine when it is handed over.
 * - ORDER: the partition is the file, so two saves of one file run in the order asked.
 * - TIME: a save waits for its machine at most 60 s (`startBy`; then `expired` by the worker's
 *   job). Once handed over, the daemon ends it after its own 120 s (`timed-out`). A person may
 *   "Stop waiting" while the machine is offline (the cancel rule `abandon`): the record ends
 *   `unknown`, `abandoned`, at once, and the text leaves the server.
 * - THE TEXT ON THE SERVER rests in the configured file storage until the save ends: seconds, at
 *   most a minute while the machine is offline, longer only while a handed-over save waits for a
 *   lost machine and nobody stopped waiting. A saved file may be a `.env`; encryption at rest is
 *   the configured storage's own. The rows go in the ending transaction (`removeAt:
 *   'command-end'`), the object after it.
 * - THE FEED never carries the text, nor the folders: path, size and base (`published-input.ts`).
 *
 * Registered at module load by an import every server role makes (`ledger-composition.ts`), so
 * the background worker's expiry and every other end find the kind and delete its files.
 */
import { createHash } from 'node:crypto'
import { FILE_CONTRACTS } from '@podium/commands'
import {
  asMachineId,
  asSessionId,
  type EffectTarget,
  type MachineId,
  resolveMachinePath,
} from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { commandReasonText, fileWriteStatus } from '@podium/protocol/command-status'
import {
  FILE_WRITE_MAX_BYTES,
  FILE_WRITE_TEXT_FILE,
  FileWriteCommandBody,
} from '@podium/protocol/daemon'
import type { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import { privateResourceAccess } from '../../private-resources'
import { inferRepoFromRoots } from '../../repo-registry'
import type { SessionStore } from '../../store'
import {
  type CommandRequestContext,
  defineCommandKind,
  type RequestedCommand,
} from '../machine-commands'
import { NO_TARGET } from '../sync-write/registry'
import { GIT_DIR_WRITE, writesIntoGitDir } from './git-dir'

export const FILE_WRITE_KIND = 'file.write' as const

/** A save that could not be handed over within this is stale: the editor has moved on. */
export const FILE_WRITE_START_BY_MS = 60_000

/** The longest partition; a longer file path is named by its hash. */
const PARTITION_MAX = 512

export type FileWriteInput = z.infer<(typeof FILE_CONTRACTS)['write']['input']>

/** The target an input addresses: today's `fileWriteTarget`. */
export function fileWriteTarget(input: FileWriteInput, machineId?: MachineId): EffectTarget {
  if ('sessionId' in input) return { kind: 'session', id: input.sessionId }
  const machine = input.machineId ?? machineId
  if (machine === undefined) throw new Error('a root-addressed save names its machine')
  return { kind: 'machine', id: machine }
}

/** Two saves of one file run in order; the partition is the file. */
export function fileWritePartition(absolutePath: string): string {
  const partition = `file:${absolutePath}`
  return partition.length <= PARTITION_MAX
    ? partition
    : `file:#${createHash('sha256').update(absolutePath).digest('hex')}`
}

const refused = (reason: 'refused' | 'handoff-open', message?: string): SyncSubmitRefusal => ({
  kind: 'conflict',
  message: message ?? commandReasonText(fileWriteStatus, reason) ?? reason,
})

/** The caller's private-class decisions over the rows. */
const accessOf = (principal: CommandPrincipal, context: CommandRequestContext) =>
  privateResourceAccess(
    {
      sessionOwnerUserId: async (sessionId) =>
        (await context.store.sessions.getSession(sessionId))?.ownerUserId,
      machines: context.services.machines,
    },
    principal,
  )

const textBytes = (input: FileWriteInput): Uint8Array => Buffer.from(input.content, 'utf8')

/** The command a save names, read from rows. */
async function buildSave(
  store: SessionStore,
  input: FileWriteInput,
  target: EffectTarget,
  size: number,
): Promise<RequestedCommand<FileWriteCommandBody> | SyncSubmitRefusal> {
  const base = input.baseHash ? { baseHash: input.baseHash } : {}
  if ('sessionId' in input) {
    if (target.kind !== 'session' || target.id !== input.sessionId) {
      return { kind: 'invalid', details: ['target'] }
    }
    const row = await store.sessions.getSession(asSessionId(input.sessionId))
    if (row === undefined) return { kind: 'target-not-found' }
    if (row.handoffTargetMachineId) return refused('handoff-open')
    const path = resolveMachinePath(row.cwd, input.path)
    return {
      machineId: row.machineId,
      partition: fileWritePartition(path),
      body: { sessionId: input.sessionId, cwd: row.cwd, path, size, ...base },
      startBy: Date.now() + FILE_WRITE_START_BY_MS,
    }
  }
  if (
    target.kind !== 'machine' ||
    (input.machineId !== undefined && input.machineId !== target.id)
  ) {
    return { kind: 'invalid', details: ['target'] }
  }
  const machineId = asMachineId(target.id)
  if (writesIntoGitDir(input.root, input.path)) {
    return refused('refused', GIT_DIR_WRITE)
  }
  const repoRoot = inferRepoFromRoots(await store.repos.listRepoPaths(machineId), input.root)
  if (repoRoot === undefined) return refused('refused', 'root is not a known repository path')
  const path = resolveMachinePath(input.root, input.path)
  return {
    machineId,
    partition: fileWritePartition(path),
    body: { cwd: input.root, repoRoot, path, size, ...base },
    startBy: Date.now() + FILE_WRITE_START_BY_MS,
  }
}

defineCommandKind<FileWriteCommandBody>({
  kind: FILE_WRITE_KIND,
  schema: FileWriteCommandBody,
  // The member who saves must still use the machine when the machine gets it.
  recheck: true,
  files: { in: { [FILE_WRITE_TEXT_FILE]: { maxBytes: FILE_WRITE_MAX_BYTES } } },
  status: {
    view: fileWriteStatus,
    about: (body, machineId): EffectTarget =>
      body.sessionId === undefined
        ? { kind: 'machine', id: machineId }
        : { kind: 'session', id: body.sessionId },
    request: {
      input: FILE_CONTRACTS.write.input,
      // The owner of the session, or a member who may use the machine: the old executor's check.
      allowed: async (target, principal, context) => {
        const access = accessOf(principal, context)
        if (target.kind === 'session') {
          return (await access.ownsSession(asSessionId(target.id))) ? NO_TARGET : undefined
        }
        if (target.kind === 'machine') {
          return (await access.mayReadMachineFiles(asMachineId(target.id))) ? NO_TARGET : undefined
        }
        return undefined
      },
      stage: (input: FileWriteInput): Readonly<Record<string, Uint8Array>> | SyncSubmitRefusal => {
        const bytes = textBytes(input)
        if (bytes.byteLength > FILE_WRITE_MAX_BYTES) {
          return {
            kind: 'invalid',
            details: ['input.content'],
            message: `A file of at most ${FILE_WRITE_MAX_BYTES / (1024 * 1024)} MiB can be saved.`,
          }
        }
        return { [FILE_WRITE_TEXT_FILE]: bytes }
      },
      build: async (input: FileWriteInput, target, _principal, context) => {
        const text = context.staged[FILE_WRITE_TEXT_FILE]
        if (text === undefined) throw new Error('file.write: the text was not staged')
        return await buildSave(context.store, input, target, text.size)
      },
    },
  },
})
