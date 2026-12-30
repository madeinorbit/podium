/**
 * EVERY CACHE IS A WORKSPACE'S, OR KEYED BY ONE (POD-6959 design 2.8; task POD-7025).
 *
 * Two workspaces over one database (`openWorkspaceStores`) hold the same key with different
 * values, and each row of the design's cache table is held to what the design says for it:
 *
 *   | What                                   | Held to                                        |
 *   |----------------------------------------|------------------------------------------------|
 *   | the settings snapshot (`committed`)    | per workspace (repository instance)            |
 *   | model catalog snapshots                | per workspace (one catalog per settings store) |
 *   | operation loaders and memos            | per repository instance                        |
 *   | read-scope slots                       | per owner (repository or source object)        |
 *   | committed-row and table-write listeners| per workspace store and repository instance         |
 *   | machine credential fence and links     | per workspace (machines service instance)      |
 *   | perf principal digests                 | (workspace, principal)                         |
 *   | update execution checkpoints           | per workspace; channel targets are process-wide |
 *   | kind schemas                           | code; the generations are per workspace        |
 *   | access stop holds (POD-7880)           | per workspace store (local refresh of its own) |
 *   | drive verdicts (POD-8862)              | per workspace store (local refresh of its own) |
 *
 * FINDINGS, reported to the coordinator:
 *   - Perf principal digests (`modules/perf/principal.ts`) were keyed by the principal alone, so
 *     the same member id in two workspaces landed in one partition of the process's perf
 *     registry. Settled by POD-7105: the digest hashes (workspace, principal), and every
 *     recording site names the workspace its graph serves (the store, the connection, the job).
 *
 * CACHES THE TABLE DOES NOT LIST (a sweep of `apps/server/src` and `packages/sync/src` for
 * module-level maps and cache, memo and snapshot fields), also reported:
 *   - `RepoRepository`'s registry read (`store/repos.ts`, `registry`): the `repos` and
 *     `repo_prefixes` rows. Workspace data, held within a transaction, operation or explicit
 *     read scope; the table-write case below holds it in one scope for both repositories.
 *   - `FeedIdentityRegistry` (`packages/sync/src/feed/identity.ts`, `cached`): the feed's id and
 *     epoch, from `sync_feed`. Workspace data, one registry per relay over its store's sync
 *     repository; the feed identity case below holds it.
 *   - `PictureCache` (`modules/sessions/picture-cache.ts`): one per terminal, filled from the
 *     daemon's output stream, not from a table. No workspace key to get wrong.
 *   - Code-derived, holding no rows: `sync/capture-pg.ts` (`tableCache`, `sourceCache`,
 *     `cascadeCache`, from the schema and the record sources), `static-web.ts` and
 *     `web-bundle-stamp.ts` (files), `trpc.ts` `lastSlowWarnAt` (procedure paths).
 */

import {
  asMachineId,
  asSessionId,
  asUserId,
  type IssueId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { FeedIdentityRegistry } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type MachineRowSource, ownershipFromMachinesPerPass } from '../machine-access'
import { ModelCatalog } from '../model-catalog'
import { localRefreshOf } from '../modules/local-refresh'
import { perfPrincipal } from '../modules/perf/principal'
import { PerfRegistry } from '../modules/perf/registry'
import { AccessStopHolds } from '../modules/sessions/access-stop-holds'
import { DriveVerdicts } from '../modules/sessions/drive-verdicts'
import type { SessionStore } from '../store'
import { kindGenerationBump } from '../sync/kind-tokens'
import { seedSessionRow } from '../test-support/session-row-seed'
import { countStatements, type StatementTally } from '../test-support/statement-count'
import { storeSql } from '../test-support/store-sql'
import * as issueSeed from '../test-support/workspace-seeds/issues'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { withOperation } from './executor/operation-scope'
import { withReadScope } from './executor/read-scope'
import type { IssueRow, SessionRow } from './types'

type Tag = 'a' | 'b'
const TAGS = ['a', 'b'] as const
const WS: Record<Tag, string> = { a: 'ws_a', b: 'ws_b' }
const AT = '2026-11-17T10:00:00.000Z'
const scope = fixtureWriteScope()

// The same keys in both workspaces.
const ALICE: UserId = asUserId('user:alice')
const SID: SessionId = asSessionId('s1')
const ISSUE: IssueId = issueSeed.iss(1)
const MACHINE: MachineId = asMachineId('machine-1')

