/** Shipping sidebar with stubbed data. Use ?rows=N and ?mode=light|dark;
 *  ?board=1 draws the issue board beside it; ?fresh=<title> creates an issue
 *  through the real generic create, left queued (the network is off);
 *  ?newtask=1 opens the real New task dialog, whose Create with Start work now
 *  queues an `issue.start` that stays pending here (POD-6421); ?concertmaster=1
 *  marks the second task's agent as a Concertmaster with two open asks
 *  (POD-7536) and the seventh's as a working one, the feature on: their rows
 *  draw the face and the Concertmaster's words (POD-7705); ?cachedReadings=1 is a cold start
 *  offline with a disk cache of saved readings for three running agents (POD-8047): their
 *  tasks order by the cached times and show their ages, none of them busy; ?agents=1 puts the
 *  first task's flight deck beside the sidebar and hands the page's LiveStore to the driver as
 *  `window.__live`, so it can play what the activity feed sends (POD-9450,
 *  `agent-state-recording.ts`). */
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useCommands } from '@podium/client-core/react'
import { loadRecordDeclarations } from '@podium/client-core/records'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { setClockWakeSource } from '@podium/mobx-helpers'
import {
  INSTANCE_PREFERENCES_ROW_ID,
  InstancePreferences,
  instancePreferencesRecordOf,
  resolveInstancePreferences,
} from '@podium/model'
import { asIssueId, asUserId } from '@podium/model/browser'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { FlightDeck } from '@/app/FlightDeck'
import { OperatorFocusProvider } from '@/app/operator-focus'
import { attachWorklistPool, useWorklistPool } from '@/app/store-worklist-pool'
import { ToolbarSlotProvider, ToolbarSlotTarget } from '@/app/ToolbarSlot'
import { TooltipProvider } from '@/components/ui/tooltip'
import { DockIssueProvider } from '@/features/issues/dock-issue'
import { IssuesView } from '@/features/issues/IssuesView'
import { NewIssueDialog } from '@/features/issues/NewIssueDialog'
import { SidebarUnified } from '@/features/worklist/SidebarUnified'
import { ResizableAside } from '@/features/worklist/sidebar-common'
import { browserClockWakeSource } from '@/lib/clock-wake-source'
import { ConfirmProvider } from '@/lib/hooks/use-confirm'
import { createSidebarFixture } from '../test/sidebar-fixture'
import { createSidebarFoldFixture } from '../test/sidebar-fold-fixture'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const fresh = params.get('fresh')
const synthetic = params.has('foldBench')
  ? createSidebarFoldFixture()
  : createSidebarFixture(Number(params.get('rows') ?? 24))
/** The fixture's answers, and an empty answer for any other call the board makes. */
const fallback = (target: unknown, path: string[] = []): unknown =>
  new Proxy(typeof target === 'function' ? target : () => {}, {
    get(fn, key) {
      if (key === 'then') return undefined
      const own = target && typeof target === 'object' ? Reflect.get(target, key) : undefined
      return fallback(own, [...path, String(key)])
    },
    apply(fn, self, args) {
      return typeof target === 'function' ? Reflect.apply(target, self, args) : Promise.resolve([])
    },
  })
if (params.get('concertmaster')) {
  // A Concertmaster that asked its person something seven minutes ago, beside
  // the fixture's finished agents: the row should read as needing them.
  const session = synthetic.records.get('session:synthetic-session-1')
  if (session)
    synthetic.records.set('session:synthetic-session-1', {
      ...session,
      value: {
        ...(session.value as object),
        title: 'Concertmaster',
        concertmaster: true,
        concertmasterAskedAt: new Date(Date.now() - 7 * 60_000).toISOString(),
        concertmasterAskCount: 2,
      },
    })
  const working = synthetic.records.get('session:synthetic-session-6')
  if (working)
    synthetic.records.set('session:synthetic-session-6', {
      ...working,
      value: {
        ...(working.value as object),
        concertmaster: true,
        agentState: { phase: 'working', since: new Date(Date.now() - 4 * 60_000).toISOString() },
      },
    })
  const preferences = resolveInstancePreferences(
    instancePreferencesRecordOf(
      InstancePreferences.parse({
        deployment: { updateChannel: 'edge' },
        experimental: { concertmaster: true },
      }),
    ),
  )
  synthetic.records.set(`instancePreferences:${INSTANCE_PREFERENCES_ROW_ID}`, {
    entity: 'instancePreferences',
    entityId: INSTANCE_PREFERENCES_ROW_ID,
    value: { ...preferences, id: INSTANCE_PREFERENCES_ROW_ID },
    provenance: { seq: 1 },
  } as never)
}
/** The task whose deck `?agents=1` shows: two sub-tasks under it, an agent on each. */
const AGENTS_TASK = asIssueId('synthetic-1')
const agents = params.has('agents')
if (agents)
  for (const [key, record] of synthetic.records)
    if (key.startsWith('session:'))
      synthetic.records.set(key, {
        ...record,
        value: { ...(record.value as object), machineId: 'machine' },
      })
