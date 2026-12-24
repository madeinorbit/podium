import { panelLabel, sessionTitle } from '@podium/client-core/values'
import { asSessionId, type SessionId } from '@podium/model'
import { useLocalSearchParams } from 'expo-router'
import { useScreenReadFocus } from '../../../src/client/screen-read-focus'
import {
  useSessionContextIssue as useIssue,
  useSessionContextSession as useSession,
} from '../../../src/client/use-session-context'
import { useRootScreenRouter } from '../../../src/navigation/use-root-screen-router'
import { ConsoleScreen } from '../../../src/screens/ConsoleScreen'

/** Native CLI for the same session and task shown by the chat view. */
export default function TerminalRoute() {
  const router = useRootScreenRouter()
  // Route params are RAW URL values, so the brand is applied once here — the
  // DECODE EDGE for this screen, mirroring SessionScreen (POD-362).
  const params = useLocalSearchParams<{ sessionId: SessionId | string[] }>()
  const raw = Array.isArray(params.sessionId) ? params.sessionId[0] : params.sessionId
  const sessionId = raw ? asSessionId(raw) : undefined
  const session = useSession(sessionId)
  const issue = useIssue(session?.issueId)
  useScreenReadFocus(issue?.id, session?.sessionId, 'native')

  return (
    <ConsoleScreen
      title={session ? sessionTitle(session) : 'Session'}
      detail={session ? panelLabel(session.agentKind) : undefined}
      issue={issue}
      sessionId={sessionId}
      onBack={() => router.back()}
    />
  )
}
