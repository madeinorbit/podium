// @vitest-environment happy-dom
/**
 * A Concertmaster's sidebar row (POD-7705): the bot face stands where the
 * status dot was, and line 2 says what it is doing or how many things need
 * its person. Other rows keep their dot and their words.
 */

import { seedInstancePreferences } from '@podium/client-graph/instance-preferences-fixture'
import { reportAgents } from '@podium/client-graph/live-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorklistIssueRow } from './UnifiedIssueRow'

vi.mock('@/components/NotSavedMark', () => ({ NotSavedMark: () => null }))
const stamp = '2026-12-02T11:00:00.000Z'
afterEach(cleanup)

function poolWith(session: object, feature = true): MobxPool {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
  reportAgents(pool).online('host', true)
  pool.apply({
    type: 'replace',
    rows: [
      {
        kind: 'issue',
        id: 'mission',
        value: {
          id: 'mission',
          seq: 810,
          title: 'Ship the reporting service',
          stage: 'in_progress',
          repoPath: '/repo',
          createdAt: stamp,
          updatedAt: stamp,
        },
      },
      {
        kind: 'session',
        id: 'cm',
        value: {
          sessionId: 'cm',
          machineId: 'host',
          issueId: 'mission',
          cwd: '/repo',
          agentKind: 'claude-code',
          status: 'live',
          archived: false,
          createdAt: stamp,
          activityAt: stamp,
          agentState: {
            phase: 'idle',
            since: stamp,
            idle: { kind: 'done' },
            nativeSubagentCount: 0,
          },
          ...session,
        },
      },
    ] as never,
  })
  seedInstancePreferences(pool, {
    deployment: { updateChannel: 'edge' },
    experimental: { concertmaster: feature },
  })
  return pool
}

function renderRow(pool: MobxPool): void {
  render(
    <WorklistIssueRow
      model={worklistView(pool).row(pool.issueObject('mission'))}
      now={Date.parse(stamp)}
      onSelectIssue={() => {}}
      onSelectPanelForIssue={() => {}}
      onOpenIssue={() => {}}
      onRenameIssue={() => {}}
    />,
  )
}

it('draws the face for the dot and counts the open asks in attention ink', () => {
  const pool = poolWith({
    concertmaster: true,
    concertmasterAskedAt: '2026-12-02T10:51:00.000Z',
    concertmasterAskCount: 2,
  })
  try {
    renderRow(pool)
    const face = screen.getByTestId('concertmaster-face').querySelector('svg')
    expect(face?.getAttribute('data-tone')).toBe('waiting')
    expect(face?.getAttribute('data-gesture')).toBe('wait')
    expect(screen.queryByTestId('row-status-dot')).toBeNull()
    expect(screen.getByTestId('row-status-phrase').textContent).toBe('2 things need you')
    expect(screen.getByTestId('row-lifecycle-status').getAttribute('data-tone')).toBe('needs')
  } finally {
    // Unmount first: a disposed pool must not repaint a mounted row.
    cleanup()
    pool.dispose()
  }
})

it('says its murmur while it works', () => {
  const pool = poolWith({
    concertmaster: true,
    agentState: { phase: 'working', since: stamp, nativeSubagentCount: 0 },
  })
  try {
    renderRow(pool)
    const face = screen.getByTestId('concertmaster-face').querySelector('svg')
    expect(face?.getAttribute('data-tone')).toBe('live')
    expect(screen.getByTestId('row-status-phrase').textContent).toBe('Working on it')
  } finally {
    // Unmount first: a disposed pool must not repaint a mounted row.
    cleanup()
    pool.dispose()
  }
})

it('leaves the row as it was with the feature off', () => {
  const pool = poolWith({ concertmaster: true, concertmasterAskCount: 2 }, false)
  try {
    renderRow(pool)
    expect(screen.queryByTestId('concertmaster-face')).toBeNull()
    expect(screen.getByTestId('row-status-phrase').textContent).not.toContain('need')
  } finally {
    // Unmount first: a disposed pool must not repaint a mounted row.
    cleanup()
    pool.dispose()
  }
})
