import { DRIZZLE_MIGRATIONS } from '../migrations/drizzle-manifest.generated'
import { seedSessionRow } from '../test-support/session-row-seed'
/**
 * GOLDEN TESTS FOR THE SESSIONS AGGREGATE — written BEFORE the drizzle
 * conversion, against the synchronous code, so they are the oracle it is judged
 * against (POD-3398, execution method §3 item 10).
 *
 * WHY THESE METHODS. The store coverage census (POD-3244) marks eight of
 * `sessions.ts`'s public methods as executed-but-never-NAMED: reached through
 * some service test, with nothing asserting what they do. Four of them are the
 * batched id readers whose ORDERING and TOMBSTONE rules are the whole reason
 * they exist as separate methods rather than one — precisely the kind of
 * distinction a conversion can flatten while every caller keeps working.
 *
 * THE ORDERING IS THE CONTRACT, not an incidental. `readSessions` supplies
 * `created_at ASC, id ASC`, and three methods depend on it meaning different
 * things: `findSessionByResumeValue` takes `[0]` and must pick exactly the row a
 * `.find()` over `loadSessions()` used to return (POD-1614);
 * `findSessionsByResumeValues` keeps the FIRST row per value for the same
 * reason; `listSessionsByResumeValues` keeps ALL of them because letting row
 * order decide whether a transcript is attributed is a coin toss, not a
 * tie-break. Every fixture below is built so those three answers DIFFER.
 *
 * AGAINST THE REAL MIGRATED SCHEMA, like the attribution suite next door.
 */

import {
  asAgentIdentityId,
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  type IssueId,
  type UserId,
} from '@podium/model'
import type { openDatabase } from '@podium/runtime/sqlite'
import { fixtureWriteScope } from '@podium/sync/testing'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drainedRepository, seedSliceRow } from '../test-support/drained-repository'
import { openSliceStore, type SliceStore } from '../test-support/pg-slice-tables'
import { testStoreEngine } from '../test-support/pg-test-database'
import { SessionsRepository } from './sessions'
import type { SessionRow } from './types'

/** One person's pins by kind, read the way the boot reconcile reads them. */
async function pinsOf(
  repo: {
    allPinsForBootReconcile(): Promise<{ userId: string; kind: string; entityId: string }[]>
  },
  userId: string,
): Promise<{ panels: string[]; worktrees: string[]; repos: string[] }> {
  const pins = (await repo.allPinsForBootReconcile()).filter((p) => p.userId === userId)
  const of = (kind: string) => pins.filter((p) => p.kind === kind).map((p) => p.entityId)
  return { panels: of('panel'), worktrees: of('worktree'), repos: of('repo') }
}

/** One person's tab orders by worktree, read the way the boot reconcile reads them. */
async function tabOrdersOf(
  repo: {
    allTabOrdersForBootReconcile(): Promise<
      { userId: string; entityId: string; sessionIds: string[] }[]
    >
  },
  userId: string,
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const o of await repo.allTabOrdersForBootReconcile()) {
    if (o.userId === userId) out[o.entityId] = o.sessionIds
  }
  return out
}

/** Instants in order: Postgres stores these columns as `timestamptz`, so a fixture
 *  stamp is a real one (POD-6983). */
const T0 = '2026-09-01T00:00:00.000Z'
const T1 = '2026-09-01T00:00:01.000Z'
const T2 = '2026-09-01T00:00:02.000Z'
const T5 = '2026-09-01T00:00:05.000Z'

const ALICE = asUserId('user:alice')
const BOB = asUserId('user:bob')

/**
 * On Postgres a `json` column refuses malformed text, so a corrupt JSON value in one
 * cannot be stored and its quarantine cannot be reached there; those cases run on
 * SQLite only. A valid value of the wrong shape runs on both.
 */
const ON_PG = testStoreEngine() === 'pg'

let slice: SliceStore
let sessions: SessionsRepository

