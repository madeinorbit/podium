import { useCommands } from '@podium/client-core/react'
import type { SessionModel } from '@podium/client-graph/models'
import { asSessionId } from '@podium/model/browser'
import { CircleAlert, LoaderCircle } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import type { JSX } from 'react'
import type { Trpc } from '@/app/trpc'

/**
 * A STOP, AS ITS RECORD SAYS (POD-6397). Pressing Stop writes a
 * `session.interrupt` effect naming the turn on screen; this reads the
 * session's latest one, the same on every device:
 *
 *  - on its way: "Interrupting…", until the agent has actually stopped, with
 *    the command's shared words (POD-8016): queued on the machine, waiting for
 *    it while it is offline, or waiting for the agent to stop;
 *  - failed, expired or lost track, until fresh work or idle: "Not stopped",
 *    with Kill (end the session, discarding unsaved work) and Dismiss.
 *
 * Renders nothing otherwise: a Stop that worked leaves no notice behind.
 */
export const InterruptNotice = observer(function InterruptNotice({
  session,
  error,
}: {
  session?: SessionModel | undefined
  /** A request refused before it could create a Stop record. Shares the same seat. */
  error?: string | null | undefined
}): JSX.Element | null {
  const commands = useCommands<Trpc>().sessions
  const interrupting = !error && session?.interrupting
  if (!error && !interrupting && !session?.interruptStuck) return null
  const stop = error ? undefined : session?.interrupt
  return (
    <div className="composer-notices">
      <div
        className="interrupt-notice"
        data-notice={error ? 'interrupt-error' : interrupting ? 'interrupting' : 'interrupt-stuck'}
        role={interrupting ? 'status' : 'alert'}
      >
        {interrupting ? (
          <LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden="true" />
        ) : (
          <CircleAlert size={14} className="shrink-0 text-destructive" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1">
          <strong>{interrupting ? 'Interrupting…' : 'Not stopped'}</strong>{' '}
          <span>
            {error ??
              (interrupting
                ? (stop?.statusText?.line ?? 'Waiting for the agent to stop')
                : (stop?.error?.message ?? 'The agent is still working.'))}
          </span>
        </div>
        {interrupting && stop?.canCancel && (
          <button
            type="button"
            data-pressable
            className="shrink-0 rounded-[4px] px-1.5 py-1 text-muted-foreground hover:bg-chip hover:text-text-strong"
            onClick={() => void commands.cancelEffect(stop.id)}
          >
            {stop.cancelLabel}
          </button>
        )}
        {!interrupting && stop && session && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-pressable
              className="rounded-[4px] px-1.5 py-1 font-semibold text-destructive hover:bg-chip"
              title="End the session now, discarding unsaved work"
              onClick={() => void commands.stop(asSessionId(session.id), { force: true })}
            >
              Kill
            </button>
            <button
              type="button"
              data-pressable
              className="rounded-[4px] px-1.5 py-1 text-muted-foreground hover:bg-chip hover:text-text-strong"
              onClick={() => void commands.dismissEffect(stop.id)}
            >
              Dismiss
            </button>
          </div>
        )}
      </div>
    </div>
  )
})
