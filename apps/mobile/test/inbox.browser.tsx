import { storeStats } from '@podium/client-core/perf'
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime } from '@podium/client-core/react'
import { createMemoryRouterWindow } from '@podium/client-core/router'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { mobileInboxViews } from '@podium/client-graph/mobile-inbox'
import { asSessionId, asUserId } from '@podium/model/browser'
import type { PodiumTarget } from '@podium/protocol'
import { Profiler, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AuthStatusContext } from '../src/client/auth-context'
import { attachMobilePool, useMobilePool } from '../src/client/mobile-pool'
import { MobileShellProvider } from '../src/client/shell'
import { IssueTargetSheet } from '../src/components/IssueTargetSheet'
import { MoreVertical, SquareTerminal } from '../src/components/icons'
import { PodiumLinkHost } from '../src/components/PodiumLinkHost'
import { RefChip } from '../src/components/RefChip'
import { SessionHeader } from '../src/components/SessionHeader'
import { followPodiumLink } from '../src/lib/podium-link'
import { IssuesScreen } from '../src/screens/IssuesScreen'
import { ProposalScreeningScreen } from '../src/screens/ProposalScreeningScreen'
import { usePulseFeed } from '../src/screens/usePulseFeed'
import { WorkScreen } from '../src/screens/WorkScreen'
import { createInboxFixture } from './inbox-fixture'
import { navigation } from './inbox-platform'

const complete = new URLSearchParams(location.search).get('complete') === '1'
const fixture = createInboxFixture(5600, 5014),
  failures: string[] = []
// The ordinary Inbox proof has twelve active rows. Scroll captures need a
// genuinely long working set, identical in both production builds.
if (new URLSearchParams(location.search).has('scrollScreen')) {
  for (let index = 12; index < 600; index++) {
    const issueKey = `issueProjection:synthetic-${index}`
    const issue = fixture.records.get(issueKey)!
    fixture.records.set(issueKey, {
      ...issue,
      value: {
        ...(issue.value as object),
        archived: false,
        closedAt: null,
        closedReason: null,
        stage: 'in_progress',
        worktreePath: '/synthetic/project',
      },
    })
    const sessionKey = `session:synthetic-session-${index}`
    const session = fixture.records.get(sessionKey)!
    fixture.records.set(sessionKey, {
      ...session,
      value: { ...(session.value as object), archived: false, status: 'live' },
    })
  }
}
const tokens = [
  { token: 'SYN-1000', kind: 'issue' as const, prefix: 'SYN' },
  { token: 'SYN-1018', kind: 'issue' as const, prefix: 'SYN' },
  { token: 'SYN-9999', kind: 'issue' as const, prefix: 'SYN' },
  { token: 'SYN-1000-A', kind: 'session' as const, prefix: 'SYN' },
  { token: 'UTF-8', kind: 'issue' as const, prefix: 'UTF' },
]
const targets: PodiumTarget[] = [
  { kind: 'issue', issue: 'SYN-1000' },
  { kind: 'issue', issue: 'SYN-1018' },
  { kind: 'issue', issue: 'SYN-9999' },
  { kind: 'session', session: 'SYN-1000-A' },
]
let owner: ClientRuntime,
  pool: ReturnType<typeof useMobilePool> = null,
  commits = 0,
  commitMs = 0,
  pulseReady = false
