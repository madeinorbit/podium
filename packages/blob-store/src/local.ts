/**
 * The local-disk adapter [POD-6963 design 2.1 and 2.2].
 *
 * Workspace `local` maps a key to the same relative path under the state
 * directory, so today's files stay where they are; every other workspace id is
 * refused, because a self-hosted install has one workspace and a second id can
 * only be a bug.
 *
 * - **Atomic replace.** A put writes `.tmp-<uuid>` in the target directory and
 *   renames it over the key, so a reader sees the old bytes or the new ones.
 *   `durable` (default true) fsyncs the file before the rename and the
 *   directory after it; a `durable` delete fsyncs the directory after the unlink.
 * - **Delete** removes the directories it leaves empty, up to but never including the
 *   top-level root the key lives under (`artifacts`, `transcripts`, …), so a prefix delete
 *   leaves no empty tree behind. A put whose directory such a delete removed under it makes
 *   the directory again.
 * - **Conditional writes, between processes.** Several server processes of one
 *   installation (api, machine, Sync, background worker; on Windows too) may
 *   share one state directory on one host and one local file system mount. The
 *   etag is the file's inode, size and modification time; a replace always makes
 *   a new inode, so every put changes it.
 *   - "Write only if absent" is one system call: `link(temp, path)` fails with
 *     `EEXIST` when the name exists, atomically between processes. A one-time
 *     probe per state directory finds a file system without hard links (FAT,
 *     exFAT, some FUSE mounts); there it takes the lock file below instead.
 *   - "Write only if unchanged", an unconditional put, a copy and a delete take
 *     the key's LOCK FILE, `<dir>/.tmp-lock-<hash of the key's last segment>`,
 *     made with exclusive create and holding a random token. Under it: stat,
 *     compare, re-read the token, rename (or unlink); then re-read the token
 *     and unlink only our own lock. A lock is waited for (20 ms steps, at most
 *     {@link LOCAL_LOCK_WAIT_MS}, then {@link BlobBusy}). A lock older than
 *     {@link LOCAL_LOCK_STALE_MS} by its file's mtime is a crashed holder's: it
 *     is taken over by renaming it away and checking that the renamed file is
 *     the one judged stale (token, inode and mtime); a live lock that took its
 *     place is put back.
 *   - The window that is left: a holder that stalls between its token re-read
 *     and its rename for longer than the stale limit can rename after a new
 *     holder took the lock over. That needs a stall of more than 60 s inside two
 *     system calls.
 *   - Windows (NTFS): every handle is closed before another process must rename
 *     or unlink the file; `EPERM`, `EACCES` and `EBUSY` from a lock, a rename or
 *     an unlink mean "busy" (a reader, a scanner, a delete-pending name) and are
 *     waited for inside the same budget, never read as "absent" or "stale".
 *   - The limit: hard links and exclusive create must be atomic, which local
 *     file systems are (ext4, xfs, btrfs, APFS, NTFS) and network mounts (NFS,
 *     SMB) may not be. Use object storage there.
 * - **For authors.** The database cannot guard a file. Use `put(key, bytes,
 *   { ifAbsent: true })` or `{ ifMatch: etag }` and handle
 *   {@link BlobConditionFailed}; never "check, then write" in your own code, and
 *   never hold a database transaction open across storage I/O.
 * - **Reads.** `get` opens the file once and streams from that descriptor, so a
 *   replace during the read cannot mix bytes. The caller must read the body to
 *   the end or cancel it; either closes the descriptor.
 * - **List** walks the directory tree in key-byte order and skips anything that
 *   is not a valid key segment: in-flight temp files, stray files, symlinks.
 *   Resumed pages reuse the active walk's sorted sibling snapshots; a fresh
 *   pass reads the directories again. File size and age are read at each yield.
 * - **Temp files** left by a crash are removed by
 *   {@link LocalBlobStorage.removeLeftoverTempFiles} once they are older than
 *   {@link LOCAL_TEMP_MAX_AGE_MS}, an age no living put reaches, so another
 *   process's put in progress keeps its file; lock files older than the stale
 *   limit go through the take-over, never a blind unlink.
 * - **Fence.** With a {@link PortableStateWriteFence}, every write (put, copy,
 *   delete, each temp file removal) runs inside `fence.runWriter`.
 */

