import { asIssueId, asRepoId, asSessionId, firstAdminMemberId } from '@podium/model'
import { Ledger } from '@podium/sync'
import { fixtureWriteScope, testLedgerWriter } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Session } from '../modules/sessions/session'
import {
  type SessionStatePorts,
  SessionStateService,
} from '../modules/sessions/session-state/service'
import { RUNTIME_EVENT_LOG_KIND } from '../store/events'
import { installCaptureOracle } from '../test-support/capture-oracle'
import { installChangeLogHooks } from '../test-support/change-log-hooks'
import { followed } from '../test-support/followed-fields'
import { issueRowFixture } from '../test-support/issue-row'
import { openTestStore } from '../test-support/open-test-store'
import { logStoreRecords } from '../test-support/record-writer'
import { seedRows } from '../test-support/seed-rows'
import { seedSessionRow } from '../test-support/session-row-seed'
import { installSessionSourceWrites } from './session-source-writes'

const stores: Awaited<ReturnType<typeof openTestStore>>[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
})

async function fixture() {
  const store = await openTestStore(':memory:')
  stores.push(store)
  // On the Postgres leg every commit's capture is held against the oracle's triggers.
  await installCaptureOracle(store)
  const ledger = new Ledger({
    repo: store.sync,
    records: await logStoreRecords(store),
    now: () => Date.parse('2026-11-11T00:00:00.000Z'),
    transact: (fn) => store.transact(fn),
  })
  const writer = testLedgerWriter(ledger)
  installSessionSourceWrites(store, writer)
  installChangeLogHooks(store, writer)
  const session = new Session({
    sessionId: asSessionId('source-session'),
    ownerUserId: await firstAdminMemberId(store),
    machineId: store.hostMachine!.id,
    durableLabel: 'source-session',
    agentKind: 'claude-code',
    cwd: '/repo/work',
    title: 'Source session',
    origin: { kind: 'spawn' },
    createdAt: '2026-11-10T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    toDaemon: () => {},
  })
  const save = async () =>
    await writer.commit({
      write: async (scope) => await seedSessionRow(store, scope, session.toRow()),
    })
  await save()
  const changes = async (cursor: number) =>
    ((await ledger.changesSince(cursor)) ?? []).filter((change) => change.entity === 'session')
  return { store, ledger, writer, session, save, changes }
}

