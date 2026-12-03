/**
 * PERSON MEMORY ON A REAL STORE (POD-7745, person memory design §5–§9, §11), on
 * the run's engine (SQLite, and Postgres on the store-pg leg): dedup and
 * reinforcement, the worked example of §6.4, corrections and history, forget,
 * recall, the section read, the limits, who reaches what, and member removal.
 */

import { asSessionId, asUserId, DAY_MS, type SessionId, type UserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryRefusal, PersonMemoryService } from '../modules/person-memory/service'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { expectConstantStatements, type StatementPin } from '../test-support/statement-count'
import type { SessionRow } from './types'

const START = Date.parse('2026-12-01T00:00:00.000Z')
const ALICE = asUserId('user:alice')
const BOB = asUserId('user:bob')
const WORK = asSessionId('sess-work')
const BOT = asSessionId('sess-bot')
const OTHER_BOT = asSessionId('sess-bot-2')
const BOBS = asSessionId('sess-bob')
const ORPHAN = asSessionId('sess-orphan')

const sessionRow = (id: SessionId, owner: UserId | undefined, bot = false): SessionRow =>
  ({
    id,
    title: `title of ${id}`,
    ...(owner === undefined ? {} : { ownerUserId: owner }),
    ...(bot ? { concertmaster: true, name: `Bot ${id}` } : {}),
  }) as unknown as SessionRow

interface Fixture {
  readonly store: SessionStore
  readonly memory: PersonMemoryService
  readonly clock: { now: number }
}

async function fixture(): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  const sessions = new Map<SessionId, SessionRow>([
    [WORK, sessionRow(WORK, ALICE)],
    [BOT, sessionRow(BOT, ALICE, true)],
    [OTHER_BOT, sessionRow(OTHER_BOT, ALICE, true)],
    [BOBS, sessionRow(BOBS, BOB)],
    [ORPHAN, sessionRow(ORPHAN, undefined)],
  ])
  const clock = { now: START }
  const memory = new PersonMemoryService({
    facts: store.personMemory,
    sessions: { loadSession: async (id) => sessions.get(id) },
    now: () => clock.now,
  })
  return { store, memory, clock }
}

const at = (sessionId: SessionId) => ({ kind: 'session', sessionId }) as const
const person = (userId: UserId) => ({ kind: 'person', userId }) as const
const days = (ms: number | null) => (ms === null ? null : ms / DAY_MS)

async function refusal(work: Promise<unknown>): Promise<MemoryRefusal> {
  try {
    await work
  } catch (error) {
    if (error instanceof MemoryRefusal) return error
    throw error
  }
  throw new Error('expected a refusal')
}

let f: Fixture
beforeEach(async () => {
  f = await fixture()
})
afterEach(async () => {
  await f.store.close()
})