import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats, Dirent } from 'node:fs'
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { WorkspaceId } from '@podium/model'
import { bodyChunks, KeyedMutex } from './internal'
import { type BlobKey, blobKey, isKeySegment, TEMP_PREFIX } from './key'
import {
  type BlobBody,
  BlobBusy,
  BlobConditionFailed,
  type BlobCopyOptions,
  type BlobDeleteOptions,
  type BlobGetResult,
  type BlobHead,
  type BlobListEntry,
  type BlobListOptions,
  BlobNotFound,
  type BlobPutOptions,
  type BlobRange,
  type BlobStorage,
  type BlobStore,
  clipRange,
  type PortableStateWriteFence,
} from './types'

/** The key roots of design 2.2 that hold blob-store files under the state directory. */
export const DEFAULT_LOCAL_BLOB_ROOTS: readonly string[] = [
  'artifacts',
  // A quiet session's conversation items, packed (POD-9058).
  'chat',
  // Long tool outputs, stored whole apart from their items (POD-9059).
  'chat-bodies',
  'pending-uploads',
  'transcripts',
]

const TEMP_FILE = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** A key's lock file: {@link TEMP_PREFIX}, so `list` skips it and the cleanup knows it. */
const LOCK_PREFIX = `${TEMP_PREFIX}lock-`
const LOCK_FILE = /^\.tmp-lock-[0-9a-f]{32}$/
/** A lock file older than this (by its mtime) belongs to a crashed holder. */
export const LOCAL_LOCK_STALE_MS = 60_000
/** How long one write waits for a key's lock, or for a busy file on Windows, before {@link BlobBusy}. */
export const LOCAL_LOCK_WAIT_MS = 5_000
/** A temp file older than this is a crashed put's: no living put takes a day. */
export const LOCAL_TEMP_MAX_AGE_MS = 24 * 60 * 60_000
const LOCK_POLL_MS = 20
/** Windows reports a file another handle holds (or a delete-pending name) with these. */
const WINDOWS_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const READ_CHUNK = 64 * 1024
const PAUSED_LIST_LIMIT = 4
const PAUSED_LIST_IDLE_MS = 5 * 60_000

interface PausedList {
  after: BlobKey
  walk: AsyncGenerator<BlobListEntry, void>
  expiry: ReturnType<typeof setTimeout>
}

/** When a sweep of leftover temp files stops. */
export interface LeftoverTempFileOptions {
  /** Stops the walk; files already removed stay removed. */
  signal?: AbortSignal
}

/** The named steps of a write a test can pause or crash at. */
export type LocalWriteStep =
  /** The temp file is complete and closed; no lock is taken yet. */
  | 'temp-written'
  /** The key's lock file is ours; nothing is renamed yet. */
  | 'locked'
  /** `link(temp, path)` placed the object; the temp name is not removed yet. */
  | 'linked'
  /** A take-over read the stale lock's token and has not renamed it yet. */
  | 'takeover-read'

export interface LocalBlobStorageOptions {
  /** The server's state directory; its one workspace's keys resolve under it. */
  stateDir: string
  /** Wraps every write; the server passes its `PortableStateFence`. */
  fence?: PortableStateWriteFence
  /** The top-level directories the boot temp cleanup walks (default {@link DEFAULT_LOCAL_BLOB_ROOTS}). */
  roots?: readonly string[]
  /** Tests only: the stale limit of a lock file (default {@link LOCAL_LOCK_STALE_MS}). */
  lockStaleMs?: number
  /** Tests only: the wait for a lock (default {@link LOCAL_LOCK_WAIT_MS}). */
  lockWaitMs?: number
  /** Tests only: the age at which the cleanup removes a temp file (default {@link LOCAL_TEMP_MAX_AGE_MS}). */
  tempMaxAgeMs?: number
  /** Tests only: the hard-link probe's answer, instead of probing the file system. */
  hardLinks?: boolean
  /** Tests only: called at each {@link LocalWriteStep}. */
  onStep?: (step: LocalWriteStep, key: BlobKey) => void | Promise<void>
}

/** The tuning a {@link LocalBlobStore} runs with. */
interface LockTuning {
  staleMs: number
  waitMs: number
  tempMaxAgeMs: number
  hardLinks: boolean | undefined
  onStep: ((step: LocalWriteStep, key: BlobKey) => void | Promise<void>) | undefined
}

interface WriteConditions {
  ifAbsent?: true
  ifMatch?: string
  durable: boolean
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined
}