describe('session source writes compare before they write', () => {
  it('logs queue membership immediately, dedups an unchanged queue and rolls back a failed append', async () => {
    const f = await fixture()
    const queued = { id: 'queued', sessionId: f.session.sessionId, text: 'hello', queuedAt: 1 }
    const cursor = await f.ledger.cursor()
    await f.store.sync.enqueueMessage(queued)
    expect(await f.changes(cursor)).toHaveLength(1)
    const afterEnqueue = await f.ledger.cursor()
    await f.store.sync.enqueueMessage(queued)
    expect(await f.changes(afterEnqueue)).toEqual([])
    vi.spyOn(f.store.sync, 'appendChanges').mockRejectedValueOnce(new Error('append refused'))
    await expect(f.store.sync.deleteQueuedMessage(queued.id)).rejects.toThrow('append refused')
    expect(await f.store.sync.listQueuedMessages(f.session.sessionId)).toHaveLength(1)
    await f.store.sync.deleteUnreservedQueuedMessage(queued.id)
    expect(await f.changes(afterEnqueue)).toHaveLength(1)
  })

  // THE SAVED MARKS OF A QUEUED ROW (POD-7911, design POD-7834 D3, D4). The failure mark is a
  // column no record reads: setting it appends no change, so it reaches no client app. The claim
  // deletes the row, which the session record's queue count reads: one change, like a delete.
  it('appends no change for the failure mark and one for the claim, each answering one caller', async () => {
    const f = await fixture()
    const queued = { id: 'marked', sessionId: f.session.sessionId, text: 'hello', queuedAt: 1 }
    await f.store.sync.enqueueMessage(queued)
    const cursor = await f.ledger.cursor()
    expect(await f.store.sync.markQueuedFailureReported(queued.id, 5)).toBe(true)
    expect(await f.store.sync.markQueuedFailureReported(queued.id, 6)).toBe(false)
    expect(await f.ledger.cursor()).toBe(cursor)
    expect(await f.changes(cursor)).toEqual([])
    const [first, second] = await Promise.all([
      f.store.sync.claimQueuedMessage(queued.id),
      f.store.sync.claimQueuedMessage(queued.id),
    ])
    const won = [first, second].filter((row) => row !== undefined)
    expect(won).toHaveLength(1)
    expect(won[0]).toMatchObject({ id: queued.id, text: 'hello', queuedAt: 1 })
    expect(await f.store.sync.listQueuedMessages(f.session.sessionId)).toEqual([])
    expect(await f.changes(cursor)).toHaveLength(1)
    // A row that is gone takes no mark and no claim.
    expect(await f.store.sync.markQueuedFailureReported(queued.id, 7)).toBe(false)
    expect(await f.store.sync.claimQueuedMessage(queued.id)).toBeUndefined()
  })

  it('logs a conversation mapping for a parked session, including a batched discovery', async () => {
    const f = await fixture()
    f.session.resume = { kind: 'claude-session', value: 'native-session' }
    await f.save()
    const cursor = await f.ledger.cursor()
    await f.store.conversations.registry.ensureMany(f.store.hostMachine!.id, [
      { nativeId: 'native-session', providerId: 'claude-code' },
    ])
    expect(await f.changes(cursor)).toHaveLength(1)
    const after = await f.ledger.cursor()
    await f.store.conversations.registry.ensure({
      machineId: f.store.hostMachine!.id,
      nativeId: 'native-session',
      providerId: 'claude-code',
    })
    expect(await f.changes(after)).toEqual([])
  })

  it('logs the repository identity a permanent draft ref derives from the registry', async () => {
    const f = await fixture()
    followed(f.session).refDraft = 1
    await f.save()
    const cursor = await f.ledger.cursor()
    await f.store.repos.addRepo(
      '/repo',
      f.store.hostMachine!.id,
      'https://example.com/team/repo.git',
      'TEST',
    )
    expect(await f.changes(cursor)).toHaveLength(1)
    const after = await f.ledger.cursor()
    await f.store.repos.removeRepo('/repo', f.store.hostMachine!.id)
    expect(await f.changes(after)).toHaveLength(1)
  })

  it('logs a birth issue number changed by the source issue write', async () => {
    const f = await fixture()
    const issue = issueRowFixture({
      seq: 1,
      repoPath: '/repo',
      parentId: null,
      ownerUserId: f.session.ownerUserId,
    })
    await seedRows(f.store, () => f.store.issues.upsertIssue(fixtureWriteScope(), issue))
    followed(f.session).refIssueId = issue.id
    followed(f.session).refLetter = 'A'
    await f.save()
    const repoId = asRepoId('repo-upgraded')
    await seedRows(f.store, () =>
      f.store.issues.upsertIssue(
        fixtureWriteScope(),
        issueRowFixture({
          id: asIssueId('target-issue'),
          repoPath: '/other',
          repoId,
          seq: 1,
          parentId: null,
          ownerUserId: f.session.ownerUserId,
        }),
      ),
    )
    const cursor = await f.ledger.cursor()
    await f.store.issues.assignRepoIdToIssuesUnder(repoId, '/repo')
    expect(await f.changes(cursor)).toHaveLength(1)
    expect(await f.ledger.authority.snapshot('session')).toContainEqual(
      expect.objectContaining({ sessionId: f.session.sessionId, refSeq: 2, refRepoId: repoId }),
    )
  })

  it('logs the loss of transcript evidence in the retention write', async () => {
    const f = await fixture()
    const eventId = await f.store.events.appendEvent({
      ts: '2026-01-01T00:00:00.000Z',
      kind: RUNTIME_EVENT_LOG_KIND,
      subject: f.session.sessionId,
      payload: { t: 'item', item: { kind: 'complete' } },
    })
    await f.store.events.saveRuntimeEventProjectionCursor(
      'runtime.board.v1',
      eventId,
      '2026-11-11T00:00:00.000Z',
    )
    const cursor = await f.ledger.cursor()
    await f.store.events.pruneEventBatch({ cutoff: '2026-02-01T00:00:00.000Z', capThroughId: 0 })
    expect(await f.changes(cursor)).toHaveLength(1)
  })

  it('builds the record for an observer lease only when it becomes bound (POD-6970, POD-7757)', async () => {
    const f = await fixture()
    const sessionId = f.session.sessionId
    await seedRows(
      f.store,
      async () => await f.store.observationCheckpoints.advanceGeneration(sessionId, 'codex', null),
    )
    const commit = async (write: () => Promise<unknown>) =>
      await f.writer.commit({ write: async () => void (await write()) })
    // One read of the session's offers per record build.
    const builds = vi.spyOn(f.store.sessions, 'offersOf')
    let cursor = await f.ledger.cursor()
    // The daemon's identity report names the provider session: the conversation is bound.
    await commit(() =>
      f.store.observationCheckpoints.applyIdentity({
        sessionId,
        provider: 'codex',
        providerSessionId: 'thread',
        bindingVersion: 1,
        observationGeneration: 1,
      }),
    )
    expect(builds).toHaveBeenCalled()
    expect(await f.changes(cursor)).toHaveLength(1)
    // Fences move only the generation, a rebind moves one bound conversation to another:
    // the record does not change, so it is not built.
    builds.mockClear()
    cursor = await f.ledger.cursor()
    for (let fence = 0; fence < 3; fence++)
      await commit(() => f.store.observationCheckpoints.advanceGeneration(sessionId, 'codex', null))
    await commit(() =>
      f.store.observationCheckpoints.rebindExact({
        sessionId,
        provider: 'codex',
        providerSessionId: 'thread',
        bindingVersion: 1,
        observationGeneration: 4,
        nextProviderSessionId: 'thread-next',
      }),
    )
    expect(builds).not.toHaveBeenCalled()
    expect(await f.changes(cursor)).toEqual([])
  })
})

