import { chatImageFacts, IMAGE_NOT_AVAILABLE } from '@podium/client-core/values'
import type { TranscriptImage } from '@podium/model/browser'
import { ChevronRight, Expand, ImageOff, Images } from 'lucide-react'
import { type CSSProperties, type JSX, useState } from 'react'
import { loadedChatBodyImage, loadFullChatImage, useChatBodyImage } from './chat-body-image'
import type { ChatLightboxItem, OpenChatImage } from './ImageLightbox'
import './chat-image-gallery.css'

export interface ChatGalleryImage extends ChatLightboxItem {
  kind: 'image'
  path?: string
  /** A stored image (POD-9064): its upright size, its preview's URL and the image's URL. The
   * tile reserves the image's box from its size, shows the preview, and the lightbox alone
   * loads the image. `src` is unused until the preview is in. */
  stored?: { image: TranscriptImage; previewUrl: string; fullUrl: string }
}

/** An empty image, for a viewer opened before a preview is in. */
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=='

/** The item as the viewer gets it: a stored image shows its preview while the image loads. */
function forViewer(item: ChatGalleryImage): ChatGalleryImage {
  const stored = item.stored
  if (!stored) return item
  const fullUrl = stored.fullUrl
  return {
    ...item,
    src: loadedChatBodyImage(stored.previewUrl) ?? BLANK,
    ...(stored.image.kept === 'whole' ? { load: () => loadFullChatImage(fullUrl) } : {}),
  }
}

/**
 * A STORED IMAGE'S FRAME CONTENT (POD-9064). The box takes the image's aspect from its width and
 * height before any byte loads, inside the tile's fixed frame, so neither the row nor the box
 * moves when the preview arrives or the image is opened.
 */
function StoredImage({
  stored,
  label,
}: {
  stored: NonNullable<ChatGalleryImage['stored']>
  label: string
}): JSX.Element {
  const preview = useChatBodyImage(stored.previewUrl)
  const { width, height } = stored.image
  const box = { '--chat-image-aspect': `${width / height}` } as CSSProperties
  return (
    <span
      className="chat-image-stored"
      data-state={preview.state}
      style={box}
      data-width={width}
      data-height={height}
    >
      {preview.state === 'ready' ? (
        <img src={preview.url} alt={label} width={width} height={height} />
      ) : preview.state === 'lost' ? (
        <span className="chat-image-unavailable">
          <ImageOff size={22} aria-hidden="true" />
          <span>{IMAGE_NOT_AVAILABLE}</span>
        </span>
      ) : null}
    </span>
  )
}

function ImageTile({
  item,
  index,
  count,
  onOpen,
  onOpenFile,
}: {
  item: ChatGalleryImage
  index: number
  count: number
  onOpen: () => void
  onOpenFile?: (path: string) => void
}): JSX.Element {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const failed = !item.stored && failedSrc === item.src
  const previewOnly = item.stored ? chatImageFacts(item.stored.image).previewOnly : undefined
  const wideExtra = index === 2 ? count - 3 : 0
  const narrowExtra = index === 1 ? count - 2 : 0
  return (
    <button
      data-pressable
      type="button"
      className="chat-image-tile"
      aria-label={`Open ${item.label}, image ${index + 1} of ${count}`}
      aria-haspopup={failed && item.path && onOpenFile ? undefined : 'dialog'}
      title={`Open ${item.label}`}
      onClick={(event) => {
        event.stopPropagation()
        if (failed && item.path && onOpenFile) onOpenFile(item.path)
        else onOpen()
      }}
    >
      {/* A fixed-height frame: the row's height does not wait for the image. */}
      <span className="chat-image-frame" data-transcript-sized="">
        {item.stored ? (
          <StoredImage stored={item.stored} label={item.label} />
        ) : failed ? (
          <span className="chat-image-unavailable">
            <ImageOff size={22} aria-hidden="true" />
            <span>Preview unavailable</span>
          </span>
        ) : (
          <img
            key={item.src}
            src={item.src}
            alt={item.label}
            loading="lazy"
            onError={() => setFailedSrc(item.src)}
          />
        )}
        {wideExtra > 0 && (
          <span className="chat-image-more chat-image-more--wide" aria-hidden="true">
            <strong>+{wideExtra}</strong>
            <span>more {wideExtra === 1 ? 'image' : 'images'}</span>
          </span>
        )}
        {narrowExtra > 0 && (
          <span className="chat-image-more chat-image-more--narrow" aria-hidden="true">
            <strong>+{narrowExtra}</strong>
            <span>more {narrowExtra === 1 ? 'image' : 'images'}</span>
          </span>
        )}
      </span>
      <span className="chat-image-caption" title={previewOnly}>
        <span>{item.label}</span>
        {item.stored?.image.kept === 'preview' && (
          <span className="chat-image-size">{chatImageFacts(item.stored.image).size}</span>
        )}
        <Expand size={12} aria-hidden="true" />
      </span>
    </button>
  )
}

/** Container queries follow pane width, including split desktop panes, without
 * adding resize state to every message. All images remain in the viewer. */
export function ChatImageGallery({
  items,
  onOpenImage,
  onOpenFile,
}: {
  items: readonly ChatGalleryImage[]
  onOpenImage: OpenChatImage
  onOpenFile?: (path: string) => void
}): JSX.Element | null {
  if (!items.length) return null
  const open = (index: number): void => {
    const viewed = items.map(forViewer)
    const item = viewed[index]
    if (item) onOpenImage(item.src, viewed, index)
  }
  return (
    <section
      className="chat-image-gallery"
      data-count={items.length}
      aria-label={`Message attachments, ${items.length} ${items.length === 1 ? 'image' : 'images'}`}
    >
      <div className="chat-image-gallery-heading">
        <span>
          <Images size={14} aria-hidden="true" />
          {items.length} {items.length === 1 ? 'image' : 'images'}
        </span>
        <button
          data-pressable
          type="button"
          className="chat-image-view-all"
          aria-haspopup="dialog"
          onClick={(event) => {
            event.stopPropagation()
            open(0)
          }}
        >
          {items.length === 1 ? 'Open image' : 'View all'}
          <ChevronRight size={12} aria-hidden="true" />
        </button>
      </div>
      <div className="chat-image-grid">
        {items.slice(0, 3).map((item, index) => (
          <ImageTile
            // biome-ignore lint/suspicious/noArrayIndexKey: upload order is fixed; preserve the focused button when its stored-copy URL arrives.
            key={`${item.path ?? item.label}:${index}`}
            item={item}
            index={index}
            count={items.length}
            onOpen={() => open(index)}
            onOpenFile={onOpenFile}
          />
        ))}
      </div>
    </section>
  )
}
