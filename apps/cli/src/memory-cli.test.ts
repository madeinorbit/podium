import { describe, expect, it, vi } from 'vitest'
import {
  helpText,
  MemoryCliError,
  type MemoryClient,
  type MemoryFact,
  parseMemoryArgs,
  planMemory,
  runMemoryCli,
} from './memory-cli'

const fact = (over: Partial<MemoryFact> = {}): MemoryFact => ({
  id: 'm61abcd',
  text: 'Prefers rebase merges.',
  tier: 'log',
  scope: 'user',
  said: true,
  learnedBy: 'Concertmaster',
  createdAt: '2026-12-03T10:00:00.000Z',
  ...over,
})

function client(result: unknown) {
  const submit = vi.fn(async (_envelope: { command: string; input: unknown }) => ({
    outcome: 'applied',
    result,
    receipt: { feedId: 'f', epoch: 'e', seq: 1 },
    replayed: false,
  }))
  const recall = vi.fn(async (_input?: unknown) => result)
  const show = vi.fn(async (_input?: unknown) => result)
  const value = {
    sync: { submit: { mutate: submit } },
    memory: { recall: { query: recall }, show: { query: show } },
  } as unknown as MemoryClient
  return { value, submit, recall, show }
}

const plan = (argv: string[]) => planMemory(parseMemoryArgs(argv))
const refused = (argv: string[]) => () => plan(argv)

describe('podium memory argv → plan', () => {
  it('write: the sentence, with no flags left to the server defaults', () => {
    expect(plan(['write', 'Prefers', 'rebase', 'merges.'])).toEqual({
      command: 'write',
      input: { text: 'Prefers rebase merges.' },
    })
  })

  it('write: tier, --shared, --said and --replaces', () => {
    expect(
      plan([
        'write',
        'Lives in CET.',
        '--tier',
        'profile',
        '--shared',
        '--said',
        '--replaces',
        'm31',
      ]),
    ).toEqual({
      command: 'write',
      input: { text: 'Lives in CET.', tier: 'profile', shared: true, said: true, replaces: 'm31' },
    })
    expect(plan(['write', 'x', '--inferred']).input).toEqual({ text: 'x', said: false })
    expect(plan(['write', 'x', '--replaces', 'Prefers squash merges']).input).toEqual({
      text: 'x',
      replaces: 'Prefers squash merges',
    })
  })

  it('write: refuses an unknown tier, both --said and --inferred, an empty sentence', () => {
    expect(refused(['write', 'x', '--tier', 'memo'])).toThrow(/unknown tier "memo"/)
    expect(refused(['write', 'x', '--said', '--inferred'])).toThrow(/not both/)
    expect(refused(['write'])).toThrow(/one self-contained sentence/)
    expect(refused(['write', 'x', '--replaces', ' '])).toThrow(/--replaces needs/)
  })

  it('forget: by id or by exact text', () => {
    expect(plan(['forget', 'm31'])).toEqual({ command: 'forget', input: { target: 'm31' } })
    expect(plan(['forget', 'Prefers squash merges'])).toEqual({
      command: 'forget',
      input: { target: 'Prefers squash merges' },
    })
    expect(refused(['forget'])).toThrow(/id or its exact text/)
  })

  it("recall: Grok's defaults, scope all and limit 20", () => {
    expect(plan(['recall', 'release'])).toEqual({
      command: 'recall',
      input: { query: 'release', scope: 'all', limit: 20 },
    })
    expect(plan(['recall', 'POD-6951', '--scope', 'agent', '--limit', '50', '--all'])).toEqual({
      command: 'recall',
      input: { query: 'POD-6951', scope: 'agent', limit: 50, all: true },
    })
  })

  it('recall: refuses an unknown scope and a limit past 50', () => {
    expect(refused(['recall', 'x', '--scope', 'team'])).toThrow(/unknown scope "team"/)
    expect(refused(['recall', 'x', '--limit', '51'])).toThrow(/from 1 to 50/)
    expect(refused(['recall', 'x', '--limit', 'many'])).toThrow(/from 1 to 50/)
    expect(refused(['recall'])).toThrow(/words to look for/)
  })

  it('show: no arguments', () => {
    expect(plan(['show'])).toEqual({ command: 'show', input: {} })
    expect(refused(['show', 'extra'])).toThrow(/takes no arguments/)
  })

  it('refuses an unknown command and an unknown flag', () => {
    expect(() => parseMemoryArgs(['remember', 'x'])).toThrow(MemoryCliError)
    expect(() => parseMemoryArgs(['write', 'x', '--scope', 'user'])).toThrow(MemoryCliError)
    expect(() => parseMemoryArgs(['recall', 'x', '--shared'])).toThrow(MemoryCliError)
    expect(() => parseMemoryArgs(['forget', 'm1', '--tier', 'log'])).toThrow(MemoryCliError)
  })

  it('--help documents every command and flag', () => {
    const help = helpText()
    for (const word of [
      'write',
      'forget',
      'recall',
      'show',
      '--tier',
      '--shared',
      '--said',
      '--inferred',
      '--replaces',
      '--scope',
      '--limit',
      '--all',
      '--json',
    ]) {
      expect(help).toContain(word)
    }
  })
})

