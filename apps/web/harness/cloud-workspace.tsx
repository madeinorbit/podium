/** The shipping dialog, work list, task page and session composer over the demo
 * store. Only the data and the arrangement of the open panes are fixtures. */
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import { buildDemoEntityRecords, DEMO_PRINCIPAL, DEMO_TRANSCRIPTS } from '@podium/client-core/demo'
import { useRequestClient, useUi } from '@podium/client-core/react'
import { liveFixture } from '@podium/client-graph/live-fixture'
import { asMachineId, asSessionId, machineAccessRowId } from '@podium/model/browser'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WebDemoProvider } from '@/app/demo-mode'
import { DensityProvider } from '@/app/density'
import { useWorklistPool } from '@/app/store-worklist-pool'
import { ToolbarSlotProvider } from '@/app/ToolbarSlot'
import { ThemeProvider } from '@/app/theme'
import type { Trpc } from '@/app/trpc'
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
const boxId = asMachineId('cloud-invoices')
const asleep = scene === 'sleeping' || scene === 'composer'
const deleted = scene === 'deleted'
const restored = scene === 'restored'
const failed = scene === 'failed'
const queued = scene === 'queued'
const awakeBoxes = [asMachineId('cloud-auth'), asMachineId('cloud-layout')]
const login = scene === 'sign-in'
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
function seed() {
  const records = buildDemoEntityRecords()
  function put(entity: string, entityId: string, fields: object) {
    const index = records.findIndex((row) => row.entity === entity && row.entityId === entityId)
    if (index < 0) {
      records.push({ entity, entityId, value: fields, provenance: { seq: 1 } })
      return
    }
    const previous = records[index]
    records[index] = { ...previous, value: { ...(previous.value as object), ...fields } }
  }
  const createdAt = new Date(Date.now() - (asleep ? 20 * 60 : 12) * 1000).toISOString()
  put('machine', boxId, { id: boxId, name: 'Invoices', loggedOutHarnesses: [] })
  put('machineAccess', machineAccessRowId(DEMO_PRINCIPAL, boxId), {
    userId: DEMO_PRINCIPAL,
    machineId: boxId,
    use: 'granted',
    sandbox: true,
    owned: true,
    serviceAssignment: { server: false, agentExecution: true },
  })
  put('cloudMachine', boxId, {
    createdByUserId: DEMO_PRINCIPAL,
    sleepAfterMinutes: 10,
    provider: null,
    machineId: boxId,
    size: 'medium',
    purpose: 'sandbox',
    madeForIssueId: taskId,
    powerDesired: asleep ? 'asleep' : 'awake',
    powerObserved: asleep ? 'asleep' : failed ? 'failed' : login ? 'awake' : 'provisioning',
    ...((deleted || restored) && {
      powerDesired: deleted ? 'deleted' : 'awake',
      powerObserved: deleted ? 'deleted' : 'awake',
      savedWork: deleted ? 'held' : 'restored',
      savedAt: '2026-12-20T08:30:00Z',
    }),
    ...(queued ? { capacityWait: { kind: 'create', reason: 'limit', awake: 2, limit: 2 } } : {}),
    failureCode: failed ? 'limit' : null,
    failureReason: null,
    createdAt,
    observedAt: createdAt,
  })
  put('issueProjection', taskId, {
    title: 'Export invoices',
    stage: 'in_progress',
    branch: 'invoice-export',
    cloudPlace: { size: 'medium' },
    machineId: boxId,
    memberSessionIds: [sessionId],
    updatedAt: createdAt,
    createdAt,
  })
  put('issueDescription', taskId, {
    id: taskId,
    text: 'Add a PDF download to the billing page. Include the invoice number, line items and total.',
  })
  put('session', sessionId, {
    name: 'Invoice export',
    title: 'Invoice export',
    agentKind: 'codex',
    machineId: boxId,
    agentState: asleep ? { phase: 'idle', since: createdAt, idle: { kind: 'done' } } : undefined,
    offer: undefined,
    status: asleep || deleted ? 'hibernated' : restored ? 'live' : failed ? 'exited' : 'starting',
    desired: asleep || deleted ? 'hibernated' : 'running',
    spawnFailure: failed ? 'No sandbox is free right now.' : undefined,
    startWait: login ? 'sign-in' : undefined,
    resumable: asleep || deleted,
    transcriptAvailable: true,
    createdAt,
    lastActiveAt: createdAt,
  })
  put('session', 'demo-auth', { machineId: 'demo-machine' })
  put('issueProjection', 'demo-issue-auth', { machineId: 'demo-machine' })
  if (queued) {
    for (const id of awakeBoxes) {
      put('machine', id, {
        id,
        name: id === 'cloud-auth' ? 'Authentication' : 'Test PDF layout',
        loggedOutHarnesses: [],
      })
      put('machineAccess', machineAccessRowId(DEMO_PRINCIPAL, id), {
        userId: DEMO_PRINCIPAL,
        machineId: id,
        owned: true,
        sandbox: true,
        use: 'granted',
        serviceAssignment: { server: false, agentExecution: true },
      })
      put('cloudMachine', id, {
        machineId: id,
        createdByUserId: DEMO_PRINCIPAL,
        purpose: 'sandbox',
        provider: null,
        madeForIssueId: null,
        size: 'medium',
        sleepAfterMinutes: 10,
        powerDesired: 'awake',
        powerObserved: 'awake',
        failureCode: null,
        failureReason: null,
        createdAt,
        observedAt: createdAt,
      })
    }
    put('session', 'demo-auth', {
      machineId: 'cloud-auth',
      status: 'live',
      agentState: { phase: 'working', since: createdAt },
    })
    put('issueProjection', 'demo-issue-auth', { machineId: 'cloud-auth' })
  }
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
  return records
}

function Workspace() {
  const pool = useWorklistPool()
  const ui = useUi()
  const api = useRequestClient<Trpc>()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (!pool) return
    if (restored) liveFixture(pool).online(boxId, true)
    if (queued) for (const id of awakeBoxes) liveFixture(pool).online(id, true)
    if (login) {
      liveFixture(pool).online(boxId, true)
      Object.assign(api, {
        credentials: {
          login: {
            mutate: async ({ machineId, harness }: { machineId: string; harness: string }) => {
              document.documentElement.dataset.login = [harness, machineId].join('/')
              return { sessionId }
            },
          },
        },
      })
    }
    ui.setPanelMode(sessionId, 'chat')
    setReady(true)
  }, [pool, ui, api])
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
        <WebDemoProvider records={seed()}>
          <DensityProvider>
            <ToolbarSlotProvider>
              <Workspace />
            </ToolbarSlotProvider>
          </DensityProvider>
        </WebDemoProvider>
      </TooltipProvider>
    </ThemeProvider>,
  )
