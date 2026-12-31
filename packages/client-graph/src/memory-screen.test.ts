/**
 * POD-7748 — THE MEMORY SCREEN'S VIEW MODEL on the device fixture (real Replica,
 * loader and pool): the person's facts are loaded only while the screen reads
 * them; the tabs, the scope selector and "Recently learned" read the shared fact
 * models; the commands go out as the person's `memory.*`; and the export reads
 * as Markdown.
 */
import { memoryFactRowId } from '@podium/model/browser'
import { autorun } from 'mobx'
import { afterEach, describe, expect, it } from 'vitest'
import { WORLD_NOW } from '../../sync/src/conformance/collection-server'
import { instanceKey } from '../../sync/src/replica/cache-state'
import { type MemoryExport, MemoryScreen, memoryExportMarkdown } from './memory-screen'
import { type Device, openDevice } from './test-support/device.test.fixture'
import { DEVICE_USER, memoryFactValue } from './test-support/screen-budgets.test.fixture'

const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose()
})

const DAY = 86_400_000

function world(server: Device['server']): void {
  const put = (owner: string, id: string, fields: Record<string, unknown> = {}) =>
    server.put('memoryFact', memoryFactRowId(owner, id), memoryFactValue(owner, id, fields))
  put(DEVICE_USER, 'mprof', {
    tier: 'profile',
    text: 'Timezone: Europe/Berlin.',
    halfLifeMs: undefined,
    fadesAtMs: undefined,
    saidByPerson: true,
  })
  put(DEVICE_USER, 'mlog', {
    text: 'Prefers squash merges.',
    learnedBySessionId: 's1',
    learnedByName: 'Concertmaster',
    createdAt: new Date(Date.now() - 2 * DAY).toISOString(),
  })
  put(DEVICE_USER, 'mnote', {
    tier: 'note',
    text: 'Travelling to Lisbon this week.',
    halfLifeMs: 7 * DAY,
    reinforcedAtMs: Date.now(),
    fadesAtMs: Date.now() + 21 * DAY,
  })
  put(DEVICE_USER, 'mold', {
    text: 'Release is due 10 January.',
    replacedBy: 'mnew',
    validUntil: new Date(WORLD_NOW).toISOString(),
  })
  put(DEVICE_USER, 'mnew', {
    text: 'Release is due 15 January.',
    learnedBySessionId: 's1',
    learnedByName: 'Concertmaster',
    createdAt: new Date(Date.now() - DAY).toISOString(),
  })
  put(DEVICE_USER, 'mfaded', {
    text: 'Used a standing desk.',
    reinforcedAtMs: Date.now() - 400 * DAY,
    fadesAtMs: Date.now() - 200 * DAY,
  })
  put(DEVICE_USER, 'mbot', {
    scope: 'agent',
    botId: 'sbot',
    text: 'Posts the changelog on Fridays.',
    learnedBySessionId: 'sbot',
    learnedByName: 'Release bot',
  })
  put('u-other', 'mtheirs', { text: 'Somebody else entirely.' })
}

async function opened(): Promise<{ device: Device; screen: MemoryScreen; submitted: unknown[] }> {
  const device = await openDevice({ world })
  disposers.push(() => device.dispose())
  const submitted: unknown[] = []
  const screen = new MemoryScreen(
    {
      pool: device.pool,
      transport: {
        sync: {
          submit: {
            mutate: async (envelope: unknown) => {
              submitted.push(envelope)
              return {
                outcome: 'applied',
                result: { ok: true },
                receipt: { feedId: 'f', epoch: 'e', seq: submitted.length },
                replayed: false,
              }
            },
          },
        },
      } as never,
      reads: {
        preview: async () => ({ text: 'section', tokens: 2, enabled: true, budgetTokens: 800 }),
        search: async () => ({ factIds: ['mlog'] }),
        export: async () => ({ owner: DEVICE_USER, exportedAt: '', facts: [] }),
      },
      setPreferences: async () => {},
    },
    DEVICE_USER,
  )
  return { device, screen, submitted }
}