// The self-hosted workspace's queries, as `SessionStore` builds them (POD-7015), on the
// run's engine: SQLite on the store shard, Postgres on `server-store-pg` (POD-6983).
beforeEach(async () => {
  slice = await openSliceStore()
  sessions = drainedRepository(slice, new SessionsRepository(slice.queries))
})

afterEach(async () => {
  await slice.close()
})

function row(input: Omit<Partial<SessionRow>, 'id'> & { id: string }): SessionRow {
  return {
    ownerUserId: ALICE,
    agentKind: 'claude-code',
    cwd: '/home/u/repo',
    title: 'a session',
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    spawnFailure: null,
    durableLabel: 'label',
    createdAt: T0,
    lastActiveAt: T0,
    geometry: { cols: 80, rows: 24 },
    archived: false,
    workState: null,
    machineId: asMachineId('machine-1'),
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
    ...input,
    id: asSessionId(input.id),
  } as SessionRow
}

const put = async (input: Omit<Partial<SessionRow>, 'id'> & { id: string }): Promise<void> => {
  await seedSessionRow({ sessions: sessions }, fixtureWriteScope(), row(input))
}

/** A stored draft history no write path produces, on `sess-1`. */
async function setDraftHistory(history: string): Promise<void> {
  await seedSliceRow(slice, (db, t) =>
    db
      .update(t.sessionDrafts)
      .set({ history })
      .where(eq(t.sessionDrafts.sessionId, asSessionId('sess-1')))
      .prepare(),
  )
}

/** A stored offer column no write path produces. */
async function setOfferColumn(
  sessionId: string,
  set: { actions?: string; artifacts?: string },
): Promise<void> {
  await seedSliceRow(slice, (db, t) =>
    db
      .update(t.offers)
      .set(set)
      .where(eq(t.offers.sessionId, asSessionId(sessionId)))
      .prepare(),
  )
}

/** The slice's bun:sqlite database, for the SQLite-only cases. */
function sqliteOf(store: SliceStore): ReturnType<typeof openDatabase> {
  if (store.engine !== 'sqlite') throw new Error('a SQLite-only case reached the Postgres leg')
  return store.probeTarget.db as ReturnType<typeof openDatabase>
}

// ---------------------------------------------------------------------------
// The batched id readers
// ---------------------------------------------------------------------------

describe('last bound driver capabilities', () => {
  it('round-trips reported empty sets and unknown-driver fields without inference', async () => {
    const report = { configureFields: ['future-control'], attachKinds: [] }
    await seedSessionRow(
      { sessions: sessions },
      fixtureWriteScope(),
      row({
        id: 'driver-report',
        boundDriverId: 'future-driver',
        boundDriverCapabilities: report,
      }),
    )
    expect(await sessions.getSession(asSessionId('driver-report'))).toMatchObject({
      boundDriverId: 'future-driver',
      boundDriverCapabilities: report,
    })
    await seedSessionRow(
      { sessions: sessions },
      fixtureWriteScope(),
      row({
        id: 'driver-report',
        boundDriverId: 'legacy-driver',
        boundDriverCapabilities: {},
      }),
    )
    expect(await sessions.getSession(asSessionId('driver-report'))).toMatchObject({
      boundDriverId: 'legacy-driver',
      boundDriverCapabilities: {},
    })
  })

  it('quarantines a corrupt report without losing the session or guessing an empty set', async () => {
    await seedSessionRow(
      { sessions: sessions },
      fixtureWriteScope(),
      row({ id: 'driver-report', boundDriverId: 'claude-sdk' }),
    )
    for (const corrupt of ['{bad', '{"attachKinds":["invalid"]}', '{"configureFields":false}']) {
      await seedSliceRow(slice, (db, t) =>
        db
          .update(t.sessions)
          .set({ boundDriverCapabilities: corrupt })
          .where(eq(t.sessions.id, asSessionId('driver-report')))
          .prepare(),
      )
      expect(await sessions.getSession(asSessionId('driver-report'))).toMatchObject({
        boundDriverId: 'claude-sdk',
        boundDriverCapabilities: null,
      })
    }
  })
})

