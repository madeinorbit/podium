/**
 * THE ISSUE'S MACHINE COMMANDS, AS THEIR RECORDS SAY (POD-8015).
 *
 * One quiet line per command about the issue (a worktree removal): waiting for its machine,
 * queued, running, done, or failed with what to do. A command that waits can be cancelled; an
 * ended one can be put away. A closed issue that still has a worktree offers "Remove worktree",
 * which asks the server for the same removal it asks for itself; a refusal says why.
 *
 * Every device shows the same thing: the words come from the record and its kind's declaration
 * (`EffectModel.statusText`), never from this screen.
 */
import { useCommands } from '@podium/client-core/react'
import { isIssueClosed } from '@podium/model/browser'
import { LoaderCircle } from 'lucide-react'
import type { JSX } from 'react'
import { useState } from 'react'
import { toast } from 'sonner'
import type { IssueViewModel } from '@/app/store'
import { useWorklistPool } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  type CommandStripRow,
  type CommandStripView,
  commandStripView,
} from './command-status-strip-view'
import { issueObserver as observer } from './issue-observer'

const TONE_CLASS: Record<CommandStripRow['tone'], string> = {
  waiting: 'text-muted-foreground',
  running: 'text-foreground',
  success: 'text-muted-foreground',
  failure: 'text-destructive',
  neutral: 'text-muted-foreground',
}

const failed = (error: unknown) =>
  toast.error(error instanceof Error ? error.message : String(error))

export const CommandStatusStrip = observer(function CommandStatusStrip({
  issue,
}: {
  issue: IssueViewModel
}): JSX.Element | null {
  const pool = useWorklistPool()
  const commands = useCommands<Trpc>().sessions
  const [asking, setAsking] = useState(false)
  const records = pool?.issueObject(issue.id).commandStatuses ?? []
  const view = commandStripView(
    {
      closed: isIssueClosed(issue),
      deleted: Boolean(issue.deletedAt),
      worktreePath: issue.worktreePath,
      repoPath: issue.repoPath,
    },
    records,
  )
  return (
    <CommandStatusStripView
      view={view}
      worktreePath={issue.worktreePath}
      asking={asking}
      onCancel={(id) => void commands.cancelEffect(id).catch(failed)}
      onDismiss={(id) => void commands.dismissEffect(id).catch(failed)}
      onRemove={() => {
        setAsking(true)
        void commands
          .removeWorktree(issue.id)
          .catch(failed)
          .finally(() => setAsking(false))
      }}
    />
  )
})

/** The strip as drawn: its rows and the removal button, from {@link commandStripView}. */
export function CommandStatusStripView({
  view,
  worktreePath,
  asking,
  onCancel,
  onDismiss,
  onRemove,
}: {
  view: CommandStripView
  worktreePath: string | null
  /** A removal ask is on its way to the server. */
  asking: boolean
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
  onRemove: () => void
}): JSX.Element | null {
  if (view.rows.length === 0 && view.removeWorktree === undefined) return null
  return (
    <section
      aria-label="Machine commands"
      data-testid="command-status-strip"
      className="mb-4 flex flex-col gap-1.5 rounded-md border border-border/60 px-3 py-2 text-[13px]"
    >
      {view.rows.map((row) => (
        <div key={row.id} className="flex flex-col gap-0.5" data-command-tone={row.tone}>
          <div className="flex flex-wrap items-start gap-x-2 gap-y-1 sm:flex-nowrap sm:items-center">
            {row.tone === 'running' && (
              <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
            )}
            <strong className="min-w-0 flex-1 font-medium sm:shrink-0 sm:flex-none sm:whitespace-nowrap">
              {row.title}
            </strong>
            <span
              role="status"
              className={cn(
                'order-last w-full min-w-0 break-words sm:order-none sm:w-auto sm:flex-1',
                TONE_CLASS[row.tone],
              )}
            >
              {row.line}
            </span>
            <span className="ml-auto flex shrink-0 gap-1">
              {row.canCancel && (
                <Button type="button" variant="ghost" size="sm" onClick={() => onCancel(row.id)}>
                  {row.cancelLabel}
                </Button>
              )}
              {row.canDismiss && (
                <Button type="button" variant="ghost" size="sm" onClick={() => onDismiss(row.id)}>
                  Dismiss
                </Button>
              )}
            </span>
          </div>
          {row.detail !== undefined && row.detail.length > 0 && (
            <pre className="whitespace-pre-wrap font-mono text-[12px] text-muted-foreground">
              {row.detail.join('\n')}
            </pre>
          )}
        </div>
      ))}
      {view.removeWorktree !== undefined && (
        <div className="flex items-center gap-2">
          <span className="min-w-0 truncate font-mono text-[12px] text-muted-foreground">
            {worktreePath}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto"
            disabled={view.removeWorktree === 'busy' || asking}
            title={
              view.removeWorktree === 'busy'
                ? 'A removal of this worktree is on its way'
                : 'Remove this closed issue’s worktree from its machine'
            }
            onClick={onRemove}
          >
            Remove worktree
          </Button>
        </div>
      )}
    </section>
  )
}
