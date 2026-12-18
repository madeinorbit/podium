/**
 * IMAGES IN A CONVERSATION (POD-9064), the part web and phone share.
 *
 * An image tag the daemon stored carries a {@link TranscriptImage}: its body's SHA-256, its true
 * size and its upright width and height. A view reserves the image's space from width and height
 * before anything loads, shows the preview (`GET /files/chat-body/<session>/<sha256>/preview`),
 * and loads the full image (`…/<sha256>`) only in the lightbox. All of it is served by the api
 * role from the database and file storage, so it shows with the machine off.
 *
 * ONE IMAGE IS SHOWN ONCE ({@link planItemImages}). The same picture can reach an item three
 * ways: as the attachment a person sent through Podium (the message names it by its upload id),
 * as the harness's record of it (a stored image tag), and as the upload path the record names
 * (Claude's companion record, Codex's `local_image`). A stored tag is matched to an attachment by
 * the Podium upload path it names; two stored tags of the same bytes by their hash; a stored tag
 * that names no path (Claude keeps the bytes inline) by order, as Claude writes its image blocks
 * and their paths pairwise.
 */
import { machinePathBasename, type TranscriptImage, type TranscriptTag } from '@podium/model'
import { chatBodyPreviewReadPath, chatBodyReadPath } from '@podium/protocol'
import { isImagePath, stagedAttachmentId } from './chat'
import { formatBytes } from './long-output'

/** The URLs of a stored image: its preview and the image itself. */
export function chatImageUrls(
  httpOrigin: string,
  sessionId: string,
  image: Pick<TranscriptImage, 'sha256'>,
): { readonly preview: string; readonly full: string } {
  const origin = httpOrigin.replace(/\/+$/, '')
  return {
    preview: `${origin}${chatBodyPreviewReadPath(sessionId, image.sha256)}`,
    full: `${origin}${chatBodyReadPath(sessionId, image.sha256)}`,
  }
}

/** The box an image is shown in, its aspect kept, within `maxWidth` × `maxHeight`; never larger
 * than the image itself. Known before any byte loads, so the row never changes height. */
export function chatImageBox(
  image: Pick<TranscriptImage, 'width' | 'height'>,
  maxWidth: number,
  maxHeight: number,
): { readonly width: number; readonly height: number } {
  const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height)
  return {
    width: Math.max(1, Math.round(image.width * scale)),
    height: Math.max(1, Math.round(image.height * scale)),
  }
}

/** What a stored image says about itself: "1200 × 800 · 340 kB", and for an image of which only
 * the preview was kept, that and its true size. */
export function chatImageFacts(image: TranscriptImage): {
  readonly dimensions: string
  readonly size: string
  readonly previewOnly: string | undefined
} {
  return {
    dimensions: `${image.width} × ${image.height}`,
    size: formatBytes(image.bytes),
    previewOnly:
      image.kept === 'preview'
        ? `Only the preview was kept: the image is ${formatBytes(image.bytes)}`
        : undefined,
  }
}

/** The words for an image whose file was gone or not an image. */
export const IMAGE_NOT_AVAILABLE = 'image not available'

/** An attachment a person sent through Podium, as a message names it. */
export interface ChatImageAttachment {
  readonly id?: string | undefined
  readonly filename: string
  readonly kind: 'image' | 'file'
}

export interface PlannedChatImage {
  /** Stable within the item: the body's hash. */
  readonly key: string
  readonly image: TranscriptImage
  readonly label: string
}

export interface ItemImagePlan<A extends ChatImageAttachment> {
  /** Stored images, each once. */
  readonly stored: readonly PlannedChatImage[]
  /** Images whose file was gone or not an image: one "image not available" each, with its label. */
  readonly unavailable: readonly { readonly key: string; readonly label: string }[]
  /** Paths the stored images did not take, shown as before (the machine's copy, or a chip). */
  readonly paths: readonly string[]
  /** Attachments the stored images did not take. */
  readonly attachments: readonly A[]
  /** Tags left: files, and images nobody stored. Only when no path names the item's files. */
  readonly tags: readonly TranscriptTag[]
}

/** Which of an item's images and files to show, each once. */
export function planItemImages<A extends ChatImageAttachment>(input: {
  readonly tags: readonly TranscriptTag[]
  readonly paths: readonly string[]
  readonly attachments: readonly A[]
}): ItemImagePlan<A> {
  const paths = [...input.paths]
  const attachments = [...input.attachments]
  const takeAttachment = (id: string | undefined): A | undefined => {
    if (!id) return undefined
    const at = attachments.findIndex((a) => a.id?.toLowerCase() === id)
    return at < 0 ? undefined : attachments.splice(at, 1)[0]
  }
  const takePath = (match: (path: string) => boolean): string | undefined => {
    const at = paths.findIndex(match)
    return at < 0 ? undefined : paths.splice(at, 1)[0]
  }

  const stored: PlannedChatImage[] = []
  const seen = new Set<string>()
  const unnamed: { index: number; tag: TranscriptTag }[] = []
  for (const tag of input.tags) {
    if (!tag.image) continue
    // The same bytes twice (two records of one picture): once.
    if (seen.has(tag.image.sha256)) continue
    seen.add(tag.image.sha256)
    let label = tag.label
    if (tag.path) {
      // Named by its upload path: the attachment and the path it was staged at are this image.
      const id = stagedAttachmentId(tag.path)
      const attachment = takeAttachment(id)
      takePath((path) => path === tag.path || (!!id && stagedAttachmentId(path) === id))
      label = attachment?.filename ?? label ?? machinePathBasename(tag.path)
    } else unnamed.push({ index: stored.length, tag })
    stored.push({ key: tag.image.sha256, image: tag.image, label: label ?? 'image' })
  }
  // Inline images name no path: pair them in order with the image paths and attachments left.
  for (const { index, tag } of unnamed) {
    const path = takePath(isImagePath)
    const attachment = path
      ? takeAttachment(stagedAttachmentId(path))
      : (() => {
          const at = attachments.findIndex((a) => a.kind === 'image')
          return at < 0 ? undefined : attachments.splice(at, 1)[0]
        })()
    const label =
      attachment?.filename ?? tag.label ?? (path ? machinePathBasename(path) : undefined)
    const planned = stored[index]
    if (planned && label) stored[index] = { ...planned, label }
  }

  const unavailable: { key: string; label: string }[] = []
  const said = new Set<string>()
  for (const tag of input.tags) {
    if (!tag.unavailable) continue
    const key = tag.path ?? tag.label ?? `#${unavailable.length}`
    if (said.has(key)) continue
    said.add(key)
    if (tag.path) {
      const id = stagedAttachmentId(tag.path)
      takePath((path) => path === tag.path)
      // The person's own copy is stored with the issue: that one shows instead.
      if (id && attachments.some((a) => a.id?.toLowerCase() === id)) continue
    }
    unavailable.push({ key, label: tag.label ?? IMAGE_NOT_AVAILABLE })
  }

  const rest = input.tags.filter((tag) => !tag.image && !tag.unavailable)
  return {
    stored,
    unavailable,
    paths,
    attachments,
    // Path-bearing items name their files by path; their tags only repeat them.
    tags: input.paths.length === 0 ? rest : [],
  }
}
