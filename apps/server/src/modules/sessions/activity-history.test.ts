import { type AgentRuntimeState, asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { PodiumEventRecord } from '../../store/events'
import { openTestStore } from '../../test-support/open-test-store'
import { EventBus } from '../bus'
import {
  readSessionActivityHistory,
  SESSION_ACTIVITY_WINDOW_MS,
  SESSION_PHASE_EVENT,
  SessionActivityHistory,
} from './activity-history'

const RECORDED = { status: 'live' as const, agentKind: 'codex', cwd: '/repo' }

const NOW = Date.parse('2026-08-31T12:00:00.000Z')

function state(phase: AgentRuntimeState['phase']): AgentRuntimeState {
  return { phase, since: new Date(NOW).toISOString(), nativeSubagentCount: 0 }
}

function rig(clock: { now: number } = { now: NOW }): {
  bus: EventBus
  rows: PodiumEventRecord[]
  history: SessionActivityHistory
  /** The read, as any process makes it (POD-8408). */
  read(sessionIds: readonly string[]): ReturnType<typeof readSessionActivityHistory>
} {
  const bus = new EventBus()
  const rows: PodiumEventRecord[] = []
  const events = {
    async appendEventGrouped(
      input: Omit<PodiumEventRecord, 'id' | 'repoPath'> & { repoPath?: string | null },
    ) {
      rows.push({ id: rows.length + 1, repoPath: input.repoPath ?? null, ...input })
      return rows.length
    },
    async listKindSubjectSinceWithPrior(kind: string, subject: string, since: string) {
      const inWindow = rows.filter(
        (row) => row.kind === kind && row.subject === subject && row.ts >= since,
      )
      const prior = rows
        .filter((row) => row.kind === kind && row.subject === subject && row.ts < since)
        .at(-1)
      return [...(prior ? [prior] : []), ...inWindow]
    },
  }
  return {
    bus,
    rows,
    history: new SessionActivityHistory({ events, bus, now: () => clock.now }),
    read: async (sessionIds) =>
      await readSessionActivityHistory(events, sessionIds.map(asSessionId), clock.now),
  }
}

describe('SessionActivityHistory', () => {
  it('keeps the parent sample after a savepoint rollback and retries after a batch rollback', async () => {
    const store = await openTestStore(':memory:')
    const bus = new EventBus()
    const history = new SessionActivityHistory({ events: store.events, bus, now: () => NOW })
    const sessionId = asSessionId('s1')
    const record = (
      prev: AgentRuntimeState['phase'] | undefined,
      next: AgentRuntimeState['phase'],
    ) =>
      bus.emitDurable('session.stateRecorded', {
        ...RECORDED,
        sessionId,
        prev: prev ? state(prev) : undefined,
        next: state(next),
      })
    try {
      await store.transact(async () => await record(undefined, 'idle'))
      await store.transact(async () => {
        await record('idle', 'working')
        await expect(
          store.transact(async () => {
            await record('working', 'needs_user')
            throw new Error('abort savepoint')
          }),
        ).rejects.toThrow('abort savepoint')
        await record('working', 'idle')
      })
      await expect(
        store.transact(async () => {
          await record('idle', 'working')
          throw new Error('abort batch')
        }),
      ).rejects.toThrow('abort batch')
      await store.transact(async () => await record('idle', 'working'))
      const rows = await store.events.listEventsSince(0, { kinds: [SESSION_PHASE_EVENT] })
      expect(rows.map((row) => row.payload)).toEqual([
        { phase: 'idle', from: null },
        { phase: 'working', from: 'idle' },
        { phase: 'idle', from: 'working' },
        { phase: 'working', from: 'idle' },
      ])
    } finally {
      history.dispose()
      await store.close()
    }
  })

  it('records real phase flips and deduplicates same-phase refreshes', () => {
    const { bus, rows, history } = rig()
    const sessionId = asSessionId('s1')

    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: undefined,
      next: state('working'),
    })
    // A poll re-asserting the current phase is not a transition.
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: state('working'),
      next: state('working'),
    })
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: state('working'),
      next: state('needs_user'),
    })
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: state('needs_user'),
      next: state('working'),
    })

    expect(
      rows.map((row) => [row.kind, row.subject, (row.payload as { phase: string }).phase]),
    ).toEqual([
      [SESSION_PHASE_EVENT, 's1', 'working'],
      [SESSION_PHASE_EVENT, 's1', 'needs_user'],
      [SESSION_PHASE_EVENT, 's1', 'working'],
    ])
    history.dispose()
  })

  it('answers per session, omitting sessions with no recorded history', async () => {
    const { bus, history, read } = rig()
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId: asSessionId('s1'),
      prev: undefined,
      next: state('working'),
    })

    const result = await read(['s1', 'unknown'])
    expect(Object.keys(result.sessions)).toEqual(['s1'])
    expect(result.sessions.s1).toEqual([{ at: new Date(NOW).toISOString(), phase: 'working' }])
    expect(result.sampledAt).toBe(new Date(NOW).toISOString())
    history.dispose()
  })

  it('carries the pre-window phase in as the first sample', async () => {
    const clock = { now: NOW - SESSION_ACTIVITY_WINDOW_MS - 60_000 }
    const { bus, history, read } = rig(clock)
    const sessionId = asSessionId('s1')
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: undefined,
      next: state('working'),
    })
    clock.now = NOW
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: state('working'),
      next: state('idle'),
    })

    const samples = (await read([sessionId])).sessions.s1
    expect(samples?.map((sample) => sample.phase)).toEqual(['working', 'idle'])
    history.dispose()
  })
})