/** The instances open views hold now (the Replica's own count). */
const holds = (device: Device): ReadonlyMap<string, unknown> =>
  (device.replica as unknown as { holds: ReadonlyMap<string, unknown> }).holds

const OF_OWNER = instanceKey({
  collection: 'memoryFact.ofOwner',
  args: { ownerUserId: DEVICE_USER },
  part: 'main',
})

const memoryLoads = (device: Device) =>
  device.recorder.loads.flatMap((load) =>
    load.instances.filter((instance) => instance.collection.startsWith('memoryFact')),
  )

describe('the Memory screen (POD-7748, design §10)', () => {
  it('requests the Concertmaster preview only while its section is open', async () => {
    const { screen } = await opened()
    disposers.push(screen.open())
    await Promise.resolve()
    expect(screen.preview.answer).toBeUndefined()
    const close = screen.openPreview()
    await Promise.resolve()
    expect(screen.preview.answer?.text).toBe('section')
    close()
    expect(screen.preview.answer).toBeUndefined()
  })

  it('loads the person’s facts only while it reads them (acceptance 2)', async () => {
    const { device, screen } = await opened()
    // Not in the always-loaded set: the first download asked for none.
    expect(memoryLoads(device)).toEqual([])
    const stop = autorun(() => void screen.held)
    await device.settle()
    expect(screen.held).toBe(true)
    expect(memoryLoads(device).map((i) => [i.collection, i.args])).toEqual([
      ['memoryFact.ofOwner', { ownerUserId: DEVICE_USER }],
    ])
    expect(screen.facts.map((fact) => fact.factId).sort()).toEqual(
      ['mbot', 'mfaded', 'mlog', 'mnew', 'mnote', 'mold', 'mprof'].sort(),
    )
    // Open, a memory warning keeps it.
    await device.memoryWarning()
    expect(holds(device).has(OF_OWNER)).toBe(true)
    // Closed, nothing holds it: it is only warm, and memory may let it go.
    stop()
    screen.close()
    await device.settle()
    expect(holds(device).has(OF_OWNER)).toBe(false)
  })

  it('sorts the facts onto tabs and scopes, and lists what agents learned lately', async () => {
    const { device, screen } = await opened()
    const stop = autorun(() => void screen.listed)
    disposers.push(stop)
    await device.settle()
    const ids = () => screen.listed.map((fact) => fact.factId)
    expect(ids()).toEqual(['mprof'])
    screen.setShelf('log')
    expect(ids().sort()).toEqual(['mlog', 'mnew'])
    screen.setShelf('notes')
    expect(ids()).toEqual(['mnote'])
    screen.setShelf('faded')
    expect(ids()).toEqual(['mfaded'])
    screen.setShelf('history')
    expect(ids()).toEqual(['mold'])
    expect(screen.bots).toEqual([{ key: 'agent:sbot', botId: 'sbot', name: 'Release bot' }])
    screen.setScope('agent:sbot')
    screen.setShelf('log')
    expect(ids()).toEqual(['mbot'])
    expect(screen.recent.map((fact) => fact.factId)).toEqual(['mnew', 'mlog'])
    // The fading state is the model's, on the shared clock.
    const note = screen.factOf('mnote')!
    expect(note.retention).toBeGreaterThan(0.9)
    expect(note.fadesInMs).toBeGreaterThan(20 * DAY)
    expect(screen.factOf('mprof')!.fadesInMs).toBeNull()
  })

  it('sends the person’s commands; Undo of a correction names what it replaced', async () => {
    const { device, screen, submitted } = await opened()
    const stop = autorun(() => void screen.facts)
    disposers.push(stop)
    await device.settle()
    const corrected = screen.factOf('mnew')!
    await screen.undo(corrected)
    await screen.pin(screen.factOf('mlog')!, true)
    await screen.forget(screen.factOf('mnote')!)
    screen.startEdit(screen.factOf('mlog')!)
    screen.editing!.text = 'Prefers squash merges on main.'
    await screen.saveEdit()
    screen.startCorrect(screen.factOf('mlog')!)
    screen.setCorrection('Prefers rebase merges.')
    await screen.saveCorrection()
    const commands = submitted.map((envelope) => {
      const e = envelope as { mutations?: { name: string; args: unknown }[] }
      return e.mutations?.[0] ?? envelope
    })
    expect(JSON.stringify(commands)).toContain('memory.revert')
    expect(JSON.stringify(commands)).toContain('"replacedFactId":"mold"')
    for (const name of ['memory.pin', 'memory.remove', 'memory.edit', 'memory.correct'])
      expect(JSON.stringify(commands)).toContain(name)
    expect(screen.problem).toBeNull()
    expect(screen.editing).toBeNull()
    expect(screen.correctingId).toBeNull()
  })

  it('searches as a request answer and shows the matches from the held facts', async () => {
    const { device, screen } = await opened()
    disposers.push(screen.open())
    disposers.push(autorun(() => void screen.listed))
    await device.settle()
    screen.setShelf('log')
    screen.setQuery('squash')
    expect(screen.listed).toEqual([])
    // The search waits out its debounce on a real timer, then answers.
    await new Promise((resolve) => setTimeout(resolve, 400))
    await device.settle()
    expect(screen.listed.map((fact) => fact.factId)).toEqual(['mlog'])
  })
})

