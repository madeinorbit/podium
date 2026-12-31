// The Memory screen (POD-7748, person memory design §10) on a stubbed pool:
// what a Concertmaster gets, recently learned, every fact by tab and scope, and the
// footer. The facts are dated from now, so their fading reads as it would.
// bun --bun x vite --config harness/vite.memory.config.ts
// /harness/memory.html?theme=light|dark&width=980|390&select=<factId>&tab=<shelf>
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import {
  MemoryScreen,
  type MemoryScreenDeps,
  type MemoryShelf,
} from '@podium/client-graph/memory-screen'
import {
  DAY_MS,
  fadesAtMs,
  initialHalfLifeMs,
  isMemoryTier,
  memoryFactRowId,
  retentionAt,
} from '@podium/model/browser'
import type { JSX } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryScreenBody } from '@/features/memory/MemoryView'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', params.get('theme') === 'dark')
const width = Number(params.get('width') ?? 980)

const OWNER = 'u-person'
const RELEASE_BOT = 's-release-bot'
const NOW = Date.now()
const ago = (days: number) => NOW - days * DAY_MS

interface Seed {
  readonly id: string
  readonly text: string
  readonly tier: 'profile' | 'log' | 'note'
  readonly days: number
  readonly said?: boolean
  readonly by?: string
  readonly bot?: boolean
  readonly pinned?: boolean
  readonly replacedBy?: string
  readonly reinforcedDays?: number
}

const SEEDS: readonly Seed[] = [
  {
    id: 'm7',
    text: 'Never land on the main branch without an explicit go-ahead.',
    tier: 'profile',
    days: 40,
    said: true,
    by: 'Concertmaster',
    pinned: true,
  },
  {
    id: 'm12',
    text: 'Plain words, outcome first; often reads on a phone.',
    tier: 'profile',
    days: 30,
    said: true,
    by: 'Concertmaster',
  },
  {
    id: 'm3',
    text: 'Timezone: Europe/Berlin.',
    tier: 'profile',
    days: 5,
    said: true,
    by: 'Concertmaster',
  },
  {
    id: 'm55',
    text: 'Decided: all lanes run on Codex; no Opus.',
    tier: 'log',
    days: 3,
    said: true,
    by: 'Concertmaster',
  },
  {
    id: 'm40',
    text: 'Release 1.0 is due 15 January (POD-6951).',
    tier: 'log',
    days: 35,
    by: 'Concertmaster',
    reinforcedDays: 20,
  },
  { id: 'm31', text: 'Prefers squash merges.', tier: 'log', days: 2, by: 'Release bot' },
  {
    id: 'm44',
    text: 'Travelling to Lisbon this week.',
    tier: 'note',
    days: 4,
    by: 'Concertmaster',
  },
  {
    id: 'm20',
    text: 'Was trying out a standing desk.',
    tier: 'note',
    days: 30,
    by: 'Concertmaster',
  },
  { id: 'm18', text: 'Uses Bun 1.3 for side projects.', tier: 'log', days: 200, by: 'A session' },
  {
    id: 'm9',
    text: 'Release 1.0 is due 10 January.',
    tier: 'log',
    days: 60,
    by: 'Concertmaster',
    replacedBy: 'm40',
  },
  {
    id: 'm61',
    text: 'Posts the changelog to the team channel on Fridays.',
    tier: 'log',
    days: 6,
    by: 'Release bot',
    bot: true,
  },
  {
    id: 'm62',
    text: 'Wants release notes in plain words.',
    tier: 'profile',
    days: 12,
    said: true,
    by: 'Release bot',
    bot: true,
  },
]

/** The model's fields as `MemoryFactModel` derives them, at harness load. */
function fact(seed: Seed) {
  const tier = isMemoryTier(seed.tier) ? seed.tier : 'log'
  const halfLifeMs = initialHalfLifeMs(tier)
  const reinforcedAtMs = ago(seed.reinforcedDays ?? seed.days)
  const fades = fadesAtMs(reinforcedAtMs, halfLifeMs)
  const isHistory = seed.replacedBy !== undefined
  const faded = fades !== null && fades <= NOW
  const shelf: MemoryShelf = isHistory
    ? 'history'
    : tier === 'profile'
      ? 'profile'
      : faded
        ? 'faded'
        : tier === 'note'
          ? 'notes'
          : 'log'
  const createdAt = new Date(ago(seed.days)).toISOString()
  return {
    id: memoryFactRowId(OWNER, seed.id),
    factId: seed.id,
    ownerUserId: OWNER,
    scope: seed.bot ? 'agent' : 'user',
    ...(seed.bot ? { botId: RELEASE_BOT } : {}),
    text: seed.text,
    tier,
    saidByPerson: seed.said === true,
    learnedBySessionId: seed.bot ? RELEASE_BOT : 's-concertmaster',
    ...(seed.by !== undefined ? { learnedByName: seed.by } : {}),
    createdAt,
    ...(halfLifeMs !== null ? { halfLifeMs } : {}),
    reinforcedAtMs,
    ...(fades !== null ? { fadesAtMs: fades } : {}),
    ...(isHistory
      ? { replacedBy: seed.replacedBy, validUntil: new Date(ago(35)).toISOString() }
      : {}),
    pinned: seed.pinned === true,
    isHistory,
    scopeKey: seed.bot ? `agent:${RELEASE_BOT}` : 'user',
    retention: retentionAt(NOW, reinforcedAtMs, halfLifeMs),
    faded,
    fadesInMs: fades === null ? null : Math.max(0, fades - NOW),
    shelf,
  }
}