describe('runtime transcript availability (the newest reset or complete item decides)', () => {
  it('follows resets and complete items, and ignores every other runtime event', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    let at = 0
    const append = async (payload: unknown) =>
      await f.store.events.appendEvent({
        ts: new Date(Date.parse('2026-11-11T00:00:00Z') + at++ * 1000).toISOString(),
        kind: RUNTIME_EVENT_LOG_KIND,
        subject: id,
        payload,
      })
    const available = async () => (await f.store.events.runtimeTranscriptAvailableOf([id])).has(id)

    expect(await available()).toBe(false)
    await append({ t: 'state', change: { kind: 'activity' } })
    expect(await available()).toBe(false)
    await append({ t: 'item', item: { kind: 'complete' } })
    expect(await available()).toBe(true)
    // Events that are neither a reset nor a complete item change nothing.
    await append({ t: 'state', change: { kind: 'activity' } })
    await append({ t: 'item', item: { kind: 'delta' } })
    expect(await available()).toBe(true)
    // An empty reset clears it; a later complete item restores it.
    await append({ t: 'transcript-reset', items: [] })
    expect(await available()).toBe(false)
    await append({ t: 'state', change: { kind: 'activity' } })
    expect(await available()).toBe(false)
    await append({ t: 'item', item: { kind: 'complete' } })
    expect(await available()).toBe(true)
    // A reset that carries items is a transcript by itself.
    await append({ t: 'transcript-reset', items: [{ kind: 'complete' }] })
    expect(await available()).toBe(true)
    await append({ t: 'transcript-reset' })
    expect(await available()).toBe(false)
    // A session with no runtime events, and an unknown id, have none.
    const unknown = asSessionId('unknown')
    expect(await f.store.events.runtimeTranscriptAvailableOf([unknown])).toEqual(new Set())
  })

  it('builds the record only for an event that can change the flag (POD-7890)', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    let at = 0
    const append = async (payload: unknown) =>
      await f.store.events.appendEvent({
        ts: new Date(Date.parse('2026-11-11T00:00:00Z') + at++ * 1000).toISOString(),
        kind: RUNTIME_EVENT_LOG_KIND,
        subject: id,
        payload,
      })
    // One read of the session's offers per record build.
    const builds = vi.spyOn(f.store.sessions, 'offersOf')
    const built = async (payload: unknown): Promise<number> => {
      builds.mockClear()
      await append(payload)
      return builds.mock.calls.length
    }
    const available = async () => (await f.store.events.runtimeTranscriptAvailableOf([id])).has(id)

    // The session's first complete item turns the flag on; no later item is a change.
    expect(await built({ t: 'state', change: { kind: 'activity' } })).toBe(0)
    expect(await built({ t: 'item', item: { kind: 'delta' } })).toBe(0)
    expect(await built({ t: 'item', item: { kind: 'complete' } })).toBe(1)
    expect(await available()).toBe(true)
    for (let i = 0; i < 5; i++) {
      expect(await built({ t: 'item', item: { kind: 'complete' } })).toBe(0)
      expect(await built({ t: 'item', item: { kind: 'delta' } })).toBe(0)
      expect(await built({ t: 'state', change: { kind: 'activity' } })).toBe(0)
    }
    // Every reset is a change; after an empty one the next complete item is again.
    expect(await built({ t: 'transcript-reset', items: [] })).toBe(1)
    expect(await available()).toBe(false)
    expect(await built({ t: 'state', change: { kind: 'activity' } })).toBe(0)
    expect(await built({ t: 'item', item: { kind: 'complete' } })).toBe(1)
    expect(await built({ t: 'item', item: { kind: 'complete' } })).toBe(0)
    // A reset that carries items says yes by itself: the item after it changes nothing.
    expect(await built({ t: 'transcript-reset', items: [{ kind: 'complete' }] })).toBe(1)
    expect(await built({ t: 'item', item: { kind: 'complete' } })).toBe(0)
    expect(await available()).toBe(true)
    // A reset without items, then the session's first item after it.
    expect(await built({ t: 'transcript-reset' })).toBe(1)
    expect(await available()).toBe(false)
    expect(await built({ t: 'item', item: { kind: 'complete' } })).toBe(1)
    expect(await available()).toBe(true)
  })

  it('logs the flag turning off when retention deletes every item in one batch (POD-7890)', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    let last = 0
    for (let i = 0; i < 3; i++)
      last = await f.store.events.appendEvent({
        ts: `2026-01-01T00:00:0${i}.000Z`,
        kind: RUNTIME_EVENT_LOG_KIND,
        subject: id,
        payload: { t: 'item', item: { kind: 'complete' } },
      })
    await f.store.events.saveRuntimeEventProjectionCursor(
      'runtime.board.v1',
      last,
      '2026-11-11T00:00:00.000Z',
    )
    const cursor = await f.ledger.cursor()
    await f.store.events.pruneEventBatch({ cutoff: '2026-02-01T00:00:00.000Z', capThroughId: 0 })
    expect((await f.store.events.runtimeTranscriptAvailableOf([id])).has(id)).toBe(false)
    expect(await f.changes(cursor)).toHaveLength(1)
  })
})

