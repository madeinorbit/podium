import { issueAgentKind } from '@podium/client-core/agent-models'
import { useRequestClient, useUi } from '@podium/client-core/react'
import type { SessionView } from '@podium/client-core/session-values'
import type { SessionId } from '@podium/model/browser'
import { useCallback, useEffect, useState } from 'react'
import type { Trpc } from '@/app/trpc'
import { usePaneSession } from './use-session-pane-inputs'

/** Wait for the new terminal in the replica before trying to open its pane. */
export function useLoginTerminal(
  session: Pick<SessionView, 'machineId' | 'agentKind'> | undefined,
) {
  const trpc = useRequestClient<Trpc>()
  const navigateToSession = useUi().navigateToSession
  const [loginTerminalBusy, setLoginTerminalBusy] = useState(false)
  const [loginTerminalError, setLoginTerminalError] = useState<string | null>(null)
  const [pendingLoginSessionId, setPendingLoginSessionId] = useState<SessionId | null>(null)
  const pendingLoginSession = usePaneSession(pendingLoginSessionId ?? undefined)
  useEffect(() => {
    if (!pendingLoginSession) return
    navigateToSession(pendingLoginSession.sessionId)
    setPendingLoginSessionId(null)
  }, [navigateToSession, pendingLoginSession])
  const openLoginTerminal = useCallback(async (): Promise<void> => {
    const harness = issueAgentKind(session?.agentKind)
    if (!session || !harness || loginTerminalBusy) return
    setLoginTerminalBusy(true)
    setLoginTerminalError(null)
    try {
      const result = await trpc.credentials.login.mutate({
        harness,
        ...(session.machineId ? { machineId: session.machineId } : {}),
      })
      setPendingLoginSessionId(result.sessionId)
    } catch (cause) {
      setLoginTerminalError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoginTerminalBusy(false)
    }
  }, [loginTerminalBusy, session, trpc])
  return { loginTerminalBusy, loginTerminalError, openLoginTerminal }
}