/** POD-8047: the replica's reading cache as a cold start reads it, observed minutes ago. */
const readingCache = params.get('cachedReadings')
  ? {
      loaded: (
        [
          [5, 2],
          [3, 9],
          [1, 25],
        ] as const
      ).map(([index, minutesAgo]) => {
        const at = Date.now() - minutesAgo * 60_000
        return {
          entity: 'session',
          entityId: `synthetic-session-${index}`,
          topic: 'session.activity',
          // Busy in the cache: never shown, a cached reading is not known.
          value: {
            busy: true,
            active: true,
            lastInputAt: new Date(at - 60_000).toISOString(),
            lastOutputAt: new Date(at).toISOString(),
            activityAt: new Date(at).toISOString(),
          },
          observedAt: at,
          writtenAt: at,
        }
      }),
      holds: (entity: string, id: string) => synthetic.records.has(`${entity}:${id}`),
      write: async () => {},
    }
  : undefined
const api = (params.get('board') ? fallback(synthetic.api) : synthetic.api) as typeof synthetic.api
setClockWakeSource(browserClockWakeSource)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', (params.get('mode') ?? 'dark') === 'dark')
if (params.get('density'))
  document.documentElement.dataset.density = params.get('density') as string

/** The creating device's queued row before any server answer (POD-6400). */
function FreshTask({ title }: { title: string }) {
  const pool = useWorklistPool()
  const records = useCommands().records
  useEffect(() => {
    if (!pool) return
    let cancelled = false
    // The pool has attached its writer; declarations must load before newId.
    void loadRecordDeclarations().then(() => {
      if (cancelled) return
      return records.create('issueProjection', records.newId('issueProjection'), {
        title,
        repoPath: '/synthetic/project',
      })
    })
    return () => {
      cancelled = true
    }
  }, [pool, records, title])
  return null
}

/** The deck reads collections the page has no loader for; the fixture holds them all. */
function DeckBeside() {
  const pool = useWorklistPool()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (!pool) return
    fullDevice(pool)
    setReady(true)
  }, [pool])
  return ready ? (
    <TooltipProvider>
      <OperatorFocusProvider missionId={AGENTS_TASK}>
        <DockIssueProvider>
          <div className="flex w-[440px] flex-none">
            <FlightDeck onCollapse={() => {}} />
          </div>
        </DockIssueProvider>
      </OperatorFocusProvider>
    </TooltipProvider>
  ) : null
}

/** The real dialog, closed by its own Create the way the shell closes it. */
function NewTask() {
  const [open, setOpen] = useState(true)
  return open ? <NewIssueDialog onClose={() => setOpen(false)} /> : null
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StoreProvider
    principal={asClientPrincipal(asUserId('operator'))}
    config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
    api={api}
    createReplicaFn={() =>
      readingCache ? Object.assign(synthetic.replica, { readingCache }) : synthetic.replica
    }
    networkEnabled={false}
    onFatalError={(message) => {
      throw new Error(message)
    }}
    attachRuntime={(owner) => {
      if (agents) Object.assign(window, { __live: owner.live })
      return attachWorklistPool(owner, (error) => {
        throw error
      })
    }}
  >
    <ConfirmProvider>
      {fresh && <FreshTask title={fresh} />}
      <div className="desktop-shell-row" style={{ height: '100dvh' }} data-testid="sidebar-harness">
        <ResizableAside>
          <SidebarUnified />
        </ResizableAside>
        {agents && <DeckBeside />}
        <div data-testid="stage" className="flex min-w-0 flex-1 flex-col bg-card">
          {params.get('board') && (
            <TooltipProvider>
              <OperatorFocusProvider missionId={null}>
                <ToolbarSlotProvider>
                  <ToolbarSlotTarget />
                  <main className="flex min-h-0 flex-1">
                    <IssuesView />
                  </main>
                </ToolbarSlotProvider>
              </OperatorFocusProvider>
            </TooltipProvider>
          )}
        </div>
      </div>
      {params.get('newtask') && (
        <TooltipProvider>
          <NewTask />
        </TooltipProvider>
      )}
    </ConfirmProvider>
  </StoreProvider>,
)
