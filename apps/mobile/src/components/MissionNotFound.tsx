import { useRouter } from 'expo-router'
import { Platform } from 'react-native'
import { useConnected } from '../client/hooks'
import { MissingRecord } from './MissingRecord'
import { EmptyState } from './ui'

/**
 * A mission opening that settled without its mission. Online that is the
 * answer: there is no such mission. Offline it only says this phone does not
 * hold it, so it says that instead of claiming the mission is gone (POD-7176;
 * POD-541's rule for a task the cache lacks).
 */
export function MissionNotFound({ fill }: { fill?: boolean }) {
  const connected = useConnected()
  const router = useRouter()
  if (connected && Platform.OS === 'web')
    return (
      <MissingRecord
        title="Mission not found"
        body="It may have been deleted, or you do not have access to it."
        action={{ label: 'Go to work', onPress: () => router.replace('/work') }}
      />
    )
  return connected ? (
    <EmptyState fill={fill} title="Mission not found." />
  ) : (
    <EmptyState
      fill={fill}
      title="Not available offline"
      body="This phone has not loaded this mission yet. It opens once the connection is back."
    />
  )
}
