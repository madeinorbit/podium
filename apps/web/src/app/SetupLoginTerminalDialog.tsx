import type { AgentLoginEnding } from '@podium/client-graph/agent-setup-view'
import type { SessionId } from '@podium/model'
import { CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react'
import type { JSX } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AgentPanelBoundary } from '@/features/terminal/AgentPanelBoundary'

export function SetupLoginTerminalDialog({
  sessionId,
  onClose,
  ending,
  retrying = false,
  error,
  onTryAgain,
}: {
  sessionId: SessionId | null
  onClose: () => void
  /** How the terminal ended (POD-7814). Set, it replaces the terminal: the login
   *  command is the terminal's only process, so its end is the sign-in's end, and
   *  the terminal's own "no longer running … Restart" pane is never the next step. */
  ending?: AgentLoginEnding | undefined
  /** A new sign-in terminal is opening after Try again. */
  retrying?: boolean
  /** Why the last Try again could not open a terminal. */
  error?: string | null
  onTryAgain?: () => void
}): JSX.Element {
  return (
    <Dialog
      open={sessionId !== null}
      onOpenChange={(open) => !open && onClose()}
      // NOT MODAL, ON PURPOSE (POD-1307). A native CLI login finishes OUTSIDE this
      // terminal: the harness hands its authorization URL to the browser shim, and
      // BrowserOpenOverlay answers with the confirm toast and the pending-login card
      // that takes the localhost callback paste-back. Both of those render in the app
      // tree and the toaster portal — i.e. outside this popup — and a modal Base UI
      // dialog marks every other body child `inert`, which no z-index can outrank. So
      // the one dialog whose whole job is a login was the one place the login handoff
      // could not be clicked. Non-modal keeps them live; the backdrop still shields the
      // wizard behind it.
      modal={false}
      // …and with modality off, an outside press is no longer the dialog's to consume:
      // clicking "Open" on the browser toast would otherwise dismiss the terminal the
      // user is signing in through. Closing stays on the X and Escape.
      disablePointerDismissal
    >
      <DialogContent
        // The result carries its own Done / Close.
        showCloseButton={!ending}
        className={
          ending
            ? 'flex w-full max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[460px]'
            : 'flex h-[min(680px,calc(100dvh-2rem))] w-full max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[900px]'
        }
      >
        {ending ? (
          <LoginEnding
            ending={ending}
            retrying={retrying}
            error={error ?? null}
            onClose={onClose}
            {...(onTryAgain ? { onTryAgain } : {})}
          />
        ) : (
          <>
            <DialogHeader className="flex-none border-b border-border px-4 py-3 pr-12">
              <DialogTitle>Finish agent sign-in</DialogTitle>
              <p className="text-xs text-muted-foreground">
                Complete sign-in here, then close this window. Setup stays right where you left it.
              </p>
            </DialogHeader>
            <div className="min-h-0 flex-1">
              {sessionId && <AgentPanelBoundary sessionId={sessionId} active showHeader={false} />}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** The sign-in's result in place of the ended terminal: Done after a sign-in, Try again
 *  after one that did not finish. */
function LoginEnding({
  ending,
  retrying,
  error,
  onClose,
  onTryAgain,
}: {
  ending: AgentLoginEnding
  retrying: boolean
  error: string | null
  onClose: () => void
  onTryAgain?: () => void
}): JSX.Element {
  const done = ending.kind === 'signed-in' || ending.kind === 'finished'
  const Icon =
    ending.kind === 'failed' ? CircleAlert : ending.kind === 'checking' ? LoaderCircle : CircleCheck
  const tryAgain = onTryAgain && !done && (
    <Button
      type="button"
      size="sm"
      variant={ending.kind === 'failed' ? 'default' : 'outline'}
      disabled={retrying}
      onClick={onTryAgain}
    >
      {retrying ? 'Opening sign-in…' : 'Try again'}
    </Button>
  )
  return (
    <div className="flex flex-col gap-4 px-5 pt-5 pb-4" data-login-ending={ending.kind}>
      <div className="flex items-start gap-3">
        <Icon
          aria-hidden="true"
          size={20}
          className={
            ending.kind === 'failed'
              ? 'mt-0.5 flex-none text-warning'
              : ending.kind === 'checking'
                ? 'mt-0.5 flex-none animate-spin text-muted-foreground'
                : 'mt-0.5 flex-none text-success'
          }
        />
        <div className="flex min-w-0 flex-col gap-1">
          <DialogTitle className="text-[15px] font-semibold">{ending.title}</DialogTitle>
          <p className="m-0 text-[13px] text-muted-foreground">{ending.detail}</p>
          {error && (
            <p className="m-0 text-[13px] text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
      <div className="flex justify-end gap-2">
        {ending.kind === 'failed' ? (
          <>
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>
              Close
            </Button>
            {tryAgain}
          </>
        ) : ending.kind === 'checking' ? (
          <>
            {tryAgain}
            <Button type="button" size="sm" onClick={onClose}>
              Close
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" onClick={onClose}>
            Done
          </Button>
        )}
      </div>
    </div>
  )
}
