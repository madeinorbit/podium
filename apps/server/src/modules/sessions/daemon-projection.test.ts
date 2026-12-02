import { asIssueId, asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  SessionDaemonProjection,
  type SessionDaemonProjectionPorts,
  type SessionProjectionDaemonFrame,
} from './daemon-projection'
import { Session } from './session'
import { SessionBindingReceipts } from './session-binding'

const machineId = asMachineId('projection-machine')
const sessionId = asSessionId('projection-session')
const cases: { name: string; frame: SessionProjectionDaemonFrame; fallback?: boolean }[] = [
  { name: 'color', frame: { type: 'agentColor', sessionId, color: 'blue' } },
  { name: 'model', frame: { type: 'agentModel', sessionId, model: 'new-model' } },
  { name: 'cwd', frame: { type: 'sessionCwd', sessionId, cwd: '/new' } },
  { name: 'transcript', frame: { type: 'transcriptDelta', sessionId, items: [] } },
  {
    name: 'prompt title',
    frame: { type: 'transcriptDelta', sessionId, items: [] },
    fallback: true,
  },
]

function fixture(fallback = false, agentKind: 'claude-code' | 'codex' = 'claude-code') {
  const session = new Session({
    ownerUserId: firstAdminMemberId(),
    sessionId,
    machineId,
    durableLabel: 'projection-session',
    agentKind,
    cwd: '/old',
    title: 'Old title',
    origin: { kind: 'spawn' },
    createdAt: '2026-09-07T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    toDaemon: vi.fn(),
    issueId: asIssueId('projection-issue'),
  })
  session.titleLocked = !fallback
  vi.spyOn(session.terminal, 'applyDelta').mockReturnValue(!fallback)
  vi.spyOn(session.terminal, 'transcriptItems').mockReturnValue([
    { id: 'prompt', role: 'user', text: 'A useful prompt title', cursor: 'c1' },
  ])
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  const pending = { promise, resolve, reject }
  const published: string[] = []
  const save = vi.fn(async () => {
    await pending.promise
  })
  const ports: SessionDaemonProjectionPorts = {
    sessions: new Map([[sessionId, session]]),
    binding: new SessionBindingReceipts({
      memory: { ensureConversationIdentity: vi.fn(), linkConversationSegment: vi.fn() },
      now: () => 0,
      sessions: () => [session],
      session: () => session,
      sessionOwner: async () => undefined,
      write: save,
      broadcastSessions: vi.fn(),
      toMachine: vi.fn(),
    }),
    draft: (s) => s.captureDurableState(),
    persist: save,
    persistDraft: async (s, draft) => {
      await save()
      s.installDurableState(draft)
    },
    write: async (s, mutate) => {
      const draft = s.captureDurableState()
      mutate(draft)
      await save()
      s.installDurableState(draft)
    },
    broadcastSessions: () => {
      published.push('sessions')
    },
    transcriptDelta: () => {
      published.push('transcript')
    },
    adoptWorktree: () => {
      published.push('adopt')
    },
    recordSessionGitActivity: vi.fn(),
  }
  return { projection: new SessionDaemonProjection(ports), pending, published, save, session }
}

describe('daemon projection write completion', () => {
  for (const { name, frame, fallback } of cases) {
    it(`${name} waits for persistence before completion and dependent publication`, async () => {
      const f = fixture(fallback)
      let completed = false
      const handled = f.projection.handle(machineId, frame).then(() => {
        completed = true
      })
      try {
        await Promise.resolve()
        expect(f.save).toHaveBeenCalledTimes(1)
        expect(completed).toBe(false)
        // The already-existing transcript event precedes only the fallback title write.
        expect(f.published).toEqual(fallback ? ['transcript'] : [])
        f.pending.resolve()
        await handled
        expect(f.published).toEqual(
          name === 'cwd'
            ? ['sessions', 'adopt']
            : name === 'transcript'
              ? ['sessions', 'transcript']
              : fallback
                ? ['transcript']
                : ['sessions'],
        )
      } finally {
        f.pending.resolve()
        await handled
      }
    })

    it(`${name} propagates the write rejection without dependent publication`, async () => {
      const f = fixture(fallback)
      const failure = new Error(`projection-${name}-write-failed`)
      const handled = f.projection.handle(machineId, frame)
      const rejected = expect(handled).rejects.toBe(failure)
      f.pending.reject(failure)
      await rejected
      expect(f.published).toEqual(fallback ? ['transcript'] : [])
    })
  }
})

