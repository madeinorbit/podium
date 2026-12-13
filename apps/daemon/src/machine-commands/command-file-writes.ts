/**
 * Running commands upload immutable 1 MiB parts, one acknowledgement before the next part.
 * Only the daemon keeps digests between frames, durably under its own state directory.
 * A saved path with identical digests resumes; new bytes use a new generation. The done
 * mark is fsynced before returning, so a kind's restart check can trust writtenFile().
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  type DaemonMessage,
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  MACHINE_COMMAND_FILE_MAX_BYTES,
  MACHINE_COMMAND_FILE_NAME,
  type MachineCommandFileWriteMessage,
  type MachineCommandFileWrittenMessage,
} from '@podium/protocol/daemon'
import { fsyncPathAsync } from '@podium/runtime/fsync'

export const MAX_WRITES = 2
export interface WrittenCommandFile {
  readonly generation: number
  /** SHA-256 of the concatenated binary part digests. */
  readonly digest: string
  readonly size: number
}
interface SavedWrite extends WrittenCommandFile {
  readonly partDigests: readonly string[]
  readonly path?: string
  readonly parts: number
}
export class CommandFileWriteError extends Error {
  override readonly name = 'CommandFileWriteError'
  constructor(readonly reason: string) {
    super(`the command file write failed: ${reason}`)
  }
}

export class CommandFileWriter {
  private readonly pending = new Map<
    string,
    {
      readonly request: MachineCommandFileWriteMessage
      readonly resolve: (answer: MachineCommandFileWrittenMessage) => void
    }
  >()
  private readonly queue: Array<() => void> = []
  private readonly names = new Set<string>()
  private writing = 0
  private inFlight: string | undefined

  constructor(
    private readonly deps: {
      readonly stateDir: string
      send(message: DaemonMessage): void
    },
  ) {}

  answer(message: MachineCommandFileWrittenMessage): void {
    if (message.requestId !== this.inFlight) return
    const pending = this.pending.get(message.requestId)
    if (!pending) return
    this.pending.delete(message.requestId)
    this.inFlight = undefined
    pending.resolve(message)
    queueMicrotask(() => this.pump())
  }

  linkUp(): void {
    const request =
      this.inFlight === undefined ? undefined : this.pending.get(this.inFlight)?.request
    if (request !== undefined) this.send(request)
  }

  /** The durable completeness mark; restart checks read this before declaring success. */
  async writtenFile(commandId: string, name: string): Promise<WrittenCommandFile | undefined> {
    const base = this.base(commandId, name)
    const mark = await this.load<WrittenCommandFile>(`${base}.done`)
    const state = await this.load<SavedWrite>(`${base}.json`)
    return mark?.generation === state?.generation && mark?.digest === state?.digest
      ? mark
      : undefined
  }

  async write(
    commandId: string,
    name: string,
    source: Uint8Array | { readonly path: string },
    signal: AbortSignal,
  ): Promise<WrittenCommandFile> {
    const base = this.base(commandId, name)
    if (this.names.has(base)) throw new CommandFileWriteError('already-writing')
    this.names.add(base)
    try {
      await this.slot(signal)
      try {
        return await this.upload(commandId, name, base, source, signal)
      } finally {
        this.writing--
        this.queue.shift()?.()
      }
    } finally {
      this.names.delete(base)
    }
  }

