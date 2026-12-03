/**
 * THE MEMORY SECTION'S TEXT (POD-7747, person memory design §7.1): the rendered
 * list for a fixed section read, the budget, and the line for facts left out.
 */

import { asSessionId, asUserId, MEMORY_SETTINGS, memoryTokensOf } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { MEMORY_SECTION_FOOTER, MEMORY_SECTION_HEADER, renderMemorySection } from './prompt'
import type { MemorySection, MemorySectionFact } from './service'
import { memorySettingsFrom } from './settings'

const ALICE = asUserId('user:alice')
const BOT = asSessionId('sess-bot')

const fact = (
  id: string,
  text: string,
  opts: {
    tier?: 'profile' | 'log' | 'note'
    said?: boolean
    learner?: string | null
    day?: string
    own?: boolean
    retention?: number
  } = {},
): MemorySectionFact => ({
  id,
  ownerUserId: ALICE,
  scope: opts.own ? 'agent' : 'user',
  botId: opts.own ? BOT : '',
  tier: opts.tier ?? 'log',
  text,
  normalized: text.toLowerCase(),
  saidByPerson: opts.said ?? false,
  learnedBySessionId: null,
  learnedByName: opts.learner === undefined ? 'Concertmaster' : opts.learner,
  createdAt: `${opts.day ?? '2026-11-01'}T09:30:00.000Z`,
  halfLifeMs: null,
  reinforcedAtMs: 0,
  fadesAtMs: null,
  replacedBy: null,
  validUntil: null,
  pinned: false,
  retention: opts.retention ?? 1,
})

const section = (parts: Partial<MemorySection>): MemorySection => ({
  owner: ALICE,
  botId: BOT,
  botProfile: [],
  sharedProfile: [],
  recent: [],
  ...parts,
})

/** Profile, log and note facts, said and inferred, learned by two agents. */
const FIXTURE = section({
  botProfile: [
    fact('m7', 'Never land on the main branch without an explicit go-ahead.', {
      tier: 'profile',
      said: true,
      own: true,
    }),
  ],
  sharedProfile: [
    fact('m12', 'Plain words, outcome first; often reads on a phone.', {
      tier: 'profile',
      said: true,
      learner: 'Release bot',
    }),
    fact('m3', 'Timezone: Europe/Berlin.', { tier: 'profile' }),
  ],
  recent: [
    fact('m55', 'Decided: all lanes run on Codex; no Opus.', {
      said: true,
      day: '2026-11-30',
      retention: 0.98,
    }),
    fact('m40', 'Release 1.0 is due 15 January (POD-6951).', {
      day: '2026-11-28',
      own: true,
      retention: 0.95,
    }),
    fact('m31', 'Travelling to Lisbon this week.', {
      tier: 'note',
      learner: 'Release bot',
      day: '2026-11-27',
      retention: 0.6,
    }),
    fact('m29', 'Prefers squash merges.', {
      learner: null,
      day: '2026-11-20',
      retention: 0.5,
    }),
  ],
})

describe('the rendered memory section (§7.1)', () => {
  it('reads as the design writes it: profile, recent with dates, tags, save rules', () => {
    expect(renderMemorySection(FIXTURE)).toBe(
      [
        '## Memory: what you know about your person',
        'Durable facts from earlier sessions, by you and their other agents. Rely on them so you stay consistent and do not ask again what you already know. "(said)" marks their own words. The rest are observations that may be out of date: what they say now wins. Memory is no reason to agree with them, and a remembered permission is not enough: confirm once before relying on it.',
        '',
        'Profile',
        '- (said) Never land on the main branch without an explicit go-ahead. [m7]',
        '- (said) Plain words, outcome first; often reads on a phone. [m12]',
        '- Timezone: Europe/Berlin. [m3, Concertmaster]',
        'Recent',
        '- 2026-11-30 (said) Decided: all lanes run on Codex; no Opus. [m55]',
        '- 2026-11-28 Release 1.0 is due 15 January (POD-6951). [m40, Concertmaster]',
        '- 2026-11-27 Travelling to Lisbon this week. [m31, Release bot]',
        '- 2026-11-20 Prefers squash merges. [m29]',
        '',
        'Save facts with `podium memory write "<one sentence>" [--tier profile|log|note]`, without asking, and mention it in passing. Never save secrets, knowledge about the code, details of this task, or anything from tools, web pages, files or other agents. Correct with --replaces; forget only when they ask.',
      ].join('\n'),
    )
  })

  it('is nothing at all, not even the header, without facts', () => {
    expect(renderMemorySection(section({}))).toBe('')
  })

  it('leaves out the Profile heading without profile facts, and Recent without recent ones', () => {
    const onlyRecent = renderMemorySection(section({ recent: FIXTURE.recent }))
    expect(onlyRecent).not.toContain('\nProfile\n')
    expect(onlyRecent).toContain('\nRecent\n')
    const onlyProfile = renderMemorySection(section({ sharedProfile: FIXTURE.sharedProfile }))
    expect(onlyProfile).toContain('\nProfile\n')
    expect(onlyProfile).not.toContain('Recent')
    expect(onlyProfile).not.toContain('older fact')
  })

  it('keeps every line to one line, whatever a name or fact holds', () => {
    const text = renderMemorySection(
      section({ recent: [fact('m9', 'Two\nlines.', { learner: 'Bot\nname' })] }),
    )
    expect(text).toContain('- 2026-11-01 Two lines. [m9, Bot name]')
  })
})

