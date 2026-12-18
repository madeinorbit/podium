/**
 * AN IMAGE BECOMES A BODY (POD-9064), on the daemon, before its item leaves.
 *
 * An adapter says where each image tag's bytes are (`imageSources`, `@podium/model`
 * `ImageSource`): base64 in the record, or a file the record names as this item's image. Here,
 * and only here, that becomes the tag's {@link TranscriptImage}:
 *
 * - A FILE is read only when its real path lies inside one of the session's allowed folders
 *   (each real-pathed too), it is a regular file, and it starts with an image signature. A path
 *   outside them is never opened. A file that is gone, or is not an image, leaves the tag with
 *   its label and `unavailable`; the daemon says so in its log once per file.
 * - The bytes are hashed as they go to the spool, and the width and height are read from the
 *   header with the EXIF orientation applied (`image-header.ts`), synchronously, so items keep
 *   their order. The preview is made later, by the uploader, before the image goes up.
 * - An image over {@link IMAGE_WHOLE_MAX_BYTES} is spooled only until its preview is made: the
 *   server keeps the preview and the true size (`kept: 'preview'`).
 * - `imageSources` is removed: it never leaves the machine.
 */
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createLogger } from '@podium/logger'
import {
  IMAGE_WHOLE_MAX_BYTES,
  type ImageSource,
  type ImageSourceCarrier,
  type SessionId,
  type TranscriptImage,
  type TranscriptItem,
  type TranscriptTag,
} from '@podium/model'
import { isInside } from '../file-access'
import {
  IMAGE_HEADER_WINDOW,
  IMAGE_SIGNATURE_BYTES,
  type ImageHeader,
  imageSignature,
  readImageHeader,
} from './image-header'
import type { ChatBodySpool } from './spool'

const log = createLogger('daemon:chat-bodies')

const STEP = 1024 * 1024
/** No image larger than this is read at all (the codecs refuse a larger file too). */
export const IMAGE_READ_MAX_BYTES = 256 * 1024 * 1024
/** Files whose absence was logged: each is said once. */
const MAX_REMEMBERED = 1024

export interface ImageCaptureDeps {
  readonly spool: ChatBodySpool
  /** The folders a session's images may be read from: its working folder, its upload folder,
   *  its harness's session folder. Undefined entries are skipped. */
  allowedFoldersOf(sessionId: SessionId): readonly (string | undefined)[]
}

/** Strip the image sources, without storing anything (fine-plane items, history, page reads). */
export function withoutImageSources(item: TranscriptItem): TranscriptItem {
  if (!('imageSources' in item)) return item
  const { imageSources: _sources, ...rest } = item as TranscriptItem & ImageSourceCarrier
  return rest
}

export type ImageCapture = (sessionId: SessionId, item: TranscriptItem) => TranscriptItem

export function createImageCapture(deps: ImageCaptureDeps): ImageCapture {
  const said = new Set<string>()
  const sayOnce = (key: string, message: string, fields: Record<string, unknown>) => {
    if (said.has(key)) return
    if (said.size >= MAX_REMEMBERED) said.clear()
    said.add(key)
    log.warn(message, fields)
  }
  return (sessionId, item) => {
    const sources = (item as TranscriptItem & ImageSourceCarrier).imageSources
    if (!sources) return item
    const bare = withoutImageSources(item)
    const tags = [...(bare.tags ?? [])]
    for (const source of sources) {
      const tag = tags[source.tag]
      if (!tag || tag.kind !== 'image') continue
      let image: TranscriptImage | undefined
      try {
        image = captureOne(deps, sessionId, source, sayOnce)
      } catch (err) {
        log.warn('an image could not be stored', { sessionId, itemId: item.id, err })
      }
      tags[source.tag] = withImage(tag, image)
    }
    return { ...bare, tags }
  }
}

function withImage(tag: TranscriptTag, image: TranscriptImage | undefined): TranscriptTag {
  const { unavailable: _was, image: _old, ...rest } = tag
  return image ? { ...rest, image } : { ...rest, unavailable: true }
}

type SayOnce = (key: string, message: string, fields: Record<string, unknown>) => void

