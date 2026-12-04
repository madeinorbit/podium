/**
 * THE MEMORY SECTION FOR A SESSION, ON A REAL STORE (POD-7747, person memory
 * design §7.1, D2), on the run's engine: whose memory a session gets, the phase 1
 * gate, the person's switch, a teammate's shared memory, and the statement count
 * of building the section.
 */

import {
  asSessionId,
  asUserId,
  DAY_MS,
  memoryTokensOf,
  type SessionId,
  type UserId,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MEMORY_IN_EVERY_SESSION,
  MEMORY_SECTION_HEADER,
  MemoryPrompt,
  type MemoryPromptSettings,
} from '../modules/person-memory/prompt'
import { PersonMemoryService } from '../modules/person-memory/service'
import { memorySettingsOf } from '../modules/person-memory/settings'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { expectConstantStatements, type StatementPin } from '../test-support/statement-count'
import type { SessionRow } from './types'

const START = Date.parse('2026-12-01T00:00:00.000Z')
const ALICE = asUserId('user:alice')
const BOB = asUserId('user:bob')
const WORK = asSessionId('sess-work')
const BOT = asSessionId('sess-bot')
const BOBS_BOT = asSessionId('sess-bob-bot')
const ORPHAN_BOT = asSessionId('sess-orphan')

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
  readonly prompt: MemoryPrompt
  /** The switch each person has; absent reads the store's preference row. */
  readonly switches: Map<UserId, MemoryPromptSettings>
}

async function fixture(): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  const sessions = new Map<SessionId, SessionRow>([
    [WORK, sessionRow(WORK, ALICE)],
    [BOT, sessionRow(BOT, ALICE, true)],
    // Bob's Concertmaster, as on Alice's issue: it works for Bob all the same.
    [BOBS_BOT, sessionRow(BOBS_BOT, BOB, true)],
    [ORPHAN_BOT, sessionRow(ORPHAN_BOT, undefined, true)],
  ])
  const memory = new PersonMemoryService({
    facts: store.personMemory,
    sessions: { loadSession: async (id) => sessions.get(id) },
    now: () => START,
  })
  const switches = new Map<UserId, MemoryPromptSettings>()
  const prompt = new MemoryPrompt({
    memory,
    isConcertmaster: async (id) => sessions.get(id)?.concertmaster === true,
    settings: async (owner) =>
      switches.get(owner) ?? (await memorySettingsOf(store.settings, owner)),
  })
  return { store, memory, prompt, switches }
}

const person = (userId: UserId) => ({ kind: 'person', userId }) as const
const at = (sessionId: SessionId) => ({ kind: 'session', sessionId }) as const

let f: Fixture
beforeEach(async () => {
  f = await fixture()
})
afterEach(async () => {
  await f.store.close()
})