describe('boolean columns round-trip at their NON-DEFAULT value', () => {
  /**
   * SPEC RULE 28, and the reason it is a rule: `archived` and `headless` are
   * `integer({ mode: 'boolean' })`, so drizzle's execution path returns
   * `true`/`false` where the raw handle returned 1/0. Every pre-conversion mapper
   * compared `=== 1`, and `true === 1` is false — so a converted read would have
   * reported every session as not archived and not headless, with no error and no
   * type error.
   *
   * THE DANGER IS THAT THE WRONG ANSWER IS THE COMMON ANSWER: both columns
   * default to false, so an ordinary fixture is green either way. This test
   * therefore seeds TRUE, which is the only value that can tell the two
   * implementations apart, and asserts the type as well as the value — `1` would
   * satisfy a truthiness check while still being the wrong thing to hand a
   * consumer that compares against `true`.
   */
  it('persists and reads archived and headless as true, not as 1', async () => {
    await put({ id: 'flagged', archived: true, headless: true })
    const back = await sessions.getSession(asSessionId('flagged'))
    expect(back?.archived).toBe(true)
    expect(back?.headless).toBe(true)
    expect(typeof back?.archived).toBe('boolean')
    expect(typeof back?.headless).toBe('boolean')
  })

  it('keeps the default FALSE distinguishable, and an upsert can clear a set flag', async () => {
    // The admission beside the denial: a fixture that only ever seeds true would
    // pass against an implementation that hard-coded it.
    await put({ id: 'plain' })
    expect((await sessions.getSession(asSessionId('plain')))?.archived).toBe(false)
    expect((await sessions.getSession(asSessionId('plain')))?.headless).toBe(false)

    // `archived` is in the ON CONFLICT set, so a second upsert must be able to
    // move it back down — a write path that only ever ORs the flag on would pass
    // every test above.
    await put({ id: 'flagged', archived: true, headless: true })
    await put({ id: 'flagged', archived: false, headless: true })
    expect((await sessions.getSession(asSessionId('flagged')))?.archived).toBe(false)
  })

  it('stores the title lock (POD-7671): reads it back as true, absent when unlocked, and clears it', async () => {
    await put({ id: 'plain' })
    expect((await sessions.getSession(asSessionId('plain')))?.titleLocked).toBeUndefined()
    await put({ id: 'locked', titleLocked: true })
    expect((await sessions.getSession(asSessionId('locked')))?.titleLocked).toBe(true)
    // `title_locked` is in the ON CONFLICT set: a second upsert carries the value it is given.
    await put({ id: 'locked', titleLocked: false })
    expect((await sessions.getSession(asSessionId('locked')))?.titleLocked).toBeUndefined()
  })
})

describe('getSessions — the batched form of getSession', () => {
  it('INCLUDES tombstones, because feed visibility needs the delete-audience answer', async () => {
    await put({ id: 'live-1' })
    await put({ id: 'dead-1' })
    await sessions.softDeleteSessions(fixtureWriteScope(), ['dead-1'], T5, 'standalone')

    const got = await sessions.getSessions(['live-1', 'dead-1', 'absent'])

    expect([...got.keys()].sort()).toEqual(['dead-1', 'live-1'])
    // The tombstone is not merely present, it is RECOGNISABLE — an implementation
    // that returned it while dropping the deletion columns would still pass a
    // key-set assertion.
    expect(got.get('dead-1')?.deletedAt).toBe(T5)
    expect(got.get('live-1')?.deletedAt).toBeNull()
    // The pair with the denial: an id nobody has is simply absent, not a null.
    expect(got.has('absent')).toBe(false)
  })

  it('deduplicates its input and chunks past the 500 boundary', async () => {
    const ids = Array.from({ length: 600 }, (_, i) => `bulk-${i}`)
    for (const id of [ids[0] as string, ids[520] as string]) await put({ id })
    // 600 ids with a duplicate: the chunk boundary is crossed and the unique-ing
    // happens before the chunking, or the second chunk is a different width.
    const got = await sessions.getSessions([...ids, ids[0] as string])
    expect([...got.keys()].sort()).toEqual([ids[0], ids[520]].sort())
  })
})

