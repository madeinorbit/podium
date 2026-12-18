import { type JSX, useEffect, useState } from 'react'
import { MediaLightbox, type MediaLightboxItem } from '@/components/MediaLightbox'

/** A transcript image in the viewer. `load`: a stored image (POD-9064) whose `src` is its
 * preview; the image itself is fetched only when the viewer shows it, then replaces the preview. */
export interface ChatLightboxItem extends MediaLightboxItem {
  load?: () => Promise<string | undefined>
}

export interface ChatImagePreview {
  items: readonly MediaLightboxItem[]
  index: number
}

export type OpenChatImage = (
  src: string,
  items?: readonly MediaLightboxItem[],
  index?: number,
) => void

function OpenImageLightbox({
  preview,
  onClose,
}: {
  preview: ChatImagePreview
  onClose: () => void
}): JSX.Element {
  const [index, setIndex] = useState(preview.index)
  // Full images loaded so far, by position: each replaces its preview once it is in.
  const [full, setFull] = useState<ReadonlyMap<number, string>>(() => new Map())
  const current = preview.items[index] as ChatLightboxItem | undefined
  useEffect(() => {
    const load = current?.load
    if (!load || full.has(index)) return
    let alive = true
    void load().then((src) => {
      if (alive && src) setFull((now) => new Map(now).set(index, src))
    })
    return () => {
      alive = false
    }
  }, [current, index, full])
  const items = full.size
    ? preview.items.map((item, at) => {
        const src = full.get(at)
        return src ? { ...item, src } : item
      })
    : preview.items
  return (
    <MediaLightbox
      items={items}
      index={index}
      onIndexChange={setIndex}
      onClose={onClose}
      navigationLabel="image"
    />
  )
}

/** Transcript images share the artifact preview's modal and Escape handling. */
export function ImageLightbox({
  src,
  onClose,
}: {
  src: string | ChatImagePreview | null
  onClose: () => void
}): JSX.Element | null {
  if (!src) return null
  const preview: ChatImagePreview =
    typeof src === 'string' ? { items: [{ kind: 'image', src, label: 'Preview' }], index: 0 } : src
  return (
    <OpenImageLightbox
      key={preview.items[preview.index]?.src}
      preview={preview}
      onClose={onClose}
    />
  )
}
