import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from './relay'
import { attachHostDaemon } from './test-support/host-daemon'

// Issue archive → session cascade (issue #133), through the REAL relay wiring
// (IssueService's setSessionArchived hook → SessionRegistry.setArchived). Archiving
// an issue must archive its member sessions so the sidebar doesn't keep a bare,
// session-less WORKTREE row where the issue used to be.

async function regWithDaemon() {
  const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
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
      await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo/wt',
        issueId: issue.id,
      })
    ).sessionId
    const b = (
      await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo/wt',
        issueId: issue.id,
      })
    ).sessionId
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).filter((s) => s.archived),
    ).toHaveLength(0)

    await reg.issues.attention.archive(reg.issues.reports.store.serverWriter, issue.id)

    const archived = new Set(
      (await reg.modules.sessions.listSessions(undefined, 'rpc'))
        .filter((s) => s.archived)
        .map((s) => s.sessionId),
    )
    expect(archived.has(a)).toBe(true)
    expect(archived.has(b)).toBe(true)
    // The issue itself is archived (and, being a real issue, not reaped).
    expect((await reg.issues.reports.get(issue.id))?.archived).toBe(true)
  })

  it('frees the checkout too, after parking the agents standing in it (POD-567)', async () => {
    // The ordering is the point, and only the real wiring can prove it: the
    // cascade parks each member session SYNCHRONOUSLY (setArchived → onArchived →
    // parkArchivedSession), so the free's "no live session in this path" gate sees
    // them already parked instead of refusing against the very agents this call
    // just stopped. A unit test whose setSessionArchived is a spy cannot show that.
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
      await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo/wt',
        issueId: issue.id,
      })
    ).sessionId

    await reg.issues.attention.archive(reg.issues.reports.store.serverWriter, issue.id)
    await new Promise((resolve) => setTimeout(resolve, 0)) // the free is fire-and-forget

    const parked = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (x) => x.sessionId === s,
    )
    expect(parked?.archived).toBe(true)
    expect(parked?.status === 'hibernated' || parked?.status === 'exited').toBe(true)
    // The free is one machine command for the worktree's machine (POD-8069); the server asks
    // the machine nothing over a request of its own (POD-8067).
    const frees = await reg.sessionStore.machineCommands.openOfKind(
      reg.sessionStore.hostMachine!.id,
      'worktree.free',
    )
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
      await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo',
        issueId: issue.id,
      })
    ).sessionId
    await reg.issues.attention.archive(reg.issues.reports.store.serverWriter, issue.id)
    await reg.issues.crud.update(reg.issues.reports.store.serverWriter, issue.id, {
      archived: false,
    })
    expect(
      (await reg.modules.sessions.listSessions(undefined, 'rpc')).find((x) => x.sessionId === s)
        ?.archived,
    ).toBe(true)
  })
})