/** A path that does not resolve to a readable file: absent, or a component is not a directory. */
function isMissing(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Windows only: another handle holds the file in a conflicting way, or its name
 * is delete-pending. Wait and try again; never read it as "absent" or "stale".
 */
function isBusy(error: unknown): boolean {
  return process.platform === 'win32' && WINDOWS_BUSY.has(errorCode(error) ?? '')
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function statOrUndefined(path: string): Promise<BigIntStats | undefined> {
  try {
    return await stat(path, { bigint: true })
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/** Milliseconds since the file at `path` was last modified; undefined when it is gone. */
async function ageOf(path: string): Promise<number | undefined> {
  const stats = await statOrUndefined(path)
  return stats === undefined ? undefined : Date.now() - Number(stats.mtimeMs)
}

/**
 * The token of the lock file at `path` (its first line; empty for a lock just
 * created and not yet written), or undefined when it is gone. Opens, reads and
 * closes at once: an open handle would block another process's rename on NTFS.
 */
async function readLockToken(path: string): Promise<string | undefined> {
  try {
    const content = await readFile(path, 'utf8')
    return content.split('\n', 1)[0] ?? ''
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/**
 * Whether this file system has hard links with an atomic "exists" refusal:
 * two temp files, `link` onto the second must fail with `EEXIST`, `link` onto
 * a new name must succeed. All three names are removed. Any other answer means
 * "no hard links", and the lock file guards `ifAbsent` instead.
 */
async function probeHardLinks(dir: string): Promise<boolean> {
  const [a, b, c] = [0, 1, 2].map(() => join(dir, `${TEMP_PREFIX}${randomUUID()}`)) as [
    string,
    string,
    string,
  ]
  try {
    await (await open(a, 'wx')).close()
    await (await open(b, 'wx')).close()
    try {
      await link(a, b)
      return false
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return false
    }
    try {
      await link(a, c)
    } catch {
      return false
    }
    return (await stat(c)).isFile()
  } finally {
    for (const path of [a, b, c]) await rm(path, { force: true }).catch(() => {})
  }
}

export function localEtag(stats: BigIntStats): string {
  return `${stats.ino.toString(36)}-${stats.size.toString(36)}-${stats.mtimeNs.toString(36)}`
}

function headOf(stats: BigIntStats): BlobHead {
  return { size: Number(stats.size), etag: localEtag(stats) }
}

async function fsyncDirectory(dir: string): Promise<void> {
  // Windows cannot open a directory for fsync; its rename is already durable
  // enough for the desktop install, and there is no other way to ask.
  if (process.platform === 'win32') return
  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function fileStream(handle: FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
  let position = start
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await handle.close()
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      if (position >= end) {
        await close()
        controller.close()
      }
    },
    async pull(controller) {
      try {
        const want = Math.min(READ_CHUNK, end - position)
        const buffer = new Uint8Array(want)
        const { bytesRead } = await handle.read(buffer, 0, want, position)
        if (bytesRead > 0) {
          position += bytesRead
          controller.enqueue(bytesRead === want ? buffer : buffer.subarray(0, bytesRead))
        }
        // A short read past the end means the file shrank under an
        // out-of-band writer; end the body there rather than loop.
        if (bytesRead === 0 || position >= end) {
          await close()
          controller.close()
        }
      } catch (error) {
        await close().catch(() => {})
        controller.error(error)
      }
    },
    async cancel() {
      await close()
    },
  })
}

class LocalBlobStore implements BlobStore {
  readonly conditionalWrites = true
  /**
   * A queue in front of the lock file, not the guard: puts and deletes of one
   * key in this process wait here and then take the key's lock file one after
   * the other, instead of polling it and running into {@link BlobBusy}. What
   * makes the result right between processes is the lock file and `link`.
   */
  private readonly mutex = new KeyedMutex()
  /** The hard-link probe's answer for this state directory: a fact about the file system. */
  private hardLinkSupport: Promise<boolean> | undefined
  /**
   * At most four paged passes, keyed by prefix. Only the active traversal path
   * retains sibling names, never file metadata or completed subtrees. Abandoned
   * walks expire after five idle minutes; a cache miss resumes by key as usual.
   * Directory membership is a snapshot until the next fresh pass, just as it
   * is while consuming one unpaged walk. Missing files are skipped on stat.
   */
  private readonly pausedLists = new Map<string, PausedList>()

  constructor(
    private readonly stateDir: string,
    private readonly fence: PortableStateWriteFence | undefined,
    private readonly tuning: LockTuning,
    private readonly roots: readonly string[],
  ) {
    if (tuning.hardLinks !== undefined) this.hardLinkSupport = Promise.resolve(tuning.hardLinks)
  }

  async put(key: BlobKey, body: BlobBody, opts: BlobPutOptions = {}): Promise<BlobHead> {
    const valid = blobKey(key)
    return this.write(() =>
      this.writeObject(
        valid,
        async (handle) => {
          for await (const chunk of bodyChunks(body)) await writeAll(handle, chunk)
        },
        {
          ...(opts.ifAbsent ? { ifAbsent: true as const } : {}),
          ...(opts.ifMatch !== undefined ? { ifMatch: opts.ifMatch } : {}),
          durable: opts.durable ?? true,
        },
      ),
    )
  }

  async get(key: BlobKey, range?: BlobRange): Promise<BlobGetResult | undefined> {
    const handle = await this.openFile(blobKey(key))
    if (handle === undefined) return undefined
    try {
      const stats = await handle.stat({ bigint: true })
      if (!stats.isFile()) {
        await handle.close()
        return undefined
      }
      const head = headOf(stats)
      const { start, end } = clipRange(head.size, range)
      return { ...head, body: fileStream(handle, start, end) }
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
  }

  async head(key: BlobKey): Promise<BlobHead | undefined> {
    const stats = await this.statFile(this.path(blobKey(key)))
    return stats === undefined ? undefined : headOf(stats)
  }

  async delete(key: BlobKey, opts: BlobDeleteOptions = {}): Promise<void> {
    const valid = blobKey(key)
    return this.write(() =>
      this.mutex.run(valid, async () => {
        const path = this.path(valid)
        const deadline = Date.now() + this.tuning.waitMs
        // The lock, like a put's: an unlocked unlink between an `ifMatch` put's
        // compare and its rename would let both succeed and leave the object.
        const unlinked = await this.underLock(valid, deadline, false, async (stillOurs) => {
          await stillOurs()
          return await this.retryBusy(valid, deadline, async () => {
            try {
              await unlink(path)
              return true
            } catch (error) {
              if (isMissing(error)) return false
              throw error
            }
          })
        })
        // No directory (nothing to lock) or no file: the key is absent already.
        if (unlinked !== true) return
        // After the lock is gone, so the directory can be empty.
        const kept = await this.removeEmptyParents(valid)
        if (opts.durable ?? true) await fsyncDirectory(kept)
      }),
    )
  }

  async *list(prefix?: BlobKey, options: BlobListOptions = {}): AsyncIterable<BlobListEntry> {
    let remaining = options.limit ?? Number.POSITIVE_INFINITY
    if (remaining <= 0) return
    const valid = prefix === undefined ? '' : blobKey(prefix)
    // Take the walk out while it is in use: concurrent readers never advance
    // the same generator, even if they request the same prefix and cursor.
    const paused = this.takeList(valid)
    const walk =
      paused !== undefined && paused.after === options.after
        ? paused.walk
        : prefix === undefined
          ? this.walkWorkspace(options.after)
          : this.walk(valid, this.path(blobKey(valid)), options.after)
    if (paused !== undefined && walk !== paused.walk) await paused.walk.return(undefined)
    let after: BlobKey | undefined
    try {
      for (;;) {
        // A for-await loop would close the underlying walk at the page limit.
        const next = await walk.next()
        if (next.done) {
          after = undefined
          return
        }
        after = next.value.key
        remaining--
        yield next.value
        if (remaining <= 0) return
      }
    } catch (error) {
      after = undefined
      throw error
    } finally {
      if (after === undefined) await walk.return(undefined)
      else await this.pauseList(valid, after, walk)
    }
  }

  private async pauseList(
    prefix: string,
    after: BlobKey,
    walk: AsyncGenerator<BlobListEntry, void>,
  ): Promise<void> {
    // Replace/evict and install synchronously, before closing any old walk:
    // concurrent page completions must not overwrite an untracked snapshot.
    const replaced = this.takeList(prefix)
    const oldest = this.pausedLists.keys().next().value
    const evicted =
      this.pausedLists.size >= PAUSED_LIST_LIMIT && oldest !== undefined
        ? this.takeList(oldest)
        : undefined
    const expiry = setTimeout(() => {
      void this.discardList(prefix)
    }, PAUSED_LIST_IDLE_MS)
    expiry.unref()
    this.pausedLists.set(prefix, { after, walk, expiry })
    if (replaced !== undefined) await replaced.walk.return(undefined)
    if (evicted !== undefined) await evicted.walk.return(undefined)
  }

  private takeList(prefix: string): PausedList | undefined {
    const paused = this.pausedLists.get(prefix)
    if (paused === undefined) return undefined
    this.pausedLists.delete(prefix)
    clearTimeout(paused.expiry)
    return paused
  }

  private async discardList(prefix: string): Promise<void> {
    await this.takeList(prefix)?.walk.return(undefined)
  }

  async copy(from: BlobKey, to: BlobKey, opts: BlobCopyOptions = {}): Promise<void> {
    const source = blobKey(from)
    const target = blobKey(to)
    return this.write(async () => {
      const handle = await this.openFile(source)
      if (handle === undefined) throw new BlobNotFound(source)
      try {
        if (!(await handle.stat()).isFile()) throw new BlobNotFound(source)
        await this.writeObject(
          target,
          async (out) => {
            const buffer = new Uint8Array(READ_CHUNK)
            let position = 0
            while (true) {
              const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position)
              if (bytesRead === 0) return
              await writeAll(out, buffer.subarray(0, bytesRead))
              position += bytesRead
            }
          },
          { durable: opts.durable ?? true },
        )
      } finally {
        await handle.close()
      }
    })
  }

  /**
   * Remove what crashed writes left under `roots`; returns how many files were
   * removed. A `.tmp-<uuid>` file goes once it is older than the temp age limit
   * (a day): several processes share the state directory, so a file younger than
   * that may be another process's put in progress, however long ago this one
   * started. A lock file goes once it is older than the stale limit, and only
   * through the take-over: one a live holder took meanwhile is put back and not
   * counted.
   *
   * The walk itself writes nothing, so it runs outside the fence; each removal
   * takes it. A live install's roots hold tens of thousands of directories
   * (POD-7541), so the server runs this after it listens; `signal` stops the
   * walk at shutdown.
   */
  async removeLeftoverTempFiles(
    roots: readonly string[],
    options: LeftoverTempFileOptions = {},
  ): Promise<number> {
    const { signal } = options
    let removed = 0
    const visit = async (dir: string): Promise<void> => {
      if (signal?.aborted) return
      let entries: Dirent[]
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (isMissing(error)) return
        throw error
      }
      for (const entry of entries) {
        if (signal?.aborted) return
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          await visit(path)
        } else if (entry.isFile() && TEMP_FILE.test(entry.name)) {
          const age = await ageOf(path)
          if (age === undefined || age < this.tuning.tempMaxAgeMs) continue
          await this.write(() => rm(path, { force: true }))
          removed += 1
        } else if (entry.isFile() && LOCK_FILE.test(entry.name)) {
          const judged = await statOrUndefined(path)
          if (judged === undefined || Date.now() - Number(judged.mtimeMs) < this.tuning.staleMs)
            continue
          if ((await this.write(() => this.takeOver(path, judged))) === 'removed') removed += 1
        }
      }
    }
    for (const root of roots) await visit(join(this.stateDir, ...blobKey(root).split('/')))
    return removed
  }

  /**
   * Remove the directories a deleted key leaves empty, deepest first, stopping at the first
   * one that is not empty and never removing the key's top-level root directory. Returns
   * the directory that stays, for the fsync.
   */
  private async removeEmptyParents(key: BlobKey): Promise<string> {
    const segments = key.split('/')
    // Directories of the key below its root: `a/b/c/key` → `a/b/c`, `a/b`; never `a`.
    for (let depth = segments.length - 1; depth > 1; depth -= 1) {
      const dir = join(this.stateDir, ...segments.slice(0, depth))
      try {
        await rmdir(dir)
      } catch (error) {
        const code = errorCode(error)
        if (
          code === 'ENOTEMPTY' ||
          code === 'EEXIST' ||
          code === 'EBUSY' ||
          isMissing(error) ||
          isBusy(error)
        ) {
          return dir
        }
        throw error
      }
    }
    // A key of one segment lives in the state directory itself.
    return segments.length === 1 ? this.stateDir : join(this.stateDir, segments[0] as string)
  }

  private write<T>(writer: () => Promise<T>): Promise<T> {
    return this.fence === undefined ? writer() : this.fence.runWriter(writer)
  }

  private async writeObject(
    key: BlobKey,
    fill: (handle: FileHandle) => Promise<void>,
    conditions: WriteConditions,
  ): Promise<BlobHead> {
    const path = this.path(key)
    const dir = dirname(path)
    const temp = join(dir, `${TEMP_PREFIX}${randomUUID()}`)
    let placed = false
    try {
      let head: BlobHead
      const handle = await this.openTemp(dir, temp)
      try {
        await fill(handle)
        if (conditions.durable) await handle.sync()
        // The rename and the link keep the inode and the modification time, so
        // the descriptor's stats are the object's etag once it is in place.
        head = headOf(await handle.stat({ bigint: true }))
      } finally {
        // Closed before the link or rename: on NTFS an open handle blocks them.
        await handle.close()
      }
      await this.tuning.onStep?.('temp-written', key)
      await this.mutex.run(key, async () => {
        const deadline = Date.now() + this.tuning.waitMs
        if (conditions.ifAbsent && (await this.hardLinks(dir))) {
          await this.linkIfAbsent(key, temp, path, deadline)
          placed = true
          return
        }
        await this.underLock(key, deadline, true, async (stillOurs) => {
          if (conditions.ifAbsent || conditions.ifMatch !== undefined) {
            const current = await this.statFile(path)
            if (conditions.ifAbsent && current !== undefined)
              throw new BlobConditionFailed(key, 'ifAbsent')
            if (
              conditions.ifMatch !== undefined &&
              (current === undefined || localEtag(current) !== conditions.ifMatch)
            ) {
              throw new BlobConditionFailed(key, 'ifMatch')
            }
          }
          await stillOurs()
          await this.retryBusy(key, deadline, () => rename(temp, path))
          placed = true
        })
      })
      // After the lock is released: a directory fsync is not part of the section.
      if (conditions.durable) await fsyncDirectory(dir)
      return head
    } finally {
      if (!placed) await rm(temp, { force: true })
    }
  }

  /**
   * "Write only if absent" in one system call: `link` refuses an existing name
   * atomically between processes. The temp name is removed afterwards; a crash
   * between the two leaves a complete object and a temp file the cleanup removes.
   */
  private async linkIfAbsent(
    key: BlobKey,
    temp: string,
    path: string,
    deadline: number,
  ): Promise<void> {
    try {
      await this.retryBusy(key, deadline, () => link(temp, path))
    } catch (error) {
      if (errorCode(error) === 'EEXIST') throw new BlobConditionFailed(key, 'ifAbsent')
      throw error
    }
    await this.tuning.onStep?.('linked', key)
    // The object is in place; a temp name that cannot go now is a leftover for the cleanup.
    await this.retryBusy(key, deadline, () => rm(temp, { force: true })).catch(() => {})
  }

  private hardLinks(dir: string): Promise<boolean> {
    if (this.hardLinkSupport === undefined) {
      const probe = probeHardLinks(dir)
      this.hardLinkSupport = probe
      // A probe that failed (not "no hard links": an error) is asked again next time.
      probe.catch(() => {
        if (this.hardLinkSupport === probe) this.hardLinkSupport = undefined
      })
    }
    return this.hardLinkSupport
  }

  /**
   * Run `section` while this process holds `key`'s lock file. `section` calls
   * `stillOurs` right before its rename or unlink: a lock taken over by another
   * process (ours went stale) throws {@link BlobBusy} instead. Undefined, without
   * running `section`, when `makeDir` is false and the key's directory does not
   * exist (a delete of a key that is not there).
   */
  private async underLock<T>(
    key: BlobKey,
    deadline: number,
    makeDir: boolean,
    section: (stillOurs: () => Promise<void>) => Promise<T>,
  ): Promise<T | undefined> {
    const lockPath = this.lockPath(key)
    const token = await this.acquireLock(key, lockPath, deadline, makeDir)
    if (token === undefined) return undefined
    try {
      await this.tuning.onStep?.('locked', key)
      return await section(async () => {
        const current = await this.retryBusy(key, deadline, () => readLockToken(lockPath))
        if (current !== token) {
          throw new BlobBusy(key, 'its lock file was taken over while this write held it')
        }
      })
    } finally {
      await this.releaseLock(key, lockPath, token)
    }
  }

  /**
   * Take `key`'s lock file: exclusive create, then the token, then close. A lock
   * that exists is waited for while it is younger than the stale limit by its
   * mtime (never by its content: a lock just created is empty) and taken over
   * when older. Throws {@link BlobBusy} at the deadline.
   */
  private async acquireLock(
    key: BlobKey,
    lockPath: string,
    deadline: number,
    makeDir: boolean,
  ): Promise<string | undefined> {
    const token = randomUUID()
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0 && Date.now() >= deadline) {
        throw new BlobBusy(key, `its lock file stayed held for ${this.tuning.waitMs} ms`)
      }
      let wait = false
      try {
        const handle = await open(lockPath, 'wx')
        try {
          // Process id and time are for a person reading the file: two containers
          // on one volume have separate process ids, so neither judges a holder.
          await handle.writeFile(`${token}\n${process.pid}\n${new Date().toISOString()}\n`)
        } catch (error) {
          await handle.close().catch(() => {})
          await rm(lockPath, { force: true }).catch(() => {})
          throw error
        }
        await handle.close()
        return token
      } catch (error) {
        const code = errorCode(error)
        if (code === 'ENOENT') {
          if (!makeDir) return undefined
          // A delete removed the emptied directory: make it again, as a put's temp file does.
          await mkdir(dirname(lockPath), { recursive: true })
        } else if (code === 'EEXIST') {
          const judged = await statOrUndefined(lockPath)
          if (judged !== undefined) {
            if (Date.now() - Number(judged.mtimeMs) < this.tuning.staleMs) wait = true
            else if ((await this.takeOver(lockPath, judged, key)) === 'live') wait = true
          }
        } else if (isBusy(error)) {
          wait = true
        } else {
          throw error
        }
      }
      if (wait) await pause(LOCK_POLL_MS)
    }
  }

  /**
   * Remove the lock file at `lockPath` that was judged stale (`judged`), without
   * ever removing a live one: read its token, rename it to a unique name, and
   * compare the renamed file with the judged one (token, inode, mtime). The same
   * file: remove it. Another (its holder finished and a new holder made a fresh
   * lock in between): put it back and report it live. A failure of the put-back
   * (a newer lock took the name) leaves that holder to find its token gone.
   */
  private async takeOver(
    lockPath: string,
    judged: BigIntStats,
    key?: BlobKey,
  ): Promise<'removed' | 'live' | 'gone'> {
    let token: string | undefined
    try {
      token = await readLockToken(lockPath)
    } catch (error) {
      if (isBusy(error)) return 'live'
      throw error
    }
    if (token === undefined) return 'gone'
    if (key !== undefined) await this.tuning.onStep?.('takeover-read', key)
    const unique = join(dirname(lockPath), `${TEMP_PREFIX}${randomUUID()}`)
    try {
      await rename(lockPath, unique)
    } catch (error) {
      if (isMissing(error)) return 'gone'
      if (isBusy(error)) return 'live'
      throw error
    }
    const moved = await statOrUndefined(unique)
    const movedToken = moved === undefined ? undefined : await readLockToken(unique).catch(() => '')
    if (
      moved !== undefined &&
      movedToken === token &&
      moved.ino === judged.ino &&
      moved.mtimeNs === judged.mtimeNs
    ) {
      await rm(unique, { force: true })
      return 'removed'
    }
    if (moved !== undefined) await this.putBack(unique, lockPath)
    await rm(unique, { force: true }).catch(() => {})
    return 'live'
  }

  /** Put a live lock moved to `unique` back at `lockPath`, unless a newer lock took the name. */
  private async putBack(unique: string, lockPath: string): Promise<void> {
    try {
      await link(unique, lockPath)
      return
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return
    }
    // No hard links here: an exclusive create with the same token does the same.
    const content = await readFile(unique).catch(() => undefined)
    if (content === undefined) return
    try {
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(content)
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (errorCode(error) !== 'EEXIST' && !isBusy(error)) throw error
    }
  }

  /** Unlink the lock at `lockPath` if it is still ours. Never throws: a lock left behind goes stale. */
  private async releaseLock(key: BlobKey, lockPath: string, token: string): Promise<void> {
    const deadline = Date.now() + this.tuning.waitMs
    try {
      const current = await this.retryBusy(key, deadline, () => readLockToken(lockPath))
      if (current !== token) return
      await this.retryBusy(key, deadline, () => rm(lockPath, { force: true }))
    } catch {
      // Left for the stale take-over.
    }
  }

  /** Run `op`, waiting out Windows' busy codes until `deadline`, then {@link BlobBusy}. */
  private async retryBusy<T>(key: BlobKey, deadline: number, op: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await op()
      } catch (error) {
        if (!isBusy(error)) throw error
        if (Date.now() >= deadline) {
          throw new BlobBusy(key, `a file stayed in use (${errorCode(error)})`)
        }
        await pause(LOCK_POLL_MS)
      }
    }
  }

  private lockPath(key: BlobKey): string {
    const path = this.path(key)
    const hash = createHash('sha256').update(basename(path)).digest('hex').slice(0, 32)
    return join(dirname(path), `${LOCK_PREFIX}${hash}`)
  }

  /**
   * Make `dir` and create the temp file in it. A delete of the directory's last key may
   * remove the directory between the two; then it is made again.
   */
  private async openTemp(dir: string, temp: string): Promise<FileHandle> {
    for (let attempt = 1; ; attempt += 1) {
      await mkdir(dir, { recursive: true })
      try {
        return await open(temp, 'wx')
      } catch (error) {
        if (errorCode(error) !== 'ENOENT' || attempt >= 5) throw error
      }
    }
  }

  private async *walkWorkspace(after?: BlobKey): AsyncGenerator<BlobListEntry, void> {
    for (const root of [...this.roots].sort()) {
      const key = blobKey(root)
      if (after !== undefined && `${key}/` <= after && !after.startsWith(`${key}/`)) continue
      yield* this.walk(key, this.path(key), after)
    }
  }

  private async *walk(
    key: string,
    dir: string,
    after?: BlobKey,
  ): AsyncGenerator<BlobListEntry, void> {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    // Sorting siblings by name, with '/' after a directory's name, walks the
    // tree in the byte order of the full keys: every key under directory `a`
    // starts with `a/`, which is how it compares against a sibling file `a-b`.
    const children = entries
      .filter((entry) => (entry.isFile() || entry.isDirectory()) && isKeySegment(entry.name))
      .map((entry) => ({ entry, order: entry.isDirectory() ? `${entry.name}/` : entry.name }))
      .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
    for (const { entry } of children) {
      const childKey = `${key}/${entry.name}`
      const childPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        // Skip completed subtrees without walking or statting their files.
        if (after !== undefined && `${childKey}/` <= after && !after.startsWith(`${childKey}/`))
          continue
        yield* this.walk(childKey, childPath, after)
        continue
      }
      if (after !== undefined && childKey <= after) continue
      const stats = await this.statFile(childPath)
      if (stats !== undefined) {
        yield {
          key: childKey as BlobKey,
          size: Number(stats.size),
          modifiedAt: Number(stats.mtimeMs),
        }
      }
    }
  }

  private async openFile(key: BlobKey): Promise<FileHandle | undefined> {
    try {
      return await open(this.path(key), 'r')
    } catch (error) {
      if (isMissing(error) || errorCode(error) === 'EISDIR') return undefined
      throw error
    }
  }

  private async statFile(path: string): Promise<BigIntStats | undefined> {
    try {
      const stats = await stat(path, { bigint: true })
      return stats.isFile() ? stats : undefined
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  private path(key: BlobKey): string {
    return join(this.stateDir, ...key.split('/'))
  }
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
    offset += bytesWritten
  }
}