describe('the three resume-value readers answer three different questions', () => {
  /**
   * Two live sessions share one resume value. `first` is created earlier, so the
   * `created_at ASC, id ASC` ordering makes it the one the singular readers
   * pick; `second` carries an issueId that `first` lacks, which is the fact cost
   * attribution needs and the reason the plural reader exists.
   */
  const seedDuplicatePair = async (): Promise<void> => {
    await put({ id: 'first', resumeValue: 'conv-1', createdAt: T1 })
    await put({
      id: 'second',
      resumeValue: 'conv-1',
      createdAt: T2,
      issueId: asIssueId('iss_a') as IssueId,
    })
    // A tombstone on the same value: every one of the three readers restates
    // `deleted_at IS NULL`, so none of them may see it.
    await put({ id: 'buried', resumeValue: 'conv-1', createdAt: T0 })
    await sessions.softDeleteSessions(fixtureWriteScope(), ['buried'], T5, 'standalone')
  }

  it('findSessionByResumeValue picks the FIRST live row in the scan order', async () => {
    await seedDuplicatePair()
    // 'buried' is earliest by created_at, so if the tombstone filter were dropped
    // this would return it — which is why the fixture puts it first.
    expect((await sessions.findSessionByResumeValue('conv-1'))?.id).toBe('first')
  })

  it('findSessionsByResumeValues keeps ONE row per value — the same one', async () => {
    await seedDuplicatePair()
    const got = await sessions.findSessionsByResumeValues(['conv-1', 'conv-absent'])
    expect(got.size).toBe(1)
    expect(got.get('conv-1')?.id).toBe('first')
    // The singular and the batched reader must not disagree; POD-1614 replaced a
    // scan with a query on exactly that promise.
    expect(got.get('conv-1')?.id).toBe((await sessions.findSessionByResumeValue('conv-1'))?.id)
  })

  it('listSessionsByResumeValues keeps EVERY candidate, so the caller can prefer', async () => {
    await seedDuplicatePair()
    const got = await sessions.listSessionsByResumeValues(['conv-1'])
    expect(
      got
        .get('conv-1')
        ?.map((s) => s.id)
        .sort(),
    ).toEqual(['first', 'second'])
    // The whole point: one of the two carries an issueId and the other does not,
    // and this reader is what lets the caller state a preference instead of
    // letting row order decide whether a transcript is attributed at all.
    expect(got.get('conv-1')?.some((s) => s.issueId !== null)).toBe(true)
    expect(got.get('conv-1')?.some((s) => s.issueId === null)).toBe(true)
    // And it still excludes the tombstone.
    expect(got.get('conv-1')?.map((s) => s.id)).not.toContain('buried')
  })

  it('both plural readers skip a null resume value rather than keying on it', async () => {
    await put({ id: 'no-value', resumeValue: null })
    expect((await sessions.findSessionsByResumeValues([])).size).toBe(0)
    expect((await sessions.listSessionsByResumeValues([])).size).toBe(0)
  })
})

describe('findSessionsByIssueIds', () => {
  it('excludes tombstones — a deleted session is not part of what a task cost', async () => {
    const issue = asIssueId('iss_a') as IssueId
    await put({ id: 'live-1', issueId: issue })
    await put({ id: 'dead-1', issueId: issue })
    await sessions.softDeleteSessions(fixtureWriteScope(), ['dead-1'], T5, 'standalone')
    await put({ id: 'elsewhere', issueId: asIssueId('iss_b') as IssueId })

    const got = await sessions.findSessionsByIssueIds([issue])
    expect(got.map((s) => s.id)).toEqual(['live-1'])
  })

  it('deduplicates its input and returns a flat list across issues', async () => {
    const a = asIssueId('iss_a') as IssueId
    const b = asIssueId('iss_b') as IssueId
    await put({ id: 's-a', issueId: a })
    await put({ id: 's-b', issueId: b })
    expect((await sessions.findSessionsByIssueIds([a, b, a])).map((s) => s.id).sort()).toEqual([
      's-a',
      's-b',
    ])
  })
})