  private async upload(
    commandId: string,
    name: string,
    base: string,
    source: Uint8Array | { readonly path: string },
    signal: AbortSignal,
  ): Promise<WrittenCommandFile> {
    const path = 'path' in source ? resolve(source.path) : undefined
    const handle = path === undefined ? undefined : await open(path, 'r')
    const bytes = path === undefined ? Buffer.from(source as Uint8Array) : Buffer.alloc(0)
    try {
      const size = handle === undefined ? bytes.length : (await handle.stat()).size
      if (size > MACHINE_COMMAND_FILE_MAX_BYTES) throw new CommandFileWriteError('too-large')
      const partCount = Math.max(1, Math.ceil(size / MACHINE_COMMAND_FILE_CHUNK_BYTES))
      const partAt = async (part: number): Promise<Buffer> => {
        signal.throwIfAborted()
        const offset = part * MACHINE_COMMAND_FILE_CHUNK_BYTES
        const length = Math.min(MACHINE_COMMAND_FILE_CHUNK_BYTES, size - offset)
        if (handle === undefined) return bytes.subarray(offset, offset + length)
        const out = Buffer.alloc(length)
        let at = 0
        while (at < length) {
          const got = await handle.read(out, at, length - at, offset + at)
          if (got.bytesRead === 0) throw new CommandFileWriteError('file-changed')
          at += got.bytesRead
        }
        return out
      }
      const digests: string[] = []
      for (let part = 0; part < partCount; part++) digests.push(sha(await partAt(part)))
      const digest = sha(Buffer.concat(digests.map((d) => Buffer.from(d, 'hex'))))
      const done = await this.writtenFile(commandId, name)
      if (done?.digest === digest && done.size === size) return done
      const previous = await this.load<SavedWrite>(`${base}.json`)
      const continuing = path !== undefined && previous?.path === path && previous.digest === digest
      let state: SavedWrite = {
        generation: continuing ? previous.generation : (previous?.generation ?? 0) + 1,
        digest,
        size,
        partDigests: digests,
        ...(path === undefined ? {} : { path }),
        parts: continuing ? previous.parts : 0,
      }
      // Saving the generation before any send makes a lost first answer safe to retransmit.
      await this.save(`${base}.json`, state)
      await rm(`${base}.done`, { force: true })
      // Start at zero after a restart: the server's committed parts is the authority, including
      // the last part whose answer was lost. A preserved path reuses its saved generation.
      let part = 0
      let lastAcknowledged = false
      while (part < partCount) {
        const sentPart = part
        const data = await partAt(part)
        if (sha(data) !== digests[part]) throw new CommandFileWriteError('file-changed')
        const answer = await this.ask(
          {
            type: 'machineCommandFileWrite',
            requestId: randomUUID(),
            commandId,
            name,
            generation: state.generation,
            restart: part === 0,
            part,
            dataBase64: data.toString('base64'),
            partSha256: digests[part]!,
            last: part === partCount - 1,
            ...(part === partCount - 1 ? { fileSize: size } : {}),
          },
          signal,
        )
        if (!answer.ok) throw new CommandFileWriteError(answer.reason ?? 'refused')
        if (
          answer.generation !== state.generation ||
          answer.parts === undefined ||
          answer.parts > partCount ||
          answer.parts < 0 ||
          answer.parts === part
        ) {
          throw new CommandFileWriteError('bad-answer')
        }
        part = answer.parts
        lastAcknowledged = sentPart === partCount - 1
        state = { ...state, parts: part }
        await this.save(`${base}.json`, state)
      }
      // Even if a duplicate first part told us all parts exist, only an acknowledgement of
      // LAST proves completeness. Re-ask last; the server answers it without another PUT.
      if (!lastAcknowledged) {
        const last = partCount - 1
        const data = await partAt(last)
        const final = await this.ask(
          {
            type: 'machineCommandFileWrite',
            requestId: randomUUID(),
            commandId,
            name,
            generation: state.generation,
            restart: false,
            part: last,
            dataBase64: data.toString('base64'),
            partSha256: digests[last]!,
            last: true,
            fileSize: size,
          },
          signal,
        )
        if (!final.ok || final.generation !== state.generation || final.parts !== partCount) {
          throw new CommandFileWriteError(final.reason ?? 'bad-answer')
        }
      }
      const mark = { generation: state.generation, digest, size }
      await this.save(`${base}.done`, mark)
      return mark
    } finally {
      await handle?.close()
    }
  }

  private base(commandId: string, name: string): string {
    if (!MACHINE_COMMAND_FILE_NAME.test(name)) throw new CommandFileWriteError('bad-name')
    const component = (value: string): string =>
      encodeURIComponent(value)
        .replaceAll('.', '%2e')
        .replace(
          /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i,
          (reserved) => `%${reserved.charCodeAt(0).toString(16)}${reserved.slice(1)}`,
        )
    const encoded = component(commandId)
    return join(
      this.deps.stateDir,
      'command-files',
      // `#` cannot occur in an encoded id, so a long id cannot collide with a literal hash id.
      encoded.length > 200 ? `#${sha(Buffer.from(commandId))}` : encoded,
      component(name),
    )
  }

  private async load<T>(path: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async save(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(value))
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temp, path)
      await fsyncPathAsync(dirname(path))
    } finally {
      await rm(temp, { force: true })
    }
  }

  private ask(
    request: MachineCommandFileWriteMessage,
    signal: AbortSignal,
  ): Promise<MachineCommandFileWrittenMessage> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      const abort = (): void => {
        this.pending.delete(request.requestId)
        if (this.inFlight === request.requestId) this.inFlight = undefined
        reject(signal.reason)
        this.pump()
      }
      signal.addEventListener('abort', abort, { once: true })
      this.pending.set(request.requestId, {
        request,
        resolve: (answer) => {
          signal.removeEventListener('abort', abort)
          resolve(answer)
        },
      })
      this.pump()
    })
  }

  /** One part on the wire, even when two writes are active: other link traffic waits at most one. */
  private pump(): void {
    if (this.inFlight !== undefined) return
    const pending = this.pending.values().next().value
    if (pending === undefined) return
    this.inFlight = pending.request.requestId
    this.send(pending.request)
  }

  private send(request: MachineCommandFileWriteMessage): void {
    try {
      this.deps.send(request)
    } catch {
      /* Re-asked by the connection event. */
    }
  }

  private slot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (this.writing < MAX_WRITES) {
      this.writing++
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const take = (): void => {
        signal.removeEventListener('abort', abort)
        this.writing++
        resolve()
      }
      const abort = (): void => {
        const at = this.queue.indexOf(take)
        if (at >= 0) this.queue.splice(at, 1)
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      this.queue.push(take)
    })
  }
}

function sha(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
