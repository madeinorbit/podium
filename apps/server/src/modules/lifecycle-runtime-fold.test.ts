import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../relay'
import { attachHostDaemon } from '../test-support/host-daemon'
import { openTestStore } from '../test-support/open-test-store'

/**
 * THE LIVE RUNTIME TEARDOWN WAITS FOR THE OUTERMOST COMMIT [POD-3366, sites 6,
 * 7 and 8 of POD-3361's audit].
 *
 * `IssueSessionLifecycle.deleteIssue` / `restoreIssue` and
 * `SessionKillService.killSession` all did their runtime work on the statement
 * after a `ledger.commit`. The comment at the kill site already said the right
 * thing — "durable tombstone FIRST, live teardown after" — but it was written
 * against a top-level commit. Nested inside a caller's span that commit is a
 * SAVEPOINT, and its release is not a commit.
 *
 * WHY THIS ONE IS WORSE THAN A STALE PROJECTION. The teardown is IRREVERSIBLE:
 * the runtime removal detached the PTY and dropped every client attachment.
 * There is no un-kill to compensate with, so a rolled-back enclosing span left
 * a session that the database still holds, dead in every way that matters.
 *
 * WHAT THESE TESTS ASSERT ON: the live session map, read after the rollback,
 * with nothing in between that reloads it. `state.loadFromStore()` would
 * repopulate from durable truth and hide the whole defect.
 */
describe('the lifecycle runtime tail waits for the outermost commit (POD-3366)', () => {
  const registries: SessionRegistry[] = []
  afterEach(async () => {
    for (const registry of registries.splice(0)) await registry.dispose()
  })

  async function build() {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(registry)
    // The host runs the sessions and reports the repo the issues sit under (2b803efb5).
    await attachHostDaemon(registry, () => {}, { repos: ['/repo'] })
    return { store, registry }
  }

  const liveSessionIds = async (registry: SessionRegistry) =>
    (await registry.modules.sessions.listSessions(undefined, 'rpc')).map(
      (session) => session.sessionId,
    )

  it('does not tear a session down for a kill the enclosing span rolled back (site 8)', async () => {
    const { store, registry } = await build()
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    expect(await liveSessionIds(registry)).toContain(sessionId)

    await expect(
      store.transact(async () => {
        await registry.modules.sessions.killSession(registry.modules.sessions.serverWriter, {
          sessionId,
        })
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    // The tombstone rolled back, so the session row is live again…
    expect((await store.sessions.loadSessions()).map((row) => row.id)).toContain(sessionId)
    // …and the runtime must never have been torn down. Read with nothing
    // reloaded in between: `state.loadFromStore()` here would hide the defect
    // by rebuilding the map from the database that just rolled back.
    expect(await liveSessionIds(registry)).toContain(sessionId)
  })

  it('still tears the session down when the enclosing span commits (site 8)', async () => {
    const { store, registry } = await build()
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })

    await store.transact(async () => {
      await registry.modules.sessions.killSession(registry.modules.sessions.serverWriter, {
        sessionId,
      })
    })

    expect(await liveSessionIds(registry)).not.toContain(sessionId)
    expect((await store.sessions.loadSessions()).map((row) => row.id)).not.toContain(sessionId)
  })

  it('does not delete an issue in memory when the enclosing span rolls back (site 6)', async () => {
    const { store, registry } = await build()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'issue to delete',
      startNow: false,
    })

    await expect(
      store.transact(async () => {
        await registry.modules.issueSessionLifecycle.deleteIssue(
          registry.issues.reports.store.serverWriter,
          issue.id,
        )
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    expect((await registry.issues.reports.get(issue.id))?.deletedAt).toBeFalsy()
    expect(
      (await store.issues.listIssueRows()).find((row) => row.id === issue.id)?.deletedAt,
    ).toBeFalsy()
  })

  it("does not kill the issue's sessions when the enclosing span rolls back (site 6)", async () => {
    // THE HALF THE ROW MAP DOES NOT COVER, and mutation M14 is how I found that
    // it needed its own test: with the apply arm forced inline, the two issue
    // assertions above still passed, because Group C's staged row layer already
    // protects the issue side. What the ARM protects here is the SESSION side —
    // `sessionPlan.apply` removed the runtime of every session of the issue, and
    // that detached the PTY and every client. It was the irreversible half, and
    // it ran for a delete the enclosing span could roll back. Since POD-8066 the
    // teardown follows the committed tombstone (the session follower), so a
    // rolled-back delete must leave the session resident all the same.
    const { store, registry } = await build()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'issue with a session',
      startNow: false,
    })
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      issueId: issue.id,
    })
    expect(await liveSessionIds(registry)).toContain(sessionId)

    await expect(
      store.transact(async () => {
        await registry.modules.issueSessionLifecycle.deleteIssue(
          registry.issues.reports.store.serverWriter,
          issue.id,
        )
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    expect((await store.sessions.loadSessions()).map((row) => row.id)).toContain(sessionId)
    expect(await liveSessionIds(registry)).toContain(sessionId)
  })

  it('still deletes when the enclosing span commits (site 6)', async () => {
    const { store, registry } = await build()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'issue to delete',
      startNow: false,
    })

    await store.transact(async () => {
      await registry.modules.issueSessionLifecycle.deleteIssue(
        registry.issues.reports.store.serverWriter,
        issue.id,
      )
    })

    expect((await registry.issues.reports.get(issue.id))?.deletedAt).toBeTruthy()
  })

  it('does not restore an issue in memory when the enclosing span rolls back (site 7)', async () => {
    const { store, registry } = await build()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'issue to restore',
      startNow: false,
    })
    await registry.modules.issueSessionLifecycle.deleteIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )
    expect((await registry.issues.reports.get(issue.id))?.deletedAt).toBeTruthy()

    await expect(
      store.transact(async () => {
        await registry.modules.issueSessionLifecycle.restoreIssue(
          registry.issues.reports.store.serverWriter,
          issue.id,
        )
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    expect((await registry.issues.reports.get(issue.id))?.deletedAt).toBeTruthy()
    expect(
      (await store.issues.listIssueRows()).find((row) => row.id === issue.id)?.deletedAt,
    ).toBeTruthy()
  })

  it('does not install runtime sessions for a restore the enclosing span rolled back (site 7)', async () => {
    // The restore's own half, in the opposite direction from the delete's: its
    // apply once installed the restored sessions, so a rolled-back restore left
    // LIVE sessions in the map for rows the database still holds tombstoned. It
    // is rows only now (POD-8313); nothing may appear in the map either way.
    const { store, registry } = await build()
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'issue with a session',
      startNow: false,
    })
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      issueId: issue.id,
    })
    await registry.modules.issueSessionLifecycle.deleteIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )
    expect(await liveSessionIds(registry)).not.toContain(sessionId)

    await expect(
      store.transact(async () => {
        await registry.modules.issueSessionLifecycle.restoreIssue(
          registry.issues.reports.store.serverWriter,
          issue.id,
        )
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    expect((await store.sessions.loadSessions()).map((row) => row.id)).not.toContain(sessionId)
    expect(await liveSessionIds(registry)).not.toContain(sessionId)
  })
})