describe('write (§8.2)', () => {
  it('saves a fact with its evidence, and a duplicate reinforces it instead', async () => {
    const first = await f.memory.write(at(WORK), { text: 'Prefers squash merges.' })
    expect(first.outcome).toBe('saved')
    expect(first.fact).toMatchObject({
      ownerUserId: ALICE,
      scope: 'user',
      botId: '',
      tier: 'log',
      saidByPerson: false,
      learnedBySessionId: WORK,
      reinforcedAtMs: START,
    })
    expect(first.fact.id).toMatch(/^m[a-z2-9]{6}$/)
    expect(days(first.fact.halfLifeMs)).toBe(60)
    expect(days(first.fact.fadesAtMs! - START)).toBe(180)

    f.clock.now = START + DAY_MS
    // Case, spaces and punctuation folded: the same fact.
    const again = await f.memory.write(at(WORK), { text: '  prefers SQUASH merges ' })
    expect(again.outcome).toBe('reinforced')
    expect(again.fact.id).toBe(first.fact.id)
    expect(again.fact.reinforcedAtMs).toBe(START + DAY_MS)
    expect(again.fact.halfLifeMs!).toBeGreaterThan(first.fact.halfLifeMs!)
    expect(await f.store.personMemory.writesOfSessionSince(WORK, 0)).toBe(2)
    expect(
      await f.store.personMemory.factsWithNormalized(ALICE, 'prefers squash merges'),
    ).toHaveLength(1)
  })

  it('reproduces the worked example of §6.4', async () => {
    const log = await f.memory.write(at(WORK), { text: 'Ships on Fridays.' })
    f.clock.now = START + 30 * DAY_MS
    const day30 = await f.memory.write(at(WORK), { text: 'Ships on Fridays.' })
    expect(days(day30.fact.halfLifeMs)).toBeCloseTo(95.1, 1)
    f.clock.now = START + 100 * DAY_MS
    const day100 = await f.memory.write(at(WORK), { text: 'Ships on Fridays.' })
    expect(day100.fact.id).toBe(log.fact.id)
    expect(days(day100.fact.halfLifeMs)).toBeCloseTo(171.2, 1)
    // It fades three half-lives after its last write: around day 613.
    expect(days(day100.fact.fadesAtMs! - START)!).toBeCloseTo(613.5, 0)

    f.clock.now = START
    const note = await f.memory.write(at(WORK), {
      text: 'Is debugging the cache today.',
      tier: 'note',
    })
    expect(days(note.fact.fadesAtMs! - START)).toBe(21)
  })

  it('caps the half-life at two years', async () => {
    const fact = await f.memory.write(at(WORK), { text: 'Writes in British English.' })
    let current = fact.fact
    for (let day = 400; day <= 4000; day += 400) {
      f.clock.now = START + day * DAY_MS
      current = (await f.memory.write(at(WORK), { text: 'Writes in British English.' })).fact
    }
    expect(days(current.halfLifeMs)).toBe(730)
  })

  it('a profile fact never fades', async () => {
    const fact = await f.memory.write(at(WORK), { text: 'Lives in Berlin.', tier: 'profile' })
    expect(fact.fact.halfLifeMs).toBeNull()
    expect(fact.fact.fadesAtMs).toBeNull()
  })

  it('lists close matches of a new fact', async () => {
    const old = await f.memory.write(at(WORK), { text: 'Deploys the staging cluster on Mondays.' })
    const next = await f.memory.write(at(WORK), {
      text: 'Deploys the staging cluster on Tuesdays.',
    })
    expect(next.closeMatches.map((fact) => fact.id)).toContain(old.fact.id)
  })
})

describe('corrections (G3)', () => {
  it('replaces keeps the old fact as history', async () => {
    const old = await f.memory.write(at(WORK), { text: 'Uses vim.' })
    f.clock.now = START + DAY_MS
    const next = await f.memory.write(at(WORK), { text: 'Uses helix.', replaces: old.fact.id })
    expect(next.replaced).toMatchObject({ id: old.fact.id, replacedBy: next.fact.id })
    expect(next.replaced!.validUntil).not.toBeNull()
    const kept = await f.store.personMemory.fact(old.fact.id)
    expect(kept?.replacedBy).toBe(next.fact.id)
    // A second correction of the same fact finds no current fact.
    const again = await refusal(
      f.memory.write(at(WORK), { text: 'Uses emacs.', replaces: old.fact.id }),
    )
    expect(again.kind).toBe('target-not-found')
  })

  it('names the fact it corrects by its exact text too', async () => {
    const old = await f.memory.write(at(WORK), { text: 'Works from Lisbon.' })
    const next = await f.memory.write(at(WORK), {
      text: 'Works from Porto.',
      replaces: 'Works from Lisbon.',
    })
    expect(next.replaced?.id).toBe(old.fact.id)
  })

  it('an inferred fact may not replace one the person said', async () => {
    const said = await f.memory.write(at(WORK), { text: 'Is vegetarian.', said: true })
    const refused = await refusal(
      f.memory.write(at(WORK), { text: 'Eats fish.', replaces: said.fact.id }),
    )
    expect(refused.kind).toBe('invalid')
    expect(refused.message).toContain(said.fact.id)
    // The person may correct it.
    const corrected = await f.memory.write(at(WORK), {
      text: 'Is pescetarian.',
      replaces: said.fact.id,
      said: true,
    })
    expect(corrected.replaced?.id).toBe(said.fact.id)
  })
})

