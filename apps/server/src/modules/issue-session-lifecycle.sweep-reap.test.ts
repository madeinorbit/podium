import { asSessionId, type IssueId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../relay'
import { attachHostDaemon } from '../test-support/host-daemon'
import { openParkCommands } from '../test-support/park-commands'
import { cancelMachineCommand } from './machine-commands'

/**
 * THE KILL FLOOD (POD-3845).
 *
 * The closed-issue sweep asked `stopIssue` for `reapParked: true` on every pass,
 * and `reapParked` is the ONLY way `stopSession` ends the process of a row that
 * is already parked (session-teardown.ts). So every 15 minutes the sweep
 * re-killed every parked session on every closed issue — measured on this box
 * as 19,039 kill frames in three hours, bunched into ~11 sweep runs of several
 * hundred frames a minute, 99.9% of them delivered to a CONNECTED daemon that
 * had nothing left to kill. Each burst wedged the daemon for tens of seconds.
 *
 * Two behaviours are pinned here, and they are a pair: the sweep must not
 * re-reap, and the CLOSE must still reap — that is the case `reapParked` was
 * introduced for, and a fix that took it away from the close too would pass
 * the first test alone.
 *
 * The third pins the candidate filter: the sweep no longer pays an
 * `issues.get` (plus `issueAccess.getMeta` and `view.listForIssue` inside
 * `stopIssue`) for a closed issue with nothing left to do.
 *
 * WHAT A REAP IS NOW (POD-7756). A park, a stop and a reap store one
 * `session.park` machine command for the session's machine; nothing goes on the
 * link at the moment of the stop. This fixture's daemon does not take machine
 * commands, so every park it was given stays open, and a reap is counted as an
 * open park command. A reap of a row whose park is still open adds none: the
 * open one already ends the process. No stop request or kill frame may appear.
 */

const registries: SessionRegistry[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const r of registries.splice(0)) await r.dispose()
})

interface Fixture {
  reg: SessionRegistry
  daemon: ControlMessage[]
  /** The session's park commands that have not ended. */
  parks: (sessionId: string) => Promise<string[]>
  /** Stop requests and kill frames on the link: a park sends none. */
  killed: () => string[]
  clearDaemon: () => void
  /** Run one periodic pass, as the 15-minute interval does.
   *
   *  Called directly rather than driven off the interval: the registry arms the
   *  sweep as it builds, long before this fixture's issues exist, so a fake
   *  timer installed here would have no armed interval of its own to advance.
   *  The timer wiring itself is pinned by the single-flight test next door. */
  periodicSweep: () => Promise<void>
  /** Wait until every close's own cleanup has finished. A close starts it
   *  after its commit without waiting (`stopClosedIssue`), and since issue reads
   *  come from the database (POD-6158) it can still be running when the test's
   *  next step starts; the cases below are about the sweep, not that race. */
  settleCloses: () => Promise<void>
}

async function makeFixture(): Promise<Fixture> {
  const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  await attachHostDaemon(reg, (m) => daemon.push(m), { repos: ['/r'] })
  const rpc = (
    reg.modules.sessions as unknown as {
      rpc: {
        repoOp: (
          op: string,
          cwd: string,
          args?: Record<string, string>,
          machineId?: string,
        ) => Promise<{ ok: boolean; output: string }>
      }
    }
  ).rpc
  rpc.repoOp = async () => ({ ok: true, output: '' })
  return {
    reg,
    daemon,
    parks: (sessionId) => openParkCommands(reg.sessionStore, asSessionId(sessionId)),
    killed: () =>
      daemon
        .filter((m) => m.type === 'kill' || m.type === 'runtimeLifecycleRequest')
        .map((m) => (m as { sessionId: string }).sessionId),
    clearDaemon: () => {
      daemon.length = 0
    },
    periodicSweep: async () =>
      await (
        reg.modules.issueSessionLifecycle as unknown as {
          sweepClosedIssues(reason: 'startup' | 'periodic'): Promise<void>
        }
      ).sweepClosedIssues('periodic'),
    settleCloses: async () => {
      const stops = (
        reg.modules.issueSessionLifecycle as unknown as {
          closedIssueStops: Map<string, Promise<void>>
        }
      ).closedIssueStops
      // The cleanup registers itself one turn after the commit.
      await new Promise((resolve) => setTimeout(resolve, 0))
      while (stops.size > 0) await Promise.allSettled([...stops.values()])
    },
  }
}