function captureOne(
  deps: ImageCaptureDeps,
  sessionId: SessionId,
  source: ImageSource,
  sayOnce: SayOnce,
): TranscriptImage | undefined {
  if ('base64' in source) {
    const bytes = new Uint8Array(Buffer.from(source.base64, 'base64'))
    if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_READ_MAX_BYTES) return undefined
    const header = readImageHeader(bytes.subarray(0, IMAGE_HEADER_WINDOW))
    if (!header) return undefined
    const scratch = deps.spool.scratchPath()
    const fd = openSync(scratch, 'w')
    try {
      writeAll(fd, bytes)
    } finally {
      closeSync(fd)
    }
    return spooled(deps.spool, sessionId, scratch, sha256Hex(bytes), bytes.byteLength, header)
  }
  return captureFile(deps, sessionId, source.file, sayOnce)
}

function captureFile(
  deps: ImageCaptureDeps,
  sessionId: SessionId,
  file: string,
  sayOnce: SayOnce,
): TranscriptImage | undefined {
  const key = `${sessionId}\0${file}`
  if (!isAbsolute(file)) {
    sayOnce(key, 'an image path that is not absolute was not read', { sessionId })
    return undefined
  }
  let real: string
  try {
    real = realpathSync(file)
  } catch {
    sayOnce(key, 'an image file is not available', { sessionId })
    return undefined
  }
  const folders: string[] = []
  for (const folder of deps.allowedFoldersOf(sessionId)) {
    if (!folder) continue
    try {
      folders.push(realpathSync(folder))
    } catch {
      // A folder that is gone allows nothing.
    }
  }
  if (!folders.some((folder) => isInside(real, folder))) {
    sayOnce(key, "an image outside the session's folders was not read", { sessionId })
    return undefined
  }
  const fd = openSync(real, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size === 0 || stat.size > IMAGE_READ_MAX_BYTES) return undefined
    const size = stat.size
    const window = readAt(fd, 0, Math.min(size, IMAGE_HEADER_WINDOW))
    if (!imageSignature(window.subarray(0, IMAGE_SIGNATURE_BYTES))) {
      sayOnce(key, 'a file named as an image is not one', { sessionId })
      return undefined
    }
    const header = readImageHeader(window)
    if (!header) return undefined
    const scratch = deps.spool.scratchPath()
    const out = openSync(scratch, 'w')
    const hash = createHash('sha256')
    let copied = 0
    try {
      const buffer = new Uint8Array(STEP)
      while (copied < size) {
        const n = readSync(fd, buffer, 0, Math.min(STEP, size - copied), copied)
        if (n === 0) break
        const chunk = buffer.subarray(0, n)
        hash.update(chunk)
        writeAll(out, chunk)
        copied += n
      }
    } finally {
      closeSync(out)
    }
    if (copied !== size) {
      rmSync(scratch, { force: true })
      return undefined
    }
    return spooled(deps.spool, sessionId, scratch, hash.digest('hex'), size, header)
  } finally {
    closeSync(fd)
  }
}

function spooled(
  spool: ChatBodySpool,
  sessionId: SessionId,
  scratch: string,
  sha256: string,
  bytes: number,
  header: ImageHeader,
): TranscriptImage {
  const kept = bytes > IMAGE_WHOLE_MAX_BYTES ? 'preview' : 'whole'
  try {
    spool.add(scratch, {
      sessionId,
      sha256,
      bytes,
      mediaType: header.mediaType,
      image: kept === 'preview' ? { previewOnly: true } : {},
    })
  } catch (err) {
    rmSync(scratch, { force: true })
    throw err
  }
  return {
    sha256,
    bytes,
    mediaType: header.mediaType,
    width: header.width,
    height: header.height,
    kept,
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function readAt(fd: number, offset: number, length: number): Uint8Array {
  const out = new Uint8Array(length)
  let got = 0
  while (got < length) {
    const n = readSync(fd, out, got, length - got, offset + got)
    if (n === 0) break
    got += n
  }
  return out.subarray(0, got)
}

function writeAll(fd: number, bytes: Uint8Array): void {
  for (let done = 0; done < bytes.byteLength; )
    done += writeSync(fd, bytes, done, bytes.byteLength - done)
}
