/**
 * The folder a session works in, on the daemon (POD-8004): the cwd tracker sets the `sessionCwd`
 * value over a real daemon database with the production kind declaration and the one report
 * sender, the server played by `fixtures/report-server.ts`.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId, type SessionId } from '@podium/model'
import { MACHINE_REPORT_KINDS, type SessionCwdReport } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from './db'
import {
  type FakeReportServerState,
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from './fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import { MachineReportSender } from './machine-reports/sender'
import { createCwdResolver, createSessionCwdTracker, type WorktreeInfo } from './worktree-resolve'

afterEach(() => {
  releaseTestReportStores()
})

const ONE = asSessionId('cwd-one')
const TWO = asSessionId('cwd-two')
const FEAT = '/repo/.worktrees/feat'
const OTHER = '/repo/.worktrees/other'

/** `/repo` is a repository's main checkout with two linked worktrees. */
const inRepo = async (cwd: string): Promise<WorktreeInfo | null> => {
  if (cwd !== '/repo' && !cwd.startsWith('/repo/')) return null
  for (const wt of [FEAT, OTHER])
    if (cwd === wt || cwd.startsWith(`${wt}/`))
      return { root: wt, kind: 'worktree', repoRoot: '/repo' }
  return { root: '/repo', kind: 'main', repoRoot: '/repo' }
}

/** A daemon with its database, its tracker and its sender linked to a fake server. */
function daemon(server: FakeReportServerState = fakeReportServerState(), dir?: string) {
  const at = dir ?? mkdtempSync(join(tmpdir(), 'podium-session-cwd-'))
  const reports = testReportStore(at)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const moved: Array<[SessionId, string]> = []
  let clock = Date.parse('2026-12-09T10:00:00.000Z')
  const d = {
    dir: at,
    reports,
    store,
    kinds,
    up: true,
    moved,
    tick: () => {
      clock += 1_000
    },
    tracker: createSessionCwdTracker({
      resolver: createCwdResolver({ lookup: inRepo }),
      branch: async (root) => (root === FEAT ? 'feat' : null),
      values: kinds.sessionCwd,
      moved: (sessionId, root) => moved.push([sessionId, root]),
      now: () => clock,
    }),
    sender: undefined as unknown as MachineReportSender,
    /** The `sessionCwd` reports the server saved, in order. */
    saved: () =>
      sent
        .filter((frame) => frame.type === 'sessionCwd')
        .map((frame) => {
          const { type: _type, seq: _seq, ...body } = frame as { type: string; seq: number }
          return body as SessionCwdReport
        }),
    sent,
    /** The `sessionCwd` reports waiting on the machine. */
    waiting: () =>
      d.store
        .pending(1000)
        .filter((row) => row.type === 'sessionCwd')
        .map((row) => JSON.parse(row.body) as SessionCwdReport),
    issued: () => d.store.position().issued,
  }
  d.sender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: loopbackReportServer(server, sent, () => d.sender),
    linked: () => d.up,
  })
  return d
}

async function settle(d: ReturnType<typeof daemon>): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await d.sender.idle()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function linkDown(d: ReturnType<typeof daemon>): void {
  d.up = false
  d.sender.linkDown()
}

function linkUp(d: ReturnType<typeof daemon>): void {
  d.up = true
  d.sender.linkUp()
}

const feat = { sessionId: ONE, cwd: FEAT, kind: 'worktree', branch: 'feat', repoRoot: '/repo' }
const other = { sessionId: ONE, cwd: OTHER, kind: 'worktree', repoRoot: '/repo' }

describe('the sessionCwd kind', () => {
  it('is a value kind with no smallest gap, in the generic table', () => {
    const declared = machineReportsOf(
      testReportStore(mkdtempSync(join(tmpdir(), 'podium-scwd-'))),
    ).store.declared()
    expect(MACHINE_REPORT_KINDS.sessionCwd.form).toBe('value')
    expect(declared.get('sessionCwd')?.minGapMs).toBe(0)
  })
})

