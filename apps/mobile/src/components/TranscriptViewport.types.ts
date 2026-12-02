import type { ReactElement } from 'react'
import type { ListRenderItem, ScrollViewProps } from 'react-native'

export interface TranscriptViewportHandle {
  pinToNewest(): void
  /** Enter reading before a disclosure changes the content's height. */
  retainPosition?(): void
  cancelScrollToIndex?(): void
  scrollToIndex(options: { index: number; animated: boolean; viewPosition?: number }): void
}

export interface TranscriptViewportProps<Item> extends ScrollViewProps {
  identity: string
  data: readonly Item[]
  /** Source-owned membership version for a stable observable data array. */
  extraData?: unknown
  keyExtractor(item: Item, index: number): string
  /** Maintained row-key and folded-item aliases, addressed in display order. */
  positionOfKey(key: string): number | undefined
  anchorKeys?: (item: Item) => readonly string[]
  renderItem: ListRenderItem<Item>
  ListEmptyComponent?: ReactElement
  ListFooterComponent?: ReactElement
  /** Opaque chrome overlays the native scroll frame without resizing it. */
  visibleInsets?: { top: number; bottom: number }
  moreAbove?: boolean
  loadingOlder?: boolean
  onLoadOlder?: () => void
  onFollowChange?: (following: boolean) => void
}