describe('forget', () => {
  it('deletes the fact, its evidence and its search entry together', async () => {
    const fact = await f.memory.write(at(WORK), { text: 'Owns a gecko named Pixel.' })
    await f.memory.write(at(WORK), { text: 'Owns a gecko named Pixel.' })
    expect(await f.memory.recall(at(WORK), { query: 'gecko' })).toHaveLength(1)
    const forgotten = await f.memory.forget(at(WORK), 'Owns a gecko named Pixel.')
    expect(forgotten.id).toBe(fact.fact.id)
    expect(await f.store.personMemory.fact(fact.fact.id)).toBeUndefined()
    expect(await f.store.personMemory.writesOfSessionSince(WORK, 0)).toBe(0)
    expect(await f.memory.recall(at(WORK), { query: 'gecko' })).toEqual([])
    expect(await f.memory.recall(at(WORK), { query: 'gecko', all: true })).toEqual([])
    expect((await refusal(f.memory.forget(at(WORK), fact.fact.id))).kind).toBe('target-not-found')
  })
})

describe('recall (§7.2)', () => {
  it('ranks full-text matches first, then fills with substring matches', async () => {
    const pnpm = await f.memory.write(at(WORK), { text: 'Prefers pnpm over npm.' })
    const yarn = await f.memory.write(at(WORK), { text: 'Dislikes yarnberry setups.' })
    const hits = await f.memory.recall(at(WORK), { query: 'pnpm' })
    expect(hits.map((hit) => hit.fact.id)).toEqual([pnpm.fact.id])
    // Inside a word: the substring fallback finds it.
    const inside = await f.memory.recall(at(WORK), { query: 'berry' })
    expect(inside.map((hit) => hit.fact.id)).toEqual([yarn.fact.id])
    expect(inside[0]).toMatchObject({ label: null })
    expect(inside[0]!.fact.createdAt).toBeTruthy()
    expect(inside[0]!.fact.tier).toBe('log')
    expect(inside[0]!.fact.learnedByName).toBe(`title of ${WORK}`)
  })

  it('never reinforces', async () => {
    const fact = await f.memory.write(at(WORK), { text: 'Reviews code in the morning.' })
    f.clock.now = START + 10 * DAY_MS
    await f.memory.recall(at(WORK), { query: 'morning' })
    expect((await f.store.personMemory.fact(fact.fact.id))?.reinforcedAtMs).toBe(START)
  })

  it('holds its limit: 20 by default, 50 at most', async () => {
    for (let i = 0; i < 55; i++) await f.store.personMemory.write(async () => await seedFact(f, i))
    expect(await f.memory.recall(person(ALICE), { query: 'topic' })).toHaveLength(20)
    expect(await f.memory.recall(person(ALICE), { query: 'topic', limit: 500 })).toHaveLength(50)
    expect(await f.memory.recall(person(ALICE), { query: 'topic', limit: 3 })).toHaveLength(3)
  })

  it('leaves faded facts and history out, and labels them with all', async () => {
    const note = await f.memory.write(at(WORK), { text: 'Is on call this week.', tier: 'note' })
    const old = await f.memory.write(at(WORK), { text: 'Team call at nine.' })
    const next = await f.memory.write(at(WORK), {
      text: 'Team call at ten.',
      replaces: old.fact.id,
    })
    f.clock.now = START + 22 * DAY_MS
    expect((await f.memory.recall(at(WORK), { query: 'call' })).map((hit) => hit.fact.id)).toEqual([
      next.fact.id,
    ])
    const all = await f.memory.recall(at(WORK), { query: 'call', all: true })
    const labels = Object.fromEntries(all.map((hit) => [hit.fact.id, hit.label]))
    expect(labels).toEqual({
      [note.fact.id]: 'faded',
      [old.fact.id]: 'history',
      [next.fact.id]: null,
    })
  })

  it('keeps scopes apart: agent, user and all', async () => {
    const own = await f.memory.write(at(BOT), { text: 'Asked the bot for terse summaries.' })
    const shared = await f.memory.write(at(WORK), { text: 'Wants summaries in German.' })
    expect(own.fact).toMatchObject({ scope: 'agent', botId: BOT })
    const ids = async (actor: Parameters<PersonMemoryService['recall']>[0], scope?: string) =>
      (await f.memory.recall(actor, { query: 'summaries', ...(scope ? { scope } : {}) }))
        .map((hit) => hit.fact.id)
        .sort()
    expect(await ids(at(BOT))).toEqual([own.fact.id, shared.fact.id].sort())
    expect(await ids(at(BOT), 'agent')).toEqual([own.fact.id])
    expect(await ids(at(BOT), 'user')).toEqual([shared.fact.id])
    // An ordinary session has no memory of its own, and no bot reads another's.
    expect(await ids(at(WORK))).toEqual([shared.fact.id])
    expect(await ids(at(WORK), 'agent')).toEqual([])
    expect(await ids(at(OTHER_BOT))).toEqual([shared.fact.id])
  })
})

