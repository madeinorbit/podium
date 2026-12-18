/**
 * IMAGES A RECORD HOLDS OR NAMES (POD-9064), for every adapter.
 *
 * An image block becomes an image tag and, when the record holds the image's bytes or names
 * its file, an {@link ImageSource} for that tag. The adapter never opens the file: the daemon
 * reads it, only inside the session's allowed folders, and removes the source before the item
 * leaves the machine. The shapes, as each harness records them:
 *
 * - Claude Code: `{ type: 'image', source: { type: 'base64', media_type, data } }`, in a prompt
 *   and inside a tool result's content.
 * - Codex: `{ type: 'local_image', path }` (a `UserMessage`), `{ type: 'input_image',
 *   image_url: 'data:…' }` (a `response_item`).
 * - Grok: `{ type: 'image', data, mimeType, uri }` (`uri` is Grok's own copy), or
 *   `{ type: 'image', url: 'data:…' }`.
 * - Pi: `{ type: 'image', data, mimeType }`.
 */
import {
  filePathOfUri,
  type ImageSource,
  type ImageSourceCarrier,
  machinePathBasename,
  parseBase64DataUrl,
  type TranscriptTag,
} from '@podium/model'

type Block = Record<string, unknown>

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

/** Whether a content block is an image, in any harness's shape. */
export function isImageBlock(block: unknown): block is Block {
  if (typeof block !== 'object' || block === null) return false
  const type = str((block as Block).type)
  return type === 'image' || type === 'local_image' || type === 'input_image'
}

/** Where an image block's bytes are, without the tag index; undefined when nowhere we read. */
export function imageBlockSource(
  block: Block,
): { base64: string; mediaType?: string } | { file: string } | undefined {
  const source = block.source as Block | undefined
  if (source && typeof source === 'object') {
    if (source.type === 'base64' && str(source.data))
      return {
        base64: source.data as string,
        ...(str(source.media_type) ? { mediaType: source.media_type as string } : {}),
      }
    return undefined
  }
  const data = str(block.data)
  if (data) {
    const mediaType = str(block.mimeType) ?? str(block.mime_type) ?? str(block.media_type)
    return { base64: data, ...(mediaType ? { mediaType } : {}) }
  }
  for (const key of ['url', 'image_url'] as const) {
    const url = str(block[key])
    const parsed = url ? parseBase64DataUrl(url) : undefined
    if (parsed) return parsed
  }
  const path = str(block.path) ?? (str(block.uri) ? filePathOfUri(block.uri as string) : undefined)
  return path ? { file: path } : undefined
}

/** The file an image block names, when it names one. */
export function imageBlockPath(block: Block): string | undefined {
  return str(block.path) ?? (str(block.uri) ? filePathOfUri(block.uri as string) : undefined)
}

/** The label an image block carries: the name of the file it names, when it names one. */
export function imageBlockLabel(block: Block): string | undefined {
  const path = imageBlockPath(block)
  return path ? machinePathBasename(path) : undefined
}

/**
 * Collects an item's tags and the sources of its image tags, in order: push every tag through
 * here and spread {@link ImageTags.carrier} into the item.
 */
export class ImageTags {
  readonly tags: TranscriptTag[] = []
  readonly sources: ImageSource[] = []

  /** A tag that is not an image's (a document, a file). */
  push(tag: TranscriptTag): void {
    this.tags.push(tag)
  }

  /** An image block: its tag, and where its bytes are when the record says. */
  image(block: Block, label = imageBlockLabel(block)): TranscriptTag {
    const path = imageBlockPath(block)
    const tag: TranscriptTag = {
      kind: 'image',
      ...(label ? { label } : {}),
      ...(path ? { path } : {}),
    }
    const source = imageBlockSource(block)
    if (source) this.sources.push({ tag: this.tags.length, ...source })
    this.tags.push(tag)
    return tag
  }

  /** `{ tags, imageSources }` for an item, each only when not empty. */
  carrier(): { tags?: TranscriptTag[] } & ImageSourceCarrier {
    return {
      ...(this.tags.length > 0 ? { tags: this.tags } : {}),
      ...(this.sources.length > 0 ? { imageSources: this.sources } : {}),
    }
  }
}
