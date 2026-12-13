/**
 * GOLDEN TESTS FOR THE REGISTRY MEMO DROP AND THE BATCH RESOLVER [POD-3395].
 *
 * Both `invalidateRegistry` and `repoIdResolver` are measured by the coverage
 * census (POD-3244) as INDIRECTLY GUARDED ONLY: every lane executes them, no
 * test names either. That is the most dangerous class in the census, because a
 * conversion that breaks one turns some OTHER file red with a message about
 * something else, and the wave brief names these two specifically.
 *
 * `invalidateRegistry` is the meeting point of the two invalidation halves
 * (POD-3247, POD-3362): this class calls it before its own writes, and the
 * store's per-table announcement calls it for writes this class never sees.
 * `store/repos-read-cost.test.ts` drives the announcement route and the
 * per-method ordering guard reads the file's source. Neither calls the method
 * itself, so nothing pins what the method DOES.
 *
 * `repoIdResolver` is the batch form of `resolveRepoIdForPath` and the file says
 * the ordering IS the resolution rule. It is pinned here directly rather than
 * through the one-path form, because the one-path form delegates to this one —
 * so a test of the delegate proves nothing about a conversion that reimplements
 * the roots list.
 *
 * These assert against a real migrated database, on both engines, and, where the claim is about
 * how many times a statement runs, against the executor's statement probe —
 * a counted read is the mechanism, and the returned rows are the same either way
 * (spec section 6 rule 14).
 */

import { asMachineId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deriveRepoId } from '../repo-id'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { openPeopleStoreSlice, type PeopleStoreSlice } from '../test-support/people-store-slice'
import { probeStatements } from './executor'
import { withOperation } from './executor/operation-scope'
import type { ReposRepository } from './repos'

const HOST = asMachineId('machine-host')

let slice: PeopleStoreSlice
let repos: ReposRepository
let counts: Map<string, number>

/** Executions of the registry's own `repos` read. */
const registryReads = (): number =>
  [...counts].reduce(
    // BOTH SPELLINGS [POD-3221 rule 32]. Same widening as repos-read-cost.test.ts:
    // drizzle emits lowercase keywords and quoted identifiers, so the
    // hand-written form no longer occurs, and an unconverted caller still emits it.
    (n, [sql, c]) => {
      const q = sql.replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
      return q.startsWith('select') && q.includes('from repos') ? n + c : n
    },
    0,
  )

beforeEach(async () => {
  slice = await openPeopleStoreSlice()
  counts = new Map()
  probeStatements(slice.probeTarget, (observation) => {
    counts.set(observation.sql, (counts.get(observation.sql) ?? 0) + 1)
  })
  repos = slice.repos
})

afterEach(async () => {
  await slice.close()
})

describe('ReposRepository.invalidateRegistry', () => {
  // Reads go through the UNDRAINED repository: on Postgres the drained one runs every
  // call in a write transaction of its own, where the transaction unit's memo answers.
  const reader = (): ReposRepository => slice.undrained.repos

  it('makes the next read of the operation go back to the database', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    await withOperation(async () => {
      await reader().listRepos()
      counts.clear()

      // The operation's memo answers with no statement at all — the paired half,
      // without which the assertion after the drop is satisfied by a repository
      // that never memoises.
      await reader().listRepos()
      expect(registryReads()).toBe(0)

      await reader().invalidateRegistry()
      await reader().listRepos()
      expect(registryReads()).toBe(1)
    })
  })

  it('is what lets a read of the operation see a write this repository never issued', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    await withOperation(async () => {
      expect((await reader().listRepos()).map((r) => r.path)).toEqual(['/home/u/alpha'])

      // A writer that goes straight to the connection. Inside one operation the
      // read is STALE until something drops it, and saying so is the point — the
      // seam is cooperative, not a guarantee (POD-3362). Inserted after alpha, so
      // it is dated after alpha, as any insert is.
      await slice.run(
        sql`INSERT INTO repos (workspace_id, machine_id, path, origin_url, repo_name, repo_id, added_at) VALUES (${SELF_HOSTED_WORKSPACE_ID}, ${'machine-host'}, ${'/home/u/beta'}, ${null}, ${'beta'}, ${'repo_beta'}, ${new Date(Date.now() + 1).toISOString()})`,
      )

      expect((await reader().listRepos()).map((r) => r.path)).toEqual(['/home/u/alpha'])

      await reader().invalidateRegistry()

      expect((await reader().listRepos()).map((r) => r.path)).toEqual([
        '/home/u/alpha',
        '/home/u/beta',
      ])
    })
  })

  it('drops the prefix half of the read as well as the rows', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    await withOperation(async () => {
      const repoId = (await reader().listRepos())[0]?.repoId
      expect(repoId).not.toBeNull()

      await slice.run(
        sql`UPDATE repo_prefixes SET prefix = ${'ZZ'} WHERE repo_id = ${repoId as string}`,
      )

      expect((await reader().listRepos())[0]?.prefix).toBe('AL')

      await reader().invalidateRegistry()

      // Two reads are memoised behind one entry; a conversion that re-reads the
      // rows and keeps the prefix map would pass every assertion above this one.
      expect((await reader().listRepos())[0]?.prefix).toBe('ZZ')
    })
  })

  it('is safe with nothing held', async () => {
    await repos.invalidateRegistry()
    await repos.invalidateRegistry()

    expect(await repos.listRepos()).toEqual([])
  })
})

