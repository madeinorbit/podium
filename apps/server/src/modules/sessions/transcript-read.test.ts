/**
 * A SESSION'S TRANSCRIPT, from its machine's `transcript.read` query or from the lake (POD-8163;
 * the single Store read path of POD-4783). The session is its row; the machine is played by the
 * query port.
 */
import { asMachineId, asSessionId, firstAdminMemberId, type TranscriptItem } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { MachineQueryRefused } from '../machine-queries'
import { SessionTranscripts, type TranscriptSlice } from './transcript-read'

const sessionId = asSessionId('history-session')
const machineId = asMachineId('machine')
const reader = { kind: 'user' as const, id: firstAdminMemberId() }
const machineRow: TranscriptItem = {
  id: 'daemon-stable',
  cursor: 'daemon-cursor',
  role: 'assistant',
  text: 'hello',
}
const lakeRow: TranscriptItem = {
  id: 'lake-stable',
  cursor: 'lake-cursor',
  role: 'assistant',
  text: 'lake hello',
}
const input = { sessionId, direction: 'before' as const, limit: 2 }

function setup(opts?: { predecessors?: boolean; online?: boolean }) {
  const row = {
    id: sessionId,
    machineId,
    cwd: '/repo',
    agentKind: 'codex',
    resumeKind: 'codex-thread',
    resumeValue: 'thread-1',
    deletedAt: null as string | null,
  }
  const runtimeEvents: unknown[] = []
  const getSession = vi.fn(async () => row)
  const store = {
    sessions: { getSession },
    events: { listRuntimeTranscriptEvents: async () => runtimeEvents },
    // The machine's link, as its row says: one process holds it, or none.
    machineLinks: {
      of: async () =>
        (opts?.online ?? true) ? { holder: 'machine-process', address: 'local' } : undefined,
    },
  } as unknown as Pick<SessionStore, 'sessions' | 'events' | 'machineLinks'>
  const lake = {
    pathHint: vi.fn(async () => undefined),
    hasPredecessors: vi.fn(async () => opts?.predecessors ?? false),
    readWindow: vi.fn(
      async (): Promise<TranscriptSlice | undefined> => ({
        items: [lakeRow],
        head: 'archive-head',
        tail: 'archive-tail',
        hasMore: false,
      }),
    ),
  }
  const ask = vi.fn(async (): Promise<unknown> => ({ items: [], hasMore: false }))
  const canReadSession = vi.fn(async () => true)
  const transcripts = new SessionTranscripts({
    store,
    queries: { ask } as never,
    lake,
    canReadSession,
    machineName: async () => 'machine',
    // An api process cannot know: the row decides.
    linkedHere: () => undefined,
  })
  const answerMachine = (items: TranscriptItem[]) => {
    ask.mockResolvedValue({ items, hasMore: false })
  }
  return { transcripts, lake, row, ask, canReadSession, getSession, runtimeEvents, answerMachine }
}