describe('the section read (§7.1, §9.1)', () => {
  it('returns the profiles and the recent slice by retention, without faded facts', async () => {
    const shared = await f.memory.write(at(WORK), { text: 'Name is Alice.', tier: 'profile' })
    const own = await f.memory.write(at(BOT), {
      text: 'Likes the bot to sign off.',
      tier: 'profile',
    })
    const older = await f.memory.write(at(WORK), { text: 'Migrated the docs site.' })
    f.clock.now = START + 5 * DAY_MS
    const newer = await f.memory.write(at(BOT), { text: 'Planning a trip to Rome.', scope: 'user' })
    await f.memory.write(at(WORK), { text: 'Has a dentist appointment.', tier: 'note' })
    f.clock.now = START + 25 * DAY_MS
    const section = await f.memory.section(at(BOT))
    expect(section.botId).toBe(BOT)
    expect(section.botProfile.map((fact) => fact.id)).toEqual([own.fact.id])
    expect(section.sharedProfile.map((fact) => fact.id)).toEqual([shared.fact.id])
    expect(section.sharedProfile[0]!.retention).toBe(1)
    // The note, written on day 5, fades on day 26: still in on day 25.
    expect(section.recent.map((fact) => fact.text)).toEqual([
      'Planning a trip to Rome.',
      'Migrated the docs site.',
      'Has a dentist appointment.',
    ])
    expect(section.recent[0]!.id).toBe(newer.fact.id)
    expect(section.recent[1]!.id).toBe(older.fact.id)
    expect(section.recent[0]!.retention).toBeCloseTo(2 ** (-20 / 60), 6)

    f.clock.now = START + 27 * DAY_MS
    const later = await f.memory.section(at(WORK))
    expect(later.botProfile).toEqual([])
    expect(later.recent.map((fact) => fact.text)).toEqual([
      'Planning a trip to Rome.',
      'Migrated the docs site.',
    ])
  })

  it('costs a constant number of statements (5 and 200 facts)', async () => {
    const pin: StatementPin<Fixture> = {
      name: 'person memory section read',
      setup: async (size) => {
        const fx = await fixture()
        for (let i = 0; i < size; i++) {
          await fx.store.personMemory.write(async () => await seedFact(fx, i, i % 4 === 0))
          await fx.store.personMemory.write(
            async () => await seedFact(fx, i, false, { scope: 'agent', botId: BOT }),
          )
        }
        return fx
      },
      target: (fx) => fx.store,
      run: async (fx) => await fx.memory.section(at(BOT)),
      check: (result, _fx, size) => {
        const section = result as Awaited<ReturnType<PersonMemoryService['section']>>
        expect(
          section.recent.length + section.sharedProfile.length + section.botProfile.length,
        ).toBe(2 * size)
      },
      teardown: async (fx) => await fx.store.close(),
    }
    // The session read, then one indexed read per scope.
    await expectConstantStatements(pin, 2)
  })
})