describe('whose memory a session gets', () => {
  it("gets its own person's facts and its own bot's, never another person's", async () => {
    await f.memory.write(person(ALICE), { text: 'Alice works late evenings.', said: true })
    await f.memory.write(at(BOT), { text: 'As this bot: reports on Fridays.', tier: 'profile' })
    await f.memory.write(person(BOB), { text: 'Bob prefers rebases.', tier: 'profile' })

    const alices = await f.prompt.forSession(BOT)
    expect(alices.startsWith(MEMORY_SECTION_HEADER)).toBe(true)
    expect(alices).toContain('(said) Alice works late evenings.')
    expect(alices).toContain('As this bot: reports on Fridays.')
    expect(alices).not.toContain('Bob prefers rebases.')

    const bobs = await f.prompt.forSession(BOBS_BOT)
    expect(bobs).toContain('Bob prefers rebases.')
    expect(bobs).not.toContain('Alice')
    expect(bobs).not.toContain('reports on Fridays')
  })

  it('gives nothing to a session that works for no person', async () => {
    await f.memory.write(person(ALICE), { text: 'Alice works late evenings.' })
    expect(await f.prompt.forSession(ORPHAN_BOT)).toBe('')
    expect(await f.prompt.forMarkedSession(ORPHAN_BOT)).toBe('')
    expect(await f.prompt.forPersonOf(ORPHAN_BOT)).toBe('')
  })

  it('gives nothing to a session that is not a Concertmaster in phase 1 (D2)', async () => {
    expect(MEMORY_IN_EVERY_SESSION).toBe(false)
    await f.memory.write(person(ALICE), { text: 'Alice works late evenings.', tier: 'profile' })
    expect(await f.prompt.forSession(WORK)).toBe('')
    expect(await f.prompt.forSession(BOT)).toContain('Alice works late evenings.')
  })

  it('gives nothing, not even the header, without facts or with memory switched off', async () => {
    expect(await f.prompt.forSession(BOT)).toBe('')
    await f.memory.write(person(ALICE), { text: 'Alice works late evenings.' })
    expect(await f.prompt.forSession(BOT)).not.toBe('')
    f.switches.set(ALICE, { enabled: false })
    expect(await f.prompt.forSession(BOT)).toBe('')
    expect(await f.prompt.forMarkedSession(BOT)).toBe('')
    expect(await f.prompt.forPersonOf(BOT)).toBe('')
  })

  it("reads the person's own preference rows: switched off there, no section", async () => {
    await f.memory.write(person(ALICE), { text: 'Alice works late evenings.' })
    const when = '2026-12-01T00:00:00.000Z'
    await f.store.settings.userPreferences.set(ALICE, 'memory.budgetTokens', 1_200, when)
    expect(await memorySettingsOf(f.store.settings, ALICE)).toEqual({
      enabled: true,
      budgetTokens: 1_200,
    })
    expect(await f.prompt.forSession(BOT)).toContain('Alice works late evenings.')
    await f.store.settings.userPreferences.set(ALICE, 'memory.enabled', false, when)
    expect(await memorySettingsOf(f.store.settings, ALICE)).toEqual({
      enabled: false,
      budgetTokens: 1_200,
    })
    expect(await f.prompt.forSession(BOT)).toBe('')
    // Bob's own switch is his: Alice's never reaches him.
    expect((await memorySettingsOf(f.store.settings, BOB)).enabled).toBe(true)
  })

  it("follows the person's own budget row", async () => {
    for (let i = 0; i < 60; i++) {
      await f.memory.write(person(ALICE), {
        text: `Recent fact ${i} about the person, in a sentence of some length.`,
      })
    }
    const fallback = await f.prompt.forSession(BOT)
    expect(memoryTokensOf(fallback)).toBeGreaterThan(300)
    await f.store.settings.userPreferences.set(
      ALICE,
      'memory.budgetTokens',
      300,
      '2026-12-01T00:00:00.000Z',
    )
    const small = await f.prompt.forSession(BOT)
    expect(small).not.toBe('')
    expect(memoryTokensOf(small)).toBeLessThanOrEqual(300)
    expect(small.length).toBeLessThan(fallback.length)
  })

  it("follows the person's budget", async () => {
    for (let i = 0; i < 60; i++) {
      await f.memory.write(person(ALICE), {
        text: `Recent fact ${i} about the person, in a sentence of some length.`,
      })
    }
    const fallback = await f.prompt.forSession(BOT)
    f.switches.set(ALICE, { enabled: true, budgetTokens: 1_500 })
    const larger = await f.prompt.forSession(BOT)
    expect(larger.length).toBeGreaterThan(fallback.length)
    expect(fallback).toMatch(/\n\d+ older facts not shown/)
  })

  it("gives a new teammate its creator's person's shared memory, not the creator's own", async () => {
    await f.memory.write(person(ALICE), { text: 'Alice works late evenings.' })
    await f.memory.write(at(BOT), { text: 'As this bot: reports on Fridays.' })
    const shared = await f.prompt.forPersonOf(BOT)
    expect(shared).toContain('Alice works late evenings.')
    expect(shared).not.toContain('reports on Fridays')
  })
})

describe('building the section', () => {
  async function seed(fx: Fixture, n: number, key: { scope: string; botId: string }) {
    const text = `Fact ${n} about topic ${key.scope}.`
    const profile = n % 4 === 0
    await fx.store.personMemory.write(
      async () =>
        await fx.store.personMemory.insertFact({
          id: `m${key.scope}${n}`,
          ownerUserId: ALICE,
          scope: key.scope,
          botId: key.botId,
          tier: profile ? 'profile' : 'log',
          text,
          normalized: text.toLowerCase(),
          saidByPerson: n % 3 === 0,
          learnedBySessionId: WORK,
          learnedByName: n % 2 === 0 ? 'Concertmaster' : 'Release bot',
          createdAt: new Date(START - n * DAY_MS).toISOString(),
          halfLifeMs: profile ? null : 60 * DAY_MS,
          reinforcedAtMs: START - n * 1000,
          fadesAtMs: profile ? null : START - n * 1000 + 180 * DAY_MS,
          pinned: false,
        }),
    )
  }

  it('costs a constant number of statements (5 and 200 facts)', async () => {
    const pin: StatementPin<Fixture> = {
      name: 'memory section of the prompt',
      setup: async (size) => {
        const fx = await fixture()
        for (let i = 0; i < size; i++) {
          await seed(fx, i, { scope: 'user', botId: '' })
          await seed(fx, i, { scope: 'agent', botId: BOT })
        }
        return fx
      },
      target: (fx) => fx.store,
      run: async (fx) => await fx.prompt.forSession(BOT),
      check: (result) => {
        expect(String(result).startsWith(MEMORY_SECTION_HEADER)).toBe(true)
      },
      teardown: async (fx) => await fx.store.close(),
    }
    // One indexed read per scope (the session is a fixture map here), then the
    // person's memory preference: their own row, and the instance value it falls
    // back to while they have none.
    await expectConstantStatements(pin, 4)
  })
})