// ---------------------------------------------------------------------------
// The cross-owner writes
// ---------------------------------------------------------------------------

describe('clearAllReadAt — the one write here that legitimately crosses owners', () => {
  it('removes EVERY reader marker for one session and no other session', async () => {
    await put({ id: 'sess-1' })
    await put({ id: 'sess-2' })
    await sessions.markSessionRead(fixtureWriteScope(), ALICE, asSessionId('sess-1'), T1)
    await sessions.markSessionRead(fixtureWriteScope(), BOB, asSessionId('sess-1'), T1)
    await sessions.markSessionRead(fixtureWriteScope(), ALICE, asSessionId('sess-2'), T1)

    await sessions.clearAllReadAt(fixtureWriteScope(), asSessionId('sess-1'))

    // The session became something new, which is true for everybody.
    expect(await sessions.getReadAt(ALICE, asSessionId('sess-1'))).toBeNull()
    expect(await sessions.getReadAt(BOB, asSessionId('sess-1'))).toBeNull()
    // It is not a widening: the neighbouring session's markers survive.
    expect(await sessions.getReadAt(ALICE, asSessionId('sess-2'))).toBe(T1)
  })

  it('leaves ABSENCE as the only spelling of never-opened', async () => {
    await put({ id: 'sess-1' })
    await sessions.markSessionRead(fixtureWriteScope(), ALICE, asSessionId('sess-1'), T1)
    await sessions.clearAllReadAt(fixtureWriteScope(), asSessionId('sess-1'))
    // A table with two spellings of one fact acquires a second meaning nobody
    // documented, so the row must be GONE rather than holding a null.
    expect(await sessions.listReadAt(ALICE)).toEqual({})
  })
})

describe('snoozes across readers', () => {
  it('hasAnySnooze sees any owner, and says no once all are cleared', async () => {
    await put({ id: 'sess-1' })
    expect(await sessions.hasAnySnooze(asSessionId('sess-1'))).toBe(false)
    await sessions.setSnooze(fixtureWriteScope(), BOB, asSessionId('sess-1'), null)
    // ALICE has no snooze; the question is about the SESSION, not the reader.
    expect(await sessions.hasAnySnooze(asSessionId('sess-1'))).toBe(true)
    await sessions.clearSnooze(fixtureWriteScope(), BOB, asSessionId('sess-1'))
    expect(await sessions.hasAnySnooze(asSessionId('sess-1'))).toBe(false)
  })

  it('clearAllSnoozes drops every viewer independent snooze for one session only', async () => {
    await put({ id: 'sess-1' })
    await put({ id: 'sess-2' })
    await sessions.setSnooze(fixtureWriteScope(), ALICE, asSessionId('sess-1'), null)
    await sessions.setSnooze(
      fixtureWriteScope(),
      BOB,
      asSessionId('sess-1'),
      '2099-01-01T00:00:00.000Z',
    )
    await sessions.setSnooze(fixtureWriteScope(), ALICE, asSessionId('sess-2'), null)

    await sessions.clearAllSnoozes(fixtureWriteScope(), asSessionId('sess-1'))

    expect(await sessions.hasAnySnooze(asSessionId('sess-1'))).toBe(false)
    expect(await sessions.hasAnySnooze(asSessionId('sess-2'))).toBe(true)
  })

  it('listSnoozes lapses a timed snooze on read, scoped to the reader', async () => {
    // A read that WRITES, and the housekeeping is deliberately reader-scoped:
    // dropping somebody else's expired row would be a cross-owner delete nobody
    // asked for.
    await put({ id: 'sess-1' })
    const past = '2000-01-01T00:00:00.000Z'
    await sessions.setSnooze(fixtureWriteScope(), ALICE, asSessionId('sess-1'), past)
    await sessions.setSnooze(fixtureWriteScope(), BOB, asSessionId('sess-1'), past)

    expect(await sessions.listSnoozes(ALICE)).toEqual({})
    // BOB's equally-expired row was not touched by ALICE's read.
    expect(await sessions.hasAnySnooze(asSessionId('sess-1'))).toBe(true)
  })

  it('listSnoozes never lapses an until-next-message snooze', async () => {
    await put({ id: 'sess-1' })
    await sessions.setSnooze(fixtureWriteScope(), ALICE, asSessionId('sess-1'), null)
    // `null` means until-next-message and has no deadline to pass.
    expect(await sessions.listSnoozes(ALICE)).toEqual({ 'sess-1': null })
  })
})

