import { asIssueId, asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { parseDaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import {
  SessionDaemonProjection,
  type SessionDaemonProjectionPorts,
  type SessionProjectionDaemonFrame,
} from './daemon-projection'
import { Session } from './session'
import { SessionBindingReceipts } from './session-binding'
import { SESSION_TRANSCRIPT_BYTES } from './transcript-buffer'

const machineId = asMachineId('projection-machine')
const sessionId = asSessionId('projection-session')
const cases: { name: string; frame: SessionProjectionDaemonFrame; fallback?: boolean }[] = [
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
    adoptWorktree: async () => {
      published.push('adopt')
    },
    issueIdOf: async () => asIssueId('projection-issue'),
  }
  return {
    projection: new SessionDaemonProjection(ports),
    ports,
    pending,
    published,
    save,
    session,
  }
}

it('retains the newest bounded tail under repeated 1 MiB single-item frames', async () => {
  const f = fixture()
  f.pending.resolve()
  const terminal = f.session.terminal
  vi.mocked(terminal.applyDelta).mockRestore()
  vi.mocked(terminal.transcriptItems).mockRestore()
  const mib = 1024 * 1024
  const count = (3 * SESSION_TRANSCRIPT_BYTES) / mib
  for (let index = 0; index < count; index++) {
    const item = {
      id: String(index),
      role: 'assistant',
      text: '界'.repeat(mib / 4),
      toolResult: '',
    }
    const frame = { type: 'transcriptDelta', sessionId, items: [item] }
    item.toolResult = 'x'.repeat(mib - Buffer.byteLength(JSON.stringify(frame)))
    const raw = JSON.stringify(frame)
    expect(Buffer.byteLength(raw)).toBe(mib)
    const parsed = parseDaemonMessage(raw)
    if (parsed.type !== 'transcriptDelta') throw new Error('expected a delta')
    await f.projection.handle(machineId, parsed)
    expect(terminal.transcriptItems().length).toBeLessThanOrEqual(SESSION_TRANSCRIPT_BYTES / mib)
  }
  const retained = terminal.transcriptItems()
  expect(Buffer.byteLength(JSON.stringify(retained))).toBeLessThanOrEqual(SESSION_TRANSCRIPT_BYTES)
  expect(retained.map((row) => row.id)).toEqual(
    Array.from({ length: SESSION_TRANSCRIPT_BYTES / mib }, (_, i) =>
      String(count - SESSION_TRANSCRIPT_BYTES / mib + i),
    ),
  )
})

it('refuses all projection frames from a machine that does not own the session', async () => {
  const f = fixture(true)
  f.pending.resolve()
  const other = asMachineId('other-machine')
  const context = vi.spyOn(f.session, 'setContextUsagePercent')
  const binding = vi.spyOn(f.ports.binding, 'observeResumeRef')
  await f.projection.handle(other, {
    type: 'transcriptDelta',
    sessionId,
    reset: true,
    items: [{ id: 'foreign', role: 'user', text: 'foreign prompt' }],
  })
  await f.projection.handle(other, { type: 'agentContext', sessionId, percent: 73 })
  await f.projection.handle(other, {
    type: 'sessionResumeRef',
    sessionId,
    resume: { kind: 'claude-session', value: 'foreign' },
  })
  expect(f.session.terminal.applyDelta).not.toHaveBeenCalled()
  expect(f.session.terminal.transcriptItems).not.toHaveBeenCalled()
  expect(context).not.toHaveBeenCalled()
  expect(binding).not.toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
  expect(f.published).toEqual([])
})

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
          name === 'transcript'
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

describe('the sessionCwd report (POD-8004)', () => {
  const folder = { sessionId, cwd: '/new', kind: 'worktree' as const, repoRoot: '/repo' }

  it('writes a moved folder, then adopts in the same apply; broadcasts only after the commit', async () => {
    const f = fixture()
    let settled = false
    const applied = f.projection.reportCwd(machineId, folder).then((after) => {
      settled = true
      return after
    })
    await Promise.resolve()
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)
    expect(f.published).toEqual([])
    f.pending.resolve()
    const after = await applied
    expect(f.session.cwd).toBe('/new')
    // Adopted inside the apply (the report's transaction); the broadcast waits for the commit.
    expect(f.published).toEqual(['adopt'])
    await after?.()
    expect(f.published).toEqual(['adopt', 'sessions'])
  })

  it('an unchanged folder writes nothing, still adopts, and broadcasts nothing', async () => {
    const f = fixture()
    f.pending.resolve()
    await f.projection.reportCwd(machineId, folder)
    f.published.length = 0
    f.save.mockClear()
    const after = await f.projection.reportCwd(machineId, {
      ...folder,
      declaredAt: '2026-12-09T10:00:00.000Z',
    })
    expect(f.save).not.toHaveBeenCalled()
    expect(after).toBeUndefined()
    expect(f.published).toEqual(['adopt'])
  })

  it('ignores a report from another machine', async () => {
    const f = fixture()
    f.pending.resolve()
    expect(await f.projection.reportCwd(asMachineId('another'), folder)).toBeUndefined()
    expect(f.session.cwd).toBe('/old')
    expect(f.published).toEqual([])
  })

  it('a failed adoption fails the apply, so the batch is retried or parked, never half-saved', async () => {
    const f = fixture()
    f.pending.resolve()
    const failure = new Error('adoption failed')
    const projection = new SessionDaemonProjection({
      ...f.ports,
      adoptWorktree: async () => {
        throw failure
      },
    })
    await expect(projection.reportCwd(machineId, folder)).rejects.toBe(failure)
  })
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
  })

  it("does not read a snapshot's title: titles arrive as sessionTitle reports only (POD-8002)", async () => {
    const f = fixture(true)
    f.pending.resolve()
    const at = '2026-09-01T00:00:00.000Z'
    await f.projection.metadataSnapshot(sessionId, {
      binding: {
        sessionId,
        driver: 'codex-app-server',
        family: 'server',
        harness: 'codex',
        workdir: '/repo',
        resume: null,
        process: { key: 'process' },
        bindingVersion: 1,
      },
      title: 'Thread name',
      state: {},
      cursor: { segmentId: 'metadata', components: { seq: 1 } },
      observerGeneration: 1,
      turnEpoch: 1,
      interactions: [],
      at,
    })
    expect(f.session.title).toBe('Old title')
    expect(f.save).not.toHaveBeenCalled()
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

  it('keeps the first-prompt fallback until a specific title arrives', async () => {
    const f = ready()
    await f.projection.promptTitle(sessionId)
    expect(f.session.title).toBe('A useful prompt title')
    await f.projection.reportTitle(machineId, report('Claude Code'))
    expect(f.session.title).toBe('A useful prompt title')
    await f.projection.reportTitle(machineId, report('Better summary'))
    expect(f.session.title).toBe('Better summary')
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

/**
 * THE `sessionModel`, `sessionMode` AND `sessionColor` REPORTS ON THE SERVER (POD-8002): applied
 * through the session's own setter, the row written only when the value moved, the sessions
 * broadcast only after the commit and only then.
 */
describe('model, mode and colour report apply', () => {
  const ready = () => {
    const f = fixture()
    f.pending.resolve()
    return f
  }

  it('writes the row once per real change and broadcasts only after the commit', async () => {
    const f = ready()
    f.session.requestedModel = 'requested-model'
    f.session.requestedEffort = 'low'
    const model = { sessionId, model: 'actual-model', effort: 'high' }
    const after = await f.projection.reportModel(machineId, model)
    expect(f.save).toHaveBeenCalledTimes(1)
    // Nothing is published before the batch committed.
    expect(f.published).toEqual([])
    await after?.()
    expect(f.published).toEqual(['sessions'])
    // The same value again (a batch applied twice): no write, nothing to run after.
    await expect(f.projection.reportModel(machineId, model)).resolves.toBeUndefined()
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.session).toMatchObject({
      observedModel: 'actual-model',
      observedEffort: 'high',
      requestedModel: 'requested-model',
      requestedEffort: 'low',
    })

    await (await f.projection.reportMode(machineId, { sessionId, mode: 'plan' }))?.()
    await (await f.projection.reportColor(machineId, { sessionId, color: 'Blue' }))?.()
    expect(f.session).toMatchObject({ observedMode: 'plan', agentColor: 'blue' })
    expect(f.save).toHaveBeenCalledTimes(3)
    await expect(
      f.projection.reportMode(machineId, { sessionId, mode: 'plan' }),
    ).resolves.toBeUndefined()
    await expect(
      f.projection.reportColor(machineId, { sessionId, color: 'blue' }),
    ).resolves.toBeUndefined()
    // Claude's "no colour" clears it.
    await f.projection.reportColor(machineId, { sessionId, color: 'default' })
    expect(f.session.agentColor).toBeUndefined()
    expect(f.save).toHaveBeenCalledTimes(4)
  })

  it('N real changes write the row N times (8)', async () => {
    const f = ready()
    for (let i = 0; i < 5; i++) {
      await f.projection.reportModel(machineId, { sessionId, model: `model-${i}` })
      await f.projection.reportModel(machineId, { sessionId, model: `model-${i}` })
    }
    expect(f.save).toHaveBeenCalledTimes(5)
  })

  it('ignores a report for a session of another machine', async () => {
    const f = ready()
    const other = asMachineId('other-machine')
    await f.projection.reportModel(other, { sessionId, model: 'm' })
    await f.projection.reportMode(other, { sessionId, mode: 'plan' })
    await f.projection.reportColor(other, { sessionId, color: 'blue' })
    expect(f.save).not.toHaveBeenCalled()
  })
})