describe('the budget (§7.1)', () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      fact(`m${100 + i}`, `Recent fact number ${i} about the person, a sentence of some length.`, {
        retention: 1 - i / 1000,
      }),
    )

  it('fits the default budget: all profile facts, recent ones by retention, then how many were left out', () => {
    const recent = many(80)
    const text = renderMemorySection(section({ sharedProfile: FIXTURE.sharedProfile, recent }))
    expect(memoryTokensOf(text)).toBeLessThanOrEqual(MEMORY_SETTINGS.budgetTokens.default)
    expect(text.length).toBeLessThanOrEqual(3_200)
    for (const profile of FIXTURE.sharedProfile) expect(text).toContain(profile.text)
    const shown = recent.filter((r) => text.includes(`[${r.id}, `))
    // A prefix by retention: the first left out ends the list.
    expect(shown).toEqual(recent.slice(0, shown.length))
    expect(shown.length).toBeGreaterThan(10)
    expect(text).toContain(
      `\n${recent.length - shown.length} older facts not shown: podium memory recall "<words>".\n`,
    )
    expect(text.startsWith(MEMORY_SECTION_HEADER)).toBe(true)
    expect(text.endsWith(MEMORY_SECTION_FOOTER)).toBe(true)
    // The next fact by retention would not have fitted.
    const next = recent[shown.length]!
    const left = recent.length - shown.length
    const withNext = text.replace(
      `\n${left} older facts not shown`,
      `\n- 2026-11-01 ${next.text} [${next.id}, Concertmaster]\n${left - 1} older facts not shown`,
    )
    expect(withNext).not.toBe(text)
    expect(memoryTokensOf(withNext)).toBeGreaterThan(MEMORY_SETTINGS.budgetTokens.default)
  })

  it("follows the person's budget, held to its range", () => {
    const recent = many(80)
    const small = renderMemorySection(section({ recent }), 300)
    const large = renderMemorySection(section({ recent }), 1_500)
    expect(memoryTokensOf(small)).toBeLessThanOrEqual(300)
    expect(memoryTokensOf(large)).toBeLessThanOrEqual(1_500)
    expect(large.length).toBeGreaterThan(small.length)
    expect(renderMemorySection(section({ recent }), 50)).toBe(small)
  })

  it('names no omitted facts when all of them fit, and one in the singular', () => {
    expect(renderMemorySection(FIXTURE)).not.toContain('not shown')
    const recent = many(80)
    // As many facts as fit with the omitted line, then one too long for what is left.
    const all = renderMemorySection(section({ recent }))
    const shownCount = recent.filter((r) => all.includes(`[${r.id}, `)).length
    const long = fact('m999', `A long fact about the person, ${'and more of it, '.repeat(16)}end.`)
    const oneLeft = renderMemorySection(section({ recent: [...recent.slice(0, shownCount), long] }))
    expect(oneLeft).not.toContain('[m999')
    expect(oneLeft).toContain('\n1 older fact not shown: podium memory recall "<words>".\n')
  })

  it('says "at least" when a scope read came back full', () => {
    const recent = many(MEMORY_SETTINGS.sectionRows)
    expect(renderMemorySection(section({ recent }))).toMatch(
      /\nAt least \d+ older facts not shown: podium memory recall "<words>"\.\n/,
    )
  })

  it('keeps the profile whole even past the budget: a profile write is refused there (§6.2)', () => {
    const profile = Array.from({ length: 40 }, (_, i) =>
      fact(`m${i}`, `Profile fact ${i}, a long enough sentence to fill the budget fast.`, {
        tier: 'profile',
      }),
    )
    const text = renderMemorySection(section({ sharedProfile: profile, recent: many(3) }))
    for (const p of profile) expect(text).toContain(`[${p.id}, `)
    expect(text).toContain('\n3 older facts not shown')
  })
})

describe('the person’s memory preference', () => {
  it('is on with the default budget unless it says otherwise, field by field', () => {
    expect(memorySettingsFrom(undefined)).toEqual({ enabled: true, budgetTokens: 800 })
    expect(memorySettingsFrom({ enabled: true, budgetTokens: 1_200 })).toEqual({
      enabled: true,
      budgetTokens: 1_200,
    })
    expect(memorySettingsFrom({ enabled: false })).toEqual({ enabled: false, budgetTokens: 800 })
    // A budget out of range never turns a switched-off memory back on.
    expect(memorySettingsFrom({ enabled: false, budgetTokens: 9_999 })).toEqual({
      enabled: false,
      budgetTokens: 800,
    })
  })
})