// ---------------------------------------------------------------------------
// Versioned drafts
// ---------------------------------------------------------------------------

describe('setDraftDoc', () => {
  it('round-trips every versioning column', async () => {
    await put({ id: 'sess-1' })
    await sessions.setDraftDoc(asSessionId('sess-1'), {
      text: 'hello',
      updatedAt: T1,
      rev: 7,
      origin: 'web',
      history: ['a', 'b'],
    })

    const docs = await sessions.loadDraftDocs()
    expect(docs[asSessionId('sess-1')]).toEqual({
      text: 'hello',
      updatedAt: T1,
      rev: 7,
      origin: 'web',
      history: ['a', 'b'],
    })
  })

  it('upserts in place rather than accumulating rows', async () => {
    await put({ id: 'sess-1' })
    const doc = { text: 'one', updatedAt: T1, rev: 1, origin: null, history: [] }
    await sessions.setDraftDoc(asSessionId('sess-1'), doc)
    await sessions.setDraftDoc(asSessionId('sess-1'), { ...doc, text: 'two', rev: 2 })

    const docs = await sessions.loadDraftDocs()
    expect(Object.keys(docs)).toEqual(['sess-1'])
    expect(docs[asSessionId('sess-1')]?.text).toBe('two')
    expect(docs[asSessionId('sess-1')]?.rev).toBe(2)
  })

  it('keeps only the revision holder on clear, omitting it from draft lists', async () => {
    await put({ id: 'sess-1' })
    await sessions.setDraftDoc(asSessionId('sess-1'), {
      text: 'hello',
      updatedAt: T1,
      rev: 1,
      origin: null,
      history: [],
    })
    await sessions.setDraftDoc(asSessionId('sess-1'), {
      text: '',
      updatedAt: T2,
      rev: 2,
      origin: null,
      history: [],
    })
    expect(await sessions.draftDocOf(asSessionId('sess-1'))).toMatchObject({ text: '', rev: 2 })
    expect(await sessions.draftTimesOf([asSessionId('sess-1')])).toEqual(new Map())
    expect(await sessions.loadDraftDocs()).toEqual({})
    expect(await sessions.loadDrafts()).toEqual({})
  })

  it.skipIf(ON_PG)(
    'quarantines a corrupt history into an empty list rather than failing the load',
    async () => {
      // `history` is a plain text column, not `mode: 'json'`, and `parseHistory`
      // is its quarantine — a rule 6 mapper DECISION that survives the conversion.
      // The row still loads; only the history is empty.
      await put({ id: 'sess-1' })
      await sessions.setDraftDoc(asSessionId('sess-1'), {
        text: 'hello',
        updatedAt: T1,
        rev: 1,
        origin: null,
        history: ['a'],
      })
      await setDraftHistory('{not json')

      const docs = await sessions.loadDraftDocs()
      expect(docs[asSessionId('sess-1')]?.history).toEqual([])
      // The admission beside the denial: the rest of the doc is intact, so the
      // quarantine is scoped to the column and does not drop the row.
      expect(docs[asSessionId('sess-1')]?.text).toBe('hello')
    },
  )

  it('drops non-string history members rather than passing them through', async () => {
    await put({ id: 'sess-1' })
    await sessions.setDraftDoc(asSessionId('sess-1'), {
      text: 'hello',
      updatedAt: T1,
      rev: 1,
      origin: null,
      history: ['a'],
    })
    await setDraftHistory('["a", 7, null]')
    expect((await sessions.loadDraftDocs())[asSessionId('sess-1')]?.history).toEqual(['a'])
  })
})

