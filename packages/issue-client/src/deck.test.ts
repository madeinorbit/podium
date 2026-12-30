import {
  asIssueId,
  asSessionId,
  type IssueDeck,
  type IssueDeckNode,
  type IssueDeckSession,
  tallyTaskWords,
} from '@podium/model'
import { expect, it } from 'vitest'
import { renderIssueDeck } from './deck'

const node = (seq: number, title: string, patch: Partial<IssueDeckNode> = {}): IssueDeckNode => ({
  id: asIssueId(`iss_${seq}`),
  displayRef: `POD-${seq}`,
  title,
  type: 'task',
  stage: 'backlog',
  word: 'not-started',
  hidden: false,
  counter: { done: 0, total: 0 },
  sessions: [],
  blockers: [],
  children: [],
  ...patch,
})

it('renders phases, seats, state labels, blockers, leaf totals and proposal provenance', () => {
  const root = node(1, 'Mission', { word: 'needs-you' })
  const task = node(3, 'Review result', {
    word: 'needs-you',
    sessions: [
      {
        sessionId: asSessionId('s'),
        displayRef: 'POD-3-A',
        agentKind: 'codex',
        status: 'live',
        seat: 'worker',
        word: 'needs-you',
      },
    ],
    blockers: [
      { id: asIssueId('iss_9'), displayRef: 'POD-9', title: 'External work', external: true },
    ],
  })
  root.children = [
    node(2, 'Build', {
      type: 'phase',
      word: 'needs-you',
      counter: { done: 1, total: 2 },
      children: [task, node(4, 'Cancelled secret', { hidden: true, word: 'done' })],
    }),
  ]
  const deck: IssueDeck = {
    root,
    counts: tallyTaskWords(['needs-you', 'done'] as const, (word) => word),
    proposals: [
      {
        ...node(5, 'Next idea'),
        placement: 'own-issue',
        proposedBy: { sessionId: asSessionId('s'), displayRef: 'POD-3-A' },
      },
    ],
  }
  const text = renderIssueDeck(deck)
  expect(text).toContain('POD-1 Mission — Needs you')
  expect(text).toContain('1/2 tasks done')
  expect(text).toContain('Phase: POD-2 Build — Needs you · 1/2')
  expect(text).toContain('POD-3-A [worker] Needs you · codex')
  expect(text).toContain('waits on POD-9 External work (outside deck)')
  expect(text).toContain('Proposed (1)')
  expect(text).toContain('own issue · proposed by POD-3-A')
  expect(text).not.toContain('Cancelled secret')
})

it('says Waiting, Unknown and stale work in words', () => {
  const now = Date.parse('2026-12-29T12:00:00Z')
  const session = (id: string, patch: Pick<IssueDeckSession, 'word' | 'stale' | 'heardAt'>) => ({
    sessionId: asSessionId(id),
    displayRef: id,
    agentKind: 'claude-code',
    status: 'live',
    seat: 'helper' as const,
    ...patch,
  })
  const root = node(1, 'Mission', {
    word: 'waiting',
    sessions: [
      session('A', { word: 'waiting' }),
      session('B', { word: 'unknown' }),
      session('C', { word: 'working', stale: true, heardAt: '2026-12-29T11:48:00Z' }),
    ],
    children: [node(2, 'Lost', { word: 'working', stale: true }), node(3, 'Mute', { word: 'unknown' })],
  })
  const counts = tallyTaskWords(['waiting', 'unknown', 'idle'] as const, (word) => word)
  const text = renderIssueDeck({ root, counts, proposals: [] }, now)
  expect(text).toContain('POD-1 Mission — Waiting')
  expect(text).toContain('0 Working · 1 Waiting · 1 Unknown · 1 Idle')
  expect(text).toContain('A [helper] Waiting · claude-code')
  expect(text).toContain('B [helper] Unknown · claude-code')
  expect(text).toContain('C [helper] was working, 12 min ago · claude-code')
  expect(text).toContain('POD-2 Lost — was working')
  expect(text).toContain('POD-3 Mute — Unknown')
})