/** A session parked exactly as an earlier stop parks one. */
async function parkedSession(reg: SessionRegistry, issueId: IssueId): Promise<string> {
  const { sessionId } = await reg.modules.sessions.createSession({
    agentKind: 'claude-code',
    cwd: '/r',
    issueId,
  })
  const r = await reg.modules.issueSessionLifecycle.stopSession({ sessionId })
  expect(r.ok).toBe(true)
  const meta = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
    (s) => s.sessionId === sessionId,
  )
  expect(meta?.status === 'hibernated' || meta?.status === 'exited').toBe(true)
  return sessionId
}

describe('closed-issue sweep does not re-reap parked sessions (POD-3845)', () => {
  it('a periodic pass sends no reap for an already-parked session', async () => {
    const f = await makeFixture()
    const issue = await f.reg.modules.issues.crud.create(
      f.reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Swept issue',
        startNow: false,
      },
    )
    await f.reg.modules.issues.crud.close(
      f.reg.modules.issues.reports.store.serverWriter,
      issue.id,
      'done',
    )
    await f.settleCloses()
    const parked = await parkedSession(f.reg, issue.id)
    // A second, still-running member keeps the issue a sweep CANDIDATE, so the
    // parked session's quiet is the fix and not the filter skipping the issue.
    const running = (
      await f.reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/r',
        issueId: issue.id,
      })
    ).sessionId
    f.clearDaemon()
    const parkedBefore = await f.parks(parked)
    expect(parkedBefore).toHaveLength(1)
    expect(await f.parks(running)).toHaveLength(0)

    await f.periodicSweep()

    // The sweep reached this issue and parked the live member...
    expect(await f.parks(running)).toHaveLength(1)
    // ...and left the already-parked one alone.
    expect(await f.parks(parked)).toEqual(parkedBefore)
    expect(f.killed()).toEqual([])
  })

  it('closing an issue still reaps a session parked before the close', async () => {
    const f = await makeFixture()
    const issue = await f.reg.modules.issues.crud.create(
      f.reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Closed issue',
        startNow: false,
      },
    )
    const parked = await parkedSession(f.reg, issue.id)
    // Its park has ended (here: cancelled before the hand-over), and the process may still run.
    for (const id of await f.parks(parked)) await cancelMachineCommand(f.reg.sessionStore, id)
    expect(await f.parks(parked)).toHaveLength(0)
    f.clearDaemon()

    await f.reg.modules.issues.crud.close(
      f.reg.modules.issues.reports.store.serverWriter,
      issue.id,
      'done',
    )
    // The close cleanup is deliberately fire-and-forget (afterCommit).
    await f.settleCloses()

    expect(await f.parks(parked)).toHaveLength(1)
    expect(f.killed()).toEqual([])
  })

  it('the candidate filter skips a closed issue with no worktree and only parked sessions', async () => {
    const f = await makeFixture()
    const settled = await f.reg.modules.issues.crud.create(
      f.reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Nothing left to do',
        startNow: false,
      },
    )
    await f.reg.modules.issues.crud.close(
      f.reg.modules.issues.reports.store.serverWriter,
      settled.id,
      'done',
    )
    await f.settleCloses()
    await parkedSession(f.reg, settled.id)

    const busy = await f.reg.modules.issues.crud.create(
      f.reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r',
        title: 'Still has a member',
        startNow: false,
      },
    )
    await f.reg.modules.issues.crud.close(
      f.reg.modules.issues.reports.store.serverWriter,
      busy.id,
      'done',
    )
    await f.settleCloses()
    await f.reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
      issueId: busy.id,
    })

    const get = vi.spyOn(f.reg.modules.issues.reports, 'get')
    await f.periodicSweep()

    const asked = get.mock.calls.map((c) => c[0])
    // Armed: the pass really ran and really looked at the issue with work left.
    expect(asked).toContain(busy.id)
    expect(asked).not.toContain(settled.id)
  })
})
