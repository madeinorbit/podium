import { TEST_MACHINE_ID } from '../../../test-support/machine-id'
/**
 * THE ISSUE REGISTRY'S MUTABLE-STATE MODEL [POD-3259, spec §3.6 model (b)].
 *
 * Every mutation path writes a DRAFT pinned to the revision it was cut from.
 * Until POD-3259 they took the in-memory issue map's own object, assigned onto
 * it, persisted it, and put a backup back by assignment if the commit threw;
 * POD-6158 deleted the map. These cases pin what the drafts and their revision
 * precondition guarantee when writes interleave.
 *
 * HOW AN INTERLEAVING IS PRODUCED HERE, and why it is not a barrier. The
 * generic model tests in `store/executor/state-models.test.ts` park an async
 * persistence fake, because `DraftRegistry` is already async. This registry is
 * not: `persist` is synchronous top to bottom, so there is no await to park on
 * and a barrier could only ever be released after the write had finished. What
 * IS available is the ledger's `transact` seam, and re-entering the registry
 * from inside an open write span produces exactly the window an awaited commit
 * will open — the same technique POD-3258's guard tests used for the same
 * reason. Each case says which line of spec §2.5 item 9 it stands for.
 */

import { asSessionId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import type { LedgerDeps } from '@podium/sync'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../../store'
import { runAtRoot } from '../../../store/executor/context'
import { applyAfterCommit, spanOpen } from '../../../store/executor/executor'
import { StaleIssueRevisionError } from '../../../store/issue-revision'
import { openTestStore } from '../../../test-support/open-test-store'
import { testStoreEngine } from '../../../test-support/pg-test-database'
import { sessionReadPorts } from '../../../test-support/session-facts'
import { type IssueDeps, IssueService } from '../service'
import { issueTestPlumbing } from './test-plumbing'

interface Harness {
  store: SessionStore
  svc: IssueService
  /**
   * Run `fn` inside the NEXT write span this registry opens, once.
   *
   * `when: 'before'` puts it between the draft being cut and the row write —
   * the window a second caller's whole update lands in. `when: 'after'` puts it
   * between the row write and the install — the window where the row is durably
   * written and the map has not moved yet, which is where a reader must still
   * see the committed value and where an eagerly installed draft would show.
   */
  duringNextWrite(fn: () => Promise<void>, when?: 'before' | 'after'): void
  /** Make the next write span throw after its body has run. */
  failNextWrite(): void
}

const open = async (): Promise<Harness> => {
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  // An issue's repo resolves only through a machine that reported it (2b803efb5),
  // so the fixture repo is reported by the host machine.
  await store.repos.addRepo('/repo', TEST_MACHINE_ID)
  let during: { fn: () => Promise<void>; when: 'before' | 'after' } | null = null
  let fail = false
  // The span is the store's REAL transaction, and installs wait for the
  // outermost commit, exactly as production wires the ledger and the registry
  // (relay.ts: `transact: (fn) => this.store.transact(fn)`,
  // `applyCommit: { spanOpen, onCommit: applyAfterCommit }`). Since dda75c2be
  // the registry map also follows the store's committed-row feed, which applies
  // after the outermost commit; under the old pass-through span every
  // repository write auto-committed at once, so the map showed the draft inside
  // the very window the 'after' cases observe.
  //
  // 'before' runs OUTSIDE the span, after the draft was cut: a second caller's
  // whole update lands between the first caller reading the row and opening its
  // write, as two independent transactions. Nested inside one transaction it
  // would roll back with the loser, which is not the interleaving at issue.
  const transact: LedgerDeps['transact'] = async (fn) => {
    const hook = during
    during = null
    const shouldFail = fail
    fail = false
    if (hook?.when === 'before') await hook.fn()
    return await store.transact(async () => {
      const result = await fn()
      if (hook?.when === 'after') await hook.fn()
      if (shouldFail) throw new Error('commit failed')
      return result
    })
  }
  const deps: IssueDeps = {
    resolveMachine: async () => TEST_MACHINE_ID,
    store,
    ...sessionReadPorts(() => []),
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession: vi.fn(async () => ({
      sessionId: asSessionId('s1'),
      machine: 'machine-under-test',
    })),
    readRepo: vi.fn(async () => ({ ok: true, output: '' })),
    ...issueTestPlumbing(() => {}, { transact, store }),
    setSessionArchived: vi.fn(),
  }
  return {
    store,
    svc: await IssueService.create(deps),
    duringNextWrite: (fn, when = 'before') => {
      during = { fn, when }
    },
    failNextWrite: () => {
      fail = true
    },
  }
}

let harness: Harness | undefined
afterEach(async () => {
  await harness?.store.close?.()
  harness = undefined
})

describe('draft-then-install: two updates to the same issue', () => {
  it('refuses the second install when the row moved while its write was open', async () => {
    // THE SITE: `crud.ts` update() — two callers read the same row, both mutate
    // it, one commits. Under the old model the loser's rollback-by-assignment
    // wrote the WINNER's row back to a stale value, silently, with both callers
    // told they succeeded.
    harness = await open()
    const { svc } = harness
    const id = (
      await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/repo',
        title: 'one',
        startNow: false,
      })
    ).id

    // The second update runs INSIDE the first one's write span, so it reads the
    // row at the revision the first update was cut from and commits first.
    harness.duringNextWrite(async () => {
      await svc.crud.update(svc.reports.store.serverWriter, id, { title: 'from the inner write' })
    })
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, id, { title: 'from the outer write' }),
    ).rejects.toThrow(StaleIssueRevisionError)

    // The winner's row survives intact: the loser never touched it, and its
    // title is not half-applied over the winner's.
    expect((await svc.reports.get(id))?.title).toBe('from the inner write')
    // The map serves what the store committed, not merely something plausible.
    const stored = (await harness.store.issues.listIssueRows()).find((r) => r.id === id)
    expect(stored?.title).toBe('from the inner write')
  })

  it('no outside reader sees a write that is open, or one that failed', async () => {
    // The rollback case, with nothing to roll back. Issue reads come from the
    // database (POD-6158): Postgres reads the settled row beside an open write;
    // SQLite's one connection queues the reader until the rollback.
    harness = await open()
    const { svc } = harness
    const id = (
      await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/repo',
        title: 'settled',
        startNow: false,
      })
    ).id
    const before = await svc.reports.get(id)

    let answeredWhileOpen = true
    let outside: Promise<string | undefined> | undefined
    harness.duringNextWrite(async () => {
      let answered = false
      outside = runAtRoot(async () => {
        const title = (await svc.reports.get(id))?.title
        answered = true
        return title
      })
      if (testStoreEngine() === 'pg') {
        expect(await outside, 'a read beside the open write sees the settled row').toBe('settled')
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      answeredWhileOpen = answered
    }, 'after')
    harness.failNextWrite()
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, id, { title: 'never committed' }),
    ).rejects.toThrow('commit failed')

    if (testStoreEngine() !== 'pg')
      expect(answeredWhileOpen, 'the outside reader waits for the save').toBe(false)
    expect(await outside, 'no reader sees the uncommitted title').toBe('settled')
    expect((await svc.reports.get(id))?.title).toBe('settled')
    expect((await svc.reports.get(id))?.revision).toBe(before?.revision)
  })
})