describe('limits (§8.5)', () => {
  it('refuses a fact over about 300 characters', async () => {
    const refused = await refusal(f.memory.write(at(WORK), { text: 'x '.repeat(160) }))
    expect(refused.kind).toBe('invalid')
  })

  it('refuses a credential and points at the vault', async () => {
    for (const text of [
      'The deploy token is ghp_abcdefghijklmnopqrstuvwxyz0123',
      'Database password: hunter2hunter2',
      'Uses postgres://admin:s3cret@db.example.com/app',
    ]) {
      const refused = await refusal(f.memory.write(at(WORK), { text }))
      expect(refused.message).toContain('credential vault')
    }
    // Saying where a key is kept is fine.
    await f.memory.write(at(WORK), { text: 'Keeps the deploy key in the team vault.' })
  })

  it('allows about 30 writes per session per day', async () => {
    for (let i = 0; i < 30; i++) await f.memory.write(at(WORK), { text: `Fact number ${i} here.` })
    expect((await refusal(f.memory.write(at(WORK), { text: 'One too many.' }))).kind).toBe(
      'invalid',
    )
    // Another session, and the next day, write again.
    await f.memory.write(at(BOT), { text: 'From another session.' })
    f.clock.now = START + DAY_MS + 1
    await f.memory.write(at(WORK), { text: 'The next day.' })
  })

  it('refuses a profile write over the budget, with the profile', async () => {
    // 266 characters, 67 tokens: eleven fit the default 800, the twelfth does not.
    const long = (n: number) => `Profile fact ${n}: ${'word '.repeat(50).trim()}.`
    const kept: string[] = []
    for (let n = 0; n < 11; n++) {
      kept.push((await f.memory.write(at(WORK), { text: long(n), tier: 'profile' })).fact.id)
    }
    const refused = await refusal(f.memory.write(at(WORK), { text: long(11), tier: 'profile' }))
    expect(refused.kind).toBe('invalid')
    expect(refused.profile?.map((fact) => fact.id).sort()).toEqual(kept.sort())
    // The log takes it.
    await f.memory.write(at(WORK), { text: long(11) })
    // A bigger budget takes another into the profile.
    await f.memory.write(at(WORK), { text: long(12), tier: 'profile', budgetTokens: 1500 })
  })
})

