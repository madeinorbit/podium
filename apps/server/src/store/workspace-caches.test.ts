/**
 * EVERY CACHE IS A WORKSPACE'S, OR KEYED BY ONE (POD-6959 design 2.8; task POD-7025).
 *
 * Two workspaces over one database (`openWorkspaceStores`) hold the same key with different
 * values, and each row of the design's cache table is held to what the design says for it:
 *
 *   | What                                   | Held to                                        |
 *   |----------------------------------------|------------------------------------------------|
 *   | `WrittenColumns`, the session hint     | per workspace (repository instance)            |
 *   | the settings snapshot (`committed`)    | per workspace (repository instance)            |
 *   | model catalog snapshots                | per workspace (one catalog per settings store) |
 *   | operation loaders and memos            | per repository instance                        |
 *   | read-scope slots                       | per owner (repository or source object)        |
 *   | committed-row and table-write listeners| per workspace store and repository instance         |
 *   | machine enrolment transitions          | keyed by host object                           |
 *   | perf principal digests                 | (workspace, principal)                         |
 *   | update coordinator maps                | install-level, by update id                    |
 *   | kind schemas                           | code; the generations are per workspace        |
 *   | access stop holds (POD-7880)           | per workspace store (local refresh of its own) |
 *
 * FINDINGS, reported to the coordinator:
 *   - Perf principal digests (`modules/perf/principal.ts`) were keyed by the principal alone, so
 *     the same member id in two workspaces landed in one partition of the process's perf
 *     registry. Settled by POD-7105: the digest hashes (workspace, principal), and every
 *     recording site names the workspace its graph serves (the store, the connection, the job).
 *
 * CACHES THE TABLE DOES NOT LIST (a sweep of `apps/server/src` and `packages/sync/src` for
 * module-level maps and cache, memo and snapshot fields), also reported:
 *   - `RepoRepository`'s registry read (`store/repos.ts`, `cached`): the `repos` and
 *     `repo_prefixes` rows. Workspace data, per repository instance; the table-write case
 *     below holds it (the same root, a different prefix in each workspace).
 *   - `FeedIdentityRegistry` (`packages/sync/src/feed/identity.ts`, `cached`): the feed's id and
 *     epoch, from `sync_feed`. Workspace data, one registry per relay over its store's sync
 *     repository; the feed identity case below holds it.
 *   - `GreenPrefixCache` (`modules/shipping/queue.ts`), a field of `ShippingService`: green
 *     train prefixes. Per workspace by construction (one shipping service per workspace's
 *     graph), and since POD-7105 also keyed by the workspace (its validation scope leads with
 *     it), so a cache shared across workspaces stays correct too; the case below holds it.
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
import { type EnrollmentHost, withMachineTransition } from '../modules/machines/enrollment'
import { perfPrincipal } from '../modules/perf/principal'
import { PerfRegistry } from '../modules/perf/registry'
import { AccessStopHolds } from '../modules/sessions/access-stop-holds'
import { GreenPrefixCache, isolateShippingTrain } from '../modules/shipping/queue'
import type { SessionStore } from '../store'
import { kindGenerationBump } from '../sync/kind-tokens'
import { testStoreEngine } from '../test-support/pg-test-database'
import { countStatements } from '../test-support/statement-count'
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
    lastActiveAt: AT,
    geometry: { cols: 120, rows: 40 },
    archived: false,
    workState: null,
    machineId: MACHINE,
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
    spawnedBy: null,
    headless: false,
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
  // The hint is SQLite's only: a Postgres store builds it off (`WrittenColumns.forDialect`),
  // because several server processes may write one database (POD-6994).
  it.runIf(testStoreEngine() !== 'pg')(
    'WrittenColumns: the session hint is the repository’s, so each workspace remembers its own row',
    async () => {
      type Hint = { get(id: string): unknown }
      const hintOf = (store: SessionStore): Hint =>
        (store.sessions as unknown as { writtenColumns: Hint }).writtenColumns
      const inSpan = async <T>(store: SessionStore, fn: () => Promise<T>): Promise<T> =>
        await (
          store.sessions as unknown as {
            createOrJoinTransaction: <R>(run: () => Promise<R>) => Promise<R>
          }
        ).createOrJoinTransaction(fn)
      // The hint remembers the columns an upsert may skip (not the title): the cwd differs.
      for (const tag of TAGS) {
        await stores[tag].sessions.upsertSession(scope, session(tag, { cwd: `/repo-${tag}/w1` }))
      }
      // A read outside a span records what each workspace's row holds.
      for (const tag of TAGS) await stores[tag].sessions.getSession(SID)
      expect(hintOf(stores.a)).not.toBe(hintOf(stores.b))
      for (const tag of TAGS) {
        const remembered = JSON.stringify(
          await inSpan(stores[tag], async () => hintOf(stores[tag]).get(SID)),
        )
        expect(remembered).toContain(`/repo-${tag}/w1`)
        expect(remembered).not.toContain(`/repo-${tag === 'a' ? 'b' : 'a'}/w1`)
      }
      // A's next upsert skips by A's hint and changes A's row; B's row and hint are as they were.
      await stores.a.sessions.upsertSession(scope, session('a', { cwd: '/repo-a/w2' }))
      expect((await stores.a.sessions.getSession(SID))?.cwd).toBe('/repo-a/w2')
      expect((await stores.b.sessions.getSession(SID))?.cwd).toBe('/repo-b/w1')
      expect(
        JSON.stringify(await inSpan(stores.b, async () => hintOf(stores.b).get(SID))),
      ).toContain('/repo-b/w1')
    },
  )

  it('access stop holds are the workspace store’s: a stop in A holds A’s session only', async () => {
    // The load from each store; the refresh is each store's own local refresh
    // (`access-stop-holds.test.ts`), so the same key in B is never read for A.
    const holdsOf = async (tag: Tag) => {
      const holds = new AccessStopHolds({ store: stores[tag] })
      await holds.start()
      holds.stop()
      return holds
    }
    for (const tag of TAGS) await stores[tag].sessions.upsertSession(scope, session(tag))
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

  it('the settings snapshot is the repository’s: each workspace serves its own blob', async () => {
    const blob = (mirror: boolean) => normalizeSettings({ transcripts: { mirror } })
    await stores.a.settings.setSettings(blob(true))
    await stores.b.settings.setSettings(blob(false))
    for (const tag of TAGS) await stores[tag].settings.initializeSnapshot()
    expect(stores.a.settings.layeredSettings().transcriptLake).toBe('on')
    expect(stores.b.settings.layeredSettings().transcriptLake).toBe('off')
    // A write in A moves A's snapshot only.
    await stores.a.settings.setSettings(blob(false))
    expect(stores.a.settings.layeredSettings().transcriptLake).toBe('off')
    await stores.b.settings.setSettings(blob(true))
    expect(stores.b.settings.layeredSettings().transcriptLake).toBe('on')
    expect(stores.a.settings.layeredSettings().transcriptLake).toBe('off')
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
          new ModelCatalog(async () => ({}), {
            load: async (machineId) => await settings.getModelCatalog(machineId),
            save: async (value) => await settings.setModelCatalog(value),
          }),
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
      // Its catalog hydrates from its own store: refresh, then read.
      catalogs[tag].get(MACHINE)
      await catalogs[tag].refresh(MACHINE)
      expect(JSON.stringify(catalogs[tag].get(MACHINE))).not.toContain(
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
      await stores[tag].sessions.upsertSession(scope, session(tag))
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

  it('the table-write announcer is the workspace’s: A invalidates only A, and B keeps its read', async () => {
    // The same root in both workspaces, a different prefix in each.
    await stores.a.repos.addRepo('/repo', MACHINE, 'https://example.test/project.git', 'AAA')
    await stores.b.repos.addRepo('/repo', MACHINE, 'https://example.test/project.git', 'BBB')
    // Each repository holds its registry read.
    expect(await stores.a.repos.prefixForPath('/repo/src')).toBe('AAA')
    expect(await stores.b.repos.prefixForPath('/repo/src')).toBe('BBB')
    expect(stores.a.tableWrites).not.toBe(stores.b.tableWrites)
    const heard: Record<Tag, string[]> = { a: [], b: [] }
    for (const tag of TAGS) {
      for (const table of ['repos', 'repo_prefixes']) {
        stores[tag].tableWrites.subscribe(table, () => heard[tag].push(table))
      }
    }
    stores.a.tableWrites.wrote('repos', 'repo_prefixes')
    expect(heard).toEqual({ a: ['repos', 'repo_prefixes'], b: [] })
    // The unrelated workspace never re-reads the registry it already holds.
    const b = await countStatements(stores.b, () => stores.b.repos.prefixForPath('/repo/src'))
    expect(b.result).toBe('BBB')
    expect(b.statements).toBe(0)
    await stores.a.repos.setRepoPrefix(MACHINE, '/repo', 'AAB')
    expect(await stores.a.repos.prefixForPath('/repo/src')).toBe('AAB')
    expect(await stores.b.repos.prefixForPath('/repo/src')).toBe('BBB')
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

  it('machine enrolment transitions are keyed by host: one machine id in two workspaces does not wait on the other', async () => {
    const host = (): EnrollmentHost =>
      ({
        deps: {},
        hasSupervisor: () => false,
        retireIncarnation: () => {},
      }) as unknown as EnrollmentHost
    const hosts = { a: host(), b: host() }
    const order: string[] = []
    let releaseA!: () => void
    const heldA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    const a = withMachineTransition(hosts.a, MACHINE, async () => {
      order.push('a start')
      await heldA
      order.push('a end')
    })
    // B's transition of the same machine id runs while A's is held.
    await withMachineTransition(hosts.b, MACHINE, async () => {
      order.push('b')
    })
    // A second transition on A's host waits for A's.
    const a2 = withMachineTransition(hosts.a, MACHINE, async () => {
      order.push('a2')
    })
    expect(order).toEqual(['a start', 'b'])
    releaseA()
    await Promise.all([a, a2])
    expect(order).toEqual(['a start', 'b', 'a end', 'a2'])
  })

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

  it('the green-prefix cache (not in the table) is keyed by workspace: the same repo, target, destination and prefix id', async () => {
    const shipOrder = {
      id: 'order-1',
      repoId: 'repo-1',
      targetBranch: 'main',
      destination: 'local:main',
      approvedBaseSha: 'base',
      approvedHeadSha: 'head',
      deliveryDependsOn: [],
    } as never
    const scopeIn = (tag: Tag) => ({
      workspaceId: stores[tag].workspaceId,
      repoId: 'repo-1' as never,
      targetBranch: 'main',
      targetSha: 'base',
      destination: 'local:main',
      provider: null,
      validationProfile: { id: 'podium-agent' },
      repair: null,
      members: [
        {
          orderId: 'order-1' as never,
          attemptId: 'attempt-1',
          generation: 1,
          approvedHeadSha: 'head',
        },
      ],
    })
    // One cache for both, as if one shipping service served both workspaces.
    const cache = new GreenPrefixCache()
    const validated: Tag[] = []
    const run = async (tag: Tag) =>
      await isolateShippingTrain(
        [shipOrder],
        async () => {
          validated.push(tag)
          return { passed: true }
        },
        cache,
        scopeIn(tag),
      )
    await run('a')
    // A's green does not stand for B's identical prefix: B validates its own.
    await run('b')
    expect(validated).toEqual(['a', 'b'])
    // And each workspace's green is held for it.
    await run('a')
    await run('b')
    expect(validated).toEqual(['a', 'b'])
  })

  it('update coordinator state is the install’s: both workspaces read and write the one checkpoint', async () => {
    const checkpoint = (lastGrantAuthority: number) => ({
      format: 1 as const,
      lastGrantAuthority,
      targets: [],
      machines: [],
      grants: [],
      rollouts: [],
    })
    await stores.a.updateRecovery.write(() => checkpoint(1) as never)
    expect(await stores.b.updateRecovery.read()).toEqual(checkpoint(1))
    await stores.b.updateRecovery.write(() => checkpoint(2) as never)
    expect(await stores.a.updateRecovery.read()).toEqual(checkpoint(2))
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