describe('podium memory answers', () => {
  it('write: "Saved m<id> (<tier>, said|inferred)." with close matches and the hint (§8.1)', async () => {
    const match = fact({
      id: 'm31wxyz',
      text: 'Prefers squash merges',
      said: false,
      learnedBy: 'Release bot',
      createdAt: '2026-11-27T09:00:00.000Z',
    })
    const c = client({
      outcome: 'saved',
      fact: fact(),
      replaced: null,
      closeMatches: [match],
      receiptEntryId: null,
    })
    expect(await runMemoryCli(['write', 'Prefers rebase merges.', '--said'], c.value)).toBe(
      [
        'Saved m61abcd (log, said).',
        'Close match: m31wxyz "Prefers squash merges" (Release bot, 2026-11-27).',
        'If m61abcd corrects it: podium memory write "…" --replaces m31wxyz',
      ].join('\n'),
    )
    expect(c.submit.mock.calls[0]![0]).toMatchObject({
      command: 'memory.write',
      input: { text: 'Prefers rebase merges.', said: true },
    })
  })

  it('write: a correction names what it replaced', async () => {
    const c = client({
      outcome: 'saved',
      fact: fact({ said: false }),
      replaced: fact({ id: 'm31wxyz', text: 'Prefers squash merges' }),
      closeMatches: [],
      receiptEntryId: 'e1',
    })
    expect(await runMemoryCli(['write', 'x', '--replaces', 'm31wxyz'], c.value)).toBe(
      [
        'Saved m61abcd (log, inferred).',
        'Replaced m31wxyz "Prefers squash merges" (Concertmaster, 2026-12-03); it is kept as history.',
      ].join('\n'),
    )
  })

  it('write: a duplicate says it reinforced the existing fact', async () => {
    const c = client({
      outcome: 'reinforced',
      fact: fact({ tier: 'note' }),
      replaced: null,
      closeMatches: [],
      receiptEntryId: null,
    })
    expect(await runMemoryCli(['write', 'prefers rebase merges'], c.value)).toBe(
      'Already remembered: m61abcd "Prefers rebase merges." (Concertmaster, 2026-12-03). Reinforced it (note, said); nothing new was saved.',
    )
  })

  it('forget: names the fact it dropped', async () => {
    const c = client({ ok: true, fact: fact() })
    expect(await runMemoryCli(['forget', 'm61abcd'], c.value)).toBe(
      'Forgot m61abcd "Prefers rebase merges.".',
    )
    expect(c.submit.mock.calls[0]![0]).toMatchObject({
      command: 'memory.forget',
      input: { target: 'm61abcd' },
    })
  })

  it('recall: one line per fact with date, tier, who learned it and id; --all labels', async () => {
    const c = client({
      scope: 'all',
      facts: [
        { ...fact(), label: null },
        {
          ...fact({ id: 'm31wxyz', text: 'Prefers squash merges', said: false, tier: 'note' }),
          label: 'history',
        },
        { ...fact({ id: 'm7aaaaa', learnedBy: null, tier: 'log' }), label: 'faded' },
      ],
    })
    expect(await runMemoryCli(['recall', 'merges', '--all'], c.value)).toBe(
      [
        '- 2026-12-03 (log) (said) Prefers rebase merges. [m61abcd, Concertmaster]',
        '- [history] 2026-12-03 (note) Prefers squash merges [m31wxyz, Concertmaster]',
        '- [faded] 2026-12-03 (log) (said) Prefers rebase merges. [m7aaaaa]',
      ].join('\n'),
    )
    expect(c.recall).toHaveBeenCalledWith({ query: 'merges', scope: 'all', limit: 20, all: true })
  })

  it('recall: says when nothing matches', async () => {
    const c = client({ scope: 'agent', facts: [] })
    expect(await runMemoryCli(['recall', 'lisbon', '--scope', 'agent'], c.value)).toBe(
      'No facts match "lisbon".',
    )
  })

  it('show: the section rows, profile first, recent dated', async () => {
    const c = client({
      bot: true,
      botProfile: [
        { ...fact({ id: 'm1', text: 'Posts the changelog on Fridays.' }), retention: 1 },
      ],
      sharedProfile: [{ ...fact({ id: 'm3', text: 'Timezone: Europe/Berlin.' }), retention: 1 }],
      recent: [{ ...fact({ said: false }), retention: 0.9 }],
    })
    expect(await runMemoryCli(['show'], c.value)).toBe(
      [
        'Own profile',
        '- (said) Posts the changelog on Fridays. [m1, Concertmaster]',
        'Profile',
        '- (said) Timezone: Europe/Berlin. [m3, Concertmaster]',
        'Recent',
        '- 2026-12-03 Prefers rebase merges. [m61abcd, Concertmaster]',
      ].join('\n'),
    )
  })

  it('--json answers the server data', async () => {
    const c = client({ scope: 'all', facts: [] })
    expect(JSON.parse(await runMemoryCli(['recall', 'x', '--json'], c.value))).toEqual({
      command: 'recall',
      ok: true,
      data: { scope: 'all', facts: [] },
    })
  })
})
