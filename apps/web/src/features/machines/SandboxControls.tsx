import {
  type SandboxPreviewRequest,
  sandboxDeleteDescription,
  sandboxDeleteTimeout,
  sandboxMoveChoices,
  sandboxMoveRefusal,
  sandboxSleepWarning,
} from '@podium/client-core/cloud-place'
import { sessionDisplayName } from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph'
import { type Sandbox, SandboxDeletion, type SandboxPower } from '@podium/client-graph/sandbox-view'
import { type MachineFacts, type MachineId, sandboxNotices } from '@podium/model/browser'
import {
  AlertCircle,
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

export const SandboxMark = observer(function SandboxMark({
  box,
  compact,
}: {
  box: Sandbox
  compact?: boolean
}) {
  const shared = box.sharingLabel
  return (
    <span
      className={cn(
        'inline-flex min-w-0 items-center gap-1 whitespace-nowrap text-xs text-foreground/80',
        compact && 'ml-1 align-middle',
        box.state === 'Failed' && 'text-destructive',
      )}
      title={[box.machine.name, shared, box.saveFailure, box.workNotice]
        .filter(Boolean)
        .join(' · ')}
    >
      <Cloud size={13} aria-hidden="true" />
      Cloud · {box.state}
      {compact && box.saveFailure && (
        <AlertCircle size={12} className="text-warning" aria-label={box.saveFailure} />
      )}
      {shared && <span className={compact ? 'sr-only' : undefined}>· {shared}</span>}
    </span>
  )
})

export interface SandboxActions {
  power: (action: SandboxPower, sleepTarget?: MachineId) => Promise<void>
  terminal: () => void
  move: (machine: MachineFacts) => void
  preview: SandboxPreviewRequest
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
  const [dialog, setDialog] = useState<'sleep' | 'delete' | 'move' | 'choose'>()
  const [sleepId, setSleepId] = useState<MachineId>()
  const sleeper = sleepId ? box.sleepChoices.find((choice) => choice.machine.id === sleepId) : box
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cloud = box.machine.cloud
  const power = async (action: SandboxPower, sleepTarget?: MachineId) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await actions.power(action, sleepTarget)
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
  if (box.state === 'Deleted')
    return (
      <span
        role="status"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-dim"
      >
        <SandboxMark box={box} />
        {box.workNotice}
      </span>
    )
  if (cloud.powerDesired === 'deleted')
    return (
      <span role="status" className="text-xs text-foreground/80">
        {box.progress(session)?.label}
      </span>
    )
  const progress = (line || lineOnly) && box.progress(session)
  const moveRefused = session && sandboxMoveRefusal(session)
  if (lineOnly && !progress && !box.saveFailure && !box.workNotice) return null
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
              <span className="shrink-0">
                {[sizeLabel[cloud.size], box.providerName].filter(Boolean).join(' · ')}
              </span>
            </p>
            {sandboxNotices(cloud, Date.now()).map((notice) => (
              <p key={notice} className="break-words px-2 pb-1 text-xs text-foreground/80">
                {notice}
              </p>
            ))}
            {box.count > 1 && (
              <div className="max-h-44 overflow-y-auto px-2 pb-1 text-xs text-foreground/80">
                <p className="mb-1 font-medium">{box.occupancy}</p>
                <ul>
                  {box.tasks.map((task) => (
                    <li key={task.id} className="break-words">
                      Task · {task.title}
                    </li>
                  ))}
                  {box.agents.map((agent) => (
                    <li key={agent.id} className="break-words">
                      {agent.agentKind === 'shell' ? 'Terminal' : 'Agent'} ·{' '}
                      {sessionDisplayName(agent)}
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
                  setSleepId(undefined)
                  if (box.interruptedBySleep.length) setDialog('sleep')
                  else void power('sleep')
                }}
              >
                <Moon aria-hidden="true" />
                Put to sleep
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={!session || moveRefused !== undefined}
              onClick={() => setDialog('move')}
            >
              <Monitor aria-hidden="true" />
              <span className="flex min-w-0 flex-col">
                Move to a machine…
                {moveRefused && <span className="text-xs">{moveRefused}</span>}
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => setDialog('delete')}>
              <Trash2 aria-hidden="true" />
              Delete sandbox
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {(line || lineOnly) && box.workNotice && (
        <span role="status" className="text-xs text-text-dim">
          {box.workNotice}
        </span>
      )}
      {box.saveFailure && (
        <span
          role="alert"
          className="flex min-w-0 items-start gap-1.5 text-xs text-foreground/80 [overflow-wrap:anywhere]"
        >
          <AlertCircle size={13} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          {box.saveFailure}
        </span>
      )}
      {progress && (
        <SandboxStartLine
          line={progress}
          signIn={signIn}
          busy={busy}
          retry={() => power('retry')}
          cancel={() => power('cancelStart')}
          putToSleep={() => setDialog('choose')}
          instead={
            session && (
              <button
                type="button"
                className="font-medium text-text-strong hover:underline"
                disabled={busy}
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
            {dialog !== 'delete' && (
              <DialogTitle>
                {dialog === 'choose'
                  ? 'Put one to sleep'
                  : dialog === 'sleep'
                    ? sleeper
                      ? `Put ${sleeper.machine.name} to sleep?`
                      : 'Sandbox no longer available'
                    : 'Move to a machine'}
              </DialogTitle>
            )}
            {dialog === 'choose' && (
              <>
                <DialogDescription>
                  {box.sleepChoices.length
                    ? 'Choose a sandbox to free a place. Its work stays on disk.'
                    : 'You have no awake sandboxes to put to sleep. Your start will continue when a place opens.'}
                </DialogDescription>
                <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
                  {box.sleepChoices.map((choice) => {
                    const working = choice.interruptedBySleep.length > 0
                    return (
                      <Button
                        key={choice.machine.id}
                        variant="ghost"
                        disabled={busy || !cloud.capacityWait}
                        className="justify-between gap-3"
                        onClick={() => {
                          if (working) {
                            setSleepId(choice.machine.id)
                            setDialog('sleep')
                          } else void power('sleep', choice.machine.id)
                        }}
                      >
                        <span className="truncate">
                          {choice.tasks[0]?.title || choice.machine.name}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {working ? 'Working' : 'Idle'}
                        </span>
                      </Button>
                    )
                  })}
                </div>
              </>
            )}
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
            {dialog === 'sleep' && sleeper && (
              <>
                <DialogDescription>{sandboxSleepWarning}</DialogDescription>
                <ul className="max-h-44 space-y-1 overflow-y-auto break-words text-xs text-foreground/80">
                  {sleeper.interruptedBySleep.map((agent) => (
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
                  <Button
                    disabled={busy || (!!sleepId && !cloud.capacityWait)}
                    onClick={() => power('sleep', sleepId)}
                  >
                    Put to sleep
                  </Button>
                </DialogFooter>
              </>
            )}
            {dialog === 'delete' && (
              <DeleteDetails
                key={box.deleteKey}
                box={box}
                actions={actions}
                busy={busy}
                cancel={() => setDialog(undefined)}
                confirm={power}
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
  const choices = sandboxMoveChoices(actions.machines, session.agentKind)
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
  confirm: (action: SandboxPower) => void
}) {
  const warningId = useId()
  const [view] = useState(() => new SandboxDeletion(box, actions.preview))
  useEffect(() => view.open(), [view])
  const action = view.confirmation
  const work = view.preview?.work
  return (
    <>
      <DialogTitle>{view.title}</DialogTitle>
      <DialogDescription>{sandboxDeleteDescription}</DialogDescription>
      <ul className="max-h-44 space-y-1 overflow-y-auto break-words text-xs text-foreground/80">
        {rosterEntries('Task', view.tasks)}
        {rosterEntries('Agent', view.agents)}
      </ul>
      {view.preview === undefined ? (
        <span role="status" className="flex items-center gap-1 text-xs">
          <LoaderCircle size={13} className="motion-safe:animate-spin" />
          Checking unpushed work…
        </span>
      ) : (
        <div
          id={warningId}
          className="space-y-2 text-sm"
          role={view.discarding || view.showTimeout ? 'alert' : undefined}
        >
          {!!work?.length && (
            <div className="text-xs">
              <p className="font-medium">{view.workLabel}</p>
              <ul className="mt-1 max-h-36 space-y-1 overflow-y-auto break-words text-foreground/80">
                {rosterEntries('', work)}
              </ul>
            </div>
          )}
          <p className={cn(view.discarding && 'font-medium text-destructive')}>{view.summary}</p>
          {view.showTimeout && <p className="text-xs text-warning">{sandboxDeleteTimeout}</p>}
        </div>
      )}
      {view.canDiscard && !view.discarding && (
        <div className="space-y-1 border-t pt-3">
          <p className="text-xs text-muted-foreground">The last save failed.</p>
          <button
            type="button"
            className="text-sm font-medium text-destructive hover:underline"
            disabled={busy}
            onClick={() => view.reviewLoss()}
          >
            Delete without saving…
          </button>
        </div>
      )}
      <DialogFooter>
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => (view.discarding ? view.back() : cancel())}
        >
          {view.discarding ? 'Back' : 'Cancel'}
        </Button>
        <Button
          variant="destructive"
          disabled={!action || busy}
          aria-describedby={warningId}
          onClick={() => action && confirm(action)}
        >
          {view.confirmLabel}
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
        {kind && `${kind} · `}
        {name}
      </li>
    )
  })
}
