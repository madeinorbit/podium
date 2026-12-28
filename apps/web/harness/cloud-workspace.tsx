/** The shipping dialog, work list, task page and session composer over the demo
 * store. Only the data and the arrangement of the open panes are fixtures. */
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import { DEMO_TRANSCRIPTS } from '@podium/client-core/demo'
import { useUi } from '@podium/client-core/react'
import type { MobxPool } from '@podium/client-graph'
import { requireHere } from '@podium/client-graph/lookup'
import { asSessionId } from '@podium/model/browser'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WebDemoProvider } from '@/app/demo-mode'
import { DensityProvider } from '@/app/density'
import { useWorklistPool } from '@/app/store-worklist-pool'
import { ToolbarSlotProvider } from '@/app/ToolbarSlot'
import { ThemeProvider } from '@/app/theme'
import { TooltipProvider } from '@/components/ui/tooltip'
import { NewIssueDialog } from '@/features/issues/NewIssueDialog'
import { PoolIssuePage } from '@/features/issues/pool-issue-page'
import { CloudContext } from '@/features/machines/cloud-place'
import { AgentPanel } from '@/features/terminal/AgentPanel'
import { SidebarUnified } from '@/features/worklist/SidebarUnified'
import { SIDEBAR_ASIDE_CLASS } from '@/features/worklist/sidebar-common'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const scene = params.get('scene')
const phone = innerWidth < 700
const theme = params.get('theme') === 'light' ? 'light' : 'dark'
localStorage.setItem('podium.theme.mode', theme)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', theme === 'dark')
const taskId = 'demo-issue-header'
const sessionId = asSessionId('demo-perf')
const boxId = 'cloud-invoices'
const asleep = scene === 'sleeping' || scene === 'composer'
const failed = scene === 'failed'
const noop = () => {}

// Same offline fixture transport as demo-mode.test.tsx. Do not start a socket.
class SilentSocket {
  readyState = 0
  send() {}
  close() {}
  addEventListener() {}
  removeEventListener() {}
}
window.WebSocket = SilentSocket as unknown as typeof WebSocket
function seed(pool: MobxPool) {
  const createdAt = new Date(Date.now() - (asleep ? 20 * 60 : 12) * 1000).toISOString()
  const issue = requireHere(pool.row('issue', taskId, 'mark'))
  const session = requireHere(pool.row('session', sessionId, 'mark'))
  const cloud = {
    machineId: boxId,
    size: 'medium',
    purpose: 'sandbox',
    madeForIssueId: taskId,
    powerDesired: asleep ? 'asleep' : 'awake',
    powerObserved: asleep ? 'asleep' : failed ? 'failed' : 'provisioning',
    failureCode: failed ? 'limit' : null,
    failureReason: null,
    createdAt,
    observedAt: createdAt,
  }
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'machine',
        id: boxId,
        value: {
          id: boxId,
          name: 'Invoices',
          use: 'granted',
          owned: true,
          sandbox: true,
          loggedOutHarnesses: [],
          cloud,
        } as never,
      },
      {
        kind: 'issue',
        id: taskId,
        value: {
          ...issue,
          title: 'Export invoices',
          stage: 'in_progress',
          branch: 'invoice-export',
          cloudPlace: { size: 'medium' },
          machineId: boxId,
          memberSessionIds: [sessionId],
          updatedAt: createdAt,
          createdAt,
        } as never,
      },
      {
        kind: 'issueDescription',
        id: taskId,
        value: {
          id: taskId,
          text: 'Add a PDF download to the billing page. Include the invoice number, line items and total.',
        } as never,
      },
      {
        kind: 'session',
        id: sessionId,
        value: {
          ...session,
          name: 'Invoice export',
          title: 'Invoice export',
          agentKind: 'codex',
          machineId: boxId,
          agentState: asleep
            ? { phase: 'idle', since: createdAt, idle: { kind: 'done' } }
            : undefined,
          offer: undefined,
          status: asleep ? 'hibernated' : failed ? 'exited' : 'starting',
          desired: asleep ? 'hibernated' : 'running',
          spawnFailure: failed ? 'No sandbox is free right now.' : undefined,
          resumable: asleep,
          transcriptAvailable: true,
          createdAt,
          lastActiveAt: createdAt,
        } as never,
      },
      {
        kind: 'session',
        id: 'demo-auth',
        value: {
          ...requireHere(pool.row('session', 'demo-auth', 'mark')),
          machineId: 'demo-machine',
        } as never,
      },
      {
        kind: 'issue',
        id: 'demo-issue-auth',
        value: {
          ...requireHere(pool.row('issue', 'demo-issue-auth', 'mark')),
          machineId: 'demo-machine',
        } as never,
      },
    ],
  })
  DEMO_TRANSCRIPTS[sessionId] = [
    {
      id: 'request',
      role: 'user',
      text: 'Add a PDF download to each invoice on the billing page.',
      ts: createdAt,
    },
    {
      id: 'response',
      role: 'assistant',
      text: 'The download is ready. I checked the totals and page breaks on a three-page invoice.',
      ts: createdAt,
    },
  ]
}

function Workspace() {
  const pool = useWorklistPool()
  const ui = useUi()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (!pool) return
    seed(pool)
    ui.setPanelMode(sessionId, 'chat')
    setReady(true)
  }, [pool, ui])
  if (!pool || !ready) return null
  const showList = scene === 'list' || scene === 'dialog' || (!phone && scene !== 'composer')
  const showTask = (!phone || !showList) && scene !== 'composer'
  const showComposer = scene === 'composer'
  return (
    <CloudContext.Provider
      value={{
        pool,
        last: {},
        remember: noop,
        capabilities: {
          enabled: true,
          sizes: ['small', 'medium', 'large'],
          sandboxChoices: ['task', 'named'],
          harnesses: ['codex', 'claude-code'],
        },
      }}
    >
      <main className="flex h-dvh min-w-0 bg-background text-foreground" data-scene={scene}>
        {showList && (
          <aside className={SIDEBAR_ASIDE_CLASS} style={{ width: phone ? '100%' : 330 }}>
            <SidebarUnified />
          </aside>
        )}
        {showTask && (
          <PoolIssuePage
            issueId={scene === 'list' ? 'demo-issue-auth' : taskId}
            orderedIds={[]}
            onBack={noop}
            onNavigate={noop}
          />
        )}
        {showComposer && (
          <>
            {!phone && (
              <aside className={SIDEBAR_ASIDE_CLASS} style={{ width: 330 }}>
                <SidebarUnified />
              </aside>
            )}
            <section className="flex min-w-0 flex-1 flex-col">
              <AgentPanel sessionId={sessionId} />
            </section>
          </>
        )}
        {scene === 'dialog' && <NewIssueDialog onClose={noop} />}
      </main>
    </CloudContext.Provider>
  )
}
const root = document.getElementById('root')
if (root)
  createRoot(root).render(
    <ThemeProvider>
      <TooltipProvider>
        <WebDemoProvider>
          <DensityProvider>
            <ToolbarSlotProvider>
              <Workspace />
            </ToolbarSlotProvider>
          </DensityProvider>
        </WebDemoProvider>
      </TooltipProvider>
    </ThemeProvider>,
  )
