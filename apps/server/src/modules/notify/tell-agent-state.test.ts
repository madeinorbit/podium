/**
 * WHEN A STATE REPORT STARTS A REACTION (POD-9454), through the server's real report path: once for a
 * live report that committed, and never for one that was rolled back, replayed, or arrived after the
 * session's stop.
 */
import type { AgentState, SessionId } from '@podium/model'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { ATTENTION_PUSH } from './attention-push'

let store: SessionStore
let reg: SessionRegistry
let id: SessionId
let reactions: string[]

const at = (second: number) => new Date(Date.UTC(2099, 0, 1, 10, 0, second)).toISOString()
const working: AgentState = { state: 'working', since: at(1), turnStartedAt: at(1) }
const failed: AgentState = {
  state: 'error',
  since: at(5),
  turnStartedAt: at(1),
  turnFinishedAt: at(5),
  error: { class: 'server_error', retryable: false },
}
const body = (state: AgentState, second: number) => ({
  sessionId: id,
  state,
  observedAt: at(second),
})
const report = async (state: AgentState, second: number, replayed?: true) => {
  const refusal = await reportToServer(reg, store.hostMachine!.id, 'sessionAgentState', {
    ...body(state, second),
    ...(replayed ? { replayed } : {}),
  })
  expect(refusal).toBeUndefined()
}
/** What the reports so far told: the stored rows, a waiting push, and what followed a commit. */
const told = async () => {
  await store.events.settleGroupedAppends()
  const rows = await store.events.listEventsSince(0, { kinds: ['session.phase'], subject: id })
  return {
    rows: rows.map((row) => (row.payload as { phase: string }).phase),
    push: (await store.database.jobs.get(store.workspaceId, ATTENTION_PUSH.kind, id)) !== undefined,
    reactions,
  }
}

beforeEach(async () => {
  store = await openTestStore(':memory:')
  reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await attachHostDaemon(reg, () => {})
  const created = await reg.live.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' })
  id = created.sessionId as SessionId
  await reg.gateway.routeDaemonFrame(store.hostMachine!.id, {
    type: 'bind',
    sessionId: id,
    cmd: 'claude',
    cwd: '/w',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  reactions = []
  reg.bus.on('session.agentStateChanged', ({ next }) => {
    reactions.push(next.state)
  })
  await report(working, 1)
})
afterEach(async () => {
  await reg.dispose()
  await store.close()
})

it('a report that was rolled back tells nobody, and its second delivery tells once', async () => {
  const reports = reg.live.sessions.machineReports
  await expect(
    reports.hold(
      [id],
      [id],
      () =>
        store.transact(async () => {
          await reports.agentState(store.hostMachine!.id, body(failed, 5))
          throw new Error('abort report')
        }),
      async () => {},
    ),
  ).rejects.toThrow('abort report')
  expect(await told()).toEqual({ rows: ['working'], push: false, reactions: ['working'] })

  await report(failed, 5)
  const once = { rows: ['working', 'errored'], push: true, reactions: ['working', 'error'] }
  expect(await told()).toEqual(once)
  // The machine heard no confirmation and says it again.
  await report(failed, 6)
  expect(await told()).toEqual(once)
})

it('a replayed report is saved and starts nothing', async () => {
  await report(failed, 5, true)
  expect(await told()).toEqual({ rows: ['working'], push: false, reactions: ['working'] })
})

it('a state that arrives after the stop starts nothing', async () => {
  await reportToServer(reg, store.hostMachine!.id, 'sessionEnded', {
    sessionId: id,
    end: { kind: 'parked', because: 'memory' },
  })
  await reg.machineReports.settled()
  await report(failed, 5)
  expect((await store.sessions.getSession(id))?.finalState).toMatchObject({ state: 'error' })
  expect(await told()).toEqual({ rows: ['working'], push: false, reactions: ['working'] })
})