describe('access (§11, D7)', () => {
  it('a session with no owner has no memory', async () => {
    expect((await refusal(f.memory.write(at(ORPHAN), { text: 'Anything.' }))).kind).toBe(
      'unauthorized',
    )
    expect((await refusal(f.memory.section(at(ORPHAN)))).kind).toBe('unauthorized')
  })

  it("no one reaches another person's facts", async () => {
    const alices = await f.memory.write(at(WORK), { text: 'Allergic to peanuts.', said: true })
    expect(await f.memory.recall(at(BOBS), { query: 'peanuts', all: true })).toEqual([])
    expect((await f.memory.section(at(BOBS))).recent).toEqual([])
    expect((await refusal(f.memory.forget(at(BOBS), alices.fact.id))).kind).toBe('target-not-found')
    expect((await refusal(f.memory.editText(BOB, alices.fact.id, 'Not allergic.'))).kind).toBe(
      'target-not-found',
    )
    expect((await refusal(f.memory.pin(BOB, alices.fact.id, true))).kind).toBe('target-not-found')
    // Bob writing the same words makes his own fact.
    const bobs = await f.memory.write(at(BOBS), { text: 'Allergic to peanuts.' })
    expect(bobs.outcome).toBe('saved')
    expect(bobs.fact.ownerUserId).toBe(BOB)
  })

  it("a bot's own facts are that bot's alone; the person reaches them all", async () => {
    const own = await f.memory.write(at(BOT), { text: 'Prefers the bot to use bullet lists.' })
    expect((await refusal(f.memory.forget(at(OTHER_BOT), own.fact.id))).kind).toBe(
      'target-not-found',
    )
    expect((await refusal(f.memory.forget(at(WORK), own.fact.id))).kind).toBe('target-not-found')
    expect((await refusal(f.memory.write(at(WORK), { text: 'Mine.', scope: 'agent' }))).kind).toBe(
      'invalid',
    )
    expect((await f.memory.forget(person(ALICE), own.fact.id)).id).toBe(own.fact.id)
  })

  it("removing a member deletes their memory and no one else's", async () => {
    await f.memory.write(at(WORK), { text: 'Commutes by bike.' })
    await f.memory.write(at(BOT), { text: 'Wants weekly digests.' })
    const bobs = await f.memory.write(at(BOBS), { text: 'Commutes by train.' })
    const member = (state: 'active' | 'removed', version: number) => ({
      memberId: ALICE,
      version,
      state,
      role: 'member' as const,
      accountId: 'acct-alice',
      profile: { name: 'Alice', image: null, email: 'person@example.com' },
      actor: { system: 'setup' } as const,
    })
    await f.store.users.memberRows.write(member('active', 1))
    await f.store.users.memberRows.write(member('removed', 2))
    expect(await f.memory.recall(person(ALICE), { query: 'commutes', all: true })).toEqual([])
    expect(await f.memory.recall(person(ALICE), { query: 'digests', all: true })).toEqual([])
    expect((await f.memory.recall(person(BOB), { query: 'commutes' }))[0]?.fact.id).toBe(
      bobs.fact.id,
    )
  })
})

describe('the Memory screen (§10)', () => {
  it('an edit makes the fact the person’s words; a pin moves it to the profile', async () => {
    const fact = await f.memory.write(at(WORK), { text: 'Works late on Thursdays.' })
    const edited = await f.memory.editText(ALICE, fact.fact.id, 'Works late on Wednesdays.')
    expect(edited).toMatchObject({ text: 'Works late on Wednesdays.', saidByPerson: true })
    expect((await f.memory.recall(person(ALICE), { query: 'wednesdays' }))[0]?.fact.id).toBe(
      fact.fact.id,
    )
    const pinned = await f.memory.pin(ALICE, fact.fact.id, true)
    expect(pinned).toMatchObject({
      tier: 'profile',
      pinned: true,
      halfLifeMs: null,
      fadesAtMs: null,
    })
    const unpinned = await f.memory.pin(ALICE, fact.fact.id, false)
    expect(unpinned).toMatchObject({ tier: 'log', pinned: false })
    expect(days(unpinned.halfLifeMs)).toBe(60)
  })
})

/** A fact written straight through the repository, for the larger fixtures. */
async function seedFact(
  fx: Fixture,
  n: number,
  profile = false,
  key: { scope: string; botId: string } = { scope: 'user', botId: '' },
): Promise<void> {
  const text = `Fact ${n} about topic ${key.scope}.`
  await fx.store.personMemory.insertFact({
    id: `m${key.scope}${n}`,
    ownerUserId: ALICE,
    scope: key.scope,
    botId: key.botId,
    tier: profile ? 'profile' : 'log',
    text,
    normalized: text.toLowerCase(),
    saidByPerson: false,
    learnedBySessionId: WORK,
    learnedByName: null,
    createdAt: new Date(START).toISOString(),
    halfLifeMs: profile ? null : 60 * DAY_MS,
    reinforcedAtMs: START - n * 1000,
    fadesAtMs: profile ? null : START - n * 1000 + 180 * DAY_MS,
    pinned: false,
  })
}
