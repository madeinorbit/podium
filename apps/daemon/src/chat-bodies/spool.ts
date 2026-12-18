/**
 * THE BODIES WAITING FOR UPLOAD (POD-9059): files in the daemon's state folder. Long tool
 * outputs and images (POD-9064) alike.
 *
 * One body is two files in one folder: `<name>.body`, the stored bytes, and `<name>.json`, what
 * the upload needs (session, SHA-256, size, media type, when it came). `<name>` is the session's
 * encoded id and the SHA-256, so the same body of the same session is one entry. The meta file is
 * written last (by a rename), so an entry without one is a write that did not finish and is
 * removed when the folder is read. They survive a restart: the uploader reads the folder again.
 *
 * AT MOST {@link CHAT_BODY_SPOOL_MAX_BYTES} wait. Past that the oldest body's bytes are dropped
 * and its entry becomes a LOST report (`lost: 'dropped'`, no `.body`), which the uploader sends
 * so readers learn the body will not come.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { ChatBodyLostReason } from '@podium/protocol'

const log = createLogger('daemon:chat-bodies')

/** The most body bytes that wait for upload. */
export const CHAT_BODY_SPOOL_MAX_BYTES = 2 * 1024 * 1024 * 1024

export interface ChatBodyEntry {
  readonly sessionId: SessionId
  readonly sha256: string
  /** Size of the stored body. */
  readonly bytes: number
  readonly mediaType: string
  /** Epoch ms the body came; the oldest is dropped first and sent first. */
  readonly addedAt: number
  /** The body will not come: its bytes are gone, the report waits. */
  readonly lost?: ChatBodyLostReason
  /** An image (POD-9064): the uploader makes and sends its preview first. `previewOnly`: the
   *  image is larger than the server keeps; its bytes wait only until the preview is made. */
  readonly image?: { readonly previewOnly?: boolean }
}

export class ChatBodySpool {
  private entries: Map<string, ChatBodyEntry> | undefined
  private waitingBytes = 0
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly root: string,
    private readonly options: { maxBytes?: number; now?: () => number } = {},
  ) {}

  /** A body came; called after {@link add}. */
  onAdd(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** A fresh file name in the folder for a body being written. */
  scratchPath(): string {
    this.load()
    return join(this.root, `.write-${process.pid}-${Math.random().toString(36).slice(2)}`)
  }

  /** Whether the body of this session is waiting (or reported lost and waiting to say so). */
  has(sessionId: SessionId, sha256: string): boolean {
    return this.load().has(nameOf(sessionId, sha256))
  }

  /**
   * Take the body written at `scratch` as the entry `meta`. A body already waiting under the
   * same name stays as it is and the scratch file goes. Drops the oldest bodies past the limit.
   */
  add(scratch: string, meta: Omit<ChatBodyEntry, 'addedAt' | 'lost'>): void {
    const entries = this.load()
    const name = nameOf(meta.sessionId, meta.sha256)
    if (entries.has(name)) {
      rmSync(scratch, { force: true })
      return
    }
    const entry: ChatBodyEntry = { ...meta, addedAt: (this.options.now ?? Date.now)() }
    renameSync(scratch, join(this.root, `${name}.body`))
    writeMeta(this.root, name, entry)
    entries.set(name, entry)
    this.waitingBytes += entry.bytes
    this.trim()
    for (const listener of this.listeners) listener()
  }

  /** Every waiting entry, oldest first. */
  list(): ChatBodyEntry[] {
    return [...this.load().values()].sort((a, b) => a.addedAt - b.addedAt)
  }

  /** `length` bytes of a waiting body from `offset`; undefined when its file is gone. */
  read(entry: ChatBodyEntry, offset: number, length: number): Uint8Array<ArrayBuffer> | undefined {
    const path = join(this.root, `${nameOf(entry.sessionId, entry.sha256)}.body`)
    let fd: number
    try {
      fd = openSync(path, 'r')
    } catch {
      return undefined
    }
    try {
      const out = new Uint8Array(length)
      let got = 0
      while (got < length) {
        const n = readSync(fd, out, got, length - got, offset + got)
        if (n === 0) break
        got += n
      }
      return got === length ? out : undefined
    } finally {
      closeSync(fd)
    }
  }

  /** The file holding a waiting body's bytes (it may be gone). */
  bodyPath(entry: Pick<ChatBodyEntry, 'sessionId' | 'sha256'>): string {
    return join(this.root, `${nameOf(entry.sessionId, entry.sha256)}.body`)
  }

  /** The entry is done with: its files go. */
  remove(entry: Pick<ChatBodyEntry, 'sessionId' | 'sha256'>): void {
    const entries = this.load()
    const name = nameOf(entry.sessionId, entry.sha256)
    const held = entries.get(name)
    entries.delete(name)
    if (held && !held.lost) this.waitingBytes -= held.bytes
    rmSync(join(this.root, `${name}.body`), { force: true })
    rmSync(join(this.root, `${name}.json`), { force: true })
  }

  /** Bytes of bodies waiting. */
  get bytes(): number {
    this.load()
    return this.waitingBytes
  }

  private trim(): void {
    const max = this.options.maxBytes ?? CHAT_BODY_SPOOL_MAX_BYTES
    if (this.waitingBytes <= max) return
    for (const entry of this.list()) {
      if (this.waitingBytes <= max) return
      if (entry.lost) continue
      const name = nameOf(entry.sessionId, entry.sha256)
      rmSync(join(this.root, `${name}.body`), { force: true })
      const lost: ChatBodyEntry = { ...entry, bytes: 0, lost: 'dropped' }
      writeMeta(this.root, name, lost)
      this.load().set(name, lost)
      this.waitingBytes -= entry.bytes
      log.warn('a tool output body was dropped: too many bodies wait for upload', {
        sessionId: entry.sessionId,
        bytes: entry.bytes,
      })
    }
  }

  private load(): Map<string, ChatBodyEntry> {
    if (this.entries) return this.entries
    mkdirSync(this.root, { recursive: true })
    const entries = new Map<string, ChatBodyEntry>()
    let bytes = 0
    const files = readdirSync(this.root)
    for (const file of files) {
      const path = join(this.root, file)
      if (file.startsWith('.write-')) {
        rmSync(path, { force: true })
        continue
      }
      if (!file.endsWith('.json')) continue
      const name = file.slice(0, -'.json'.length)
      try {
        const entry = JSON.parse(readFileSync(path, 'utf8')) as ChatBodyEntry
        if (!entry.lost && !existsSync(join(this.root, `${name}.body`))) {
          rmSync(path, { force: true })
          continue
        }
        entries.set(name, entry)
        if (!entry.lost) bytes += entry.bytes
      } catch {
        rmSync(path, { force: true })
      }
    }
    // A body whose meta never landed: the write did not finish.
    for (const file of files) {
      if (!file.endsWith('.body')) continue
      if (!entries.has(file.slice(0, -'.body'.length)))
        rmSync(join(this.root, file), { force: true })
    }
    this.entries = entries
    this.waitingBytes = bytes
    this.trim()
    return entries
  }
}

function nameOf(sessionId: SessionId, sha256: string): string {
  return `${encodeURIComponent(sessionId)}.${sha256}`
}

function writeMeta(root: string, name: string, entry: ChatBodyEntry): void {
  const scratch = join(root, `.write-meta-${process.pid}-${Math.random().toString(36).slice(2)}`)
  writeFileSync(scratch, JSON.stringify(entry))
  renameSync(scratch, join(root, `${name}.json`))
}
