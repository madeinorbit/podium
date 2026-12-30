/** The shared command strip on a session, including failures of its park (POD-8018). */
import { useCommands } from '@podium/client-core/react'
import { observer } from '@podium/client-graph/react'
import { toast } from 'sonner'
import { useWorklistPool } from '@/app/store-worklist-pool'
import type { Trpc } from '@/app/trpc'
import { CommandStatusStripView } from '@/features/issues/issue-page/CommandStatusStrip'
import { commandStripView } from '@/features/issues/issue-page/command-status-strip-view'

const failed = (error: unknown) =>
  toast.error(error instanceof Error ? error.message : String(error))

export const SessionCommandStatusStrip = observer(function SessionCommandStatusStrip({
  sessionId,
}: {
  sessionId: string
}) {
  const pool = useWorklistPool()
  const commands = useCommands<Trpc>().sessions
  const session = pool?.sessionObject(sessionId)
  const records = session?.commandStatuses ?? []
  const failure = session?.handoffFailure
  const said = failure ?? session?.handoffNotice
  return (
    <>
      {said && (
        <div className="flex items-center gap-2 px-4 py-1 text-xs">
          <span
            role={failure ? 'alert' : 'status'}
            className={`min-w-0 flex-1 break-words ${failure ? 'text-destructive' : 'text-foreground/80'}`}
          >
            {said.message}
          </span>
          <button
            type="button"
            data-pressable
            className="shrink-0 rounded-[4px] px-1.5 py-1 text-muted-foreground hover:bg-chip hover:text-text-strong"
            onClick={() => void commands.dismissEffect(said.id).catch(failed)}
          >
            Dismiss
          </button>
        </div>
      )}
      <CommandStatusStripView
        view={commandStripView(undefined, records)}
        worktreePath={null}
        asking={false}
        onCancel={(id) => void commands.cancelEffect(id).catch(failed)}
        onDismiss={(id) => void commands.dismissEffect(id).catch(failed)}
        onRemove={() => {}}
      />
    </>
  )
})