describe('draft-then-install: a rollback racing a successful update', () => {
  it('does not let the failing write undo the one that committed', async () => {
    // spec §2.5 item 9's exact failure: the loser's restore-by-assignment used
    // to put the pre-write field set back over the winner's committed row.
    harness = await open()
    const { svc } = harness
    const id = (
      await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/repo',
        title: 'base',
        startNow: false,
      })
    ).id

    harness.duringNextWrite(async () => {
      await svc.crud.update(svc.reports.store.serverWriter, id, { title: 'winner' })
    })
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, id, { title: 'loser' }),
    ).rejects.toThrow(StaleIssueRevisionError)

    expect((await svc.reports.get(id))?.title).toBe('winner')
    // The map serves what the store committed, not merely something plausible.
    const stored = (await harness.store.issues.listIssueRows()).find((r) => r.id === id)
    expect(stored?.title).toBe('winner')
  })
})

describe('draft-then-install: a read while a write is open', () => {
  it('an outside reader never sees the draft; the save itself reads its own write', async () => {
    // Since POD-6158 issue reads come from the database. An outside reader asked
    // while the write is open waits for the commit and gets the committed row,
    // never a draft; inside the save the database already shows the save's own
    // write, with no special case (design §2, one way to read a fact).
    harness = await open()
    const { svc } = harness
    const id = (
      await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/repo',
        title: 'committed',
        startNow: false,
      })
    ).id

    let answeredWhileOpen = true
    const inside: (string | undefined)[] = []
    let outside: Promise<(string | undefined)[]> | undefined
    harness.duringNextWrite(async () => {
      inside.push((await svc.reports.get(id))?.title)
      let answered = false
      outside = runAtRoot(async () => {
        const titles = [
          (await svc.reports.get(id))?.title,
          (await svc.reports.list()).find((issue) => issue.id === id)?.title,
        ]
        answered = true
        return titles
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      answeredWhileOpen = answered
    }, 'after')
    await svc.crud.update(svc.reports.store.serverWriter, id, { title: 'in flight' })

    expect(inside, 'the save reads its own write').toEqual(['in flight'])
    if (testStoreEngine() === 'pg') {
      // Postgres reads beside an open write, at READ COMMITTED (POD-6958 design 2.4): an
      // outside reader never waits, and never sees the save's draft. What it reads while
      // the save is open is the row as last committed; a read after the commit, the new one.
      const titles = await outside
      if (answeredWhileOpen)
        expect(titles, 'reads while open see the committed row').toEqual(['committed', 'committed'])
      else for (const title of titles ?? []) expect(['committed', 'in flight']).toContain(title)
    } else {
      // SQLite's one connection: the outside reader waits behind the open write.
      expect(answeredWhileOpen, 'the outside reader waits for the save').toBe(false)
      expect(await outside, 'both read paths see the committed value').toEqual([
        'in flight',
        'in flight',
      ])
    }
    expect((await svc.reports.get(id))?.title).toBe('in flight')
  })
})
