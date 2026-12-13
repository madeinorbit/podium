import { Check, Copy, X } from 'lucide-react'
import { type JSX, type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { WorkingMark } from '@/lib/motion/WorkingMark'
import type { ChecklistState } from './first-run-checklist'

/** Where the desktop app is downloaded; the hosted edition's public site. */
export const DESKTOP_DOWNLOAD_URL = 'https://podium.do/download'

/** What the checklist shows of a machine pairing in progress. */
export interface ChecklistPairing {
  readonly command: string | null
  readonly loading: boolean
  readonly error: string | null
  /** A code was minted but the server has no address to put in a command (self-hosted). */
  readonly noAddress: boolean
}

export interface FirstRunChecklistViewProps {
  readonly state: ChecklistState
  readonly hosted: boolean
  readonly pairing: ChecklistPairing
  /** Display name of a harness id. */
  readonly agentName: (id: string) => string
  readonly onNewCode: () => void
  /** Self-hosted only: where the server's public address is set. */
  readonly onOpenAccess?: () => void
  readonly onStartSession: () => void
  readonly onOpenMembers: () => void
  readonly onDismiss: () => void
}

function list(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/**
 * The checklist itself, from facts and callbacks: the workspace's empty deck
 * draws it through {@link FirstRunChecklistGate}, the layout harness draws it
 * with fixed facts.
 */
export function FirstRunChecklistView(props: FirstRunChecklistViewProps): JSX.Element {
  const { state } = props
  const allDone = state.done === 3
  return (
    <div
      data-testid="first-run-checklist"
      className="flex min-h-0 flex-1 justify-center overflow-y-auto px-4 py-10 font-sans"
    >
      <section aria-labelledby="first-run-title" className="w-full max-w-[560px]">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="first-run-title" className="text-[17px] font-semibold text-text-strong">
              {allDone ? 'Your workspace is ready' : 'Get started'}
            </h2>
            <p className="mt-1 text-[13px] text-muted-foreground" data-testid="first-run-progress">
              {state.done} of 3 done
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={props.onDismiss}
            aria-label={allDone ? 'Close checklist' : 'Hide checklist'}
          >
            {allDone ? 'Close' : <X size={14} aria-hidden="true" />}
          </Button>
        </div>
        <ol className="mt-6 space-y-6" aria-label="Getting started steps">
          <Step number={1} done={state.paired} title="Pair a machine">
            <PairStep {...props} />
          </Step>
          <Step number={2} done={state.sessionStarted} title="Start an agent session">
            <SessionStep {...props} />
          </Step>
          <Step number={3} done={state.invited} title="Invite a teammate">
            {state.invited ? (
              <p className={prose}>Someone is invited.</p>
            ) : (
              <>
                <p className={prose}>They sign in with their own account and see this workspace.</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={props.onOpenMembers}
                >
                  Open Members
                </Button>
              </>
            )}
          </Step>
        </ol>
      </section>
    </div>
  )
}

const prose = 'mt-1 text-[13px] leading-relaxed text-muted-foreground'

function Step({
  number,
  done,
  title,
  children,
}: {
  number: number
  done: boolean
  title: string
  children: ReactNode
}): JSX.Element {
  return (
    <li className="flex min-w-0 gap-4" data-step={number} data-done={done ? 'true' : 'false'}>
      <span
        className={`flex size-7 shrink-0 items-center justify-center rounded-full border text-[12px] ${
          done ? 'border-success bg-success/10 text-success' : 'border-border text-muted-foreground'
        }`}
        aria-hidden="true"
      >
        {done ? <Check size={13} /> : number}
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="text-[14px] font-medium text-text-strong">
          {title}
          {done && <span className="sr-only"> (done)</span>}
        </h3>
        {children}
      </div>
    </li>
  )
}

function PairStep({
  state,
  hosted,
  pairing,
  onNewCode,
  onOpenAccess,
}: FirstRunChecklistViewProps): JSX.Element {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  if (state.online) return <p className={prose}>{state.online.name} is online.</p>
  return (
    <>
      {state.offline && (
        <p className={prose} role="status">
          {state.offline.name} is paired but offline. Start Podium on it, or pair another computer.
        </p>
      )}
      <Tabs defaultValue="terminal" className="mt-3">
        <TabsList>
          <TabsTrigger value="terminal">macOS or Linux</TabsTrigger>
          <TabsTrigger value="desktop">Desktop app</TabsTrigger>
        </TabsList>
        <TabsContent value="terminal">
          <p className={prose}>
            Run this in a terminal on the computer your agents should work on. The code works once
            and expires in 10 minutes.
          </p>
          {pairing.loading && (
            <p className={`${prose} mt-3 flex items-center gap-2`} role="status">
              <WorkingMark size={13} />
              Creating the command…
            </p>
          )}
          {pairing.error && (
            <p className={`${prose} mt-3 text-destructive`} role="alert">
              {pairing.error}
            </p>
          )}
          {pairing.command && (
            <div className="mt-3 flex min-w-0 flex-col gap-3">
              <code
                data-testid="first-run-join-command"
                className="block max-w-full overflow-x-auto whitespace-nowrap rounded-md border border-border bg-muted px-3 py-3 font-mono text-[12px]"
                title={pairing.command}
              >
                {pairing.command}
              </code>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    if (!pairing.command) return
                    setCopyError(null)
                    void navigator.clipboard
                      .writeText(pairing.command)
                      .then(() => setCopied(true))
                      .catch(() =>
                        setCopyError(
                          'Could not copy. Select the command and copy it from the box.',
                        ),
                      )
                  }}
                >
                  <Copy size={14} aria-hidden="true" />
                  {copied ? 'Copied' : 'Copy command'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCopied(false)
                    onNewCode()
                  }}
                >
                  New code
                </Button>
              </div>
              {copyError && (
                <p className={`${prose} text-destructive`} role="alert">
                  {copyError}
                </p>
              )}
              <p className={`${prose} flex items-center gap-2`} role="status">
                <WorkingMark size={13} />
                Waiting for the machine…
              </p>
            </div>
          )}
          {!pairing.loading && pairing.noAddress && (
            <p className={`${prose} mt-3`} role="status">
              {onOpenAccess ? (
                <>
                  No public address is set. Set one in Access, then get a new code.{' '}
                  <Button type="button" variant="link" size="sm" onClick={onOpenAccess}>
                    Open Access
                  </Button>
                </>
              ) : (
                'Could not create a join command.'
              )}
            </p>
          )}
          {!pairing.loading && !pairing.command && (pairing.error || pairing.noAddress) && (
            <Button type="button" variant="outline" size="sm" className="mt-3" onClick={onNewCode}>
              New code
            </Button>
          )}
        </TabsContent>
        <TabsContent value="desktop">
          {hosted ? (
            // Cloud sign-in opens the app as a client; it registers no machine
            // (ClientRegistrationNotice skips hosted), so it must not promise pairing.
            <p className={prose}>
              The desktop app signs in to Podium Cloud and opens this workspace. Signing in does not
              pair the computer: to run agents on it, run the command from the macOS or Linux tab in
              a terminal there. Agents on Podium Cloud run on macOS or Linux computers.
            </p>
          ) : (
            <p className={prose}>
              Install the Podium desktop app on the computer and connect it to this server. The app
              pairs the computer it runs on.
            </p>
          )}
          <a
            className="mt-3 inline-block text-[13px] font-medium text-primary underline-offset-4 hover:underline"
            href={DESKTOP_DOWNLOAD_URL}
            target="_blank"
            rel="noreferrer"
          >
            Download the desktop app
          </a>
        </TabsContent>
      </Tabs>
    </>
  )
}

function SessionStep({
  state,
  agentName,
  onStartSession,
}: FirstRunChecklistViewProps): JSX.Element {
  if (state.sessionStarted) return <p className={prose}>An agent is at work.</p>
  if (!state.online) return <p className={prose}>Available once a machine is online.</p>
  const agents = state.agents.map(agentName)
  return (
    <>
      <p className={prose} data-testid="first-run-agents">
        {agents.length > 0
          ? `${state.online.name} can run ${list(agents)}.`
          : `${state.online.name} has not reported any agents yet.`}
      </p>
      <Button type="button" size="sm" className="mt-3" onClick={onStartSession}>
        Start a session
      </Button>
    </>
  )
}