/**
 * NOTHING IS HELD BETWEEN OPERATIONS (POD-8378). Another server process writes
 * through its own repository, whose writes and announcements this one never
 * hears: on Postgres nothing tells this process, so only a read that asks the
 * database sees it. `slice.undrained.repos` is such a second repository over
 * the same database, with its own table-write announcement.
 */
describe('ReposRepository, another process writing', () => {
  it("sees another process's add and removal at the next read", async () => {
    const other = slice.undrained.repos
    expect(await other.listRepos()).toEqual([])

    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    expect((await other.listRepos()).map((r) => r.path)).toEqual(['/home/u/alpha'])
    expect(await other.prefixForPath('/home/u/alpha/src')).toBe('AL')

    await repos.removeRepo('/home/u/alpha', HOST)
    expect(await other.listRepos()).toEqual([])
    expect(await other.prefixForPath('/home/u/alpha/src')).toBeNull()
  })

  it("sees another process's write in the next operation, not later", async () => {
    const other = slice.undrained.repos
    await withOperation(async () => {
      expect(await other.listRepos()).toEqual([])
    })
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    await withOperation(async () => {
      expect((await other.listRepos()).map((r) => r.path)).toEqual(['/home/u/alpha'])
    })
  })

  it('reads the registry once per operation, and again in the next one', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    counts.clear()
    for (let operation = 0; operation < 2; operation += 1) {
      await withOperation(async () => {
        for (let i = 0; i < 10; i += 1)
          await slice.undrained.repos.resolveRepoIdForPath(`/home/u/alpha/w${i}`)
      })
    }
    expect(registryReads()).toBe(2)
  })
})

