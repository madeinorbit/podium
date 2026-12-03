/**
 * ARTIFACT NAMES BECOME BLOB KEYS ON A SELF-HOSTED DISK (POD-6963 design 2.2, POD-7054).
 *
 * Artifacts are stored at `artifacts/<issue>/<artifact>/<relpath>` in the workspace's blob
 * store. A key segment is `[A-Za-z0-9._-]`; any other name is encoded as `~` + base32
 * (`keySegment`, design 2.1). On a self-hosted disk the key IS the path under the state
 * directory, so a member stored before the blob store by a name with other characters
 * (`Screen Shot 1.png`, `résumé.pdf`) sits at a path no key names. This one-time boot step
 * gives each such member its encoded path as well, so those artifacts are found again. Plain
 * names are untouched.
 *
 * - The original names stay (POD-7840). Each member is hard-linked at its encoded path, under
 *   encoded directories made for it, and nothing is renamed or removed: a rollback that
 *   restores the pre-update database finds every member where 0.3.1 wrote it. A link costs no
 *   space; where the disk refuses links the member is copied instead (temp file, then rename).
 *   The blob store never lists a name outside the key alphabet, so the kept names are
 *   invisible to it; deleting an artifact leaves them until a later release removes them.
 * - Re-runnable: a target that already exists with the same bytes is done. Any other existing
 *   target is a conflict, logged, and both are left. Removing the marker after a rollback makes
 *   the next update convert what 0.3.1 stored meanwhile.
 * - A name that cannot be encoded (not plain and over 158 UTF-8 bytes) is logged once with its
 *   path and left in place; reads of it answer not found. It never fails the boot.
 * - The upload staging (`artifacts/.uploads`) is not converted. Staging the code before the
 *   blob store wrote (`<issue>/<upload>/meta.json` and `files/`) is removed: it holds uploads
 *   that were never published before the upgrade, which the CLI sends again, and no row names
 *   them. Staging in today's chunk layout is left alone. The local adapter's temp files are
 *   skipped.
 * - A done marker in the state directory (outside the transferred roots) makes later boots skip
 *   the walk. After a server transfer the target walks once more and finds nothing to do.
 */

import { randomUUID } from 'node:crypto'
import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  isKeySegment,
  keySegment,
  type PortableStateWriteFence,
  TEMP_PREFIX,
} from '@podium/blob-store'
import { asArtifactId, asIssueId, type UserId } from '@podium/model'
import { plainFilename } from '../modules/issues/pending-uploads'
import type { PendingUploadRow } from '../store/pending-uploads'

/** The marker a finished conversion writes; its presence skips the walk. */
export const ARTIFACT_KEY_CONVERSION_MARKER = 'artifact-key-conversion.done'

/** The local adapter's temp files (`.tmp-<uuid>`), which its own boot step removes. */
const TEMP_FILE = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface ArtifactKeyConversionLog {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
}

export interface ArtifactKeyConversionResult {
  /** False when the marker said the conversion had already run. */
  ran: boolean
  /** Members given their encoded path (linked or copied); the original names stay. */
  linked: number
  /** Upload staging directories in the pre-blob-store layout that were removed. */
  legacyUploadsRemoved: number
  /** Paths left in place because their name cannot be encoded. */
  unencodable: string[]
  /** Paths left in place because a different entry already holds the encoded name. */
  conflicts: string[]
}

async function sameFileBytes(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([lstat(a), lstat(b)])
  if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false
  const [ba, bb] = await Promise.all([readFile(a), readFile(b)])
  return ba.equals(bb)
}

/** The entry names of a directory; none when it is missing or not a directory. */
async function namesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Convert `<stateDir>/artifacts` once. Run at boot, after the store migrations and before
 * anything serves artifacts, only when the server's files are on the state directory.
 */
