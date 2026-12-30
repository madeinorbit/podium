/** Only routing/profile platform adapters. No store or pool readers. */

import type { IssueViewModel } from '@podium/client-core/replica'
import { useEffect } from 'react'
import { Text, View } from 'react-native'

export const navigation: { routes: string[] } = { routes: [] }
const router = {
  push: (route: string) => navigation.routes.push(route),
  replace: (route: string) => navigation.routes.push(route),
  canGoBack: () => true,
  back() {},
}
const profile = {
  id: 'synthetic',
  httpOrigin: 'http://offline.invalid',
  instanceId: 'synthetic',
  userId: 'operator',
}
const profiles = [profile]
export const useRouter = () => router
export const usePathname = () => '/inbox'
const noParams = {}
export const useLocalSearchParams = () => noParams
const tabs = { isFocused: () => true, setOptions() {}, getParent: () => undefined }
export const useNavigation = () => tabs
export const Stack = { Screen: () => null, SearchBar: () => null }
export const useFocusEffect = (effect: () => void | (() => void)) => useEffect(effect, [effect])
export const useServerProfile = () => ({ profile, profiles, activation: 'verified' })
export const useOptionalServerProfile = useServerProfile
export const useContentBottomInset = () => 72
// Isolated reader timings retain these stubs. --complete uses the real siblings.
export const NewWorkButton = () => null
const openNothing = () => {}
export const useOpenNewWork = () => openNothing
export const StorageNoticeAlert = () => null
export const RefreshOffer = () => null
export const WorkspaceContinuityNotice = () => null
// Native swipe animation is outside the reader proof; button decisions still
// execute the real ProposalScreeningScreen and its existing mutation owner.
export function ScreeningCard({
  issue,
  parent,
}: {
  issue: IssueViewModel
  parent?: IssueViewModel
}) {
  return (
    <View
      testID="screening-card"
      style={{ padding: 22, gap: 14, backgroundColor: '#242a37', borderRadius: 14 }}
    >
      <Text style={{ color: '#abb9d2' }}>
        {issue.displayRef} · P{issue.priority}
      </Text>
      <Text style={{ color: '#f1f1f2', fontSize: 23 }}>{issue.title}</Text>
      <Text style={{ color: '#d7d8dc' }}>{issue.description}</Text>
      <Text style={{ color: '#abb9d2' }}>{issue.brief}</Text>
      <Text>{parent?.title}</Text>
    </View>
  )
}