function registryReads(tally: StatementTally): Record<string, number> {
  return Object.fromEntries(
    ['repos', 'repo_prefixes'].map((table) => [
      table,
      [...tally.byQuery].reduce(
        (total, [query, count]) =>
          total + (query.startsWith('select ') && query.includes(`from "${table}"`) ? count : 0),
        0,
      ),
    ]),
  )
}

let stores: Record<Tag, SessionStore>

beforeEach(async () => {
  const [a, b] = await openWorkspaceStores([WS.a, WS.b], { path: ':memory:' })
  stores = { a, b }
})

afterEach(async () => {
  await stores.a.close()
})

function session(tag: Tag, patch: Partial<SessionRow> = {}): SessionRow {
  return {
    id: SID,
    ownerUserId: ALICE,
    agentKind: 'codex',
    cwd: '/repo/w1',
    title: `${tag} title`,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'codex',
    resumeValue: 'resume-1',
    status: 'live',
    exitCode: null,
    spawnFailure: null,
    durableLabel: 'podium-1',
    createdAt: AT,
    finalActivityAt: AT,
    geometry: { cols: 120, rows: 40 },
    archived: false,
    workState: null,
    machineId: MACHINE,
    lastResumedAt: null,
    spawnedBy: null,
    issueId: null,
    refIssueId: null,
    refLetter: null,
    refDraft: null,
    stoppedAt: null,
    stopReason: null,
    workflowRunId: null,
    workflowStepId: null,
    agentProfileId: null,
    deletedAt: null,
    deletionSource: null,
    deletedByIssueId: null,
    ...patch,
  }
}

/** The issues seed's own row (`test-support/workspace-seeds/issues.ts`): issue 1 of `tag`. */
const issue = (tag: Tag): IssueRow => issueSeed.issue(tag, 1)

