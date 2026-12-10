/**
 * A RUNNING COMMAND READS ITS FILES FROM THE SERVER (POD-8060).
 *
 * A machine command can name bytes too large for its row (a save's text). Its kind reads them
 * while it runs, chunk by chunk over the machine's link (`machineCommandFileRead`, answered by
 * `machineCommandFileData`), from whichever server process holds the link.
 *
 * - BOUNDS: at most {@link MAX_READS} reads at a time on this machine, and each read asks for its
 *   next chunk only once the previous one arrived, so a file transfer never holds up the other
 *   frames on the link (commands, reports, terminal output) by more than a chunk per read.
 * - CHECKS: every answer's `size` must be the first answer's, the bytes must add up to it, and
 *   the whole must hash to `sha256` when the server gives one.
 * - A READ ENDS: with the bytes; or REJECTS when the command's signal aborts (a cancel, a new
 *   epoch that dropped the command) or the server refuses (`command-ended`, `no-such-file`, ...).
 *   It never waits for ever on a command the server ended.
 * - LINK: an open chunk request is asked again after every reconnect, as the start material is
 *   (`session-start-material.ts`). Nothing about a file is saved here: a repeated run reads again.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import {
  type DaemonMessage,
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  type MachineCommandFileDataMessage,
  type MachineCommandFileReadMessage,
} from '@podium/protocol/daemon'

/** Reads at a time on this machine. */
export const MAX_READS = 2

/** The server would not give the file, or what it gave did not add up. */
export class CommandFileReadError extends Error {
  override readonly name = 'CommandFileReadError'
  constructor(
    /** The server's refusal (`command-ended`, `no-such-file`, ...), or what did not add up. */
    readonly reason: string,
    message: string,
  ) {
    super(message)
  }
}

interface Pending {
  readonly request: MachineCommandFileReadMessage
  readonly resolve: (answer: MachineCommandFileDataMessage) => void
}

export interface CommandFileReader {
  /** The whole file `name` of `commandId`. */
  read(commandId: string, name: string, signal: AbortSignal): Promise<Uint8Array>
  /** The file `name` of `commandId`, written to `handle` from its start; its size. */
  readTo(commandId: string, name: string, handle: FileHandle, signal: AbortSignal): Promise<number>
}

export class CommandFileClient implements CommandFileReader {
  private readonly pending = new Map<string, Pending>()
  private reading = 0
  private readonly queue: Array<() => void> = []

  constructor(
    private readonly deps: {
      /** Send a frame to the server; a frame the link cannot take is asked again at `linkUp`. */
      send(message: DaemonMessage): void
      newId?: () => string
      /** The chunk size asked for; the protocol's at most. */
      chunkBytes?: number
    },
  ) {}

  async read(commandId: string, name: string, signal: AbortSignal): Promise<Uint8Array> {
    const parts: Uint8Array[] = []
    const size = await this.chunks(commandId, name, signal, async (bytes) => {
      parts.push(bytes)
    })
    return Buffer.concat(parts, size)
  }

  async readTo(
    commandId: string,
    name: string,
    handle: FileHandle,
    signal: AbortSignal,
  ): Promise<number> {
    let at = 0
    return await this.chunks(commandId, name, signal, async (bytes) => {
      let written = 0
      while (written < bytes.byteLength) {
        const { bytesWritten } = await handle.write(
          bytes,
          written,
          bytes.byteLength - written,
          at + written,
        )
        written += bytesWritten
      }
      at += bytes.byteLength
    })
  }

  /** The server's answer. One for no open request is dropped. */
  answer(message: MachineCommandFileDataMessage): void {
    const waiting = this.pending.get(message.requestId)
    if (!waiting) return
    this.pending.delete(message.requestId)
    waiting.resolve(message)
  }

  /** A new link: ask every open chunk request again. */
  linkUp(): void {
    for (const { request } of this.pending.values()) this.send(request)
  }

  /** Chunk requests waiting for an answer. */
  get waiting(): number {
    return this.pending.size
  }

  /** Reads going on now. */
  get active(): number {
    return this.reading
  }