describe('the Markdown export', () => {
  it('lists each scope by tab, history struck through, with how each fact was learned', () => {
    const base = {
      ownerUserId: DEVICE_USER,
      normalized: '',
      learnedBySessionId: 's1',
      halfLifeMs: null,
      reinforcedAtMs: 0,
      fadesAtMs: null,
      replacedBy: null,
      validUntil: null,
      pinned: false,
      evidence: [],
    }
    const exported: MemoryExport = {
      owner: DEVICE_USER,
      exportedAt: '2026-12-03T10:00:00.000Z',
      facts: [
        {
          ...base,
          id: 'm1',
          scope: 'user',
          botId: '',
          tier: 'profile',
          text: 'Timezone: Europe/Berlin.',
          saidByPerson: true,
          learnedByName: 'Concertmaster',
          createdAt: '2026-11-20T10:00:00.000Z',
          pinned: true,
        },
        {
          ...base,
          id: 'm2',
          scope: 'user',
          botId: '',
          tier: 'log',
          text: 'Due 10 January.',
          saidByPerson: false,
          learnedByName: 'Concertmaster',
          createdAt: '2026-11-21T10:00:00.000Z',
          replacedBy: 'm3',
          validUntil: '2026-11-25T10:00:00.000Z',
        },
        {
          ...base,
          id: 'm4',
          scope: 'agent',
          botId: 'sbot',
          tier: 'log',
          text: 'Posts on Fridays.',
          saidByPerson: false,
          learnedByName: 'Release bot',
          createdAt: '2026-11-22T10:00:00.000Z',
          fadesAtMs: Date.parse('2027-05-01T00:00:00.000Z'),
          evidence: [
            {
              id: 'e1',
              factId: 'm4',
              kind: 'reinforce',
              at: '',
              atMs: 1,
              sessionId: null,
              messageId: null,
              saidByPerson: false,
            },
          ],
        },
      ],
    }
    expect(memoryExportMarkdown(exported)).toBe(
      [
        '# Memory',
        '',
        'Exported 2026-12-03: 3 facts. "(said)" marks your own words.',
        '',
        '## Shared memory',
        '',
        '### Profile',
        '',
        '- (said) Timezone: Europe/Berlin. (m1; learned 2026-11-20 by Concertmaster; pinned)',
        '',
        '### History',
        '',
        '- ~~Due 10 January.~~ (m2; learned 2026-11-21 by Concertmaster; replaced by m3 on 2026-11-25)',
        '',
        "## Release bot's own memory",
        '',
        '### Log',
        '',
        '- Posts on Fridays. (m4; learned 2026-11-22 by Release bot; written again 1 time; fades 2027-05-01)',
        '',
      ].join('\n'),
    )
  })
})
