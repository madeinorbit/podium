import { useCommands, useRequestClient, useUi } from '@podium/client-core/react'
import { sessionDisplayName } from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import {
  asIssueId,
  type MachineFacts,
  type MachineId,
  machineChoices,
  runAgent,
} from '@podium/model/browser'
import { submitNow } from '@podium/protocol'
import {
  ChevronDown,
  Cloud,
  LoaderCircle,
  Monitor,
  Moon,
  SquareTerminal,
  Sun,
  Trash2,
} from 'lucide-react'
import { observer } from 'mobx-react-lite'
import { useContext, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { usePoolMachines } from '@/app/header-data'
import type { Trpc } from '@/app/trpc'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useSessionHandoff } from '@/lib/session-handoff'
import { cn } from '@/lib/utils'
import { sizeLabel } from './CloudChoices'
import { CloudContext } from './cloud-place'
import { machineOptionLabel } from './machine-choices'
import { SandboxStartLine } from './SandboxStartLine'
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
  if (!pool) return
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
  if (props.compact) return <SandboxMark box={box} />
  const session = props.sessionId
    ? here(pool.model('session', props.sessionId))
    : box.agentFor(props.issueId)
  return <ConnectedSandbox box={box} session={session} {...props} />
})

export const SandboxMark = observer(function SandboxMark({ box }: { box: Sandbox }) {
  const count = box.count
  return (
    <span
      className={cn(
        'inline-flex min-w-0 items-center gap-1 whitespace-nowrap text-[11px] text-text-dim',
        box.state === 'Failed' && 'text-destructive',
      )}
      title={box.machine.name}
    >
      <Cloud size={13} aria-hidden="true" />
      Cloud · {box.state}
      {count > 1 && <span>· Shared by {count}</span>}
    </span>
  )
})

interface DeletePreview {
  tasks: string[]
  agents: string[]
  work: string[]
  saved: boolean
}
type Power = 'sleep' | 'wake' | 'retry' | 'delete'
export interface SandboxActions {
  power: (action: Power) => Promise<void>
  terminal: () => void
  move: (machine: MachineFacts) => void
  preview: () => Promise<DeletePreview>
  machines: readonly MachineFacts[]
}

const ConnectedSandbox = observer(function ConnectedSandbox({
  box,
  session,
  issueId,
  line,
  lineOnly,
}: Address & { box: Sandbox; session?: SessionModel }) {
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
      await submitNow(api, `cloud.${action}`, { machineId })
    },
    terminal() {
      const task = box.tasks.find((task) => task.id === issueId) ?? box.tasks[0]
      const path = session?.cwd ?? task?.worktreePath ?? task?.repoPath
      if (!path) return
      const id = session?.issueId ?? task?.id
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
      // The save service owns this answer. A server without a preview may not
      // delete a sandbox through this UI: a partial client roster is unsafe.
      const cloud = api.cloud as typeof api.cloud & {
        deletePreview?: { query: (input: { machineId: MachineId }) => Promise<DeletePreview> }
      }
      const result = await cloud.deletePreview?.query({ machineId })
      if (
        !result ||
        ![result.tasks, result.agents, result.work].every(
          (list) => Array.isArray(list) && list.every((item) => typeof item === 'string'),
        ) ||
        typeof result.saved !== 'boolean'
      )
        throw new Error('Save details unavailable')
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
    />
  )
})

