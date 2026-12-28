import { sessionDisplayName } from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph'
import { type MachineFacts, machineChoices, runAgent } from '@podium/model/browser'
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
import { type ReactNode, useEffect, useId, useState } from 'react'
import { toast } from 'sonner'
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
import { cn } from '@/lib/utils'
import { sizeLabel } from './CloudChoices'
import { machineOptionLabel } from './machine-choices'
import { SandboxStartLine } from './SandboxStartLine'
import { type Sandbox, startLine } from './sandbox-view'

export const SandboxMark = observer(function SandboxMark({
  box,
  compact,
}: {
  box: Sandbox
  compact?: boolean
}) {
  const shared = box.shared ? `Shared by ${box.count}` : undefined
  return (
    <span
      className={cn(
        'inline-flex min-w-0 items-center gap-1 whitespace-nowrap text-xs text-foreground/80',
        compact && 'ml-1 align-middle',
        box.state === 'Failed' && 'text-destructive',
      )}
      title={shared ? `${box.machine.name} · ${shared}` : box.machine.name}
    >
      <Cloud size={13} aria-hidden="true" />
      Cloud · {box.state}
      {shared && <span className={compact ? 'sr-only' : undefined}>· {shared}</span>}
    </span>
  )
})

export interface DeletePreview {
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
  preview: () => Promise<DeletePreview | null>
  machines: readonly MachineFacts[]
}

export const SandboxControls = observer(function SandboxControls({
  box,
  session,
  line,
  lineOnly,
  signIn,
  actions,
}: {
  box: Sandbox
  session?: SessionModel
  line?: boolean
  lineOnly?: boolean
  signIn?: (label: string) => ReactNode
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
            className="inline-flex h-6 max-w-full items-center gap-1 rounded-md border border-hairline-soft bg-chip px-1.5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
          >
            <SandboxMark box={box} />
            <ChevronDown size={11} className="text-text-faint" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-64">
            <p className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-foreground/80">
              <span className="truncate">{box.machine.name}</span>
              <span>{sizeLabel[cloud.size]}</span>
            </p>
            {box.count > 1 && (
              <div className="max-h-44 overflow-y-auto px-2 pb-1 text-xs text-foreground/80">
                <p className="mb-1 font-medium">
                  {box.tasks.length} {box.tasks.length === 1 ? 'task' : 'tasks'} ·{' '}
                  {box.agents.length} {box.agents.length === 1 ? 'agent' : 'agents'}
                </p>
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
                onClick={() => {
                  if (box.interruptedBySleep.length) setDialog('sleep')
                  else void power('sleep')
                }}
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
          signIn={signIn}
          busy={busy}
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
                  Sleep pauses work in this sandbox. Writing a message or opening a terminal wakes
                  it.
                </DialogDescription>
                <ul className="max-h-44 space-y-1 overflow-y-auto break-words text-xs text-foreground/80">
                  {box.interruptedBySleep.map((agent) => (
                    <li key={agent.id}>
                      {agent.agentKind === 'shell' ? 'Open terminal' : 'Working'} ·{' '}
                      {sessionDisplayName(agent)}
                    </li>
                  ))}
                </ul>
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
                key={JSON.stringify([...box.tasks, ...box.agents].map((item) => item.id))}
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
        <p className="text-xs text-foreground/80">Pair a machine to run this agent.</p>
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
  const warningId = useId()
  const [preview, setPreview] = useState<DeletePreview | null>()
  // Recheck when a task or agent arrives while the confirmation is open.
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
  }, [request])
  return (
    <>
      <DialogDescription>
        The sandbox and its disk will be removed. These tasks and agents will lose access.
      </DialogDescription>
      <ul className="max-h-44 space-y-1 overflow-y-auto break-words text-xs text-foreground/80">
        {rosterEntries('Task', preview?.tasks ?? box.tasks.map((task) => task.title))}
        {rosterEntries('Agent', preview?.agents ?? box.agents.map(sessionDisplayName))}
      </ul>
      {preview === undefined ? (
        <span role="status" className="flex items-center gap-1 text-xs">
          <LoaderCircle size={13} className="motion-safe:animate-spin" />
          Checking unpushed work…
        </span>
      ) : !preview ? (
        <p id={warningId} role="alert" className="text-sm font-medium text-destructive">
          Work that is not pushed is lost. Push it first if you need it.
        </p>
      ) : (
        <div className="text-xs">
          {preview.work.length ? (
            <>
              <p className="font-medium">Unpushed work</p>
              <ul className="my-1 max-h-36 overflow-y-auto break-words text-foreground/80">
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
        <Button
          variant="destructive"
          disabled={preview === undefined || busy}
          aria-describedby={preview === null ? warningId : undefined}
          onClick={confirm}
        >
          Delete sandbox
        </Button>
      </DialogFooter>
    </>
  )
})

// A preview can contain two agents with the same name.
function rosterEntries(kind: string, names: string[]) {
  const seen = new Map<string, number>()
  return names.map((name) => {
    const n = (seen.get(name) ?? 0) + 1
    seen.set(name, n)
    return (
      <li key={`${kind}-${name}-${n}`}>
        {kind} · {name}
      </li>
    )
  })
}