// THE DRAFT'S LISTED TIME (POD-8045). The session record carries a draft's time
// as `draftUpdatedAt`, read from `session_drafts.listed_at`, which the draft
// row's write statement moves when the draft appears and then at most once per
// `DRAFT_LISTED_AT_MIN_GAP_MS`. Text, rev, history and the exact `updated_at`
// change on every saved edit and are not on the record, so typing appends no
// change for every client app that may see the session.
describe('the draft row changes the session record only when its listed time moves', () => {
  const T0 = Date.parse('2026-11-11T09:00:00.000Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const draftAt = (text: string, ms: number, rev: number) => ({
    text,
    updatedAt: iso(ms),
    rev,
    origin: 'web',
    history: [],
  })
  const recordDraftTime = (change: { value?: unknown } | undefined) =>
    (change?.value as { draftUpdatedAt?: string } | undefined)?.draftUpdatedAt

  it('logs ONE change for 200 edits over 4 minutes, and one for the clear', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    const write = async (text: string, ms: number, rev: number) =>
      (
        await f.writer.commit({
          write: async () => await f.store.sessions.setDraftDoc(id, draftAt(text, ms, rev)),
        })
      ).result.listedAt
    const cursor = await f.ledger.cursor()
    const listed: (string | undefined)[] = []
    // 200 saved edits, 1.2 s apart: the last lands at 3 min 58.8 s.
    for (let i = 0; i < 200; i += 1) listed.push(await write(`typing ${i}`, T0 + i * 1_200, i + 1))
    const typed = await f.changes(cursor)
    console.log(
      'draft edits → session record changes',
      JSON.stringify({ edits: 200, changes: typed.length }),
    )
    expect(typed).toHaveLength(1)
    expect(recordDraftTime(typed[0])).toBe(iso(T0))
    expect(new Set(listed)).toEqual(new Set([iso(T0)]))
    // The draft row itself took every edit.
    expect((await f.store.sessions.draftDocOf(id))?.rev).toBe(200)
    expect((await f.store.sessions.draftDocOf(id))?.updatedAt).toBe(iso(T0 + 199 * 1_200))

    const beforeClear = await f.ledger.cursor()
    const clear = await f.writer.commit({
      write: async () => await f.store.sessions.setDraftDoc(id, draftAt('', T0 + 241_000, 201)),
    })
    expect(clear.result).toEqual({ listedAt: undefined, changed: true })
    const cleared = await f.changes(beforeClear)
    expect(cleared).toHaveLength(1)
    expect(recordDraftTime(cleared[0])).toBeUndefined()
    expect(await f.store.sessions.draftTimesOf([id])).toEqual(new Map())
  })

  it('moves the listed time at 5 minutes, not at 4 minutes 59 seconds, and logs each move', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    const write = async (ms: number, rev: number) =>
      (
        await f.writer.commit({
          write: async () =>
            await f.store.sessions.setDraftDoc(id, draftAt(`text ${rev}`, ms, rev)),
        })
      ).result
    expect(await write(T0, 1)).toEqual({ listedAt: iso(T0), changed: true })
    const cursor = await f.ledger.cursor()
    expect(await write(T0 + 299_000, 2)).toEqual({ listedAt: iso(T0), changed: false })
    expect(await f.changes(cursor)).toEqual([])
    expect(await write(T0 + 300_000, 3)).toEqual({ listedAt: iso(T0 + 300_000), changed: true })
    const moved = await f.changes(cursor)
    expect(moved).toHaveLength(1)
    expect(recordDraftTime(moved[0])).toBe(iso(T0 + 300_000))
    expect(await f.store.sessions.draftTimesOf([id])).toEqual(new Map([[id, iso(T0 + 300_000)]]))
  })

  it('moves a draft edited for 20 minutes at least four times', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    const listed = new Set<string | undefined>()
    for (let i = 0; i <= 20 * 60; i += 10) {
      const { result } = await f.writer.commit({
        write: async () =>
          await f.store.sessions.setDraftDoc(id, draftAt(`t${i}`, T0 + i * 1_000, i + 1)),
      })
      listed.add(result.listedAt)
    }
    expect(listed.size).toBeGreaterThanOrEqual(4)
  })

  // Two server processes, or a late write with an older clock: the statement
  // reads the stored listed time itself, so a write inside the window never moves
  // it, whatever its writer last saw.
  it('keeps the stored listed time against a second writer inside the window', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    await f.writer.commit({
      write: async () => await f.store.sessions.setDraftDoc(id, draftAt('one', T0 + 60_000, 1)),
    })
    const cursor = await f.ledger.cursor()
    const [a, b] = await Promise.all(
      [T0 + 120_000, T0 + 30_000].map(
        async (ms, i) =>
          (
            await f.writer.commit({
              write: async () =>
                await f.store.sessions.setDraftDoc(id, draftAt(`writer ${i}`, ms, i + 2)),
            })
          ).result,
      ),
    )
    const kept = { listedAt: iso(T0 + 60_000), changed: false }
    expect([a, b]).toEqual([kept, kept])
    expect(await f.changes(cursor)).toEqual([])
  })

  // The DRAFT flip of a session is decided by the draft row's write, never by a
  // session object (POD-8045): an edit taken by a process that holds no session
  // objects (the api role) still lists the draft and tells the session list.
  it('flips DRAFT from the row write in a process with no resident session', async () => {
    const f = await fixture()
    const id = f.session.sessionId
    let broadcasts = 0
    const state = new SessionStateService({
      store: f.store,
      liveWriter: f.writer,
      getSession: () => undefined,
      sessionOwner: async () => ({ owner: await firstAdminMemberId(f.store) }),
      broadcastToClients() {},
      broadcastSessions() {
        broadcasts += 1
      },
    } as unknown as SessionStatePorts)
    try {
      const cursor = await f.ledger.cursor()
      await state.setDraft({ sessionId: id, text: 'hello' })
      const appeared = await f.changes(cursor)
      expect(appeared).toHaveLength(1)
      const listedAt = recordDraftTime(appeared[0])
      expect(listedAt).toBeDefined()
      expect(await f.store.sessions.draftTimesOf([id])).toEqual(new Map([[id, listedAt]]))

      // A further edit inside the window is no flip: no broadcast, no change.
      const afterAppear = await f.ledger.cursor()
      await state.setDraft({ sessionId: id, text: 'hello there' })
      await vi.waitFor(
        async () => expect((await f.store.sessions.draftDocOf(id))?.text).toBe('hello there'),
        { timeout: 5_000 },
      )
      expect(broadcasts).toBe(0)
      expect(await f.changes(afterAppear)).toEqual([])

      // The clear is the other flip.
      await state.setDraft({ sessionId: id, text: '' })
      expect(broadcasts).toBe(0)
      const cleared = await f.changes(afterAppear)
      expect(cleared).toHaveLength(1)
      expect(recordDraftTime(cleared[0])).toBeUndefined()
    } finally {
      state.removeSession(id)
    }
  })
})
