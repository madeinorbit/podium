/**
 * Session birth naming (#474) — allocation happens at deliberate naming points
 * (spawn / first attach / boot backfill), never lazily during serialization, so
 * a broadcast can never brand a soon-to-be-attached session POD-DRAFT-n.
 */
import { CHANGE_LOG_OBSERVER } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { repairOldInstall } from './installation'
import { SessionRegistry } from './relay'
import { feedDelta } from './test-support/feed-delta'
import { attachHostDaemon } from './test-support/host-daemon'
import { rawSql } from './test-support/issue-corpus'
import { openTestStore } from './test-support/open-test-store'
import { sessionColumns } from './test-support/session-columns'
import { seedSessionRow } from './test-support/session-row-seed'
import { clientSessionViews } from './test-support/session-views'
import { countStatements } from './test-support/statement-count'

async function harness() {
  const store = await openTestStore(':memory:')
  await store.repos.addRepo('/r/podium', store.hostMachine!.id) // prefix POD
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await attachHostDaemon(reg, () => {})
  const issue = await reg.modules.issues.crud.create(
    reg.modules.issues.reports.store.serverWriter,
    {
      repoPath: '/r/podium',
      title: 'T',
      startNow: false,
    },
  )
  const meta = async (id: string) => (await clientSessionViews(reg)).find((s) => s.sessionId === id)
  return { store, reg, issue, meta }
}

