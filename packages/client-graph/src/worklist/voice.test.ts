import { autorun } from 'mobx'
import { describe, expect, it, vi } from 'vitest'
import { reportAgents } from '../live-fixture'
import { MobxPool } from '../pool'
import { WorklistIssue } from './issue'
import { worklistView } from './view-model'
import { type RowVoiceInput, rowVoice, rowVoiceState } from './voice'
import { rowVoice as previousVoice } from './voice.before.test.fixture'

const base: RowVoiceInput = {
  decision: null,
  phase: 'queued',
  working: false,
  showsChildProgress: false,
  progress: null,
  issue: { stage: 'in_progress' } as RowVoiceInput['issue'],
}

describe('Work voice projections', () => {
  it('shows the same word and tone on a staffed sidebar and phone work row across a lost link', () => {
    const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.now() })
    const link = reportAgents(pool)
    const stamp = new Date(Date.now() - 12 * 60_000).toISOString()
    const issue = {
      id: 'task',
      title: 'Task',
      stage: 'in_progress',
      seq: 1,
      repoId: 'repo',
      deps: [],
      updatedAt: stamp,
      createdAt: stamp,
    }
    const session = (agentState: object) => ({
      kind: 'session',
      id: 's',
      value: {
        sessionId: 's',
        machineId: 'm',
        issueId: 'task',
        status: 'live',
        agentKind: 'codex',
        title: 'Agent',
        cwd: '/repo',
        activityAt: stamp,
        agentState: { since: stamp, ...agentState },
      },
    })
    link.online('m', true)
    pool.apply({
      type: 'replace',
      rows: [
        { kind: 'issue', id: 'task', value: issue },
        session({ state: 'idle', waitingOn: { agents: 0, commands: 1, timers: 0 } }),
      ] as never,
    })
    try {
      const row = worklistView(pool).knownRow('task')
      if (!row) throw new Error('Missing fixture task')
      expect(row.voice).toMatchObject({ word: 'Waiting', tone: 'active' })
      pool.apply({ type: 'update', rows: [session({ state: 'working' })] as never })
      expect(row.voice).toMatchObject({ word: 'Working', tone: 'working' })
      link.online('m', false)
      expect(row.voice).toMatchObject({ word: 'was working, 12 min ago', tone: 'idle' })
      const queued = session({ state: 'unknown' })
      pool.apply({
        type: 'update',
        rows: [
          { ...queued, value: { ...queued.value, status: 'starting', queuedMessageCount: 1 } },
        ] as never,
      })
      expect(row.voice.word).toBe('Waiting')
      link.online('m', true)
      expect(row.voice.word).toBe('Working')
      pool.apply({ type: 'update', rows: [session({ state: 'error' })] as never })
      expect(row.voice).toMatchObject({ word: 'Error', tone: 'error' })
    } finally {
      pool.dispose()
    }
  })

  it('preserves the former full voice across status, precedence, continuation and progress combinations', () => {
    const issues = [
      ...['backlog', 'planning', 'in_progress', 'review', 'done'].map((stage) => ({
        stage,
      })),
      ...['cancelled', 'duplicate', 'superseded'].map((closedReason) => ({
        stage: 'done',
        closedReason,
      })),
      {
        stage: 'done',
        closedReason: 'done',
        parentBranch: 'main',
        landedAt: '2026-10-29T12:00:00Z',
        landedSha: '1234567890ab',
      },
      { stage: 'in_progress', blocked: true },
    ] as RowVoiceInput['issue'][]
    for (const issue of issues)
      for (const decision of [null, 'merge', 'review'] as const)
        for (const phase of ['queued', 'waiting'] as const)
          for (const working of [false, true])
            for (const awaitingFirstPrompt of [false, true])
              for (const showsChildProgress of [false, true])
                for (const progress of [
                  null,
                  { done: 0, total: 1 },
                  { done: 1, total: 3 },
                  { done: 3, total: 3 },
                ])
                  for (const continuation of [null, { kind: 'continued', ref: 'POD-42' }]) {
                    const input = {
                      issue,
                      decision,
                      phase,
                      working,
                      awaitingFirstPrompt,
                      showsChildProgress,
                      progress,
                      continuation,
                    }
                    const expected = previousVoice(input)
                    expect(rowVoice(input)).toEqual(expected)
                    expect(rowVoiceState(input).word).toBe(expected.word)
                  }
  })

  it('reads progress for the word only when a finished child set can change it', () => {
    for (const patch of [
      { decision: 'review' as const },
      { decision: 'merge' as const },
      { phase: 'waiting' as const },
      { working: true },
      { awaitingFirstPrompt: true },
      { showsChildProgress: false },
      { issue: { stage: 'done' } as RowVoiceInput['issue'] },
      { continuation: { kind: 'duplicate', ref: 'POD-42' } },
    ]) {
      const input = {
        ...base,
        showsChildProgress: true,
        ...patch,
        get progress(): RowVoiceInput['progress'] {
          throw new Error('word read optional progress')
        },
      }
      expect(rowVoiceState(input).word).toBeTruthy()
    }
    let reads = 0
    expect(
      rowVoiceState({
        ...base,
        showsChildProgress: true,
        get progress() {
          reads++
          return { done: 2, total: 2 }
        },
      }).word,
    ).toBe('Subtasks done')
    expect(reads).toBeGreaterThan(0)
  })

  it('keeps the word independent of optional detail while the displayed fraction stays live', () => {
    const stamp = '2026-10-31T12:00:00Z'
    const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
    const issue = (id: string, patch: object = {}) => ({
      kind: 'issue',
      id,
      value: {
        id,
        title: id,
        seq: id.length,
        repoId: 'project',
        repoPath: '/code/project',
        audience: 'human',
        stage: 'in_progress',
        deps: [],
        createdAt: stamp,
        updatedAt: stamp,
        ...patch,
      },
    })
    pool.apply({
      type: 'replace',
      rows: [
        issue('root', { stage: 'review' }),
        issue('child-1', { parentId: 'root' }),
        issue('child-2', { parentId: 'root' }),
      ] as never,
    })
    const row = worklistView(pool).knownRow('root')
    if (!row) throw new Error('Missing fixture root')
    const progress = vi.spyOn(WorklistIssue.prototype, 'progress', 'get')
    const timing = vi.spyOn(WorklistIssue.prototype, 'timing', 'get')
    let word = ''
    const stopWord = autorun(() => {
      word = row.statusWord
    })
    let voice: ReturnType<typeof rowVoice> | undefined
    let stopVoice: (() => void) | undefined
    try {
      expect(word).toBe('Needs review')
      expect(progress).not.toHaveBeenCalled()
      expect(timing).not.toHaveBeenCalled()
      stopVoice = autorun(() => {
        voice = row.voice
      })
      expect(voice).toEqual({ tone: 'needs', word, sub: '· 0/2' })
      pool.apply({
        type: 'update',
        rows: [
          issue('child-1', {
            parentId: 'root',
            stage: 'done',
            closedReason: 'done',
            updatedAt: '2026-10-29T12:00:00Z',
          }),
        ] as never,
      })
      expect(word).toBe('Needs review')
      expect(voice).toEqual({ tone: 'needs', word, sub: '· 1/2' })
      pool.apply({ type: 'update', rows: [issue('root')] as never })
      expect(word).toBe('In progress')
      pool.apply({
        type: 'update',
        rows: [
          issue('child-2', {
            parentId: 'root',
            stage: 'done',
            closedReason: 'done',
            updatedAt: '2026-10-29T12:00:00Z',
          }),
        ] as never,
      })
      expect(word).toBe('Subtasks done')
      expect(voice).toEqual({ tone: 'settled', word, sub: '2/2' })
    } finally {
      stopWord()
      stopVoice?.()
      progress.mockRestore()
      timing.mockRestore()
      pool.dispose()
    }
  })
})
