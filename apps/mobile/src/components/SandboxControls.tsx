import { sandboxMoveRefusal } from '@podium/client-core/cloud-place'
import { issueAgentKind } from '@podium/client-core/agent-models'
import { useCommands, useRequestClient } from '@podium/client-core/react'
import { sessionDisplayName } from '@podium/client-core/values'
import { launchOptionViews } from '@podium/client-graph/launch-option-views'
import { here } from '@podium/client-graph/lookup'
import type { SessionModel } from '@podium/client-graph/models'
import { type Sandbox, sandboxes } from '@podium/client-graph/sandbox-view'
import { CLOUD_PLACE, type CloudPlace, type SessionId } from '@podium/model'
import {
  createContext,
  lazy,
  type ReactNode,
  type Ref,
  Suspense,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ActivityIndicator, Text, View } from 'react-native'
import { issueObserver as observer } from '../client/issue-observer'
import { useMobilePool } from '../client/mobile-pool'
import type { MobileTrpc } from '../client/trpc'
import { useCloudPicker } from '../client/use-cloud-picker'
import { color, font, sans } from '../theme/theme'
import { BottomSheet } from './BottomSheet'
import { MoveNotice } from './CommandStatusStrip'
import { CloudFields } from './compose/CloudFields'
import { Cloud } from './icons'
import { PressableScale } from './PressableScale'
import { type PowerHandle, powerChoice, SandboxChip } from './SandboxChip'
import type { ScreenMenuItem } from './screen-actions'

const LoginTerminal = lazy(() => import('./SetupLoginTerminalDialog'))

// The direct session and mission both draw this in the chat's measured top
// layer. The transcript remains the first native descendant for scrolling.
export const SandboxHeader = createContext<ReactNode>(null)

/** The task and a helper in its own sandbox have different controls.
 * A session address must never fall back to the task's machine. */
export function useSandboxMenu(address: { sessionId?: string; issueId?: string }) {
  const pool = useMobilePool()
  const trigger = useRef<PowerHandle>(null)
  const { sessionId, issueId } = address
  const agent = sessionId ? here(pool?.model('session', sessionId)) : undefined
  const task = !sessionId && issueId ? here(pool?.model('issue', issueId)) : undefined
  const placement = pool && task ? sandboxes(pool).task(task) : undefined
  const box = pool && agent ? sandboxes(pool).forDisplay(agent.machineId) : placement?.primary
  const session = agent ?? placement?.lead
  const movable = !box && !!session?.harnessHandoff && !!session.machineId
  const [moving, setMoving] = useState<SessionId>()
  const [place, setPlace] = useState<CloudPlace>()
  const picker = useCloudPicker(place, movable)
  const target =
    movable && session && picker.supports(session.agentKind) ? session.sessionId : undefined
  const refused = session && sandboxMoveRefusal(session)
  const move = useMemo<ScreenMenuItem | undefined>(
    () =>
      target
        ? {
            label: 'Move to Cloud',
            icon: Cloud,
            hint: refused,
            disabled: refused !== undefined,
            onPress: () => {
              setPlace(undefined)
              setMoving(target)
            },
          }
        : undefined,
    [target, refused],
  )
  const choice = box && box.state !== 'Deleted' ? powerChoice(box, session) : undefined
  const machineId = box?.machine.id
  const hint = box ? ['Cloud', box.state, box.sharingLabel].filter(Boolean).join(' · ') : undefined
  const action = choice?.action
  const disabled = choice?.disabled
  const label = choice?.label
  const icon = choice?.icon
  const item = useMemo<ScreenMenuItem | undefined>(
    () =>
      machineId && action && label
        ? {
            label,
            icon,
            hint,
            disabled,
            onPress: () => trigger.current?.(machineId, action),
          }
        : undefined,
    [machineId, action, label, icon, hint, disabled],
  )
  // A move into Cloud that failed leaves the session on an ordinary machine.
  const failure = !box && agent?.handoffFailure
  const said = !box && (failure || agent?.handoffNotice)
  const panel = useMemo(
    () =>
      box ? (
        <ConnectedSandbox
          key={`${box.machine.id}-${session?.id}`}
          box={box}
          session={session}
          trigger={trigger}
        />
      ) : said ? (
        <MoveNotice key={said.id} said={said} failed={!!failure} />
      ) : null,
    [box, session, failure, said],
  )
  if (target && moving === target && session)
    return {
      item: move,
      panel: (
        <CloudMove
          session={session}
          picker={picker}
          choose={setPlace}
          close={() => setMoving(undefined)}
        />
      ),
    }
  return { item: item ?? move, panel }
}