describe('session birth naming (#474)', () => {
  it('spawn with a resolved issueId gets the issue letter immediately', async () => {
    const { reg, issue, meta } = await harness()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/podium',
      issueId: issue.id,
    })
    expect((await meta(sessionId))?.displayRef).toBe(
      `${(await reg.modules.issues.reports.get(issue.id))!.displayRef}-A`,
    )
  })

  it('issueless spawn gets a DRAFT ordinal, not an issue letter', async () => {
    const { reg, meta } = await harness()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/podium',
    })
    expect((await meta(sessionId))?.displayRef).toBe('POD-DRAFT-1')
  })

  it('a broadcast/listSessions read NEVER allocates: unnamed stays unnamed', async () => {
    const { store, reg } = await harness()
    // A session in an unregistered cwd has no prefix — no DRAFT allocation either.
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/elsewhere',
    })
    await clientSessionViews(reg)
    await clientSessionViews(reg)
    const row = (await store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(row?.refIssueId).toBeNull()
    expect(row?.refDraft).toBeNull()
  })

  it('first attach names an unnamed session with the issue letter (no DRAFT brand)', async () => {
    const { reg, issue, meta } = await harness()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/elsewhere',
    })
    await sessionColumns(reg).setSessionIssueId(
      reg.modules.sessions.serverWriter,
      sessionId,
      issue.id,
    )
    expect((await meta(sessionId))?.displayRef).toBe(
      `${(await reg.modules.issues.reports.get(issue.id))!.displayRef}-A`,
    )
  })

  it('does not consume the first issue letter when the attachment append fails', async () => {
    const { store, reg, issue, meta } = await harness()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/elsewhere',
    })
    const cursor = await reg.changeLedger.cursor()
    const events: unknown[] = []
    reg.modules.sessions.onSessionProjection((event) => events.push(event))
    const append = vi.spyOn(store.sync, 'appendChanges').mockImplementationOnce(async () => {
      throw new Error('first attachment append failed')
    })

    await expect(
      sessionColumns(reg).setSessionIssueId(reg.modules.sessions.serverWriter, sessionId, issue.id),
    ).rejects.toThrow('first attachment append failed')
    append.mockRestore()
    expect((await meta(sessionId))?.issueId).toBeUndefined()
    expect((await meta(sessionId))?.displayRef).toBeUndefined()
    expect((await store.sessions.loadSessions()).find((row) => row.id === sessionId)).toMatchObject(
      {
        issueId: null,
        refIssueId: null,
        refLetter: null,
      },
    )
    expect(await feedDelta(reg, cursor, CHANGE_LOG_OBSERVER)).toMatchObject({
      kind: 'delta',
      cursor,
      changes: [],
    })
    expect(events).toEqual([])

    await sessionColumns(reg).setSessionIssueId(
      reg.modules.sessions.serverWriter,
      sessionId,
      issue.id,
    )
    expect((await meta(sessionId))?.displayRef).toBe(
      (await reg.modules.issues.reports.get(issue.id))!.displayRef + '-A',
    )
  })

  it('does not consume DRAFT-1 when the first spawn append fails', async () => {
    const { store, reg, meta } = await harness()
    const cursor = await reg.changeLedger.cursor()
    const events: unknown[] = []
    reg.modules.sessions.onSessionProjection((event) => events.push(event))
    const append = vi.spyOn(store.sync, 'appendChanges').mockImplementationOnce(async () => {
      throw new Error('first draft append failed')
    })

    await expect(
      reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/r/podium' }),
    ).rejects.toThrow('first draft append failed')
    append.mockRestore()
    expect(await feedDelta(reg, cursor, CHANGE_LOG_OBSERVER)).toMatchObject({
      kind: 'delta',
      cursor,
      changes: [],
    })
    expect(events).toEqual([])

    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/podium',
    })
    expect((await meta(sessionId))?.displayRef).toBe('POD-DRAFT-1')
  })

  it('re-attach keeps the permanent birth name', async () => {
    const { reg, issue, meta } = await harness()
    const other = await reg.modules.issues.crud.create(
      reg.modules.issues.reports.store.serverWriter,
      {
        repoPath: '/r/podium',
        title: 'U',
        startNow: false,
      },
    )
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/r/podium',
      issueId: issue.id,
    })
    await sessionColumns(reg).setSessionIssueId(
      reg.modules.sessions.serverWriter,
      sessionId,
      other.id,
    )
    expect((await meta(sessionId))?.displayRef).toBe(
      `${(await reg.modules.issues.reports.get(issue.id))!.displayRef}-A`,
    )
    expect((await meta(sessionId))?.issueId).toBe(other.id)
  })

  it('the start of an install from before #474 names its unnamed sessions once, a load never', async () => {
    const store = await openTestStore(':memory:')
    await store.repos.addRepo('/r/podium', store.hostMachine!.id)
    const reg1 = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {})
    const a = (await reg1.modules.sessions.createSession({ agentKind: 'shell', cwd: '/r/podium' }))
      .sessionId
    // Simulate a pre-#474 row: rewrite it with its ref wiped (COALESCE in the
    // upsert keeps non-null refs, so write via a fresh row literal).
    const seeded = (await store.sessions.loadSessions()).find((r) => r.id === a)!
    await store.sessions.purgeSession(fixtureWriteScope(), a)
    await seedSessionRow(store, fixtureWriteScope(), {
      ...seeded,
      refIssueId: null,
      refLetter: null,
      refDraft: null,
    })
    // The backfill runs once per database, behind its receipt; a database from
    // before #474 has none.
    await rawSql(
      store,
      sql`DELETE FROM workspace_meta WHERE key = ${'data_migration:session-birth-refs-v1'}`,
    )
    const reg2 = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    // A workspace load does not run it (POD-8103): the start of the install does.
    await reg2.modules.sessions.loadFromStore()
    const refOf = async () =>
      (await store.sessions.loadSessions()).find((r) => r.id === a)?.refDraft
    expect(await refOf()).toBeNull()
    await repairOldInstall(reg2, store)
    expect(await refOf()).not.toBeNull()
    expect(await store.settings.dataMigrationComplete('session-birth-refs-v1')).toBe(true)
    // The next start finds both receipts and writes nothing.
    const again = await countStatements(store, () => repairOldInstall(reg2, store))
    expect([...again.byQuery.keys()].filter((key) => !/^\s*select/i.test(key))).toEqual([])
    expect(again.statements).toBeLessThanOrEqual(2)
  })
})