export async function convertArtifactKeys(options: {
  stateDir: string
  log: ArtifactKeyConversionLog
  fence?: PortableStateWriteFence
}): Promise<ArtifactKeyConversionResult> {
  const marker = join(options.stateDir, ARTIFACT_KEY_CONVERSION_MARKER)
  const result: ArtifactKeyConversionResult = {
    ran: false,
    linked: 0,
    legacyUploadsRemoved: 0,
    unencodable: [],
    conflicts: [],
  }
  if (await exists(marker)) return result
  result.ran = true
  const root = join(options.stateDir, 'artifacts')

  /** Give `from` a second name `to` (absent): a hard link, or a copy where links fail. */
  const linkOrCopy = async (from: string, to: string): Promise<void> => {
    try {
      await link(from, to)
      return
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'EMLINK') {
        throw error
      }
    }
    // A temp name the local adapter's sweep removes if this copy is cut short.
    const temp = join(dirname(to), `${TEMP_PREFIX}${randomUUID()}`)
    await copyFile(from, temp)
    await rename(temp, to)
  }

  /**
   * Convert the entries of `source` into `target`: the directory holding their encoded forms,
   * which is `source` itself while every name above is plain.
   */
  const convert = async (source: string, target: string, top: boolean): Promise<void> => {
    let names: string[]
    try {
      names = await readdir(source)
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return
      throw error
    }
    for (const name of names) {
      if (top && name === '.uploads') continue
      if (TEMP_FILE.test(name)) continue
      const path = join(source, name)
      const stats = await lstat(path)
      if (stats.isSymbolicLink()) continue
      const plain = isKeySegment(name)
      if (plain && !stats.isDirectory() && source === target) continue
      let encoded: string
      try {
        encoded = plain ? name : keySegment(name)
      } catch {
        result.unencodable.push(path)
        options.log.warn('an artifact file name is too long to store; it is left unreadable', {
          path,
        })
        continue
      }
      const to = join(target, encoded)
      if (stats.isDirectory()) {
        if (to !== path) {
          const existing = await lstat(to).catch(() => undefined)
          if (existing !== undefined && !existing.isDirectory()) {
            result.conflicts.push(path)
            options.log.warn(
              'an artifact file name and its stored form both exist; both are kept',
              { path, target: to },
            )
            continue
          }
          await mkdir(to, { recursive: true })
        }
        await convert(path, to, false)
        continue
      }
      if (!stats.isFile()) continue
      if (await exists(to)) {
        if (!(await sameFileBytes(path, to))) {
          result.conflicts.push(path)
          options.log.warn('an artifact file name and its stored form both exist; both are kept', {
            path,
            target: to,
          })
        }
        continue
      }
      await linkOrCopy(path, to)
      result.linked += 1
    }
  }

  /** Remove `<root>/.uploads/<issue>/<upload>` directories that hold the old layout. */
  const removeLegacyUploads = async (): Promise<void> => {
    const uploads = join(root, '.uploads')
    for (const issue of await namesIn(uploads)) {
      const issueDir = join(uploads, issue)
      for (const upload of await namesIn(issueDir)) {
        const dir = join(issueDir, upload)
        const entries = await namesIn(dir)
        if (!entries.includes('meta.json') && !entries.includes('files')) continue
        await rm(dir, { recursive: true, force: true })
        result.legacyUploadsRemoved += 1
      }
      await rmdir(issueDir).catch(() => {})
    }
    await rmdir(uploads).catch(() => {})
  }

  const run = async () => {
    await removeLegacyUploads()
    await convert(root, root, true)
    await writeFile(
      marker,
      `${JSON.stringify({ version: 1, convertedAt: new Date().toISOString() })}\n`,
    )
  }
  if (options.fence) await options.fence.runWriter(run)
  else await run()
  if (
    result.linked > 0 ||
    result.legacyUploadsRemoved > 0 ||
    result.unencodable.length > 0 ||
    result.conflicts.length > 0
  ) {
    options.log.info('converted artifact file names to blob keys', {
      linked: result.linked,
      legacyUploadsRemoved: result.legacyUploadsRemoved,
      unencodable: result.unencodable.length,
      conflicts: result.conflicts.length,
    })
  }
  return result
}

/** The marker a finished pending-upload conversion writes; its presence skips the walk. */
export const PENDING_UPLOAD_RECORDS_MARKER = 'pending-upload-records.done'

const UPLOAD_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** What the conversion writes a row from (`PendingUploadsRepository.insert`, structurally). */
export interface PendingUploadRecordSink {
  insert(row: PendingUploadRow): Promise<boolean>
}

export interface PendingUploadRecordsResult {
  /** False when the marker said the conversion had already run. */
  ran: boolean
  /** Uploads whose `meta.json` became a row. */
  recorded: number
  /** Upload directories removed because no readable record names them. */
  removed: number
}

