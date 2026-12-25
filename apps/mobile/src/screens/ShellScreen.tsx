import type { SessionResurrectionResult } from '@podium/client-core/commands'
import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import type { SessionView } from '@podium/client-core/session-values'
import { isGone, type Lookup } from '@podium/client-graph/lookup'
import type { MobxPool } from '@podium/client-graph/pool'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import {
  asMachineId,
  isMachineOfflineForLiveTerminal,
  type MachineId,
  machinePathBasename,
  type SessionId,
} from '@podium/model'
import { submitNow } from '@podium/protocol'
import { useLocalSearchParams } from 'expo-router'
import { observer } from 'mobx-react-lite'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { Platform, StyleSheet, Text, View } from 'react-native'
import { useConnected, useTrpc } from '../client/hooks'
import { useMobilePoolProjection } from '../client/mobile-pool'
import { useScreenReadFocus } from '../client/screen-read-focus'
import type { MobileTrpc } from '../client/trpc'
import {
  useSessionContextIssue,
  useSessionContextMachine,
  useSessionContextMachineHome,
  useSessionContextSession,
} from '../client/use-session-context'
import { failureText } from '../components/compose/failure-text'
import { PressableScale } from '../components/PressableScale'
import { type ProblemAction, ProblemPage } from '../components/ProblemPage'
import { EmptyState } from '../components/ui'
import { WorkingMark } from '../components/WorkingMark'
import { sessionShellHref } from '../lib/session-route'
import { useRootScreenRouter } from '../navigation/use-root-screen-router'
import { color, font, radius, sans, space } from '../theme/theme'
import { SessionNotHere, useAddressedSession } from './addressed-session'
import { ConsoleScreen } from './ConsoleScreen'

/**
 * THE SHELL IN A FOLDER, ON THE PHONE (POD-9209).
 *
 * The desktop dock's Shell tab, as a screen of its own. Which shell belongs to
 * a worktree is the server's fact (`shells.forWorktree`, POD-4436): one shell
 * per person and folder, so this opens the very shell the desktop dock shows,
 * with its scrollback, and starts one only when there is none.
 */

const WEB = Platform.OS === 'web'

const param = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? ''

/** The folder, or why there is none (yet). */
type Folder = { cwd: string; machineId: MachineId | undefined } | 'loading' | 'gone' | 'none'

function folderOf<T>(
  answer: Lookup<T>,
  read: (row: T) => { cwd?: string | null | undefined; machineId?: string | null | undefined },
): Folder {
  if (answer === LOADING) return 'loading'
  if (isGone(answer)) return 'gone'
  const { cwd, machineId } = read(answer as T)
  return cwd ? { cwd, machineId: machineId ? asMachineId(machineId) : undefined } : 'none'
}

/** `/session/<id>/shell`: the folder that session works in. */
export const SessionShellScreen = observer(function SessionShellScreen() {
  const id = param(useLocalSearchParams<{ sessionId: string | string[] }>().sessionId)
  const read = useCallback(
    (pool: MobxPool) => pool.row('session', id) as unknown as Lookup<SessionView>,
    [id],
  )
  const row = useMobilePoolProjection<Lookup<SessionView>>(read, LOADING)
  const router = useRootScreenRouter()
  const addressed = useAddressedSession(id, sessionShellHref)
  const folder = folderOf(row, (session) => session)
  const issueId = row === LOADING || isGone(row) ? undefined : row.issueId
  return (
    <ShellInFolder
      folder={folder}
      issue={useSessionContextIssue(issueId ?? undefined)}
      home={WEB && addressed.missing ? '/work' : `/session/${encodeURIComponent(id)}`}
      missing={
        WEB && addressed.missing ? (
          <SessionNotHere
            {...addressed}
            leave={{ label: 'Go to Work', onPress: () => router.replace('/work') }}
          />
        ) : undefined
      }
    />
  )
})

/** `/issue/<id>/shell`: the task's own worktree. */
export const IssueShellScreen = observer(function IssueShellScreen() {
  const id = param(useLocalSearchParams<{ issueId: string | string[] }>().issueId)
  const read = useCallback(
    (pool: MobxPool) => pool.row('issue', id) as unknown as Lookup<IssueViewModel>,
    [id],
  )
  const row = useMobilePoolProjection<Lookup<IssueViewModel>>(read, LOADING)
  const folder = folderOf(row, (issue) => ({ cwd: issue.worktreePath, machineId: issue.machineId }))
  return (
    <ShellInFolder
      folder={folder}
      issue={useSessionContextIssue(id)}
      home={`/issue/${encodeURIComponent(id)}`}
    />
  )
})