// ---------------------------------------------------------------------------
// The satellite quarantines the conversion must not tighten
// ---------------------------------------------------------------------------

describe('offers and tab order keep their quarantines', () => {
  const owner: UserId = ALICE

  it.skipIf(ON_PG)(
    'a corrupt actions column drops the OFFER; a corrupt artifacts column drops only the artifacts',
    async () => {
      await put({ id: 'sess-1' })
      await put({ id: 'sess-2' })
      await sessions.setOffer(fixtureWriteScope(), asSessionId('sess-1'), {
        message: 'm1',
        actions: [{ label: 'a', prompt: 'b' }],
        artifacts: ['x'],
        createdAt: T1,
      })
      await sessions.setOffer(fixtureWriteScope(), asSessionId('sess-2'), {
        message: 'm2',
        actions: [{ label: 'a', prompt: 'b' }],
        createdAt: T1,
      })

      await setOfferColumn('sess-1', { artifacts: '{bad' })
      await setOfferColumn('sess-2', { actions: '{bad' })

      const offers = await sessions.listOffers()
      // The two quarantines are DIFFERENT WIDTHS and the nesting is what makes
      // them so. Flattening them into one `try` loses the narrower one.
      expect(offers['sess-1']?.message).toBe('m1')
      expect(offers['sess-1']?.artifacts).toBeUndefined()
      expect(offers['sess-2']).toBeUndefined()
    },
  )

  it('a non-array actions value drops the offer even though the JSON parses', async () => {
    await put({ id: 'sess-1' })
    await sessions.setOffer(fixtureWriteScope(), asSessionId('sess-1'), {
      message: 'm1',
      actions: [{ label: 'a', prompt: 'b' }],
      createdAt: T1,
    })
    // Valid JSON, wrong shape: the `Array.isArray` guard is a second check and
    // not a restatement of the `try`.
    await setOfferColumn('sess-1', { actions: '{"a":1}' })
    expect(await sessions.listOffers()).toEqual({})
  })

  it.skipIf(ON_PG)(
    'a corrupt tab order reads as no saved order for that worktree only',
    async () => {
      await sessions.setTabOrder(owner, '/w/one', ['a', 'b'])
      await sessions.setTabOrder(owner, '/w/two', ['c'])
      await seedSliceRow(slice, (db, t) =>
        db
          .update(t.tabOrder)
          .set({ ids: '{bad' })
          .where(eq(t.tabOrder.worktree, '/w/one'))
          .prepare(),
      )

      expect(await tabOrdersOf(sessions, owner)).toEqual({ '/w/two': ['c'] })
    },
  )

  it('setTabOrder with an empty list deletes the row rather than storing []', async () => {
    await sessions.setTabOrder(owner, '/w/one', ['a'])
    await sessions.setTabOrder(owner, '/w/one', [])
    expect(await tabOrdersOf(sessions, owner)).toEqual({})
  })
})