function CloudMove({
  session,
  picker,
  choose,
  close,
}: {
  session: SessionModel
  picker: ReturnType<typeof useCloudPicker>
  choose: (place: CloudPlace) => void
  close: () => void
}) {
  const { sessions } = useCommands<MobileTrpc>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const submit = async () => {
    setBusy(true)
    try {
      await sessions.handoff(session.sessionId, CLOUD_PLACE, picker.place)
      picker.remember(CLOUD_PLACE)
      close()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Could not move this agent.')
      setBusy(false)
    }
  }
  return (
    <BottomSheet visible onClose={close}>
      <View style={{ padding: 18, gap: 12 }}>
        <Text style={{ ...sans(600), fontSize: font.body, color: color.text }}>
          Move {sessionDisplayName(session)} to Cloud
        </Text>
        <CloudFields picker={picker} busy={busy} chooseCloud={choose} />
        <Text style={{ ...sans(400), fontSize: font.small, color: color.textDim }}>
          {picker.status(session.agentKind).description}
        </Text>
        {failure && (
          <Text accessibilityRole="alert" style={{ color: color.danger }}>
            {failure}
          </Text>
        )}
        <PressableScale accessibilityRole="button" disabled={busy} onPress={() => void submit()}>
          <Text
            style={{
              ...sans(600),
              fontSize: font.body,
              color: color.accentTint,
              paddingVertical: 10,
            }}
          >
            {busy ? 'Moving…' : 'Move to Cloud'}
          </Text>
        </PressableScale>
      </View>
    </BottomSheet>
  )
}

export const PendingSandboxes = observer(function PendingSandboxes({
  issueId,
}: {
  issueId: string
}) {
  const pool = useMobilePool()
  const task = here(pool?.model('issue', issueId))
  if (!task || !pool || !sandboxes(pool).machines.length) return null
  return (
    <>
      {sandboxes(pool)
        .task(task)
        .pending.map((agent) => {
          const box = sandboxes(pool).at(agent.machineId)
          return box ? (
            <View key={agent.id}>
              <Text style={{ ...sans(500), fontSize: font.tiny, color: color.textDim }}>
                {sessionDisplayName(agent)}
              </Text>
              <ConnectedSandbox box={box} session={agent} />
            </View>
          ) : null
        })}
    </>
  )
})

const ConnectedSandbox = observer(function ConnectedSandbox({
  box,
  session,
  trigger,
}: {
  box: Sandbox
  session?: SessionModel
  trigger?: Ref<PowerHandle>
}) {
  const api = useRequestClient<MobileTrpc>()
  const pool = useMobilePool()
  const { sessions } = useCommands<MobileTrpc>()
  const [login, setLogin] = useState<SessionId>()
  const harness = issueAgentKind(session?.agentKind)
  const closeLogin = () => setLogin(undefined)
  const said = session?.handoffFailure ?? session?.handoffNotice
  return (
    <>
      <SandboxChip
        box={box}
        session={session}
        trigger={trigger}
        preview={() => api.cloud.deletePreview.query({ machineId: box.machine.id })}
        power={(action, target) => box.power(api, action, session, sessions.resume, target)}
        machines={() => (pool ? launchOptionViews(pool).machines() : [])}
        move={
          session
            ? async (machine) => {
                await sessions.handoff(session.sessionId, machine.id)
              }
            : undefined
        }
        signIn={
          harness
            ? async () => {
                const result = await api.credentials.login.mutate({
                  harness,
                  machineId: box.machine.id,
                })
                setLogin(result.sessionId)
              }
            : undefined
        }
      />
      {said && <MoveNotice key={said.id} said={said} failed={!!session?.handoffFailure} />}
      {login && (
        <BottomSheet
          visible
          mode="detented"
          openAt="large"
          onClose={closeLogin}
          head={
            <PressableScale
              accessibilityRole="button"
              onPress={closeLogin}
              style={{ padding: 16, alignSelf: 'flex-end' }}
            >
              <Text style={{ ...sans(600), fontSize: font.small, color: color.accentTint }}>
                Done
              </Text>
            </PressableScale>
          }
          virtualizedContent={() => (
            <Suspense fallback={<ActivityIndicator />}>
              <LoginTerminal sessionId={login} onClose={closeLogin} />
            </Suspense>
          )}
        />
      )}
    </>
  )
})