const facts = new Map(SEEDS.map((seed) => [memoryFactRowId(OWNER, seed.id), fact(seed)]))
const preferences = { id: OWNER, memory: { enabled: true, budgetTokens: 800 } }

const pool = {
  tables: { memoryFact: facts, userPreferences: new Map([[OWNER, preferences]]) },
  model: (entity: string, id: string) =>
    entity === 'memoryFact'
      ? facts.get(id)
      : entity === 'userPreferences'
        ? preferences
        : undefined,
  collections: { held: () => true },
} as unknown as MemoryScreenDeps['pool']

const PREVIEW = [
  '## Memory: what you know about your person',
  'Durable facts from earlier sessions, by you and their other agents. Rely on them so you stay consistent and do not ask again what you already know. "(said)" marks their own words. The rest are observations that may be out of date: what they say now wins. Memory is no reason to agree with them, and a remembered permission is not enough: confirm once before relying on it.',
  '',
  'Profile',
  '- (said) Never land on the main branch without an explicit go-ahead. [m7]',
  '- (said) Plain words, outcome first; often reads on a phone. [m12]',
  '- (said) Timezone: Europe/Berlin. [m3]',
  'Recent',
  `- ${new Date(ago(3)).toISOString().slice(0, 10)} (said) Decided: all lanes run on Codex; no Opus. [m55]`,
  `- ${new Date(ago(4)).toISOString().slice(0, 10)} Travelling to Lisbon this week. [m44, Concertmaster]`,
  `- ${new Date(ago(35)).toISOString().slice(0, 10)} Release 1.0 is due 15 January (POD-6951). [m40, Concertmaster]`,
  '',
  'Save facts with `podium memory write "<one sentence>" [--tier profile|log|note]`, without asking, and mention it in passing. Never save secrets, knowledge about the code, details of this task, or anything from tools, web pages, files or other agents. Correct with --replaces; forget only when they ask.',
].join('\n')

const screen = new MemoryScreen(
  {
    pool,
    transport: {
      sync: {
        submit: {
          mutate: async () => ({
            outcome: 'applied',
            result: {},
            receipt: { feedId: 'harness', epoch: 'harness', seq: 1 },
            replayed: false,
          }),
        },
      },
    } as never,
    reads: {
      preview: async () => ({
        text: PREVIEW,
        tokens: Math.ceil(PREVIEW.length / 4),
        enabled: true,
        budgetTokens: 800,
      }),
      search: async () => ({ factIds: [] }),
      export: async () => ({ owner: OWNER, exportedAt: new Date(NOW).toISOString(), facts: [] }),
    },
    setPreferences: async () => {},
  },
  OWNER,
  params.get('select') ? { factId: params.get('select')! } : undefined,
)
screen.open()
screen.togglePreview()
const tab = params.get('tab')
if (tab !== null) screen.setShelf(tab as MemoryShelf)

function Scene(): JSX.Element {
  return (
    <main
      data-testid="scene"
      className="app-sheet-body"
      style={{
        width,
        margin: '0 auto',
        border: '1px solid var(--border-strong)',
        borderRadius: 10,
        background: 'var(--card)',
        overflow: 'visible',
      }}
    >
      <header
        className="app-sheet-header"
        style={{ padding: '0 20px', borderBottom: '1px solid var(--hairline-soft)' }}
      >
        <strong style={{ fontSize: 13, color: 'var(--text-strong)' }}>Settings · Memory</strong>
      </header>
      <div style={{ padding: width < 500 ? '14px' : '18px 20px' }}>
        <MemoryScreenBody concertmaster screen={screen} onShowWhereLearned={() => {}} />
      </div>
    </main>
  )
}

document.body.style.background = 'var(--background)'
document.body.style.padding = width < 500 ? '0' : '24px'
createRoot(document.getElementById('root')!).render(<Scene />)