/** A `meta.json` the pre-blob-store store wrote, or undefined when it is not one. */
function legacyMeta(id: string, text: string): PendingUploadRow | undefined {
  let value: Record<string, unknown>
  try {
    value = JSON.parse(text) as Record<string, unknown>
  } catch {
    return undefined
  }
  const { ownerUserId, filename, entry, mediaType, size, createdAt, claimed } = value
  if (
    value.id !== id ||
    typeof ownerUserId !== 'string' ||
    typeof filename !== 'string' ||
    typeof entry !== 'string' ||
    plainFilename(entry) !== entry ||
    typeof mediaType !== 'string' ||
    !Number.isSafeInteger(size) ||
    !Number.isSafeInteger(createdAt)
  ) {
    return undefined
  }
  const row: PendingUploadRow = {
    id,
    ownerUserId: ownerUserId as UserId,
    filename,
    entry,
    mediaType,
    size: size as number,
    createdAt: createdAt as number,
  }
  if (claimed === undefined) return row
  const { issueId, artifactId } = (claimed ?? {}) as Record<string, unknown>
  if (typeof issueId !== 'string' || typeof artifactId !== 'string') return undefined
  return { ...row, claimed: { issueId: asIssueId(issueId), artifactId: asArtifactId(artifactId) } }
}

/**
 * COMPOSER UPLOADS' RECORDS MOVE FROM `meta.json` TO `pending_uploads` (POD-6963 design 2.5,
 * POD-7055).
 *
 * Before the blob store an upload was `<state>/pending-uploads/<id>/meta.json` beside
 * `file/<entry>`. The bytes stay where they are (the key `pending-uploads/<id>/file/<entry>`
 * is that path on a self-hosted disk); each `meta.json` becomes a row, claim included, and is
 * removed. A file whose name is not a plain key segment is renamed to its encoded form first.
 *
 * - Re-runnable step by step: the rename, then the row (an existing row is kept), then the
 *   removal of `meta.json`. A crash between two of them leaves what the next boot finishes.
 * - An upload directory with no readable `meta.json` (a put that crashed before writing it), or
 *   whose file name cannot be encoded, has no record to keep and is removed: its composer
 *   answers "attach the file again", as it would after the day-old sweep.
 * - The old store's own leftovers go too: `meta.json.<uuid>.tmp` and `file.relinquish-<uuid>`.
 * - Run at boot after the store migrations, only on the local backend, with its own done marker
 *   in the state directory.
 */
export async function convertPendingUploadRecords(options: {
  stateDir: string
  records: PendingUploadRecordSink
  log: ArtifactKeyConversionLog
  fence?: PortableStateWriteFence
}): Promise<PendingUploadRecordsResult> {
  const marker = join(options.stateDir, PENDING_UPLOAD_RECORDS_MARKER)
  const result: PendingUploadRecordsResult = { ran: false, recorded: 0, removed: 0 }
  if (await exists(marker)) return result
  result.ran = true
  const root = join(options.stateDir, 'pending-uploads')

  const convertOne = async (id: string): Promise<void> => {
    const dir = join(root, id)
    const entries = await namesIn(dir)
    for (const name of entries) {
      if (name.startsWith('meta.json.') || name.startsWith('file.relinquish-')) {
        await rm(join(dir, name), { recursive: true, force: true })
      }
    }
    if (!entries.includes('meta.json')) {
      await rm(dir, { recursive: true, force: true })
      result.removed += 1
      return
    }
    const meta = legacyMeta(id, await readFile(join(dir, 'meta.json'), 'utf8'))
    let encoded: string | undefined
    try {
      encoded = meta === undefined ? undefined : keySegment(meta.entry)
    } catch {
      encoded = undefined
    }
    if (meta === undefined || encoded === undefined) {
      options.log.warn('a composer upload has no record that can be kept; it is removed', { id })
      await rm(dir, { recursive: true, force: true })
      result.removed += 1
      return
    }
    const source = join(dir, 'file', meta.entry)
    if (encoded !== meta.entry && (await exists(source))) {
      await rename(source, join(dir, 'file', encoded))
    }
    await options.records.insert(meta)
    await rm(join(dir, 'meta.json'), { force: true })
    result.recorded += 1
  }

  const run = async () => {
    for (const name of await namesIn(root)) {
      if (UPLOAD_DIR.test(name)) await convertOne(name)
    }
    await writeFile(
      marker,
      `${JSON.stringify({ version: 1, convertedAt: new Date().toISOString() })}\n`,
    )
  }
  if (options.fence) await options.fence.runWriter(run)
  else await run()
  if (result.recorded > 0 || result.removed > 0) {
    options.log.info('moved composer upload records into the database', {
      recorded: result.recorded,
      removed: result.removed,
    })
  }
  return result
}
