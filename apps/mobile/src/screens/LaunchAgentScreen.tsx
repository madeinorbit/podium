import { useLocalSearchParams, useRouter } from 'expo-router'
import { HeaderHeightContext } from 'expo-router/react-navigation'
import { use } from 'react'
import { Platform } from 'react-native'
import { issueObserver } from '../client/issue-observer'
import { useIssueModel, useIssueReading } from '../client/use-issue-model'
import { ConfiguredIssueLaunchSheet } from '../components/ConfiguredIssueLaunchSheet'
import { ProblemPage } from '../components/ProblemPage'
import { Screen } from '../components/Screen'

/** The task to launch comes from the route; the page under the sheet keeps it loaded. */
export const LaunchAgentScreen = issueObserver(function LaunchAgentScreen() {
  const params = useLocalSearchParams<{ issueId: string | string[] }>()
  const raw = Array.isArray(params.issueId) ? params.issueId[0] : params.issueId
  const id = raw ? decodeURIComponent(raw) : undefined
  const issue = useIssueModel(id)
  const reading = useIssueReading(id)
  const router = useRouter()
  const headerHeight = use(HeaderHeightContext) ?? 0
  // A reload on this address has no page under it to go back to.
  const close = () => {
    if (Platform.OS === 'web' && !router.canGoBack())
      router.replace(id && issue ? `/issue/${encodeURIComponent(id)}` : '/work')
    else router.back()
  }
  if (Platform.OS === 'web' && !issue && (reading === 'gone' || reading === 'offline'))
    return (
      <Screen title="Start agent" onBack={close}>
        <ProblemPage
          title={reading === 'gone' ? 'Task not found' : 'Not available offline'}
          detail={
            reading === 'gone'
              ? 'It may have been deleted, or you do not have access to it.'
              : 'This phone has not loaded this task yet. It opens once the connection is back.'
          }
          primary={{ label: 'Go to Tasks', onPress: () => router.replace('/issues') }}
        />
      </Screen>
    )
  return (
    <ConfiguredIssueLaunchSheet
      issue={issue ?? null}
      adding={issue?.workBegun}
      onClose={close}
      topInset={Platform.OS === 'ios' ? headerHeight : 0}
    />
  )
})
