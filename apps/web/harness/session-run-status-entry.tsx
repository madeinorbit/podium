/** Session starts keep their row, and share the command strip's waiting words (POD-8019). */
import { sessionTransition } from '@podium/client-core/values'
import { asSessionId } from '@podium/model'
import {
  commandStatusText,
  sessionRunStatus,
  worktreeFreeStatus,
} from '@podium/protocol/command-status'
import { createRoot } from 'react-dom/client'
import { DensityProvider } from '@/app/density'
import { ThemeProvider } from '@/app/theme'
import { CommandStatusStripView } from '@/features/issues/issue-page/CommandStatusStrip'
import { commandStripView } from '@/features/issues/issue-page/command-status-strip-view'
import { LifecycleTransitionBar } from '@/features/terminal/SessionLifecyclePanes'
import '@/index.css'
import '@/styles.css'

localStorage.setItem('podium.theme.mode', 'dark')
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.add('dark')
const noop = () => {}
const session = {
  sessionId: asSessionId('00000000-0000-4000-8000-000000000001'),
  status: 'hibernated' as const,
  desired: 'running' as const,
  revision: 2,
  observedRevision: 1,
  machineName: 'build-box',
}
const waiting = commandStatusText(worktreeFreeStatus, {
  kind: worktreeFreeStatus.kind,
  status: 'pending',
  cancelRequested: false,
  machineOnline: false,
  machineName: session.machineName,
})

function Harness() {
  return (
    <main className="mx-auto flex max-w-[54rem] flex-col gap-8 p-8 text-foreground">
      <h1 className="text-lg font-semibold">Session start status</h1>
      <section>
        <p className="mb-2 text-sm text-muted-foreground">Session waiting for its machine</p>
        <LifecycleTransitionBar session={session} transition={sessionTransition(session, false)} />
      </section>
      <section>
        <p className="mb-2 text-sm text-muted-foreground">Command strip waiting for its machine</p>
        <CommandStatusStripView
          view={commandStripView(
            { closed: false, deleted: false, worktreePath: null, repoPath: '/project' },
            [
              {
                id: 'removal',
                kind: worktreeFreeStatus.kind,
                inFlight: true,
                canCancel: true,
                cancelling: false,
                statusText: waiting,
              },
            ],
          )}
          worktreePath="/project/.worktrees/search"
          asking={false}
          onCancel={noop}
          onDismiss={noop}
          onRemove={noop}
        />
      </section>
      <section>
        <p className="mb-2 text-sm text-muted-foreground">Resume refused</p>
        <LifecycleTransitionBar
          session={{
            ...session,
            observedRevision: 2,
            lifecycleFailure: { revision: 2, reason: sessionRunStatus.reasons['no-resume-ref'] },
          }}
        />
      </section>
    </main>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('no root')
createRoot(root).render(
  <ThemeProvider>
    <DensityProvider>
      <div className="min-h-screen bg-background">
        <Harness />
      </div>
    </DensityProvider>
  </ThemeProvider>,
)