storeStats.enable()
/** `?workOnly=1`: the Work list alone, filling the page, for the state recording. */
const workOnly = new URLSearchParams(location.search).has('workOnly')
const sessionOnly = new URLSearchParams(location.search).has('sessionOnly')
function Pulse() {
  const data = usePulseFeed()
  pulseReady =
    data.machines.length === 3 && data.hosts.length === 3 && (data.quota?.length ?? 0) > 0
  return (
    <aside data-testid="pulse">
      {data.machines.map((machine) => machine.name).join(' · ')}
      <br />
      {data.hosts.length} live hosts · {data.quota?.length ?? 0} quota accounts
    </aside>
  )
}
function Surface() {
  owner = useClientRuntime() as ClientRuntime
  pool = useMobilePool()
  const [screen, setScreen] = useState(
    new URLSearchParams(location.search).get('scrollScreen') ?? 'work',
  )
  if (sessionOnly)
    return (
      <div className="surface" style={{ height: '100vh' }}>
        <SessionHeader
          sessionId={asSessionId('synthetic-session-8')}
          title="Search indexing"
          subtitle="SYN-1008 · Claude Code"
          onBack={() => {}}
          actions={[
            { label: 'Open terminal', icon: SquareTerminal, onPress: () => {} },
            { label: 'Session actions', icon: MoreVertical, onPress: () => {} },
          ]}
        >
          {null}
        </SessionHeader>
      </div>
    )
  if (workOnly)
    return (
      <div className="surface" style={{ height: '100vh' }}>
        <WorkScreen />
      </div>
    )
  return (
    <main>
      <small>
        5,600 synthetic tasks · 5,014 sessions · pool readers
        <br />
        {complete
          ? 'Complete Inbox readers; native launch sheet closed.'
          : 'Isolated proof: launch, storage and refresh siblings stubbed.'}
      </small>
      <nav>
        <button type="button" onClick={() => setScreen('proposals')}>
          Proposals
        </button>
      </nav>
      {['work', 'tasks', 'target'].map((name) => (
        <button key={name} onClick={() => setScreen(name)}>
          {name}
        </button>
      ))}
      {screen === 'work' && (
        <div className="surface">
          <WorkScreen />
        </div>
      )}
      {screen === 'tasks' && (
        <div className="surface">
          <IssuesScreen />
        </div>
      )}
      {screen === 'target' && (
        <IssueTargetSheet
          visible
          title="Choose task"
          ids={Array.from({ length: 600 }, (_, i) => `synthetic-${i}`)}
          query=""
          onQueryChange={() => {}}
          onEndReached={() => {}}
          onPick={() => {}}
          onClose={() => {}}
        />
      )}
      <Profiler
        id="phone-readers"
        onRender={(_id, _phase, ms) => {
          commits++
          commitMs += ms
        }}
      >
        <div className="surface" style={{ display: screen === 'proposals' ? 'flex' : 'none' }}>
          <ProposalScreeningScreen />
        </div>
        <aside>
          {tokens.map((token) => (
            <span key={token.token} data-testid={`ref-${token.token}`} style={{ marginRight: 10 }}>
              <RefChip
                token={token.token}
                refKind={token.kind}
                prefix={token.prefix}
                onPress={(ref) =>
                  followPodiumLink(
                    `podium://${token.kind === 'session' ? 'sessions' : 'issues'}/${ref}`,
                  )
                }
              />
            </span>
          ))}
        </aside>
        <Pulse />
        <PodiumLinkHost />
      </Profiler>
    </main>
  )
}
const root = createRoot(document.getElementById('root')!)
root.render(
  <AuthStatusContext.Provider
    value={{ authed: true, userId: 'operator', needsAuth: true } as never}
  >
    <StoreProvider
      principal={asClientPrincipal(asUserId('operator'))}
      api={fixture.api}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      createReplicaFn={() => fixture.newReplica()}
      networkEnabled={false}
      routerWindow={createMemoryRouterWindow()}
      onFatalError={(error) => failures.push(error)}
      attachRuntime={(runtime) => {
        fixture.bindHub(runtime.services.connection.hub, undefined, runtime.live)
        const detach = attachMobilePool(runtime, (error) => failures.push(error.message))
        fixture.publishMachines()
        fixture.publishMetrics(0)
        return detach
      }}
    >
      <MobileShellProvider value={{ error: null, notice: null, eraseLocalData: async () => {} }}>
        <Surface />
      </MobileShellProvider>
    </StoreProvider>
  </AuthStatusContext.Provider>,
)
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
const driver = {
  readiness: () => ({
    pulse: pulseReady,
    screening: !!document.querySelector('[data-testid="screening-card"]'),
    attached: !!pool,
    booting: pool ? mobileInboxViews(pool)?.booting() : null,
  }),
  ready: () =>
    (sessionOnly ||
      workOnly ||
      (pulseReady && !!document.querySelector('[data-testid="screening-card"]'))) &&
    !!pool &&
    !mobileInboxViews(pool)?.booting(),
  reset() {
    storeStats.reset()
    commits = 0
    commitMs = 0
  },
  async activity(count: number) {
    for (let step = 0; step < count; step++) {
      fixture.activity(step)
      await frame()
    }
  },
  async updates(count: number) {
    for (let step = 0; step < count; step++) {
      fixture.patch('issueProjection', 'synthetic-0', { title: `Inbox task ${step}` })
      fixture.publishMetrics(step)
      await frame()
    }
  },
  stats() {
    const rows = storeStats.snapshot().runtimes
    const slices: Record<string, number> = {}
    for (const row of rows)
      for (const [key, value] of Object.entries(row.slices))
        slices[key] = (slices[key] ?? 0) + value
    return {
      selectors: rows.reduce((sum, row) => sum + row.selectorRuns, 0),
      rowBuilds: rows.reduce((sum, row) => sum + row.rowBuilds, 0),
      slices,
      commits,
      commitMs,
      failures: failures.length,
      routes: navigation.routes,
    }
  },
  outputs() {
    if (!pool) return null
    const views = mobileInboxViews(pool)
    return views
      ? { routes: targets.map((target) => views.route(target)), queue: views.screening().queue }
      : null
  },
  /** The page's LiveStore, for a driver that plays what the activity feed sends. */
  live: () => owner.live,
  close: () => root.unmount(),
}
Object.assign(window, { __inbox: driver })
declare global {
  interface Window {
    __inbox: typeof driver
  }
}
