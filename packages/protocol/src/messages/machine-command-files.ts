/**
 * COMMAND FILES ON THE WIRE (POD-8060): the bytes a machine command names, read by the daemon
 * while the command runs.
 *
 * A machine command's row holds at most 64 KB of JSON. A command that carries more (the text of a
 * saved file) names a file instead, and the daemon reads it over its link while the command runs,
 * a chunk at a time:
 *
 * - daemon → server `machineCommandFileRead`: `length` bytes of the file `name` of the command
 *   `commandId`, from `offset`. The machine is the link's, never the frame's.
 * - server → daemon `machineCommandFileData`: the bytes (`dataBase64`), the file's whole `size`
 *   and, when the server knows it, its `sha256`; or a refusal with a {@link
 *   MachineCommandFileRefusal}.
 *
 * The daemon asks for one chunk at a time and sends the next ask only once the previous chunk
 * arrived, so other frames of the link pass between two chunks. A read the link lost is asked
 * again after the next connect; the server keeps nothing between two frames. There is no
 * capability: a daemon that does not know a kind that reads a file refuses the command as it
 * refuses every unknown kind.
 */
import { z } from 'zod'

/** The most bytes one `machineCommandFileData` carries. */
export const MACHINE_COMMAND_FILE_CHUNK_BYTES = 1024 * 1024

/** The largest file a command may name: a larger one goes another way (a web route). */
export const MACHINE_COMMAND_FILE_MAX_BYTES = 64 * 1024 * 1024

/** A command file's name: what the kind declares. */
export const MACHINE_COMMAND_FILE_NAME = /^[a-z0-9.-]{1,64}$/

/**
 * Why a read was refused:
 * - `no-such-file`: the command names no such file (its rows are gone, or it never had one);
 * - `not-yours`: the command is another machine's;
 * - `not-declared`: the command's kind declares no file of this name;
 * - `command-ended`: the command was never handed over, or it has ended.
 */
export const MACHINE_COMMAND_FILE_REFUSALS = [
  'no-such-file',
  'not-yours',
  'not-declared',
  'command-ended',
] as const
export type MachineCommandFileRefusal = (typeof MACHINE_COMMAND_FILE_REFUSALS)[number]

const RequestId = z.string().min(1).max(128)

/** daemon → server: read part of a command's file. */
export const MachineCommandFileReadMessage = z.object({
  type: z.literal('machineCommandFileRead'),
  requestId: RequestId,
  commandId: z.string().min(1).max(512),
  name: z.string().regex(MACHINE_COMMAND_FILE_NAME),
  offset: z.number().int().nonnegative().max(MACHINE_COMMAND_FILE_MAX_BYTES),
  length: z.number().int().positive().max(MACHINE_COMMAND_FILE_CHUNK_BYTES),
})
export type MachineCommandFileReadMessage = z.infer<typeof MachineCommandFileReadMessage>

/**
 * server → daemon: the bytes asked for, or why not. On the wire one object, because the control
 * union is discriminated by `type`: `ok: true` carries `size`, `dataBase64` and maybe `sha256`;
 * `ok: false` carries `reason`. A frame of neither shape is read as a refusal (`no-such-file`).
 */
export const MachineCommandFileDataMessage = z.object({
  type: z.literal('machineCommandFileData'),
  requestId: RequestId,
  ok: z.boolean(),
  /** The whole file's size in bytes. */
  size: z.number().int().nonnegative().max(MACHINE_COMMAND_FILE_MAX_BYTES).optional(),
  /** The whole file's SHA-256, hex, when the server knows it. */
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** The bytes from the asked offset, at most the asked length; empty at the end. */
  dataBase64: z.string().optional(),
  reason: z.enum(MACHINE_COMMAND_FILE_REFUSALS).optional(),
})
export type MachineCommandFileDataMessage = z.infer<typeof MachineCommandFileDataMessage>

export const MACHINE_COMMAND_FILE_WRITE_REFUSALS = [
  'not-yours',
  'not-declared',
  'command-ended',
  'cancel-requested',
  'too-large',
  'bad-part',
  'stale-generation',
] as const
export type MachineCommandFileWriteRefusal = (typeof MACHINE_COMMAND_FILE_WRITE_REFUSALS)[number]

/** A generation is saved by the daemon BEFORE its first send; retries name that same run. */
export const MachineCommandFileWriteMessage = z.object({
  type: z.literal('machineCommandFileWrite'),
  requestId: RequestId,
  commandId: z.string().min(1).max(512),
  name: z.string().regex(MACHINE_COMMAND_FILE_NAME),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  restart: z.boolean(),
  part: z.number().int().nonnegative().max(64),
  dataBase64: z.string().max(4 * Math.ceil(MACHINE_COMMAND_FILE_CHUNK_BYTES / 3)),
  partSha256: z.string().regex(/^[0-9a-f]{64}$/),
  last: z.boolean(),
  fileSize: z.number().int().nonnegative().optional(),
})
export type MachineCommandFileWriteMessage = z.infer<typeof MachineCommandFileWriteMessage>

/** Like the read answer, one object so `type` discriminates the control union. */
export const MachineCommandFileWrittenMessage = z.object({
  type: z.literal('machineCommandFileWritten'),
  requestId: RequestId,
  ok: z.boolean(),
  generation: z.number().int().positive().optional(),
  parts: z.number().int().nonnegative().max(64).optional(),
  reason: z.enum(MACHINE_COMMAND_FILE_WRITE_REFUSALS).optional(),
})
export type MachineCommandFileWrittenMessage = z.infer<typeof MachineCommandFileWrittenMessage>
