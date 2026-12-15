import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import { attachHostDaemon } from './test-support/host-daemon'
import { endCommandAsMachine } from './test-support/machine-command-end'
import { openTestStore } from './test-support/open-test-store'
import { openParkCommands } from './test-support/park-commands'
import { runStarted } from './test-support/session-run'

// Issue archive → session cascade (issue #133), through the REAL relay wiring
// (IssueService's setSessionArchived hook → SessionRegistry.setArchived). Archiving
// an issue must archive its member sessions so the sidebar doesn't keep a bare,
// session-less WORKTREE row where the issue used to be.

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function regWithDaemon() {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await attachHostDaemon(reg, () => {}, { repos: ['/repo'] })
  return reg
}

describe('issue archive cascades to member sessions (real relay #133)', () => {
  it('archiving an issue archives every attached session', async () => {
    const reg = await regWithDaemon()
    const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Real work',
      startNow: false,
    })
    await reg.issues.crud.update(reg.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/repo/wt',
    })
    const a = (
      await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo/wt',
        issueId: issue.id,
      })
    ).sessionId
    await runStarted(reg, a)
    const b = (
      await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo/wt',
        issueId: issue.id,
      })
    ).sessionId
    await runStarted(reg, b)
    expect(
      (await reg.live.sessions.listSessions(undefined, 'rpc')).filter((s) => s.archived),
    ).toHaveLength(0)

    await reg.issues.attention.archive(reg.issues.reports.store.serverWriter, issue.id)
    for (const id of [a, b]) {
      expect((await reg.sessionStore.sessions.getSession(id))?.archived).toBe(true)
      await reg.sessionFollower.catchUp(id)
    }

    const archived = new Set(
      (await reg.live.sessions.listSessions(undefined, 'rpc'))
        .filter((s) => s.archived)
        .map((s) => s.sessionId),
    )
    expect(archived.has(a)).toBe(true)
    expect(archived.has(b)).toBe(true)
    // The issue itself is archived (and, being a real issue, not reaped).
    expect((await reg.issues.reports.get(issue.id))?.archived).toBe(true)
  })

  it('frees the checkout too, after parking the agents standing in it (POD-567)', async () => {
    // Archive parks the rows synchronously, then the machine must confirm its
    // park before a worktree removal can be queued (POD-8069). The real end
    // handler must ask for the free; a setSessionArchived spy cannot prove it.
    const reg = await regWithDaemon()
    const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Real work',
      startNow: false,
    })
    await reg.issues.crud.update(reg.issues.reports.store.serverWriter, issue.id, {
      worktreePath: '/repo/wt',
      branch: 'issue/real-work',
    })
    const s = (
      await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo/wt',
        issueId: issue.id,
      })
    ).sessionId
    await runStarted(reg, s)

    // The fixture daemon has spawned; bind it so its run ends before the park/free sequence.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId: s,
      cmd: 'claude',
      cwd: '/repo/wt',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })

    await reg.issues.attention.archive(reg.issues.reports.store.serverWriter, issue.id)
    expect((await reg.sessionStore.sessions.getSession(s))?.archived).toBe(true)
    await reg.sessionFollower.catchUp(s)

    const parked = (await reg.live.sessions.listSessions(undefined, 'rpc')).find(
      (x) => x.sessionId === s,
    )
    expect(parked?.archived).toBe(true)
    expect(parked?.status === 'hibernated' || parked?.status === 'exited').toBe(true)
    const parks = await openParkCommands(reg.sessionStore, s)
    expect(parks).toHaveLength(1)
    const openFrees = () =>
      reg.sessionStore.machineCommands.openOfKind(reg.sessionStore.hostMachine!.id, 'worktree.free')
    expect(await openFrees()).toEqual([])
    for (const id of parks) await endCommandAsMachine(reg.sessionStore, id, { state: 'succeeded' })
    await vi.waitFor(async () => expect(await openFrees()).toHaveLength(1))
    // The free is one machine command for the worktree's machine (POD-8069); the server asks
    // the machine nothing over a request of its own (POD-8067).
    const frees = await openFrees()
    expect(frees.map((free) => JSON.parse(free.bodyJson).worktreePath)).toEqual(['/repo/wt'])
    // The branch is what makes this reversible — resume rebuilds the checkout from it.
    expect((await reg.issues.reports.get(issue.id))?.branch).toBe('issue/real-work')
  })

  it('un-archiving the issue leaves the sessions archived (no cascade back)', async () => {
    const reg = await regWithDaemon()
    const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Real work',
      startNow: false,
    })
    const s = (
      await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo',
        issueId: issue.id,
      })
    ).sessionId
    await runStarted(reg, s)
    await reg.issues.attention.archive(reg.issues.reports.store.serverWriter, issue.id)
    expect((await reg.sessionStore.sessions.getSession(s))?.archived).toBe(true)
    await reg.sessionFollower.catchUp(s)
    await reg.issues.crud.update(reg.issues.reports.store.serverWriter, issue.id, {
      archived: false,
    })
    expect(
      (await reg.live.sessions.listSessions(undefined, 'rpc')).find((x) => x.sessionId === s)
        ?.archived,
    ).toBe(true)
  })
})
