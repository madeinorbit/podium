import { panelLabel, sessionTitle } from '@podium/client-core/values'
import type { SessionId } from '@podium/model'
import { useLocalSearchParams } from 'expo-router'
import { Platform } from 'react-native'
import { useScreenReadFocus } from '../../../src/client/screen-read-focus'
import { useSessionContextIssue as useIssue } from '../../../src/client/use-session-context'
import { sessionTerminalHref } from '../../../src/lib/session-route'
import { useRootScreenRouter } from '../../../src/navigation/use-root-screen-router'
import { SessionNotHere, useAddressedSession } from '../../../src/screens/addressed-session'
import { ConsoleScreen } from '../../../src/screens/ConsoleScreen'

const WEB = Platform.OS === 'web'

/** Native CLI for the same session and task shown by the chat view. */
export default function TerminalRoute() {
  const router = useRootScreenRouter()
  const params = useLocalSearchParams<{ sessionId: SessionId | string[] }>()
  const raw = Array.isArray(params.sessionId) ? params.sessionId[0] : params.sessionId
  const addressed = useAddressedSession(raw, sessionTerminalHref)
  const { sessionId, session } = addressed
  const issue = useIssue(session?.issueId)
  useScreenReadFocus(issue?.id, session?.sessionId, 'native')

  const missing = WEB && addressed.missing
  // A reload or a link has no page behind it: Back is then the session's chat.
  const goBack = () => {
    if (!WEB || router.canGoBack()) router.back()
    else router.replace(missing || !raw ? '/work' : `/session/${encodeURIComponent(raw)}`)
  }
  return (
    <ConsoleScreen
      title={session ? sessionTitle(session) : 'Session'}
      detail={session ? panelLabel(session.agentKind) : undefined}
      issue={issue}
      sessionId={missing ? undefined : sessionId}
      onBack={goBack}
    >
      <SessionNotHere
        {...addressed}
        leave={{ label: 'Go to Work', onPress: () => router.replace('/work') }}
      />
    </ConsoleScreen>
  )
}