describe('a move', () => {
  it('stores the root once, tells the driver, and 100 hooks inside it store nothing more', async () => {
    const d = daemon()
    linkUp(d)
    await settle(d)
    await d.tracker.onHookCwd(ONE, `${FEAT}/apps`)
    await settle(d)
    expect(d.saved()).toEqual([feat])
    expect(d.moved).toEqual([[ONE, FEAT]])
    const before = d.store.position()
    const frames = d.sent.length
    for (let i = 0; i < 100; i++) await d.tracker.onHookCwd(ONE, `${FEAT}/packages/p${i % 7}`)
    await settle(d)
    expect(d.store.position()).toEqual(before)
    expect(d.sent.length).toBe(frames)
  })

  it('three moves while the link is down leave one waiting report, sent once after the reconnect', async () => {
    const d = daemon()
    linkUp(d)
    await settle(d)
    linkDown(d)
    await d.tracker.onHookCwd(ONE, FEAT)
    await d.tracker.onHookCwd(ONE, OTHER)
    await d.tracker.onHookCwd(ONE, `${FEAT}/x`)
    expect(d.waiting()).toEqual([feat])
    await settle(d)
    expect(d.saved()).toEqual([])
    linkUp(d)
    await settle(d)
    expect(d.saved()).toEqual([feat])
    expect(d.waiting()).toEqual([])
    linkDown(d)
    linkUp(d)
    await settle(d)
    expect(d.saved()).toHaveLength(1)
  })
})

describe('a declaration (podium worktree)', () => {
  it('is reported each time, also for the root the session already has, with its time', async () => {
    const d = daemon()
    linkUp(d)
    await settle(d)
    await d.tracker.onHookCwd(ONE, FEAT)
    d.tick()
    await d.tracker.setExplicit(ONE, `${FEAT}/apps`)
    d.tick()
    await d.tracker.setExplicit(ONE, FEAT)
    await settle(d)
    expect(d.saved()).toEqual([
      feat,
      { ...feat, declaredAt: '2026-12-09T10:00:01.000Z' },
      { ...feat, declaredAt: '2026-12-09T10:00:02.000Z' },
    ])
  })

  it('a hook move carries no time: a session launched in main follows its hooks into a worktree', async () => {
    const d = daemon()
    linkDown(d)
    await d.tracker.setLaunchCwd(TWO, '/repo')
    await d.tracker.onHookCwd(TWO, OTHER)
    expect(d.kinds.sessionCwd.values()).toEqual([{ ...other, sessionId: TWO }])
  })
})

describe('a daemon restart', () => {
  it('seeds the tracker from the stored values: nothing is reported again for an unchanged session', async () => {
    const server = fakeReportServerState()
    const d = daemon(server)
    linkUp(d)
    await settle(d)
    await d.tracker.onHookCwd(ONE, FEAT)
    await d.tracker.onHookCwd(TWO, OTHER)
    await settle(d)
    expect(d.saved()).toHaveLength(2)
    d.sender.close()
    closeTestReportStore(d.reports)

    // The same database, a new process; the same server. Only ONE is still held.
    const again = daemon(server, d.dir)
    again.tracker.retain(new Set([ONE]))
    expect(again.kinds.sessionCwd.values()).toEqual([feat])
    const before = again.store.position()
    await again.tracker.onHookCwd(ONE, `${FEAT}/apps`)
    expect(again.store.position()).toEqual(before)
    linkUp(again)
    await settle(again)
    expect(again.saved()).toEqual([])
    // A session the restart forgot reports its folder again from scratch.
    await again.tracker.onHookCwd(TWO, OTHER)
    await settle(again)
    expect(again.saved()).toEqual([{ ...other, sessionId: TWO }])
  })
})

describe('a session the daemon no longer holds', () => {
  it('clear removes its value; a report that already waits is still sent', async () => {
    const d = daemon()
    linkDown(d)
    await d.tracker.onHookCwd(ONE, FEAT)
    await d.tracker.onHookCwd(TWO, OTHER)
    d.tracker.clear(ONE)
    expect(d.kinds.sessionCwd.values()).toEqual([{ ...other, sessionId: TWO }])
    linkUp(d)
    await settle(d)
    expect(d.saved().map((body) => body.sessionId)).toEqual([ONE, TWO])
  })

  it('a failed write is logged and does not throw; the driver is still told', async () => {
    const moved: string[] = []
    const tracker = createSessionCwdTracker({
      resolver: createCwdResolver({ lookup: inRepo }),
      branch: async () => null,
      values: {
        set: () => {
          throw new Error('disk full')
        },
        remove: () => false,
        retain: () => 0,
        values: () => [],
      },
      moved: (_sessionId, root) => moved.push(root),
    })
    await expect(tracker.onHookCwd(ONE, FEAT)).resolves.toBeUndefined()
    expect(moved).toEqual([FEAT])
  })
})