describe('a session transcript read from its row', () => {
  it("serves a live session from its machine's transcript.read", async () => {
    const { transcripts, lake, ask, answerMachine } = setup()
    answerMachine([machineRow])
    const page = await transcripts.read(input, reader)
    expect(page.items).toEqual([machineRow])
    expect(page.reset).toBeUndefined()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask).toHaveBeenCalledWith(K.transcriptRead, machineId, {
      sessionId,
      direction: 'before',
      limit: 2,
    })
    expect(lake.readWindow).not.toHaveBeenCalled()
  })

  it("falls back to the lake when the machine's answer is empty", async () => {
    const { transcripts, lake, answerMachine } = setup()
    answerMachine([])
    const page = await transcripts.read(input, reader)
    expect(page.items).toEqual([lakeRow])
    expect(page.head).toBe('archive-head')
    expect(page.offline).toBeUndefined()
    expect(lake.readWindow).toHaveBeenCalled()
  })

  it('reads a predecessor chain from the lake even while the machine is online', async () => {
    const { transcripts, lake, ask, answerMachine } = setup({ predecessors: true })
    answerMachine([machineRow])
    const page = await transcripts.read(input, reader)
    expect(page.items).toEqual([lakeRow])
    expect(ask).not.toHaveBeenCalled()
    expect(lake.readWindow).toHaveBeenCalled()
  })

  it('reads from the lake, and asks nothing, when the machine holds no link', async () => {
    const { transcripts, lake, ask } = setup({ online: false })
    const page = await transcripts.read(input, reader)
    expect(page.items).toEqual([lakeRow])
    expect(page.offline).toEqual({ machineName: 'machine' })
    expect(ask).not.toHaveBeenCalled()
    expect(lake.readWindow).toHaveBeenCalled()
  })

  it('marks an empty offline page with the machine name (POD-4808 half 1)', async () => {
    const { transcripts, lake } = setup({ online: false })
    lake.readWindow.mockResolvedValue(undefined)
    const page = await transcripts.read(input, reader)
    expect(page).toEqual({ items: [], hasMore: false, offline: { machineName: 'machine' } })
  })

  it('a link lost before the ask (machine-offline) serves the lake, marked offline', async () => {
    const { transcripts, ask } = setup()
    ask.mockRejectedValue(new MachineQueryRefused('machine-offline'))
    const page = await transcripts.read(input, reader)
    expect(page.items).toEqual([lakeRow])
    expect(page.offline).toEqual({ machineName: 'machine' })
  })

  it.each([
    'timeout',
    'link-lost',
    'failed',
  ] as const)('a %s refusal serves the lake, as an unanswered read did', async (reason) => {
    const { transcripts, ask } = setup()
    ask.mockRejectedValue(new MachineQueryRefused(reason))
    const page = await transcripts.read(input, reader)
    expect(page.items).toEqual([lakeRow])
    expect(page.offline).toBeUndefined()
  })

  it('passes an anchor and a direction through to the machine', async () => {
    const { transcripts, lake, ask, answerMachine } = setup()
    answerMachine([machineRow])
    await transcripts.read({ ...input, direction: 'after', anchor: 'native-anchor' }, reader)
    expect(ask).toHaveBeenCalledWith(K.transcriptRead, machineId, {
      sessionId,
      anchor: 'native-anchor',
      direction: 'after',
      limit: 2,
    })
    expect(lake.readWindow).not.toHaveBeenCalled()
  })

  it('gives a client holding a retired runtime cursor a clean first page, not an error', async () => {
    const { transcripts, lake, ask, answerMachine } = setup()
    answerMachine([machineRow])
    for (const direction of ['before', 'after'] as const) {
      const page = await transcripts.read(
        { ...input, direction, anchor: 'runtime-history:garbage' },
        reader,
      )
      expect(page).toMatchObject({ reset: true, items: [machineRow] })
    }
    // The retired cursor never reaches the machine or the lake as an anchor.
    for (const call of ask.mock.calls as unknown as [unknown, unknown, { anchor?: string }][]) {
      expect(call[2].anchor).toBeUndefined()
    }
    expect(lake.readWindow).not.toHaveBeenCalled()
  })

  it('checks permission before any row, lake, machine or cursor operation', async () => {
    const { transcripts, lake, ask, canReadSession, getSession } = setup()
    canReadSession.mockResolvedValue(false)
    expect(
      await transcripts.read({ ...input, anchor: 'runtime-history:garbage' }, reader),
    ).toEqual({ items: [], hasMore: false })
    expect(getSession).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(lake.readWindow).not.toHaveBeenCalled()
    expect(lake.hasPredecessors).not.toHaveBeenCalled()
  })

  it('reads a deleted session as an empty page and asks nothing', async () => {
    const { transcripts, row, ask } = setup()
    row.deletedAt = '2026-12-01T00:00:00.000Z'
    expect(await transcripts.read(input, reader)).toEqual({ items: [], hasMore: false })
    expect(ask).not.toHaveBeenCalled()
  })

  it('merges the stored runtime items onto the unanchored latest page only', async () => {
    const { transcripts, runtimeEvents, answerMachine } = setup()
    answerMachine([machineRow])
    runtimeEvents.push({
      t: 'item',
      item: { kind: 'complete', item: { ...machineRow, text: 'completed' } },
    })
    const latest = await transcripts.read(input, reader)
    expect(latest.items).toEqual([{ ...machineRow, text: 'completed' }])
    const anchored = await transcripts.read({ ...input, anchor: 'native-anchor' }, reader)
    expect(anchored.items).toEqual([machineRow])
  })
})