const ShellInFolder = observer(function ShellInFolder({
  folder,
  issue,
  home,
  missing,
}: {
  folder: Folder
  issue: IssueViewModel | undefined
  /** Shown in place of a shell when the address names nothing here. */
  missing?: ReactNode
  /** Where Back goes when nothing is behind this screen (a reload, a link). */
  home: string
}) {
  const router = useRootScreenRouter()
  const { cwd, machineId } =
    typeof folder === 'string' ? { cwd: undefined, machineId: undefined } : folder
  const connected = useConnected()
  const { sessionId, error, retry } = useFolderShell(cwd, machineId, connected)
  const shell = useSessionContextSession(sessionId)
  // A shell that was here and is gone was closed elsewhere (the desktop's dock).
  const [seen, setSeen] = useState<SessionId>()
  const present = shell?.sessionId
  useEffect(() => {
    if (present) setSeen(present)
  }, [present])
  const closed = sessionId !== undefined && seen === sessionId && shell === undefined
  // The visible terminal is reported, or the server drops this phone's resizes.
  // No task: reading a shell is not reading the task.
  useScreenReadFocus(undefined, shell?.sessionId, 'native')

  const targetMachine = shell?.machineId ?? machineId
  const machine = useSessionContextMachine(targetMachine)
  const machineName = useSessionContextMachineHome(targetMachine) || machine?.name
  const offline = machine !== undefined && isMachineOfflineForLiveTerminal(machine)
  const ended =
    closed || (shell !== undefined && (shell.archived === true || shell.status === 'exited'))
  const parked = shell !== undefined && !ended && shell.status === 'hibernated'
  // Hold the mount until the shell runs: its one attach would land on nothing.
  const running = shell !== undefined && !ended && shell.status === 'live'

  const goBack = () => {
    if (router.canGoBack()) router.back()
    else router.replace(home as Parameters<typeof router.replace>[0])
  }
  const leave = { label: 'Go back', onPress: goBack }
  const detail = [cwd ? machinePathBasename(cwd) : undefined, machineName]
    .filter(Boolean)
    .join(' · ')

  const waiting = (title: string) => (
    <EmptyState fill title={title} icon={<WorkingMark size={24} label={title} />} />
  )
  let body: ReactNode = waiting(connected || sessionId ? 'Starting shell…' : 'Connecting…')
  if (missing) {
    body = missing
  } else if (folder === 'loading') {
    body = waiting('Opening shell…')
  } else if (folder === 'gone') {
    body = (
      <ShellAbsence
        title="This is no longer here."
        body="Its folder cannot be opened."
        leave={leave}
      />
    )
  } else if (folder === 'none') {
    body = (
      <ShellAbsence
        title="No folder yet"
        body="This task gets its folder when an agent starts on it."
        leave={leave}
      />
    )
  } else if (WEB && ended && shell?.spawnFailure) {
    // The server keeps a start that failed as an ended shell, with the reason.
    body = (
      <ShellNotice
        title="The shell did not open"
        body={failureText(shell.spawnFailure)}
        action="Try again"
        onPress={retry}
      />
    )
  } else if (ended) {
    body = (
      <ShellNotice
        title="This shell has ended."
        body={WEB ? 'A new one starts in the same folder.' : undefined}
        action="Start a new shell"
        onPress={retry}
      />
    )
  } else if (parked && sessionId) {
    body = <ParkedShell key={sessionId} sessionId={sessionId} />
  } else if (offline) {
    body = (
      <ShellAbsence
        title={`${machineName ?? 'This machine'} is offline.`}
        body="The shell opens when it is back online."
        leave={leave}
      />
    )
  } else if (error !== undefined) {
    body = (
      <ShellNotice
        title={WEB ? 'The shell did not open' : "Couldn't start the shell."}
        body={WEB ? failureText(error) : error}
        action="Try again"
        onPress={retry}
      />
    )
  }

  return (
    <ConsoleScreen
      title="Shell"
      detail={detail || undefined}
      issue={issue}
      sessionId={running ? sessionId : undefined}
      onBack={goBack}
    >
      {body}
    </ConsoleScreen>
  )
})

