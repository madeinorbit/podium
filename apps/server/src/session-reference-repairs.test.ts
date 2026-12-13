import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asRepoId } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from './live/relay'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { sessionColumns } from './test-support/session-columns'

const registries: SessionRegistry[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'session-refs-'))
  dirs.push(dir)
  const path = join(dir, 'fixture.db')
  const store = await openTestStore(path)
  const raw = openDatabase(path)
  try {
    raw.exec('DROP INDEX idx_issues_repo_id_seq')
  } finally {
    raw.close()
  }
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(registry)
  await attachHostDaemon(registry, () => {}, { repos: ['/heal/a', '/heal/b'] })
  const sessions = registry.live.sessions
  const a = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
    repoPath: '/heal/a',
    title: 'A',
    startNow: false,
  })
  const b = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
    repoPath: '/heal/b',
    title: 'B',
    startNow: false,
  })
  const repoId = asRepoId('repo:common')
  for (const issue of [a, b]) {
    const row = await store.issues.getIssue(issue.id)
    await store.issues.upsertIssue(fixtureWriteScope(), { ...row!, seq: 1, repoId })
  }
  const { sessionId } = await sessions.createSession({ agentKind: 'shell', cwd: '/unmapped' })
  await sessionColumns(registry).setSessionIssueId(sessions.serverWriter, sessionId, b.id)
  return { registry, store, sessions, sessionId, repoId }
}

describe('S1 rare reference repairs', () => {
  it('seq-collision heal publishes the affected birth session in the same commit', async () => {
    const f = await fixture()
    const cursor = await f.registry.changeLedger.cursor()
    expect(await f.store.issues.renumberCollidingIssueSeqs()).toBe(1)
    const changes = await f.registry.changeLedger.changesSince(cursor)
    expect(
      changes?.filter((change) => change.entity === 'session').map((change) => change.id),
    ).toEqual([f.sessionId])
    const session = (await f.registry.changeLedger.authority.snapshot('session')) as {
      sessionId: string
      refSeq?: number
      refRepoId?: string
    }[]
    expect(session.find((row) => row.sessionId === f.sessionId)).toMatchObject({
      refRepoId: f.repoId,
      refSeq: 2,
    })
  })

  it('repo-id repair and session ref publication roll back with their enclosing commit', async () => {
    const f = await fixture()
    const before = await f.registry.changeLedger.authority.snapshot('session')
    const cursor = await f.registry.changeLedger.cursor()
    await expect(
      f.store.transact(async () => {
        await f.store.issues.assignRepoIdToIssuesUnder(asRepoId('repo:new'), '/heal/b')
        throw new Error('rollback ref repair')
      }),
    ).rejects.toThrow('rollback ref repair')
    expect(await f.registry.changeLedger.authority.snapshot('session')).toEqual(before)
    expect(await f.registry.changeLedger.cursor()).toBe(cursor)
    expect((await f.sessions.sessionById(f.sessionId))?.refRepoId).toBe(f.repoId)
  })
})
