/**
 * THE LOCAL-REFRESH PASS SCHEDULES THE QUEUED INPUT RETRY ONLY WHEN IT ENDED EARLY (POD-7916;
 * design POD-7834 D10), so an empty queue costs it nothing: no statement names the job table.
 * Driven through the composed server: a change of a bound, running session's record reaches the
 * holder's local refresh, whose pass runs the session's forward pass with `onEarlyEnd`.
 */

import type { SessionId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { relayFeed } from '../../test-support/relay-feed'
import { countStatements } from '../../test-support/statement-count'
import { localRefreshOf } from '../local-refresh'
import { disposeOracles, makeOracle } from './oracle-support'
import { scheduleQueuedInputRetry } from './queued-input-retry'

afterEach(() => disposeOracles())

type Oracle = Awaited<ReturnType<typeof makeOracle>>

const named = (byQuery: ReadonlyMap<string, number>, table: string) =>
  [...byQuery].filter(([sql]) => sql.includes(table)).reduce((sum, [, n]) => sum + n, 0)

async function quietOracle(): Promise<Oracle> {
  const o = await makeOracle()
  // Only the pass under count may read: the test edge's log tail and the healing polls stop
  // (as the effects statement-count fixture does); signals still wake the local refresh.
  await relayFeed(o.reg).stop()
  o.reg.machineNudges.stopPolling()
  o.reg.memberAccess.stopPolling()
  return o
}

/** A session on the oracle's machine, bound by its daemon; its queue is empty. */
async function boundSession(o: Oracle): Promise<SessionId> {
  const { sessionId } = await o.reg.modules.sessions.createSession({
    agentKind: 'claude-code',
    cwd: '/w',
    machineId: o.machineId,
  })
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/w',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  return sessionId
}

/** Wait until `check` holds, at most five seconds. */
async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 5_000
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10))
}

async function settled(o: Oracle): Promise<void> {
  await o.reg.changeLedger.authority.settled()
  await localRefreshOf(o.store).settled()
  await o.reg.changeLedger.authority.settled()
}

const queuedInputJob = async (o: Oracle) =>
  await o.store.database.jobs.get(o.store.workspaceId, 'sessions.queued-input', '')

/** Take the job row, if there is one, and finish it as a run that found nothing does. */
async function clearJob(o: Oracle): Promise<void> {
  if ((await queuedInputJob(o)) === undefined) return
  await scheduleQueuedInputRetry(o.store, 0)
  const holder = 'test-clear'
  const claimed = await o.store.database.jobs.claim({
    workspace: o.store.workspaceId,
    kind: 'sessions.queued-input',
    key: '',
    lane: 'worker',
    holder,
    holdMs: 10_000,
  })
  if (claimed) await o.store.database.jobs.finish({ ...claimed, holder }, { kind: 'done' })
}

describe('the local-refresh pass over an empty queue (POD-7916)', () => {
  it('runs the forward pass with the retry hook on a session change, and schedules nothing', async () => {
    const o = await quietOracle()
    const inbox = o.reg.modules.sessions.inbox
    const sessionId = await boundSession(o)
    await until(() => !inbox.holdsWork(sessionId))
    await settled(o)
    // A local refresh that lost track while the session was made has run its `all` branch,
    // which makes the retry due now; start the count from no job row.
    await clearJob(o)
    const drain = vi.spyOn(inbox, 'drain')
    // What the feed hands its session listeners, for the failure message.
    const told: string[] = []
    const off = localRefreshOf(o.store).on(['session'], async (change) => {
      told.push('all' in change ? 'all' : change.ids.join(','))
    })
    const hooked = () =>
      drain.mock.calls.some(([id, opts]) => id === sessionId && opts?.onEarlyEnd !== undefined)
    // A daemon report that changes the session's record.
    await o.reg.gateway.routeDaemonFrame(o.machineId, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'native-2' },
    })
    await until(hooked)
    await until(() => !inbox.holdsWork(sessionId))
    await settled(o)
    off()
    const calls = drain.mock.calls.map(([id, opts]) => `${id}:${Object.keys(opts ?? {}).join('+')}`)
    expect(
      hooked(),
      `feed told ${JSON.stringify(told)}; drain calls ${JSON.stringify(calls)}`,
    ).toBe(true)
    // The holder's pass ran with the retry hook over an empty queue and scheduled no retry.
    // (The same change may schedule other kinds' jobs; the statements the hook adds to the
    // pass, none, are pinned below.)
    expect(await queuedInputJob(o)).toBeUndefined()
  })

  it('the forward pass with the retry hook costs what it costs without it: no statement more', async () => {
    const o = await quietOracle()
    const sessionId = await boundSession(o)
    const inbox = o.reg.modules.sessions.inbox
    await until(() => !inbox.holdsWork(sessionId))
    await settled(o)
    const onEarlyEnd = vi.fn(async () => {})
    // The agent's pass runs after `drain` returns: each count waits for it to finish.
    const pass = (opts?: { onEarlyEnd: () => Promise<void> }) =>
      countStatements(o.store, async () => {
        await inbox.drain(sessionId, opts)
        await until(() => !inbox.holdsWork(sessionId))
      })
    // The first pass after the bind still settles the bind's own work: not compared.
    await pass()
    const bare = await pass()
    const withHook = await pass({ onEarlyEnd })
    expect(onEarlyEnd).not.toHaveBeenCalled()
    expect(withHook.statements).toBe(bare.statements)
    expect(named(withHook.byQuery, 'jobs')).toBe(0)
    // The pass did read the queue: it ran, and found it empty.
    expect(named(withHook.byQuery, 'queued_messages')).toBeGreaterThanOrEqual(1)
  })
})