/**
 * Ask the server for this folder's shell: once per folder, again on `retry`,
 * and again when the connection returns after a failed ask. The call returns or
 * creates, so asking twice never starts a second shell.
 */
function useFolderShell(
  cwd: string | undefined,
  machineId: MachineId | undefined,
  connected: boolean,
) {
  const trpc = useTrpc()
  const [attempt, setAttempt] = useState(0)
  const key = cwd === undefined ? undefined : JSON.stringify([cwd, machineId ?? null, attempt])
  const [answer, setAnswer] = useState<{ key: string; sessionId?: SessionId; error?: string }>()
  const current = answer !== undefined && answer.key === key ? answer : undefined
  const answered = current?.sessionId !== undefined

  useEffect(() => {
    if (cwd === undefined || key === undefined || answered || !connected) return
    let live = true
    const input = { worktreePath: cwd, ...(machineId ? { machineId } : {}) }
    submitNow<{ sessionId: SessionId }>(trpc, 'shells.forWorktree', input, {
      action: 'open a shell here',
      // LEGACY(remove-after: 2027-03): an older server takes the old route.
      legacy: async () => await trpc.shells.forWorktree.mutate(input),
    }).then(
      ({ sessionId }) => {
        if (live) setAnswer({ key, sessionId })
      },
      (cause: unknown) => {
        if (live) setAnswer({ key, error: errorText(cause) })
      },
    )
    return () => {
      live = false
    }
  }, [answered, connected, cwd, key, machineId, trpc])

  const retry = useCallback(() => setAttempt((value) => value + 1), [])
  return { sessionId: current?.sessionId, error: current?.error, retry }
}

/** The server parked the shell to free memory: the same shell wakes in place. */
function ParkedShell({ sessionId }: { sessionId: SessionId }) {
  const { resume } = useCommands<MobileTrpc>().sessions
  const [state, setState] = useState<{ busy: boolean; error?: string }>({ busy: false })
  const wake = async () => {
    setState({ busy: true })
    const result: SessionResurrectionResult = await resume(sessionId).catch((cause: unknown) => ({
      ok: false,
      reason: errorText(cause),
    }))
    // On success stay busy until the synced status replaces this notice.
    if (!result.ok) setState({ busy: false, error: result.reason ?? 'Unknown error' })
  }
  if (WEB && state.busy)
    return (
      <EmptyState
        fill
        title="Resuming shell…"
        icon={<WorkingMark size={24} label="Resuming shell…" />}
      />
    )
  return (
    <ShellNotice
      title="This shell is asleep."
      body={
        (state.error && WEB ? failureText(state.error) : state.error) ??
        'It was stopped to free memory. Resume it in the same folder.'
      }
      action={state.busy ? 'Resuming…' : 'Resume shell'}
      busy={state.busy}
      onPress={() => void wake()}
    />
  )
}

/** Nothing to press but the way out. */
function ShellAbsence({
  title,
  body,
  leave,
}: {
  title: string
  body: string
  leave: ProblemAction
}) {
  // The web's page of its own kind: a title takes no full stop there.
  if (WEB) return <ProblemPage title={title.replace(/\.$/, '')} detail={body} primary={leave} />
  return <EmptyState fill title={title} body={body} />
}

function ShellNotice({
  title,
  body,
  action,
  busy = false,
  onPress,
}: {
  title: string
  body?: string
  action: string
  busy?: boolean
  onPress: () => void
}) {
  if (WEB)
    return (
      <ProblemPage
        title={title.replace(/\.$/, '')}
        detail={body ?? ''}
        primary={{ label: action, onPress }}
      />
    )
  return (
    <View style={styles.notice} testID="shell-notice">
      <EmptyState title={title} {...(body ? { body } : {})} />
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={action}
        accessibilityState={{ disabled: busy, busy }}
        aria-busy={busy}
        disabled={busy}
        onPress={onPress}
        style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
      >
        <Text style={styles.actionText}>{action}</Text>
      </PressableScale>
    </View>
  )
}

function errorText(cause: unknown): string {
  return cause instanceof Error && cause.message.trim() ? cause.message : 'Unknown error'
}

const styles = StyleSheet.create({
  notice: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  action: {
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: radius.sm,
    paddingHorizontal: space.lg,
    backgroundColor: color.accent,
  },
  actionPressed: { backgroundColor: color.accentTint },
  actionText: { ...sans(600), color: color.onAccent, fontSize: font.small },
})
