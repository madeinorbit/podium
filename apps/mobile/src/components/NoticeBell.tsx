/**
 * THE BELL ON THE WORK HEADER (POD-6881, spec §13): my unread notices at a
 * glance, and the way to the inbox that lists them.
 */

import { unreadNoticeCount } from '@podium/client-graph/notice-inbox'
import type { MobxPool } from '@podium/client-graph/pool'
import { useRouter } from 'expo-router'
import { observer } from 'mobx-react-lite'
import { StyleSheet, Text, View } from 'react-native'
import { useMobilePoolProjection } from '../client/mobile-pool'
import { color, mono } from '../theme/theme'
import { Icon } from './Icon'
import { Bell, BellRing } from './icons'
import { HeaderButton } from './Screen'

const readUnread = (pool: MobxPool) => unreadNoticeCount(pool)

/** How many of my notices I have not read; 0 while the pool attaches. */
export function useUnreadNotices(): number {
  return useMobilePoolProjection(readUnread, 0)
}

export const NoticeBell = observer(function NoticeBell({ size = 34 }: { size?: 28 | 32 | 34 }) {
  const router = useRouter()
  const unread = useUnreadNotices()
  return (
    <HeaderButton
      size={size}
      label={unread === 0 ? 'Inbox' : `Inbox, ${unread} unread`}
      onPress={() => router.push('/inbox')}
    >
      <View testID="notice-bell">
        <Icon as={unread > 0 ? BellRing : Bell} size={18} color={color.text} />
        {unread > 0 ? (
          <View style={styles.pill} testID="notice-bell-count">
            <Text style={styles.count}>{unread > 99 ? '99+' : unread}</Text>
          </View>
        ) : null}
      </View>
    </HeaderButton>
  )
})

const styles = StyleSheet.create({
  // Over the button's corner, clear of the bell itself.
  pill: {
    position: 'absolute',
    top: -13,
    left: 11,
    minWidth: 17,
    height: 17,
    paddingHorizontal: 4,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.needsYou,
  },
  count: { ...mono(700), color: color.onAccent, fontSize: 10, lineHeight: 13 },
})
