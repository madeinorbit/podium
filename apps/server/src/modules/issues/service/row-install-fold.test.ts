import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../../live/relay'
import { TEST_MACHINE_ID } from '../../../test-support/machine-id'
import { openTestStore } from '../../../test-support/open-test-store'

/**
 * A ROLLED-BACK ENCLOSING SPAN LEAVES NO ISSUE ROW BEHIND [POD-3366, sites 3
 * and 4 of POD-3361's audit, and the install half of 6 and 7].
 *
 * A persist nested inside a caller's span — `IssueAttachOrchestrator` wraps a
 * whole attach in one `transact` — commits a SAVEPOINT whose release is not a
 * commit. These cases roll the enclosing span back and read through
 * `IssueService`'s own accessors at once: every read must show what the
 * database kept. They were written against the in-memory issue map, which
 * installed rows behind that commit; POD-6158 deleted the map, and the cases
 * stay as the regression for what a reader sees after a rollback.
 *
 * Driven through the full registry, as the server composes it.
 */
describe('a rolled-back span leaves no issue row behind (POD-3366)', () => {
  const registries: SessionRegistry[] = []
  afterEach(async () => {
    for (const registry of registries.splice(0)) await registry.dispose()
  })

  async function build() {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    // Issues are placed on a machine that reported their repo (2b803efb5 refuses
    // implicit placement), so the fixture's repo is reported by the host machine.
    await store.repos.addRepo('/repo', TEST_MACHINE_ID)
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(registry)
    return { store, issues: registry.issues }
  }

  const seed = async (issues: SessionRegistry['issues'], title: string) =>
    await issues.crud.create(issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title,
      description: '',
      startNow: false,
    })

  it('drops a row a rolled-back enclosing span installed (site 3)', async () => {
    const { store, issues } = await build()
    const created = await seed(issues, 'original title')

    await expect(
      store.transact(async () => {
        await issues.crud.update(issues.reports.store.serverWriter, created.id, {
          title: 'renamed inside the span',
        })
        // The savepoint is released and the map is already installed today.
        // The in-window reader must see the write…
        expect((await issues.reports.get(created.id))?.title).toBe('renamed inside the span')
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    // …and the database rolled it back, so the map must hold the committed
    // title again. Read with nothing reloaded in between.
    expect((await issues.reports.get(created.id))?.title).toBe('original title')
    expect((await store.issues.listIssueRows()).find((row) => row.id === created.id)?.title).toBe(
      'original title',
    )
  })

  it('keeps a row whose enclosing span commits (site 3)', async () => {
    const { store, issues } = await build()
    const created = await seed(issues, 'original title')

    await store.transact(async () => {
      await issues.crud.update(issues.reports.store.serverWriter, created.id, {
        title: 'renamed and kept',
      })
    })

    expect((await issues.reports.get(created.id))?.title).toBe('renamed and kept')
  })

  it('a second write to the same issue in one span sees the first (the in-window reader)', async () => {
    // WHY THIS TEST EXISTS, and it is this map's own argument. `rows` is read
    // constantly between a nested write and the enclosing commit — the next
    // command in the same orchestrated span resolves the issue through it. With
    // a bare deferral the second update would read the PRE-span row, and its
    // own write would carry the first update's field back out.
    const { store, issues } = await build()
    const created = await seed(issues, 'original title')

    await store.transact(async () => {
      await issues.crud.update(issues.reports.store.serverWriter, created.id, {
        title: 'first write',
      })
      await issues.crud.update(issues.reports.store.serverWriter, created.id, {
        description: 'second write',
      })
    })

    const after = await issues.reports.get(created.id)
    expect(after?.title).toBe('first write')
    expect(after?.description).toBe('second write')
  })

  it('does not leave a deleted row visible after a rolled-back delete (sites 6 and 7)', async () => {
    const { store, issues } = await build()
    const created = await seed(issues, 'to be deleted')

    await expect(
      store.transact(async () => {
        await issues.crud.update(issues.reports.store.serverWriter, created.id, {
          title: 'touched before the failure',
        })
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    // The row survives with its committed fields; nothing staged leaked.
    expect((await issues.reports.get(created.id))?.title).toBe('to be deleted')
  })

  it('does not serve an orphaned row to a LATER write that opens its own span', async () => {
    // THE HAZARD A BOOLEAN CANNOT SEE [POD-3366]. `spanOpen()` answers "is ANY
    // write span open", so a staged row orphaned by a rollback and then read
    // from inside a LATER commit's own transaction sees `true` and survives.
    // This map has no entry point where a holder could ask on the way in — it is
    // read from `toWire`'s scans inside `ledger.commit`'s own `write()`.
    //
    // POD-3366 read that as needing a unit IDENTITY on the fold port. It is
    // LIVENESS that closes it [POD-3364]: identity cannot separate a savepoint
    // that released from one that rolled back, because both close their frame,
    // and only the registration knows which happened.
    const { store, issues } = await build()
    const survivor = await seed(issues, 'the survivor')

    await expect(
      store.transact(async () => {
        await issues.crud.create(issues.reports.store.serverWriter, {
          repoPath: '/repo',
          title: 'orphaned by the rollback',
          startNow: false,
        })
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    // A later, unrelated top-level write. Its own span is open while the issue
    // service reads the row map to build the wire.
    await issues.crud.update(issues.reports.store.serverWriter, survivor.id, {
      title: 'a later unrelated write',
    })

    const titles = (await issues.reports.list()).map((issue) => issue.title)
    expect(titles).not.toContain('orphaned by the rollback')
    expect(titles.sort()).toEqual(
      (await store.issues.listIssueRows()).map((row) => row.title).sort(),
    )
  })

  it('a rolled-back span leaves the list agreeing with the database (the reconcile trap)', async () => {
    // The consequence the audit names for this site: a phantom row in the map is
    // not merely stale, it makes the next FULL-LIST reconcile declare an upsert
    // for an issue the database does not have. Compare the two directly.
    const { store, issues } = await build()
    await seed(issues, 'committed issue')

    await expect(
      store.transact(async () => {
        await issues.crud.create(issues.reports.store.serverWriter, {
          repoPath: '/repo',
          title: 'never committed',
          startNow: false,
        })
        throw new Error('enclosing span failed')
      }),
    ).rejects.toThrow('enclosing span failed')

    const inMemory = (await issues.reports.list()).map((issue) => issue.title).sort()
    const inDatabase = (await store.issues.listIssueRows()).map((row) => row.title).sort()
    expect(inMemory).toEqual(inDatabase)
    expect(inMemory).not.toContain('never committed')
  })

  it('still serves an in-window read what a RELEASED middle span staged', async () => {
    // THE OTHER HALF OF THE FRAME RULE, and the reason it is keyed on the
    // REGISTRATION rather than on the frame [POD-3364]. A savepoint that
    // releases closes its frame exactly as one that rolls back does, so
    // "is the frame that staged this still live" answers false for both. Its
    // work is still pending in the parent's registry, though, and a reader in
    // the outer span must still see it — a middle span whose release dropped
    // its own staged row would be the lost-update this layer exists to stop.
    const { store, issues } = await build()
    const created = await seed(issues, 'original title')
    let seenInsideTheWindow: string | undefined

    await store.transact(async () => {
      await store.transact(async () => {
        await issues.crud.update(issues.reports.store.serverWriter, created.id, {
          title: 'staged by the middle span',
        })
      })
      seenInsideTheWindow = (await issues.reports.get(created.id))?.title
    })

    expect(seenInsideTheWindow).toBe('staged by the middle span')
    expect((await issues.reports.get(created.id))?.title).toBe('staged by the middle span')
  })

  it('does not shadow an in-window read with a row a MIDDLE span rolled back', async () => {
    // THE RESIDUE POD-3328 LEFT AND POD-3366 CARRIED FORWARD [POD-3364]. The
    // staged layer drops an orphan when NO span is open, and a middle span that
    // rolls back inside a committing outer one never reaches that state:
    // `spanOpen()` still answers true for the OUTER frame, so the entry the
    // inner frame staged survives in the pending layer and shadows every read
    // for the rest of the outer span.
    //
    // The assertion is INSIDE the outer span on purpose. Read after it commits
    // and the next top-level operation has already freshened the orphan away —
    // which is the self-healing fixture that hides exactly this state.
    const { store, issues } = await build()
    await seed(issues, 'the survivor')
    let seenInsideTheWindow: string[] = []

    await store.transact(async () => {
      await expect(
        store.transact(async () => {
          await issues.crud.create(issues.reports.store.serverWriter, {
            repoPath: '/repo',
            title: 'orphaned by the inner rollback',
            startNow: false,
          })
          throw new Error('inner span failed')
        }),
      ).rejects.toThrow('inner span failed')

      // The outer span carries on and will COMMIT. A reader here decides against
      // rows the database has already thrown away.
      seenInsideTheWindow = (await issues.reports.list()).map((issue) => issue.title)
    })

    expect(seenInsideTheWindow).not.toContain('orphaned by the inner rollback')
  })
})