describe('the cache table of design 2.8, each row with the same key in both workspaces', () => {
  it('access stop holds are the workspace store’s: a stop in A holds A’s session only', async () => {
    // The load from each store; the refresh is each store's own local refresh
    // (`access-stop-holds.test.ts`), so the same key in B is never read for A.
    const holdsOf = async (tag: Tag) => {
      const holds = new AccessStopHolds({ store: stores[tag] })
      await holds.start()
      holds.stop()
      return holds
    }
    for (const tag of TAGS) await seedSessionRow(stores[tag], scope, session(tag))
    await stores.a.sessions.setStopping(SID, {
      commandId: 'stop:s1:a',
      when: 'now',
      for: { member: ALICE },
    })
    expect((await holdsOf('a')).holds(SID, null)).toBe(true)
    expect((await holdsOf('b')).holds(SID, null)).toBe(false)
    // B's own stop holds B's session; clearing A's leaves it.
    await stores.b.sessions.setStopping(SID, {
      commandId: 'stop:s1:b',
      when: 'now',
      for: { member: ALICE },
    })
    await stores.a.sessions.setStopping(SID, null)
    expect((await holdsOf('a')).holds(SID, null)).toBe(false)
    expect((await holdsOf('b')).holds(SID, null)).toBe(true)
  })

  it('drive verdicts are the workspace store’s: an allow in A answers nothing in B', async () => {
    // One cache per workspace's session lifecycle, each on its own store's local refresh
    // (`drive-verdicts.refresh.test.ts` has the drops); the same key in B is never A's allow.
    const question = {
      sessionId: SID,
      user: ALICE,
      role: 'member' as const,
      owner: ALICE,
      machineId: MACHINE,
    }
    const verdictsOf = async (tag: Tag) => {
      const verdicts = new DriveVerdicts({ store: stores[tag] })
      await verdicts.authorize(question, async () => false)
      await localRefreshOf(stores[tag]).positioned()
      await new Promise((resolve) => setTimeout(resolve, 0))
      return verdicts
    }
    const a = await verdictsOf('a')
    const b = await verdictsOf('b')
    const reads = { a: 0, b: 0 }
    expect(await a.authorize(question, async () => ++reads.a > 0)).toBe(true)
    expect(a.size).toBe(1)
    expect(await b.authorize(question, async () => (++reads.b, false))).toBe(false)
    expect(reads).toEqual({ a: 1, b: 1 })
    expect(await a.authorize(question, async () => ++reads.a > 0)).toBe(true)
    expect(reads.a).toBe(1)
    // A session leaving A's process takes A's allow, never B's.
    expect(await b.authorize(question, async () => ++reads.b > 0)).toBe(true)
    a.forgetSession(SID)
    expect([a.size, b.size]).toEqual([0, 1])
    a.stop()
    b.stop()
  })

  it('the layered settings are the repository’s: each workspace reads its own blob', async () => {
    const blob = (mirror: boolean) => normalizeSettings({ transcripts: { mirror } })
    await stores.a.settings.setSettings(blob(true))
    await stores.b.settings.setSettings(blob(false))
    expect((await stores.a.settings.layered()).transcriptLake).toBe('on')
    expect((await stores.b.settings.layered()).transcriptLake).toBe('off')
    // A write in A moves A's answer only.
    await stores.a.settings.setSettings(blob(false))
    expect((await stores.a.settings.layered()).transcriptLake).toBe('off')
    await stores.b.settings.setSettings(blob(true))
    expect((await stores.b.settings.layered()).transcriptLake).toBe('on')
    expect((await stores.a.settings.layered()).transcriptLake).toBe('off')
  })

  it('model catalog snapshots: one catalog per workspace’s settings, by machine id', async () => {
    const snapshot = (tag: Tag) => ({
      machineId: MACHINE,
      byAgent: { codex: [{ value: `${tag}-model`, label: `${tag} model` }] },
      fetchedAt: Date.now(),
      version: 0,
    })
    // The catalog as the settings service builds it, over each workspace's own store.
    const catalogs = Object.fromEntries(
      TAGS.map((tag) => {
        const settings = stores[tag].settings
        return [
          tag,
          new ModelCatalog(async (machineId) => await settings.getModelCatalog(machineId)),
        ]
      }),
    ) as Record<Tag, ModelCatalog>
    const current = (await stores.a.settings.getModelCatalog(MACHINE)) ?? null
    for (const tag of TAGS) {
      await stores[tag].settings.setModelCatalog({
        ...snapshot(tag),
        version: (current as { version?: number } | null)?.version ?? snapshot(tag).version,
      })
    }
    for (const tag of TAGS) {
      const stored = await stores[tag].settings.getModelCatalog(MACHINE)
      expect(JSON.stringify(stored)).toContain(`${tag}-model`)
      expect(JSON.stringify(stored)).not.toContain(`${tag === 'a' ? 'b' : 'a'}-model`)
      expect(JSON.stringify(await catalogs[tag].get(MACHINE))).toContain(`${tag}-model`)
      expect(JSON.stringify(await catalogs[tag].get(MACHINE))).not.toContain(
        `${tag === 'a' ? 'b' : 'a'}-model`,
      )
    }
  })

  it('instance settings operation memos keep identical keys isolated by workspace', async () => {
    for (const tag of TAGS)
      await stores[tag].settings.setSettings(
        normalizeSettings({ steward: { enabled: tag === 'a' } }),
      )
    await withOperation(async () => {
      for (let n = 0; n < 2; n++)
        for (const tag of TAGS)
          expect((await stores[tag].settings.getSettings()).steward.enabled).toBe(tag === 'a')
      await stores.a.settings.setSettings(normalizeSettings({ steward: { enabled: false } }))
      expect((await stores.a.settings.getSettings()).steward.enabled).toBe(false)
      expect((await stores.b.settings.getSettings()).steward.enabled).toBe(false)
    })
  })

  it('operation loaders and memos are the repository’s: one operation reading both workspaces gets each its own', async () => {
    for (const tag of TAGS) {
      await seedSessionRow(stores[tag], scope, session(tag))
      await stores[tag].issues.upsertIssue(scope, issue(tag))
      await stores[tag].settings.setSettingsFor(
        ALICE,
        normalizeSettings({ transcripts: { mirror: tag === 'a' } }) as never,
        AT,
      )
    }
    await withOperation(async () => {
      for (const tag of TAGS) {
        const s = stores[tag]
        expect((await s.sessions.loadSession(SID))?.title).toBe(`${tag} title`)
        expect((await s.issues.loadIssue(ISSUE))?.title).toBe(`${tag} issue 1`)
        expect((await s.issues.loadIssues([ISSUE])).get(ISSUE)?.title).toBe(`${tag} issue 1`)
      }
      // And again, now that each memo holds its answer.
      for (const tag of TAGS) {
        expect((await stores[tag].sessions.loadSession(SID))?.title).toBe(`${tag} title`)
        expect((await stores[tag].issues.loadIssue(ISSUE))?.title).toBe(`${tag} issue 1`)
      }
    })
  })

  it('read-scope slots are their owner’s: a repository’s row cache and a machine source’s ownership pass', async () => {
    for (const tag of TAGS) await stores[tag].issues.upsertIssue(scope, issue(tag))
    // Each workspace's machine source: the same machine id, a different name.
    const source = (tag: Tag): MachineRowSource =>
      ({
        ownershipRows: () => [
          {
            id: MACHINE,
            name: `${tag} box`,
            daemonAssigned: true,
            daemonAvailable: true,
            revokedAt: null,
          },
        ],
      }) as unknown as MachineRowSource
    const sources = { a: source('a'), b: source('b') }
    await withReadScope(async () => {
      for (const tag of TAGS) {
        expect((await stores[tag].issues.getIssue(ISSUE))?.title).toBe(`${tag} issue 1`)
        expect(ownershipFromMachinesPerPass(sources[tag]).rowFor(MACHINE)?.name).toBe(`${tag} box`)
      }
      for (const tag of TAGS) {
        expect((await stores[tag].issues.getIssue(ISSUE))?.title).toBe(`${tag} issue 1`)
        expect(ownershipFromMachinesPerPass(sources[tag]).rowFor(MACHINE)?.name).toBe(`${tag} box`)
      }
    })
  })

  it('committed-row and access listeners are the repository’s: a write in A tells A’s listeners only', async () => {
    const heard: Record<Tag, string[]> = { a: [], b: [] }
    for (const tag of TAGS) {
      stores[tag].issues.committed.subscribe(() => heard[tag].push('issues'))
      stores[tag].grants.committed.subscribe(() => heard[tag].push('grants'))
      stores[tag].users.committed.subscribe(() => heard[tag].push('users'))
      const machineCommits = stores[tag].machines.committed
      machineCommits.subscribe(() => heard[tag].push('machines'))
      stores[tag].messages.committed.subscribe(() => heard[tag].push('messages'))
      stores[tag].users.onAccessChange(() => heard[tag].push('access'))
    }
    await stores.a.issues.upsertIssue(scope, issue('a'))
    await stores.a.grants.upsert({
      resourceKind: 'issue',
      resourceId: ISSUE,
      grantee: ALICE,
      verb: 'read',
      owner: ALICE,
      visibility: 'shared',
      createdAt: AT,
      actorKind: 'user',
      actorId: ALICE,
      onBehalfOf: ALICE,
    })
    await stores.a.machines.upsertMachine({
      id: MACHINE,
      name: 'a box',
      hostname: 'a-host',
      tokenHash: 'a-token',
      ownerUserId: ALICE,
    })
    expect(heard.a).toEqual(expect.arrayContaining(['issues', 'grants', 'machines']))
    expect(heard.b).toEqual([])
  })

  it('the table-write announcer is the workspace’s: A invalidates only A, and B keeps its scoped read', async () => {
    // The same root in both workspaces, a different prefix in each.
    await stores.a.repos.addRepo('/repo', MACHINE, 'https://example.test/project.git', 'AAA')
    await stores.b.repos.addRepo('/repo', MACHINE, 'https://example.test/project.git', 'BBB')
    expect(stores.a.tableWrites).not.toBe(stores.b.tableWrites)
    const heard: Record<Tag, string[]> = { a: [], b: [] }
    for (const tag of TAGS) {
      for (const table of ['repos', 'repo_prefixes']) {
        stores[tag].tableWrites.subscribe(table, () => heard[tag].push(table))
      }
    }
    // Registry rows are held only inside an operation, read scope or transaction
    // (POD-8329), so exercise invalidation while both workspace reads are held.
    await withReadScope(async () => {
      expect(await stores.a.repos.prefixForPath('/repo/src')).toBe('AAA')
      expect(await stores.b.repos.prefixForPath('/repo/src')).toBe('BBB')
      stores.a.tableWrites.wrote('repos', 'repo_prefixes')
      expect(heard).toEqual({ a: ['repos', 'repo_prefixes'], b: [] })
      const b = await countStatements(stores.b, () => stores.b.repos.prefixForPath('/repo/src'))
      expect(b.result).toBe('BBB')
      expect(b.statements).toBe(0)
      await stores.a.repos.setRepoPrefix(MACHINE, '/repo', 'AAB')
      expect(await stores.a.repos.prefixForPath('/repo/src')).toBe('AAB')
      expect(await stores.b.repos.prefixForPath('/repo/src')).toBe('BBB')
    })
  })

  it('registry reads are shared across parallel callers and savepoints, once per workspace transaction', async () => {
    for (const tag of TAGS) {
      const store = stores[tag]
      const prefix = tag === 'a' ? 'AAA' : 'BBB'
      await store.repos.addRepo('/repo', MACHINE, 'https://example.test/project.git', prefix)
      // A transaction must read its own snapshot even with a warm outside cache.
      expect(await store.repos.prefixForPath('/repo/src')).toBe(prefix)
      const counted = await countStatements(store, () =>
        store.transact(async () => {
          const prefixes = await Promise.all(
            Array.from({ length: 6 }, () => store.repos.prefixForPath('/repo/src')),
          )
          expect(prefixes).toEqual(Array(6).fill(prefix))
          await store.transact(async () => {
            expect(await store.repos.prefixForPath('/repo/nested')).toBe(prefix)
          })
          expect((await store.repos.listRepos())[0]?.prefix).toBe(prefix)
        }),
      )
      expect(registryReads(counted)).toEqual({ repos: 1, repo_prefixes: 1 })

      const next = await countStatements(store, () =>
        store.transact(() => store.repos.prefixForPath('/repo/src')),
      )
      expect(next.result).toBe(prefix)
      expect(registryReads(next)).toEqual({ repos: 1, repo_prefixes: 1 })
    }
  })

  it('a transaction registry read sees root and prefix writes made after its first read', async () => {
    const store = stores.a
    await store.repos.addRepo('/repo', MACHINE, 'https://example.test/project.git', 'AAA')
    await store.transact(async () => {
      expect(await store.repos.prefixForPath('/repo/src')).toBe('AAA')
      await store.repos.addRepo('/other', MACHINE, 'https://example.test/other.git', 'NEW')
      expect(await store.repos.prefixForPath('/other/src')).toBe('NEW')
      await store.repos.setRepoPrefix(MACHINE, '/repo', 'AAB')
      expect(await store.repos.prefixForPath('/repo/src')).toBe('AAB')
      await store.repos.removeRepo('/other', MACHINE)
      expect((await store.repos.listRepos()).map((repo) => repo.path)).toEqual(['/repo'])
    })
    expect(await store.repos.prefixForPath('/repo/src')).toBe('AAB')
  })

  it('registry reads after savepoint and transaction rollback never reuse uncommitted prefixes', async () => {
    const store = stores.a
    await store.repos.addRepo('/repo', MACHINE, 'https://example.test/project.git', 'AAA')
    expect(await store.repos.prefixForPath('/repo/src')).toBe('AAA')
    await expect(
      store.transact(async () => {
        expect(await store.repos.prefixForPath('/repo/src')).toBe('AAA')
        await expect(
          store.transact(async () => {
            await store.repos.setRepoPrefix(MACHINE, '/repo', 'BAD')
            expect(await store.repos.prefixForPath('/repo/src')).toBe('BAD')
            throw new Error('rollback savepoint')
          }),
        ).rejects.toThrow('rollback savepoint')
        expect(await store.repos.prefixForPath('/repo/src')).toBe('AAA')
        await store.transact(async () => {
          await store.repos.setRepoPrefix(MACHINE, '/repo', 'AAB')
          expect(await store.repos.prefixForPath('/repo/src')).toBe('AAB')
        })
        expect(await store.repos.prefixForPath('/repo/src')).toBe('AAB')
        throw new Error('rollback transaction')
      }),
    ).rejects.toThrow('rollback transaction')
    expect(await store.repos.prefixForPath('/repo/src')).toBe('AAA')
    await store.transact(async () => {
      expect(await store.repos.prefixForPath('/repo/src')).toBe('AAA')
    })
  })

  it('the feed identity registry (not in the table) is its store’s: each workspace holds, bumps and re-reads its own', async () => {
    // The same feed id in both workspaces, a different epoch in each.
    for (const tag of TAGS) {
      await stores[tag].sync.writeFeedIdentity({ feedId: 'feed-1', epoch: `epoch-${tag}` }, 1)
    }
    const registry = (tag: Tag) =>
      new FeedIdentityRegistry(
        {
          readIdentity: async () => await stores[tag].sync.readFeedIdentity(),
          writeIdentity: async (identity) => await stores[tag].sync.writeFeedIdentity(identity, 2),
        },
        () => `epoch-${tag}-bumped`,
      )
    const a = registry('a')
    const b = registry('b')
    expect(await a.resolve()).toEqual({ feedId: 'feed-1', epoch: 'epoch-a' })
    expect(await b.resolve()).toEqual({ feedId: 'feed-1', epoch: 'epoch-b' })
    // A bump in A is A's: B's held identity and B's row stay as they were.
    expect((await a.bump('restore')).epoch).toBe('epoch-a-bumped')
    expect(b.current()).toEqual({ feedId: 'feed-1', epoch: 'epoch-b' })
    expect(await registry('b').resolve()).toEqual({ feedId: 'feed-1', epoch: 'epoch-b' })
    expect(await registry('a').resolve()).toEqual({ feedId: 'feed-1', epoch: 'epoch-a-bumped' })
  })

  // Machine credential state (`revokedMachines`, `credentialEpochs`, `credentialConnections`)
  // is a field of each workspace's machines service; the in-memory transition lock that was
  // keyed by host is gone (POD-8107). `modules/machines/credential-races.test.ts` holds it: a
  // revoke in one workspace does not close another workspace's link of the same machine id.

  it('perf principal digests are keyed by (workspace, principal): one member id in two workspaces is two partitions', () => {
    const alice = { kind: 'user', user: ALICE } as never
    // Each workspace's sites name the workspace their graph serves: its store's.
    const inA = perfPrincipal(stores.a.workspaceId, alice)
    const inB = perfPrincipal(stores.b.workspaceId, alice)
    expect(stores.a.workspaceId).not.toBe(stores.b.workspaceId)
    expect(inA.digest).not.toBe(inB.digest)
    // The process's one registry keeps them apart, and its report lists both.
    const registry = new PerfRegistry()
    registry.record('rpc', 'issues.list', 5, inA)
    registry.record('rpc', 'issues.list', 7, inB)
    registry.record('rpc', 'issues.list', 9, inB)
    expect(registry.snapshotFor(inA)?.rpc['issues.list']?.count).toBe(1)
    expect(registry.snapshotFor(inB)?.rpc['issues.list']?.count).toBe(2)
    expect(Object.keys(registry.snapshot().byPrincipal).sort()).toEqual(
      [inA.digest, inB.digest].sort(),
    )
  })

  it('perf principal digests hold no workspace data: the memo is a pure hash of (workspace, principal)', () => {
    const first = perfPrincipal(stores.a.workspaceId, { kind: 'user', user: ALICE } as never)
    const again = perfPrincipal(stores.a.workspaceId, { kind: 'user', user: ALICE } as never)
    const other = perfPrincipal(stores.a.workspaceId, {
      kind: 'user',
      user: asUserId('user:bob'),
    } as never)
    expect(again).toEqual(first)
    expect(other.digest).not.toBe(first.digest)
    expect(first.digest).not.toContain(stores.a.workspaceId)
  })

  it('update execution checkpoints are the workspace’s: each reads and writes its own', async () => {
    const checkpoint = (lastGrantAuthority: number) => ({
      format: 1 as const,
      lastGrantAuthority,
      targets: [],
      machines: [],
      grants: [],
      rollouts: [],
    })
    await stores.a.updateRecovery.write(() => checkpoint(1) as never)
    expect(await stores.b.updateRecovery.read()).toBeUndefined()
    await stores.b.updateRecovery.write(() => checkpoint(2) as never)
    expect(await stores.a.updateRecovery.read()).toEqual(checkpoint(1))
    expect(await stores.b.updateRecovery.read()).toEqual(checkpoint(2))
  })

  it('kind schemas are code; the kind generations they pair with are each workspace’s own', async () => {
    const generations = async (tag: Tag) =>
      await storeSql(stores.a).all<{ generation: number }>(
        sql`SELECT kind, generation FROM sync_kind WHERE workspace_id = ${WS[tag]} AND kind = 'bench-kind'`,
      )
    // The bump the migrations use: one row per provisioned workspace.
    await storeSql(stores.a).run(sql.raw(kindGenerationBump(['bench-kind' as never])))
    const first: number[][] = []
    for (const tag of TAGS)
      first.push((await generations(tag)).map((row) => Number(row.generation)))
    expect(first.every((rows) => rows.length === 1)).toBe(true)
    // A workspace's own bump moves its row only.
    await storeSql(stores.a).run(
      sql`UPDATE sync_kind SET generation = generation + 1 WHERE workspace_id = ${WS.a} AND kind = 'bench-kind'`,
    )
    expect(Number((await generations('a'))[0]?.generation)).toBe(first[0]![0]! + 1)
    expect(Number((await generations('b'))[0]?.generation)).toBe(first[1]![0]!)
  })
})