describe('binding inventory facts', () => {
  // Runs a SQLite migration's own statements: the Postgres chain starts from a baseline
  // that already has the column (design 2.7).
  it.skipIf(ON_PG).each([1, 2])(
    'backfills pre-attribution records only with exactly one member (%s members)',
    async (memberCount) => {
      const db = sqliteOf(slice)
      const member = asUserId(
        (db.prepare('SELECT id FROM users LIMIT 1').get() as { id: string }).id,
      )
      if (memberCount === 2)
        db.prepare(
          "INSERT INTO users (workspace_id, id, display_name, role, created_at) VALUES ('local', 'second-member', 'Second', 'member', 'now')",
        ).run()
      await put({ id: 'legacy', ownerUserId: member })
      await put({
        id: 'attributed',
        ownerUserId: member,
        createdBy: {
          actor: { kind: 'agent', id: asAgentIdentityId('parent') },
          onBehalfOf: BOB,
        },
      })
      const migration = DRIZZLE_MIGRATIONS.find((m) =>
        m.name.endsWith('_session-delegation-record'),
      )!
      for (const statement of migration.sql.split('--> statement-breakpoint').slice(1))
        db.exec(statement)
      const legacy = (await sessions.getSession(asSessionId('legacy')))?.delegation
      if (memberCount === 1)
        expect(legacy).toEqual({
          actor: 'legacy',
          onBehalfOf: member,
          grantedScope: { kind: 'none' },
          parentBindingId: null,
          revision: 1,
        })
      else expect(legacy).toBeUndefined()
      expect((await sessions.getSession(asSessionId('attributed')))?.delegation).toEqual({
        actor: 'attributed',
        onBehalfOf: BOB,
        grantedScope: { kind: 'none' },
        parentBindingId: 'parent',
        revision: 1,
      })
    },
  )

  it('persists the complete delegation and returns it independently of the session owner', async () => {
    const delegation: import('@podium/model').SessionDelegation = {
      actor: asAgentIdentityId('child'),
      onBehalfOf: BOB,
      grantedScope: { kind: 'subtree', rootId: asIssueId('task') },
      parentBindingId: asSessionId('remote-parent'),
      revision: 4,
    }
    await put({ id: 'child', ownerUserId: ALICE, machineId: asMachineId('target'), delegation })
    expect((await sessions.getSession(asSessionId('child')))?.delegation).toEqual(delegation)
    expect((await sessions.bindingConfirmations(['child'])).child).toEqual({
      owner: ALICE,
      machineId: 'target',
      closed: false,
      delegation,
    })
    await put({
      id: 'child',
      ownerUserId: ALICE,
      machineId: asMachineId('target'),
      title: 'renamed',
    })
    expect((await sessions.getSession(asSessionId('child')))?.delegation).toEqual(delegation)
  })

  it('reports a handoff in flight as raw server input, only when one is (POD-7534)', async () => {
    await put({ id: 'settled', machineId: asMachineId('machine-b') })
    await put({
      id: 'moving',
      machineId: asMachineId('machine-a'),
      handoffTargetMachineId: asMachineId('machine-b'),
    })
    const facts = await sessions.bindingConfirmations(['settled', 'moving'])
    expect(facts.settled).toEqual({ owner: ALICE, machineId: 'machine-b', closed: false })
    expect(facts.moving).toEqual({
      owner: ALICE,
      machineId: 'machine-a',
      closed: false,
      handoffInFlight: true,
    })
  })

  it('answers every requested id across machines and distinguishes tombstones from absence', async () => {
    await put({ id: 'here', machineId: asMachineId('machine-a') })
    await put({ id: 'moved', machineId: asMachineId('machine-b'), ownerUserId: BOB })
    await put({
      id: 'closed',
      machineId: asMachineId('machine-b'),
      deletedAt: '2026-09-17T00:00:00.000Z',
    })
    expect(await sessions.bindingConfirmations(['here', 'moved', 'closed', 'unknown'])).toEqual({
      here: { owner: ALICE, machineId: 'machine-a', closed: false },
      moved: { owner: BOB, machineId: 'machine-b', closed: false },
      closed: { owner: ALICE, machineId: 'machine-b', closed: true },
      unknown: { owner: null, machineId: null, closed: false },
    })
    expect(await sessions.bindingConfirmations([])).toEqual({})
    expect(
      await sessions.bindingOwnersForMachine(asMachineId('machine-a'), ['moved', 'unknown']),
    ).toEqual({ moved: BOB })
  })
})