  /** Read every chunk in order into `sink`; the file's size. */
  private async chunks(
    commandId: string,
    name: string,
    signal: AbortSignal,
    sink: (bytes: Uint8Array) => Promise<void>,
  ): Promise<number> {
    await this.slot(signal)
    try {
      const chunk = Math.min(
        this.deps.chunkBytes ?? MACHINE_COMMAND_FILE_CHUNK_BYTES,
        MACHINE_COMMAND_FILE_CHUNK_BYTES,
      )
      const hash = createHash('sha256')
      const partsHash = createHash('sha256')
      let partHash = createHash('sha256')
      let partBytes = 0
      let size: number | undefined
      let sha256: string | undefined
      let offset = 0
      do {
        const answer = await this.ask({ commandId, name, offset, length: chunk }, signal)
        if (!answer.ok) {
          const reason = answer.reason ?? 'refused'
          throw new CommandFileReadError(reason, `the server refused the file '${name}': ${reason}`)
        }
        if (answer.size === undefined || answer.dataBase64 === undefined) {
          throw new CommandFileReadError(
            'bad-answer',
            `the server's answer for '${name}' is incomplete`,
          )
        }
        if (size === undefined) {
          size = answer.size
          sha256 = answer.sha256
        } else if (answer.size !== size) {
          throw new CommandFileReadError(
            'size-changed',
            `the file '${name}' changed size while read`,
          )
        }
        const bytes = Buffer.from(answer.dataBase64, 'base64')
        if (bytes.byteLength === 0 && offset < size) {
          throw new CommandFileReadError(
            'short',
            `the file '${name}' ended at ${offset} of ${size}`,
          )
        }
        if (offset + bytes.byteLength > size) {
          throw new CommandFileReadError('long', `the file '${name}' is longer than ${size}`)
        }
        hash.update(bytes)
        // Written files use a hash of fixed-size part digests. Staged/resolved files keep
        // their ordinary byte hash, with no change to the read frames or their chunk sizes.
        let at = 0
        while (at < bytes.length) {
          const take = Math.min(bytes.length - at, MACHINE_COMMAND_FILE_CHUNK_BYTES - partBytes)
          partHash.update(bytes.subarray(at, at + take))
          partBytes += take
          at += take
          if (partBytes === MACHINE_COMMAND_FILE_CHUNK_BYTES) {
            partsHash.update(partHash.digest())
            partHash = createHash('sha256')
            partBytes = 0
          }
        }
        await sink(bytes)
        offset += bytes.byteLength
      } while (offset < size)
      if (partBytes > 0 || size === 0) partsHash.update(partHash.digest())
      if (
        sha256 !== undefined &&
        hash.digest('hex') !== sha256 &&
        partsHash.digest('hex') !== sha256
      ) {
        throw new CommandFileReadError(
          'hash-mismatch',
          `the file '${name}' does not match its hash`,
        )
      }
      return size
    } finally {
      this.release()
    }
  }

  /** One chunk request, answered or rejected; never held after the signal aborts. */
  private ask(
    input: { commandId: string; name: string; offset: number; length: number },
    signal: AbortSignal,
  ): Promise<MachineCommandFileDataMessage> {
    const requestId = (this.deps.newId ?? randomUUID)()
    const request: MachineCommandFileReadMessage = {
      type: 'machineCommandFileRead',
      requestId,
      ...input,
    }
    return new Promise<MachineCommandFileDataMessage>((resolve, reject) => {
      if (signal.aborted) {
        reject(aborted(signal))
        return
      }
      const onAbort = (): void => {
        this.pending.delete(requestId)
        reject(aborted(signal))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, {
        request,
        resolve: (answer) => {
          signal.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      })
      this.send(request)
    })
  }

  /** Wait for one of the {@link MAX_READS} slots. */
  private slot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(aborted(signal))
    if (this.reading < MAX_READS) {
      this.reading++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const take = (): void => {
        signal.removeEventListener('abort', onAbort)
        this.reading++
        resolve()
      }
      const onAbort = (): void => {
        const at = this.queue.indexOf(take)
        if (at >= 0) this.queue.splice(at, 1)
        reject(aborted(signal))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.queue.push(take)
    })
  }

  private release(): void {
    this.reading--
    this.queue.shift()?.()
  }

  private send(request: MachineCommandFileReadMessage): void {
    try {
      this.deps.send(request)
    } catch {
      // No link: asked again after the next connect.
    }
  }
}

function aborted(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error('the command was stopped')
}
