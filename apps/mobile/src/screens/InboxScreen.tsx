/**
 * MY NOTICES ON THE PHONE (POD-6881, credential management spec §13): the
 * notices the Work tab's bell counts, newest first. Tapping one marks it read
 * and opens what it is about. The session roster lives on the Work tab; this
 * screen holds only what needs me beyond my own agents.
 */
import { relativeTime } from '@podium/client-core/focus'
import { here } from '@podium/client-graph/lookup'
import {
  inboxNoticeIds,
  markAllNoticesRead,
  markNoticeRead,
  noticeDestination,
  unreadNoticeCount,
} from '@podium/client-graph/notice-inbox'
import type { MobxPool } from '@podium/client-graph/pool'
import type { SessionId } from '@podium/model'
import { useRouter } from 'expo-router'
import { observer } from 'mobx-react-lite'
import { useState } from 'react'
import { FlatList, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { useBooting, useTrpc } from '../client/hooks'
import { useMobilePool, useMobilePoolProjection } from '../client/mobile-pool'
import { Icon } from '../components/Icon'
import {
  type AppIcon,
  Bell,
  CheckCircle2,
  Inbox as InboxIcon,
  MessageCircleQuestion,
  Monitor,
  Unlock,
  Users,
} from '../components/icons'
import { TasksSkeleton } from '../components/LaunchPlaceholders'
import { GUTTER } from '../components/list-controls'
import { listWindow } from '../components/list-window'
import { HeaderButton, Screen } from '../components/Screen'
import { EmptyState } from '../components/ui'
import { useContentBottomInset } from '../hooks/useContentBottomInset'
import { useAgeNow } from '../lib/clock-hooks'
import { sessionHref } from '../lib/session-route'
import { color, font, leading, mono, sans, space } from '../theme/theme'

const WEB = Platform.OS === 'web'

const NO_NOTICES: readonly string[] = []
const readNoticeIds = (pool: MobxPool) => inboxNoticeIds(pool)
const readUnread = (pool: MobxPool) => unreadNoticeCount(pool)

/** What a notice is about, at a glance; the desktop tray's own split. */
const KIND_ICON: Readonly<Record<string, AppIcon>> = {
  mention: Users,
  'credential-attention': Unlock,
  'credential-shared': Unlock,
  'harness-install-failing': Monitor,
  'concertmaster-ask': MessageCircleQuestion,
}

const NoticeAge = observer(function NoticeAge({ stamp }: { stamp: string }) {
  const now = useAgeNow(stamp)
  const age = relativeTime(stamp, now)?.replace(/ ago$/, '').replace('just now', 'now')
  return <Text style={styles.noticeAge}>{age}</Text>
})

/** One notice for me, read from my synced `inboxNotice` record. */
const InboxNoticeRow = observer(function InboxNoticeRow({ id }: { id: string }) {
  const pool = useMobilePool()
  const router = useRouter()
  const trpc = useTrpc()
  const notice = pool ? here(pool.model('inboxNotice', id)) : undefined
  if (notice === undefined) return null
  const open = () => {
    if (notice.unread) void markNoticeRead(trpc, notice.noticeId).catch(() => {})
    const to = noticeDestination(notice)
    if (to.kind === 'issue') router.push(`/issue/${encodeURIComponent(to.issueId)}`)
    else if (to.kind === 'session') router.push(sessionHref(to.sessionId as SessionId, '/inbox'))
    else if (to.kind === 'credential' || to.kind === 'machine') router.push('/settings')
  }
  return (
    <Pressable
      testID="inbox-notice-row"
      accessibilityRole="button"
      accessibilityLabel={notice.unread ? `Unread: ${notice.title}` : notice.title}
      onPress={open}
      style={({ pressed }) => [styles.noticeRow, pressed && styles.noticePressed]}
    >
      {WEB ? (
        <View style={styles.noticeIcon}>
          <Icon
            as={KIND_ICON[notice.kind] ?? Bell}
            size={18}
            color={notice.unread ? color.text : color.textFaint}
          />
        </View>
      ) : (
        <View style={[styles.noticeDot, !notice.unread && styles.noticeDotRead]} />
      )}
      <View style={styles.noticeText}>
        <Text
          style={[styles.noticeTitle, notice.unread && styles.noticeTitleUnread]}
          numberOfLines={2}
        >
          {notice.title}
        </Text>
        {notice.body ? (
          <Text style={styles.noticeBody} numberOfLines={WEB ? 3 : 1}>
            {notice.body}
          </Text>
        ) : null}
      </View>
      {WEB ? (
        <View style={styles.noticeTrail}>
          <NoticeAge stamp={notice.createdAt} />
          {notice.unread ? <View style={styles.noticeDot} /> : null}
        </View>
      ) : null}
    </Pressable>
  )
})

export const InboxScreen = observer(function InboxScreen() {
  const router = useRouter()
  const trpc = useTrpc()
  const booting = useBooting()
  const noticeIds = useMobilePoolProjection(readNoticeIds, NO_NOTICES)
  const unread = useMobilePoolProjection(readUnread, 0)
  const bottomInset = useContentBottomInset()
  const [markFailed, setMarkFailed] = useState(false)
  // An inbox that has not loaded is not an empty one.
  const loading = WEB && booting && noticeIds.length === 0
  const markAll = () => {
    setMarkFailed(false)
    void markAllNoticesRead(trpc).catch(() => setMarkFailed(true))
  }
  const list = (
    <FlatList
      contentInsetAdjustmentBehavior="automatic"
      {...listWindow}
      data={noticeIds}
      keyExtractor={(id) => id}
      renderItem={({ item }) => <InboxNoticeRow id={item} />}
      ListHeaderComponent={
        markFailed ? (
          <Text accessibilityLiveRegion="assertive" style={styles.failed}>
            Couldn’t mark these as read. Check your connection and try again.
          </Text>
        ) : null
      }
      ListEmptyComponent={
        <EmptyState
          icon={<Icon as={InboxIcon} size={26} color={color.textFaint} />}
          title={WEB ? 'Nothing needs you' : 'Inbox zero'}
          body={
            WEB
              ? 'Mentions, and problems with your accounts and machines, appear here.'
              : 'Nothing needs you: no mentions, and every credential works.'
          }
        />
      }
      contentContainerStyle={[styles.listContent, { paddingBottom: bottomInset + space.lg }]}
    />
  )
  if (!WEB)
    return (
      <Screen large title="Inbox" subtitle={unread > 0 ? `${unread} unread` : 'all read'}>
        {list}
      </Screen>
    )
  // A pushed screen: only the compact header has the way back.
  return (
    <Screen
      title="Inbox"
      {...(loading || noticeIds.length === 0
        ? {}
        : { subtitle: unread > 0 ? `${unread} unread` : 'All read' })}
      onBack={() => (router.canGoBack() ? router.back() : router.replace('/work'))}
      backLabel="Back"
      right={
        unread > 0 ? (
          <HeaderButton size={34} label="Mark all as read" onPress={markAll}>
            <Icon as={CheckCircle2} size={18} color={color.text} />
          </HeaderButton>
        ) : undefined
      }
    >
      {loading ? <TasksSkeleton /> : list}
    </Screen>
  )
})

const styles = StyleSheet.create({
  listContent: { flexGrow: 1 },
  noticeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: WEB ? space.md : space.sm,
    paddingHorizontal: WEB ? GUTTER : space.md + 2,
    paddingVertical: WEB ? space.md : space.sm + 2,
  },
  noticePressed: { backgroundColor: color.hairline },
  noticeIcon: { width: 20, height: 22, alignItems: 'center', justifyContent: 'center' },
  noticeTrail: { height: 22, flexDirection: 'row', alignItems: 'center', gap: space.sm },
  noticeAge: { ...mono(400), color: color.textFaint, fontSize: font.micro },
  noticeDot: {
    width: 6,
    height: 6,
    marginTop: WEB ? 0 : 7,
    borderRadius: 3,
    backgroundColor: color.needsYouText,
  },
  noticeDotRead: { backgroundColor: 'transparent' },
  noticeText: { flex: 1, minWidth: 0, gap: WEB ? space.xs : 2 },
  noticeTitle: {
    ...sans(400),
    color: color.textDim,
    fontSize: WEB ? font.small : font.body,
    ...(WEB ? { lineHeight: 22 } : {}),
  },
  noticeTitleUnread: { ...sans(600), color: color.text },
  noticeBody: {
    ...sans(400),
    color: color.textFaint,
    fontSize: WEB ? font.tiny : font.small,
    ...(WEB ? { lineHeight: leading(font.tiny, 'prose') } : {}),
  },
  failed: {
    ...sans(400),
    paddingHorizontal: GUTTER,
    paddingVertical: space.md,
    color: color.dangerText,
    fontSize: font.tiny,
  },
})
