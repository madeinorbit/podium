import { useCommands, useRequestClient, useUi } from '@podium/client-core/react'
import { sessionDisplayName } from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import { asIssueId, type MachineId } from '@podium/model/browser'
import { submitNow } from '@podium/protocol'
import { observer } from 'mobx-react-lite'
import { useContext } from 'react'
import { usePoolMachines } from '@/app/header-data'
import type { Trpc } from '@/app/trpc'
import { useLoginTerminal } from '@/features/terminal/use-login-terminal'
import { useSessionHandoff } from '@/lib/session-handoff'
import { CloudContext } from './cloud-place'
import {
  type DeletePreview,
  type SandboxActions,
  SandboxControls,
  SandboxMark,
} from './SandboxControls'
import { type Sandbox, sandboxes, startLine } from './sandbox-view'

interface Address {
  issueId?: string
  sessionId?: string
  machineId?: string
  compact?: boolean
  line?: boolean
  lineOnly?: boolean
}

/** Session surfaces never borrow a task's machine. An issue may have several
 * sessions on other machines (including separate sandboxes). */
export function useSandbox({ issueId, sessionId, machineId }: Address) {
  const { pool } = useContext(CloudContext)
  if (!pool || !sandboxes(pool).machines.length) return
  const session = sessionId ? here(pool.model('session', sessionId)) : undefined
  const id = sessionId
    ? session?.machineId
    : (machineId ?? (issueId ? here(pool.model('issue', issueId))?.machineId : undefined))
  return sandboxes(pool).at(id)
}

export const SandboxChip = observer(function SandboxChip(props: Address) {
  const box = useSandbox(props)
  const { pool } = useContext(CloudContext)
  if (!box || !pool) return null
  if (props.compact) return <SandboxMark box={box} compact />
  const session = props.sessionId
    ? here(pool.model('session', props.sessionId))
    : box.agentFor(props.issueId)
  return <ConnectedSandbox box={box} session={session} {...props} />
})

/** Keep the task's own place visible. A new helper may be the only one
 * waiting, or may fail on a different machine from the task. */
export const TaskSandboxes = observer(function TaskSandboxes({ issueId }: { issueId: string }) {
  const { pool } = useContext(CloudContext)
  if (!pool || !sandboxes(pool).machines.length) return null
  const task = here(pool.model('issue', issueId))
  if (!task) return null
  const primary = sandboxes(pool).at(task.machineId)
  const lead = primary?.agentFor(issueId)
  const pending = task.sessions.ready.filter((agent) => {
    if (
      agent === lead ||
      agent.archived ||
      (agent.status !== 'starting' && !agent.startWait && !agent.spawnFailure)
    )
      return false
    const box = sandboxes(pool).at(agent.machineId)
    return box?.machine.cloud && !!startLine(box.machine.cloud, box.machine.online, agent)
  })
  if (!primary && !pending.length) return null
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {primary && <ConnectedSandbox box={primary} session={lead} issueId={issueId} line />}
      {pending.map((agent) => (
        <div key={agent.sessionId} className="flex flex-wrap items-center gap-1">
          <span className="truncate text-xs text-text-dim">{sessionDisplayName(agent)}</span>
          <SandboxChip sessionId={agent.sessionId} line />
        </div>
      ))}
    </div>
  )
})

const ConnectedSandbox = observer(function ConnectedSandbox({
  box,
  session,
  issueId,
  line,
  lineOnly,
}: Address & { box: Sandbox; session?: SessionModel }) {
  const { pool } = useContext(CloudContext)
  const api = useRequestClient<Trpc>()
  const sessions = useCommands<Trpc>().sessions
  const ui = useUi()
  const handoff = useSessionHandoff()
  const machines = usePoolMachines()
  const machineId = box.machine.id
  const actions: SandboxActions = {
    machines,
    async power(action) {
      if (action === 'retry' && box.state !== 'Failed' && session) {
        const result = await sessions.resume(session.sessionId)
        if (!result.ok) throw new Error(result.reason ?? 'The agent could not restart.')
        return
      }
      await submitNow(
        api,
        `cloud.${action}`,
        { machineId },
        { confirmed: action === 'sleep' || action === 'delete' },
      )
    },
    terminal() {
      const id = session?.issueId ?? issueId
      const task = id && pool ? here(pool.model('issue', id)) : undefined
      const path = session?.cwd || task?.worktreePath || task?.repoPath
      if (!path) return
      const { sessionId } = sessions.launch({
        agentKind: 'shell',
        ...(id ? { issueId: asIssueId(id) } : {}),
        target: { machineId, path, repoPath: task?.repoPath ?? path },
      })
      ui.navigateToSession(sessionId)
    },
    move(machine) {
      if (session)
        handoff(session.sessionId, machine.id, {
          session: sessionDisplayName(session),
          machine: machine.name,
        })
    },
    async preview() {
      // Only a valid preview can promise that work is saved. Otherwise the
      // confirmation lists known occupants and warns about losing unpushed work.
      const cloud = api.cloud as typeof api.cloud & {
        deletePreview?: { query: (input: { machineId: MachineId }) => Promise<DeletePreview> }
      }
      if (!cloud?.deletePreview?.query) return null
      const result = await cloud.deletePreview.query({ machineId })
      if (
        !result ||
        ![result.tasks, result.agents, result.work].every(
          (list) => Array.isArray(list) && list.every((item) => typeof item === 'string'),
        ) ||
        typeof result.saved !== 'boolean'
      )
        return null
      return result
    },
  }
  return (
    <SandboxControls
      box={box}
      session={session}
      actions={actions}
      line={line}
      lineOnly={lineOnly}
      signIn={session ? (label) => <SignIn session={session} label={label} /> : undefined}
    />
  )
})

const SignIn = observer(function SignIn({
  session,
  label,
}: {
  session: SessionModel
  label: string
}) {
  const { loginTerminalBusy, loginTerminalError, openLoginTerminal } = useLoginTerminal(session)
  return (
    <>
      <button
        type="button"
        className="font-medium text-text-strong hover:underline"
        disabled={loginTerminalBusy}
        onClick={() => void openLoginTerminal()}
      >
        {loginTerminalBusy ? 'Opening…' : label}
      </button>
      {loginTerminalError && (
        <span role="alert" className="text-destructive">
          {loginTerminalError}
        </span>
      )}
    </>
  )
})