export class LocalBlobStorage implements BlobStorage {
  private readonly store: LocalBlobStore
  private readonly roots: readonly string[]
  /** The workspace whose files the state directory holds: the first one asked for. */
  private workspaceId: WorkspaceId | undefined

  constructor(options: LocalBlobStorageOptions) {
    this.roots = options.roots ?? DEFAULT_LOCAL_BLOB_ROOTS
    this.store = new LocalBlobStore(
      options.stateDir,
      options.fence,
      {
        staleMs: options.lockStaleMs ?? LOCAL_LOCK_STALE_MS,
        waitMs: options.lockWaitMs ?? LOCAL_LOCK_WAIT_MS,
        tempMaxAgeMs: options.tempMaxAgeMs ?? LOCAL_TEMP_MAX_AGE_MS,
        hardLinks: options.hardLinks,
        onStep: options.onStep,
      },
      this.roots,
    )
  }

  /**
   * The store of the one workspace whose files this state directory holds. A
   * self-hosted install has one workspace (the server names it, as
   * `SELF_HOSTED_WORKSPACE_ID`), so the first workspace asked for is that one, and
   * any other workspace id throws: one directory never holds two workspaces' keys.
   */
  forWorkspace(workspaceId: WorkspaceId): BlobStore {
    this.workspaceId ??= workspaceId
    if (workspaceId !== this.workspaceId) {
      throw new Error(
        `the local blob store serves only workspace '${this.workspaceId}', not ${JSON.stringify(workspaceId)}`,
      )
    }
    return this.store
  }

  /** Remove the temp and lock files crashed writes left behind. Returns how many were removed. */
  removeLeftoverTempFiles(options: LeftoverTempFileOptions = {}): Promise<number> {
    return this.store.removeLeftoverTempFiles(this.roots, options)
  }
}
