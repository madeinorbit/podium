import type { CellRendererProps } from '@react-native/virtualized-lists'
import {
  type ForwardedRef,
  forwardRef,
  type ReactElement,
  type RefAttributes,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from 'react'
import { FlatList, Platform, type ScrollView, View } from 'react-native'
import { ScrollViewMarker } from 'react-native-screens/experimental'
import { useNativeTranscriptScroll } from '../hooks/useNativeTranscriptScroll'
import { listWindow } from './list-window'
import type { TranscriptViewportHandle, TranscriptViewportProps } from './TranscriptViewport.types'
import {
  type ActivityBounds,
  ActivityViewportContext,
  useActivityViewport,
} from './transcript-activity'

/** Cell layout changes can move a live line without a scroll event. */
function MeasuredCell<Item>({
  cellKey: _key,
  index: _index,
  item: _item,
  onLayout,
  ...props
}: CellRendererProps<Item>) {
  const viewport = useContext(ActivityViewportContext)
  return (
    <View
      {...props}
      onLayout={(event) => {
        onLayout?.(event)
        viewport?.refresh()
      }}
    />
  )
}

export const TranscriptViewport = forwardRef(function NativeViewport<Item>(
  {
    identity,
    anchorKeys: _anchorKeys,
    positionOfKey,
    moreAbove,
    loadingOlder,
    onLoadOlder,
    onFollowChange,
    ListFooterComponent,
    visibleInsets,
    ...props
  }: TranscriptViewportProps<Item>,
  ref: ForwardedRef<TranscriptViewportHandle>,
) {
  const listRef = useRef<FlatList<Item>>(null)
  const pendingTarget = useRef<{
    key: string
    options: Parameters<TranscriptViewportHandle['scrollToIndex']>[0]
    attempts: number
    failed: boolean
  } | null>(null)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lookup = useRef(positionOfKey)
  useLayoutEffect(() => {
    lookup.current = positionOfKey
  }, [positionOfKey])
  const cancelScrollToIndex = useCallback(() => {
    pendingTarget.current = null
    if (retryTimer.current !== null) clearTimeout(retryTimer.current)
    retryTimer.current = null
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a conversation change cancels a pending native target before its new rows commit.
  useLayoutEffect(() => {
    cancelScrollToIndex()
    return cancelScrollToIndex
  }, [identity, cancelScrollToIndex])
  const attemptTarget = useCallback(() => {
    retryTimer.current = null
    const target = pendingTarget.current
    if (!target) return
    const index = lookup.current(target.key)
    if (index === undefined) {
      pendingTarget.current = null
      return
    }
    target.failed = false
    target.attempts++
    listRef.current?.scrollToIndex({ ...target.options, index })
    // RN reports an unmeasured index synchronously. A successful measured
    // request ends the retry; layout changes then retain the reader normally.
    if (!target.failed) pendingTarget.current = null
  }, [])
  const readBounds = useCallback((receive: (bounds: ActivityBounds) => void) => {
    // FlatList's declaration still names ScrollViewComponent here, but this
    // method returns the same native host as ScrollView.getNativeScrollRef.
    const node = listRef.current?.getNativeScrollRef() as
      | ReturnType<ScrollView['getNativeScrollRef']>
      | undefined
    node?.measureInWindow((x, y, width, height) => receive({ x, y, width, height }))
  }, [])
  const viewport = useActivityViewport(readBounds, visibleInsets)
  const scrollToOffset = useCallback((offset: number) => {
    listRef.current?.scrollToOffset({ offset, animated: false })
  }, [])
  const scroll = useNativeTranscriptScroll({
    identity,
    moreAbove,
    loadingOlder,
    onLoadOlder,
    onFollowChange,
    scrollToOffset,
  })
  useImperativeHandle(
    ref,
    () => ({
      pinToNewest() {
        cancelScrollToIndex()
        scroll.jumpToBottom()
      },
      retainPosition() {
        cancelScrollToIndex()
        scroll.readAtTarget()
      },
      cancelScrollToIndex,
      scrollToIndex(options) {
        cancelScrollToIndex()
        scroll.readAtTarget()
        const item = props.data[options.index]
        if (item === undefined) return
        pendingTarget.current = {
          key: props.keyExtractor(item, options.index),
          options,
          attempts: 0,
          failed: false,
        }
        attemptTarget()
      },
    }),
    [
      attemptTarget,
      cancelScrollToIndex,
      props.data,
      props.keyExtractor,
      scroll.jumpToBottom,
      scroll.readAtTarget,
    ],
  )
  const list = (
    <FlatList
      {...props}
      {...listWindow}
      CellRendererComponent={MeasuredCell}
      ListFooterComponent={ListFooterComponent}
      // The native chat pager must bind its header edge to this list, never
      // to a loading skeleton, message preview or the composer's UITextView.
      testID="chat-transcript-scroll-view"
      ref={listRef}
      maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
      // A status-bar tap (or a ••• tap that lands in the status-bar band)
      // must not fling a chat to its oldest loaded page; Newest and Find are
      // how the transcript moves on request.
      scrollsToTop={false}
      onScroll={(event) => {
        viewport.refresh()
        scroll.onScroll(event)
      }}
      onScrollBeginDrag={() => {
        cancelScrollToIndex()
        scroll.release()
      }}
      onScrollEndDrag={scroll.onScrollSettle}
      onMomentumScrollEnd={scroll.onScrollSettle}
      onLayout={(event) => {
        viewport.measure()
        scroll.onLayout(event)
      }}
      onContentSizeChange={(width, height) => {
        viewport.refresh()
        scroll.onContentSizeChange(width, height)
      }}
      scrollEventThrottle={16}
      onScrollToIndexFailed={({ index, averageItemLength }) => {
        const target = pendingTarget.current
        if (target) target.failed = true
        scrollToOffset(Math.max(0, index * averageItemLength))
        // Moving to the estimate lets FlatList measure the target's window.
        // Retry by key, since a page can prepend or a fold can change slots.
        if (target && target.attempts < 8) retryTimer.current = setTimeout(attemptTarget, 100)
        else pendingTarget.current = null
      }}
    />
  )
  // Configure the actual UIScrollView when it mounts, including after the
  // transcript/composer loading boundary. A screen-level option is applied
  // before that scroll view exists and the v4 stack does not revisit it.
  // The marker also preserves the first-descendant chain for UIKit's header.
  return Platform.OS === 'ios' ? (
    <ScrollViewMarker style={{ flex: 1, minHeight: 0 }} scrollEdgeEffects={{ top: 'soft' }}>
      <ActivityViewportContext value={viewport}>{list}</ActivityViewportContext>
    </ScrollViewMarker>
  ) : (
    <ActivityViewportContext value={viewport}>{list}</ActivityViewportContext>
  )
}) as <Item>(
  props: TranscriptViewportProps<Item> & RefAttributes<TranscriptViewportHandle>,
) => ReactElement
