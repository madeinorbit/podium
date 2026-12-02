import type { CellRendererProps } from '@react-native/virtualized-lists'
import {
  createContext,
  type ForwardedRef,
  forwardRef,
  type ReactElement,
  type RefAttributes,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import { FlatList, Platform, type ScrollView, View } from 'react-native'
import { ScrollViewMarker } from 'react-native-screens/experimental'
import { useNativeTranscriptScroll } from '../hooks/useNativeTranscriptScroll'
import { listWindow } from './list-window'
import { type MeasureTranscriptCell, NativeTranscriptTarget } from './native-transcript-target'
import type { TranscriptViewportHandle, TranscriptViewportProps } from './TranscriptViewport.types'
import {
  type ActivityBounds,
  ActivityViewportContext,
  useActivityViewport,
} from './transcript-activity'

type NativeScrollHost = ReturnType<ScrollView['getNativeScrollRef']>
const TargetCells = createContext<{
  target: NativeTranscriptTarget
  scrollHost(): NativeScrollHost | undefined
} | null>(null)

/** Cell layout changes can move a live line without a scroll event. */
function MeasuredCell<Item>({
  cellKey,
  index: _index,
  item: _item,
  onLayout,
  ...props
}: CellRendererProps<Item>) {
  const viewport = useContext(ActivityViewportContext)
  const cells = useContext(TargetCells)
  const view = useRef<View>(null)
  const read = useCallback<MeasureTranscriptCell>(
    (receive) => {
      const host = cells?.scrollHost()
      // measureLayout excludes the scroll transform. Both y and the final
      // scroll offset are in content coordinates, even while Fabric's shadow
      // scroll state and UIKit's latest onScroll event disagree.
      if (host)
        view.current?.measureLayout(host, (x, y, width, height) => receive({ x, y, width, height }))
    },
    [cells],
  )
  useLayoutEffect(() => cells?.target.register(cellKey, read), [cellKey, read, cells])
  return (
    <View
      {...props}
      ref={view}
      collapsable={false}
      onLayout={(event) => {
        onLayout?.(event)
        viewport?.refresh()
        cells?.target.cellLayout(cellKey)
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
  const insets = useRef(visibleInsets)
  const top = visibleInsets?.top ?? 0
  const bottom = visibleInsets?.bottom ?? 0
  const lookup = useRef(positionOfKey)
  const readBounds = useCallback((receive: (bounds: ActivityBounds) => void) => {
    // FlatList's declaration still names ScrollViewComponent here, but this
    // method returns the same native host as ScrollView.getNativeScrollRef.
    const node = listRef.current?.getNativeScrollRef() as NativeScrollHost | undefined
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
  const target = useMemo(
    () =>
      new NativeTranscriptTarget({
        positionOfKey: (key) => lookup.current(key),
        readBounds: (receive) =>
          readBounds((bounds) => {
            const { top = 0, bottom = 0 } = insets.current ?? {}
            receive({
              ...bounds,
              y: top,
              height: Math.max(0, bounds.height - top - bottom),
            })
          }),
        scrollToIndex: (options) => listRef.current?.scrollToIndex(options),
        scrollToOffset: (options) => listRef.current?.scrollToOffset(options),
      }),
    [readBounds],
  )
  const cells = useMemo(
    () => ({
      target,
      scrollHost: () => listRef.current?.getNativeScrollRef() as NativeScrollHost | undefined,
    }),
    [target],
  )
  useLayoutEffect(() => {
    lookup.current = positionOfKey
    target.layoutChanged()
  }, [positionOfKey, target])
  useLayoutEffect(() => {
    insets.current = { top, bottom }
    target.layoutChanged()
  }, [top, bottom, target])
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversation changes cancel pending native measurements.
  useLayoutEffect(() => {
    target.cancel()
    return target.cancel
  }, [identity, target])
  useImperativeHandle(
    ref,
    () => ({
      pinToNewest() {
        target.cancel()
        scroll.jumpToBottom()
      },
      retainPosition() {
        target.cancel()
        scroll.readAtTarget()
      },
      cancelScrollToIndex: target.cancel,
      scrollToIndex(options) {
        scroll.readAtTarget()
        const item = props.data[options.index]
        if (item === undefined) {
          target.cancel()
          return
        }
        target.request(props.keyExtractor(item, options.index), options)
      },
    }),
    [target, props.data, props.keyExtractor, scroll.jumpToBottom, scroll.readAtTarget],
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
        target.cancel()
        scroll.release()
      }}
      onScrollEndDrag={scroll.onScrollSettle}
      onMomentumScrollEnd={scroll.onScrollSettle}
      onLayout={(event) => {
        viewport.measure()
        scroll.onLayout(event)
        target.layoutChanged()
      }}
      onContentSizeChange={(width, height) => {
        viewport.refresh()
        scroll.onContentSizeChange(width, height)
        target.layoutChanged()
      }}
      scrollEventThrottle={16}
      onScrollToIndexFailed={({ index, averageItemLength }) => {
        scrollToOffset(Math.max(0, index * averageItemLength))
      }}
    />
  )
  // Configure the actual UIScrollView when it mounts, including after the
  // transcript/composer loading boundary. A screen-level option is applied
  // before that scroll view exists and the v4 stack does not revisit it.
  // The marker also preserves the first-descendant chain for UIKit's header.
  return Platform.OS === 'ios' ? (
    <ScrollViewMarker style={{ flex: 1, minHeight: 0 }} scrollEdgeEffects={{ top: 'soft' }}>
      <ActivityViewportContext value={viewport}>
        <TargetCells value={cells}>{list}</TargetCells>
      </ActivityViewportContext>
    </ScrollViewMarker>
  ) : (
    <ActivityViewportContext value={viewport}>
      <TargetCells value={cells}>{list}</TargetCells>
    </ActivityViewportContext>
  )
}) as <Item>(
  props: TranscriptViewportProps<Item> & RefAttributes<TranscriptViewportHandle>,
) => ReactElement