describe('ReposRepository.repoIdResolver', () => {
  it('resolves a path under a registered root to that root repo id', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    const alpha = (await repos.listRepos())[0]?.repoId

    const resolve = await repos.repoIdResolver()

    expect(resolve('/home/u/alpha')).toBe(alpha)
    expect(resolve('/home/u/alpha/src/deep/file')).toBe(alpha)
  })

  it('gives the longest containing root, not the first one registered', async () => {
    await repos.addRepo('/home/u', HOST, undefined, 'HU')
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    const byPath = new Map((await repos.listRepos()).map((r) => [r.path, r.repoId]))

    const resolve = await repos.repoIdResolver()

    // Registration order puts the SHORTER root first, so a resolver that took
    // the first match would answer with /home/u here.
    expect(resolve('/home/u/alpha/src')).toBe(byPath.get('/home/u/alpha'))
    expect(resolve('/home/u/other/src')).toBe(byPath.get('/home/u'))
  })

  it('does not treat a sibling with a shared prefix as contained', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    const alpha = (await repos.listRepos())[0]?.repoId

    const resolve = await repos.repoIdResolver()

    // `/home/u/alphabet` starts with `/home/u/alpha` as a STRING and is a
    // different repo. The separator is what makes containment mean containment.
    expect(resolve('/home/u/alphabet')).not.toBe(alpha)
  })

  it('requires an explicit machine to derive an unclaimed path', async () => {
    const resolve = await repos.repoIdResolver()

    expect(resolve('/home/u/unregistered')).toBeNull()
    expect(resolve('/home/u/unregistered', HOST)).toBe(
      deriveRepoId({ machineId: HOST, path: '/home/u/unregistered' }),
    )
  })

  it('resolves identical paths against the caller machine', async () => {
    const remote = asMachineId('machine-remote')
    await repos.addRepo('/same', HOST, undefined, 'AA')
    await repos.addRepo('/same', remote, undefined, 'BB')
    const rows = await repos.listRepos()
    const resolve = await repos.repoIdResolver()
    expect(resolve('/same', HOST)).toBe(rows.find((r) => r.machineId === HOST)?.repoId)
    expect(resolve('/same', remote)).toBe(rows.find((r) => r.machineId === remote)?.repoId)
    expect(resolve('/same', HOST)).not.toBe(resolve('/same', remote))
  })

  it('normalizes a trailing slash on the path it is asked about', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    const alpha = (await repos.listRepos())[0]?.repoId

    const resolve = await repos.repoIdResolver()

    expect(resolve('/home/u/alpha/')).toBe(alpha)
    expect(resolve('/home/u/alpha/src/')).toBe(alpha)
  })

  it('reads the registry once for the whole set', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')
    await repos.invalidateRegistry()
    counts.clear()

    const resolve = await repos.repoIdResolver()
    for (let i = 0; i < 25; i += 1) resolve(`/home/u/alpha/w${i}`)

    // One read for the resolver, none for the 25 resolutions — the property the
    // batch form exists for. Exactly one rather than at most one, so a probe
    // that counted nothing fails here instead of reading as a perfect cache.
    expect(registryReads()).toBe(1)
  })

  it('answers from the registry it was taken with, not from a later one', async () => {
    await repos.addRepo('/home/u/alpha', HOST, undefined, 'AL')

    const resolve = await repos.repoIdResolver()
    const before = resolve('/home/u/beta/src')

    await repos.addRepo('/home/u/beta', HOST, undefined, 'BE')

    // The file says the returned function holds a SNAPSHOT and that a caller
    // must not keep one across a write. This pins that it really is a snapshot:
    // a resolver that re-read the registry per call would answer with beta's id
    // on the second call and nothing else in the suite would notice.
    expect(resolve('/home/u/beta/src')).toBe(before)
    expect(await repos.resolveRepoIdForPath('/home/u/beta/src')).not.toBe(before)
  })
})

describe('ReposRepository.issueRepoIdResolver', () => {
  // An issue pinned to a machine keeps the repoPath of the checkout it was filed
  // from until its start moves it onto the pin (POD-4668).
  const PIN = asMachineId('machine-pin')

  it("takes the reporting machine's identity when the pin has no checkout there", async () => {
    await repos.addRepo('/r', HOST, 'https://example.test/podium.git', 'PO')
    const reported = (await repos.listRepos())[0]?.repoId
    const resolve = await repos.issueRepoIdResolver()

    expect(resolve('/r', PIN)).toBe(reported)
    expect(resolve('/r/sub', PIN)).toBe(reported)
    // The session-side rule is unchanged: scoped to the pin, it still derives.
    expect((await repos.repoIdResolver())('/r', PIN)).toBe(
      deriveRepoId({ machineId: PIN, path: '/r' }),
    )
  })

  it("prefers the pin's own report of the same path", async () => {
    // Both with origins: an origin-less pin row's id IS the (pin, path) derivation,
    // and could not tell "the pin's report won" from "the pin's report was skipped".
    await repos.addRepo('/same', HOST, 'https://example.test/a.git', 'AA')
    await repos.addRepo('/same', PIN, 'https://example.test/b.git', 'BB')
    const rows = await repos.listRepos()
    const pinned = rows.find((r) => r.machineId === PIN)?.repoId
    const resolve = await repos.issueRepoIdResolver()

    expect(pinned).not.toBe(deriveRepoId({ machineId: PIN, path: '/same' }))
    expect(resolve('/same', PIN)).toBe(pinned)
  })

  it('derives under the pin when other machines report two identities for the path', async () => {
    await repos.addRepo('/same', HOST, undefined, 'AA')
    await repos.addRepo('/same', asMachineId('machine-other'), undefined, 'BB')
    const resolve = await repos.issueRepoIdResolver()

    expect(resolve('/same', PIN)).toBe(deriveRepoId({ machineId: PIN, path: '/same' }))
  })

  it('derives under the pin for a path nobody reports, and refuses without a pin', async () => {
    const resolve = await repos.issueRepoIdResolver()

    expect(resolve('/unreported', PIN)).toBe(deriveRepoId({ machineId: PIN, path: '/unreported' }))
    expect(resolve('/unreported')).toBeNull()
    await expect(repos.resolveIssueRepoId('/unreported')).rejects.toThrow('no reporting machine')
  })
})
