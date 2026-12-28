import { useCommands, useRequestClient, useUi } from '@podium/client-core/react'
import { sessionDisplayName } from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import { type Sandbox, sandboxes } from '@podium/client-graph/sandbox-view'
import { asIssueId, type MachineId } from '@podium/model/browser'
import { observer } from 'mobx-react-lite'
import { useContext, useEffect, useState } from 'react'
import { usePoolMachines } from '@/app/header-data'
import type { Trpc } from '@/app/trpc'
import { useLoginTerminal } from '@/features/terminal/use-login-terminal'
import { useSessionHandoff } from '@/lib/session-handoff'
import { CloudContext } from './cloud-place'
import { ProjectLog } from './ProjectLog'
import {
  type DeletePreview,
  type SandboxActions,
  SandboxControls,
  SandboxMark,
} from './SandboxControls'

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
  const task = props.issueId && here(pool.model('issue', props.issueId))
  const session = props.sessionId
    ? here(pool.model('session', props.sessionId))
    : task
      ? sandboxes(pool).task(task).lead
      : undefined
  return <ConnectedSandbox box={box} session={session} {...props} />
})

/** Keep the task's own place visible. A new helper may be the only one
 * waiting, or may fail on a different machine from the task. */
export const TaskSandboxes = observer(function TaskSandboxes({ issueId }: { issueId: string }) {
  const { pool } = useContext(CloudContext)
  if (!pool || !sandboxes(pool).machines.length) return null
  const task = here(pool.model('issue', issueId))
  if (!task) return null
  const { primary, lead, pending } = sandboxes(pool).task(task)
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
    power: (action, sleepTarget) => box.power(api, action, session, sessions.resume, sleepTarget),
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
    <>
      <SandboxControls
        box={box}
        session={session}
        actions={actions}
        line={line}
        lineOnly={lineOnly}
        signIn={session ? (label) => <SignIn session={session} label={label} /> : undefined}
      />
      {line && session && session.startWait !== 'setup' && (
        <TaskProjectLog key={session.sessionId} session={session} box={box} />
      )}
    </>
  )
})

/** An owner-only answer. A start or wake can replace it while the task stays open. */
const TaskProjectLog = observer(function TaskProjectLog({
  session,
  box,
}: {
  session: SessionModel
  box: Sandbox
}) {
  const api = useRequestClient<Trpc>()
  const [report, setReport] = useState<Awaited<ReturnType<Trpc['cloud']['projectLog']['query']>>>()
  const id = session.sessionId
  const revision = [
    box.machine.id,
    box.machine.cloud?.observedAt,
    session.status,
    session.startWait,
  ].join('/')
  useEffect(() => {
    let current = revision
    async function read() {
      try {
        const result = await api.cloud.projectLog.query({ sessionId: id })
        if (current === revision) setReport(result)
      } catch {
        if (current === revision) setReport(null)
      }
    }
    void read()
    window.addEventListener('focus', read)
    return () => {
      current = ''
      window.removeEventListener('focus', read)
    }
  }, [api, id, revision])
  return report ? <ProjectLog {...report} /> : null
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