export const SandboxControls = observer(function SandboxControls({
  box,
  session,
  line,
  lineOnly,
  actions,
}: {
  box: Sandbox
  session?: SessionModel
  line?: boolean
  lineOnly?: boolean
  actions: SandboxActions
}) {
  const [dialog, setDialog] = useState<'sleep' | 'delete' | 'move'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cloud = box.machine.cloud
  const power = async (action: Power) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await actions.power(action)
      setDialog(undefined)
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause)
      if (dialog) setError(reason)
      else toast.error(reason)
    } finally {
      setBusy(false)
    }
  }
  if (!cloud) return null
  const progress = (line || lineOnly) && startLine(cloud, box.machine.online, session)
  if (lineOnly && !progress) return null
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {!lineOnly && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger
            disabled={busy}
            className="inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-chip px-1.5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
          >
            <SandboxMark box={box} />
            <ChevronDown size={11} className="text-text-faint" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-64">
            <p className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-text-dim">
              <span className="truncate">{box.machine.name}</span>
              <span>{sizeLabel[cloud.size]}</span>
            </p>
            {box.count > 1 && (
              <div className="max-h-44 overflow-y-auto px-2 pb-1 text-[11px] text-text-dim">
                <p>Shared by {box.count}</p>
                <ul>
                  {box.tasks.map((task) => (
                    <li key={task.id} className="break-words">
                      Task · {task.title}
                    </li>
                  ))}
                  {box.agents.map((agent) => (
                    <li key={agent.id} className="break-words">
                      Agent · {sessionDisplayName(agent)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={box.state === 'Failed' || (!session && !box.tasks.length)}
              onClick={actions.terminal}
            >
              <SquareTerminal aria-hidden="true" />
              Open terminal
            </DropdownMenuItem>
            {box.state === 'Asleep' ? (
              <DropdownMenuItem onClick={() => power('wake')}>
                <Sun aria-hidden="true" />
                Wake
              </DropdownMenuItem>
            ) : box.state === 'Failed' ? (
              <DropdownMenuItem onClick={() => power('retry')}>Retry</DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                disabled={box.state !== 'Running'}
                onClick={() => setDialog('sleep')}
              >
                <Moon aria-hidden="true" />
                Put to sleep
              </DropdownMenuItem>
            )}
            <DropdownMenuItem disabled={!session} onClick={() => setDialog('move')}>
              <Monitor aria-hidden="true" />
              Move to a machine…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => setDialog('delete')}>
              <Trash2 aria-hidden="true" />
              Delete sandbox
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {progress && (
        <SandboxStartLine
          line={progress}
          retry={() => power('retry')}
          instead={
            session && (
              <button
                type="button"
                className="font-medium text-text-strong hover:underline"
                onClick={() => setDialog('move')}
              >
                Run on a machine instead
              </button>
            )
          }
        />
      )}
      {dialog && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) {
              setDialog(undefined)
              setError('')
            }
          }}
        >
          <DialogContent>
            <DialogTitle>
              {dialog === 'delete'
                ? 'Delete sandbox?'
                : dialog === 'sleep'
                  ? 'Put sandbox to sleep?'
                  : 'Move to a machine'}
            </DialogTitle>
            {dialog === 'move' && session && (
              <>
                <DialogDescription>
                  Where should {sessionDisplayName(session)} run?
                </DialogDescription>
                <MoveTargets
                  session={session}
                  actions={actions}
                  close={() => setDialog(undefined)}
                />
              </>
            )}
            {dialog === 'sleep' && (
              <>
                <DialogDescription>
                  All agents in this sandbox will pause. Writing a message or opening a terminal
                  wakes it.
                </DialogDescription>
                <DialogFooter>
                  <Button variant="ghost" onClick={() => setDialog(undefined)}>
                    Cancel
                  </Button>
                  <Button disabled={busy} onClick={() => power('sleep')}>
                    Put to sleep
                  </Button>
                </DialogFooter>
              </>
            )}
            {dialog === 'delete' && (
              <DeleteDetails
                box={box}
                actions={actions}
                busy={busy}
                cancel={() => setDialog(undefined)}
                confirm={() => power('delete')}
              />
            )}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
})

function MoveTargets({
  session,
  actions,
  close,
}: {
  session: SessionModel
  actions: SandboxActions
  close: () => void
}) {
  const choices = machineChoices(
    actions.machines.filter((m) => !m.sandbox),
    runAgent(session.agentKind),
  ).filter((c) => c.listed)
  return (
    <div className="flex flex-col gap-1">
      {choices.map((choice) => (
        <Button
          variant="ghost"
          key={choice.machine.id}
          disabled={!!choice.rejection}
          onClick={() => {
            actions.move(choice.machine)
            close()
          }}
        >
          {machineOptionLabel(choice)}
        </Button>
      ))}
      {!choices.length && (
        <p className="text-xs text-text-dim">Pair a machine to run this agent.</p>
      )}
    </div>
  )
}

const DeleteDetails = observer(function DeleteDetails({
  box,
  actions,
  busy,
  cancel,
  confirm,
}: {
  box: Sandbox
  actions: SandboxActions
  busy: boolean
  cancel: () => void
  confirm: () => void
}) {
  const [preview, setPreview] = useState<DeletePreview | null>()
  // Recheck when a task or agent arrives while the confirmation is open.
  const roster = JSON.stringify([...box.tasks, ...box.agents].map((item) => item.id))
  const [request] = useState(() => actions.preview)
  useEffect(() => {
    let current = true
    setPreview(undefined)
    void request().then(
      (value) => {
        if (current) setPreview(value)
      },
      () => {
        if (current) setPreview(null)
      },
    )
    return () => {
      current = false
    }
  }, [request, roster])
  return (
    <>
      <DialogDescription>
        The sandbox and its disk will be removed. These tasks and agents will lose access.
      </DialogDescription>
      <ul className="space-y-1 text-xs text-text-dim">
        {(preview?.tasks ?? box.tasks.map((task) => task.title)).map((title, i) => (
          <li key={`task-${i}-${title}`}>Task · {title}</li>
        ))}
        {(preview?.agents ?? box.agents.map(sessionDisplayName)).map((name, i) => (
          <li key={`agent-${i}-${name}`}>Agent · {name}</li>
        ))}
      </ul>
      {preview === undefined ? (
        <span role="status" className="flex items-center gap-1 text-xs">
          <LoaderCircle size={13} className="motion-safe:animate-spin" />
          Checking unpushed work…
        </span>
      ) : !preview ? (
        <p role="alert">Podium couldn’t check the saved work. The sandbox will stay in place.</p>
      ) : (
        <div className="text-xs">
          {preview.work.length ? (
            <>
              <p className="font-medium">Unpushed work</p>
              <ul className="my-1 text-text-dim">
                {preview.work.map((work) => (
                  <li key={work}>{work}</li>
                ))}
              </ul>
              <p>
                {preview.saved
                  ? 'Podium has saved this work.'
                  : 'Podium will save this work before deleting the sandbox.'}
              </p>
            </>
          ) : (
            <p>All changes are pushed. There’s nothing to save.</p>
          )}
        </div>
      )}
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={cancel}>
          Cancel
        </Button>
        <Button variant="destructive" disabled={!preview || busy} onClick={confirm}>
          Delete sandbox
        </Button>
      </DialogFooter>
    </>
  )
})