describe('contract metadata projection', () => {
  const observation = (
    seq: number,
    change: import('@podium/protocol/daemon').SessionMetadataChange,
    generation = 1,
  ): import('@podium/protocol/daemon').SessionMetadataObservation => ({
    t: 'metadata',
    change,
    at: '2026-09-01T00:00:00.000Z',
    provenance: 'live',
    cursor: { segmentId: 'metadata', components: { seq } },
    observerGeneration: generation,
    turnEpoch: 1,
  })

  it('deduplicates compatibility frames and native events without changing requested settings or user naming', async () => {
    const f = fixture()
    f.pending.resolve()
    f.session.name = 'User name'
    f.session.nameSource = 'user'
    f.session.requestedModel = 'requested-model'
    f.session.requestedEffort = 'low'
    const event = observation(1, {
      kind: 'model',
      source: 'native',
      model: 'actual-model',
      effort: 'high',
    })
    await f.projection.handle(machineId, {
      type: 'agentModel',
      sessionId,
      model: 'actual-model',
      effort: 'high',
    })
    await f.projection.runtimeEvent(sessionId, event)
    await f.projection.runtimeEvent(sessionId, event)
    expect(f.save).toHaveBeenCalledTimes(1)
    await f.projection.runtimeEvent(
      sessionId,
      observation(2, { kind: 'title', source: 'native', title: 'Agent summary' }),
    )
    expect(f.session).toMatchObject({
      name: 'User name',
      nameSource: 'user',
      title: 'Agent summary',
      observedModel: 'actual-model',
      observedEffort: 'high',
      requestedModel: 'requested-model',
      requestedEffort: 'low',
    })
  })

  it('hydrates snapshot metadata but rejects stale bootstrap racing a live update', async () => {
    const f = fixture()
    f.pending.resolve()
    const old = observation(1, { kind: 'context', source: 'transcript', percent: 80 })
    const snapshot: import('@podium/protocol/daemon').SessionSnapshot = {
      binding: {
        sessionId,
        driver: 'terminal-claude',
        family: 'terminal',
        harness: 'claude-code',
        workdir: '/repo',
        resume: null,
        process: { key: 'process' },
        bindingVersion: 1,
      },
      metadata: [old],
      state: {},
      cursor: old.cursor,
      observerGeneration: 1,
      turnEpoch: 1,
      interactions: [],
      at: old.at,
    }
    await f.projection.metadataSnapshot(sessionId, snapshot)
    expect(f.session.contextUsagePercent).toBe(80)
    await f.projection.runtimeEvent(
      sessionId,
      observation(2, { kind: 'context', source: 'transcript', percent: 0 }),
    )
    await f.projection.metadataSnapshot(sessionId, snapshot)
    expect(f.session.contextUsagePercent).toBe(0)
    // Context use is a live reading (POD-6764): it is never written to the row.
    expect(f.save).not.toHaveBeenCalled()
    await f.projection.runtimeEvent(
      sessionId,
      observation(3, { kind: 'color', source: 'transcript', color: 'blue' }),
    )
    await f.projection.runtimeEvent(
      sessionId,
      observation(4, { kind: 'color', source: 'transcript', color: 'default' }),
    )
    expect(f.session.agentColor).toBeUndefined()
  })

  it('keeps first-prompt fallback and stable title persistence on the contract path', async () => {
    vi.useFakeTimers()
    const f = fixture(true)
    f.pending.resolve()
    try {
      await f.projection.promptTitle(sessionId)
      expect(f.session.title).toBe('A useful prompt title')
      await f.projection.runtimeEvent(
        sessionId,
        observation(1, { kind: 'title', source: 'osc', title: 'Claude Code' }),
      )
      expect(f.session.title).toBe('A useful prompt title')
      await f.projection.runtimeEvent(
        sessionId,
        observation(2, { kind: 'title', source: 'osc', title: '◐ Better summary' }),
      )
      await f.projection.runtimeEvent(
        sessionId,
        observation(3, { kind: 'title', source: 'osc', title: '◑ Better summary' }),
      )
      expect(f.session.title).toBe('Better summary')
      await vi.advanceTimersByTimeAsync(500)
      expect(f.published.filter((entry) => entry === 'title')).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses OSC titles for Codex even if the host forwards a spinner', async () => {
    const f = fixture(false, 'codex')
    f.pending.resolve()
    await f.projection.runtimeEvent(
      sessionId,
      observation(1, { kind: 'title', source: 'native', title: 'Native summary' }),
    )
    await f.projection.runtimeEvent(
      sessionId,
      observation(2, { kind: 'title', source: 'osc', title: '◐ project' }),
    )
    expect(f.session.title).toBe('Native summary')
  })
})

/**
 * THE `sessionTitle` REPORT ON THE SERVER (POD-7671). The daemon filtered the title already; the
 * server runs the same stateless filters again and keeps only what needs its own state.
 */
describe('sessionTitle report apply', () => {
  const report = (title: string, source: 'osc' | 'native' = 'osc') => ({ sessionId, title, source })
  const ready = (agentKind: 'claude-code' | 'codex' = 'claude-code') => {
    const f = fixture(true, agentKind)
    f.pending.resolve()
    return f
  }

  it('a generic Claude title does not replace a specific one', async () => {
    const f = ready()
    await f.projection.reportTitle(machineId, report('Fixing the parser'))
    expect(f.session).toMatchObject({ title: 'Fixing the parser', titleLocked: true })
    await f.projection.reportTitle(machineId, report('Claude Code'))
    expect(f.session.title).toBe('Fixing the parser')
    expect(f.save).toHaveBeenCalledTimes(1)
  })

  it('a specific title replaces a generic one, and locks it', async () => {
    const f = ready()
    f.session.title = ''
    await f.projection.reportTitle(machineId, report('Claude Code'))
    expect(f.session).toMatchObject({ title: 'Claude Code', titleLocked: false })
    await f.projection.reportTitle(machineId, report('Fixing the parser'))
    expect(f.session).toMatchObject({ title: 'Fixing the parser', titleLocked: true })
    expect(f.save).toHaveBeenCalledTimes(2)
  })

  it('writes a title that arrives as a report and on the runtime event stream once', async () => {
    const f = ready()
    await f.projection.reportTitle(machineId, report('Fixing the parser', 'native'))
    await f.projection.runtimeEvent(sessionId, {
      t: 'metadata',
      change: { kind: 'title', source: 'native', title: 'Fixing the parser' },
      at: '2026-09-01T00:00:00.000Z',
      provenance: 'live',
      cursor: { segmentId: 'metadata', components: { seq: 1 } },
      observerGeneration: 1,
      turnEpoch: 1,
    })
    // And the other way round: the runtime stream first, then the report.
    await f.projection.runtimeEvent(sessionId, {
      t: 'metadata',
      change: { kind: 'title', source: 'osc', title: '✳ Next step' },
      at: '2026-09-01T00:00:01.000Z',
      provenance: 'live',
      cursor: { segmentId: 'metadata', components: { seq: 2 } },
      observerGeneration: 1,
      turnEpoch: 1,
    })
    await f.projection.reportTitle(machineId, report('Next step'))
    expect(f.session.title).toBe('Next step')
    expect(f.save).toHaveBeenCalledTimes(2)
  })

  it('ignores, without an error, a title the stateless filters drop', async () => {
    const f = ready()
    const before = f.session.title
    for (const title of ['<command-name>/model</command-name>', '⠹', '✳ ', '···']) {
      await expect(f.projection.reportTitle(machineId, report(title))).resolves.toBeUndefined()
    }
    expect(f.session.title).toBe(before)
    expect(f.save).not.toHaveBeenCalled()
  })

  it('ignores an osc title of a harness with oscTitle: false, keeps its native one', async () => {
    const f = ready('codex')
    await f.projection.reportTitle(machineId, report('◐ project', 'osc'))
    expect(f.save).not.toHaveBeenCalled()
    await f.projection.reportTitle(machineId, report('Native summary', 'native'))
    expect(f.session.title).toBe('Native summary')
  })

  it('ignores a report for a session of another machine', async () => {
    const f = ready()
    await f.projection.reportTitle(asMachineId('other-machine'), report('Fixing the parser'))
    expect(f.save).not.toHaveBeenCalled()
  })
})
