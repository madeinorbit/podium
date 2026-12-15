import { asSessionId, asUserId, firstAdminMemberId, type UserId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientConn } from '../../../gateway/client-registry'
import type { SessionStore } from '../../../store'
import {
  probeStatements,
  type StatementObservation,
  type StatementProbeHolder,
} from '../../../store/executor/statement-probe'
import {
  type WorkspaceWriteObservation,
  workspaceWriteMetrics,
} from '../../../store/executor/workspace-write-metrics'
import { OPERATOR } from '../../../test-support/capabilities'
import { TransactionFault, TransactionFaultError } from '../../../test-support/effect-once'
import { recordTestWriter } from '../../../test-support/record-writer'
import { seedSessionRow } from '../../../test-support/session-row-seed'
import { openWorkspaceStores } from '../../../test-support/workspace-stores'
import { SessionClientControl, type SessionClientControlPorts } from '../client-control'
import { type QueuedInboxMessage, SessionInbox, type SessionInboxDeps } from '../inbox'
import { Session } from '../session'
import { type SessionStatePorts, type SessionStatePrincipal, SessionStateService } from './service'

const ID = asSessionId('draft-row')
const OWNER = firstAdminMemberId()
let opened: SessionStore | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  await opened?.close()
  opened = undefined
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function principal(
  store: SessionStore,
  clientId = 'window-a',
  userId: UserId = OWNER,
): SessionStatePrincipal {
  return {
    workspaceId: store.workspaceId,
    userId,
    clientId,
    capability: { ...OPERATOR, workspaceId: store.workspaceId },
    humanDirect: true,
  }
}
async function world() {
  const stores = await openWorkspaceStores(['ws_draft_a', 'ws_draft_b'], { path: ':memory:' })
  opened = stores[0]
  const sessions: Session[] = []
  for (const store of stores) {
    const session = new Session({
      sessionId: ID,
      ownerUserId: OWNER,
      machineId: stores[0].hostMachine!.id,
      durableLabel: 'draft-row',
      agentKind: 'claude-code',
      cwd: '/repo',
      title: 'Draft row',
      origin: { kind: 'spawn' },
      createdAt: '2026-12-01T00:00:00.000Z',
      geometry: { cols: 80, rows: 24 },
      toDaemon() {},
    })
    await seedSessionRow(store, fixtureWriteScope(), session.toRow())
    sessions.push(session)
  }
  const fault = new TransactionFault()
  const writers: ReturnType<typeof recordTestWriter>['writer'][] = []
  for (const store of stores) {
    const { writer } = recordTestWriter(store, { transact: fault.wrap((fn) => store.transact(fn)) })
    await writer.commit({ write: async () => {} })
    writers.push(writer)
  }
  const connections = stores.flatMap((store, index) =>
    ['one', 'two'].map(
      (name) =>
        ({
          id: String(index) + name,
          workspaceId: store.workspaceId,
          principal: { user: OWNER },
          send: vi.fn(),
        }) as unknown as ClientConn,
    ),
  )
  function instance(index = 0) {
    const store = stores[index]!
    const deliverToClient = vi.fn()
    const broadcastToClients = vi.fn<SessionStatePorts['broadcastToClients']>(
      (message, options) => {
        for (const conn of connections) if (!options?.to || options.to(conn)) conn.send(message)
      },
    )
    const sessionOwner = vi.fn<SessionStatePorts['sessionOwner']>(async ({ sessionId }) =>
      sessionId === ID ? { owner: OWNER } : undefined,
    )
    const state = new SessionStateService({
      store,
      liveWriter: writers[index]!,
      sessionOwner,
      getSession: () => {
        throw new Error('draft path read a resident session')
      },
      sessionIds: () => [],
      clients: () => connections,
      broadcastToClients,
      deliverToClient,
      now: () => 0,
    } as unknown as SessionStatePorts)
    const edit = async (text: string, baseRev = 0, clientId = 'window-a') =>
      await state.handleDraftEdit(principal(store, clientId), {
        type: 'draftEdit',
        sessionId: ID,
        text,
        baseRev,
      })
    return { state, edit, store, deliverToClient, broadcastToClients, sessionOwner }
  }
  return { stores, sessions, connections, instance, fault }
}

describe('draft rows decide edits', () => {
  it.each([
    false,
    true,
  ])('rejects one hand-over writer with the saved document (existing row: %s)', async (seeded) => {
    const w = await world(),
      a = w.instance(),
      b = w.instance()
    if (seeded) await a.edit('Fix the')
    a.broadcastToClients.mockClear()
    const read = a.store.sessions.draftForEdit.bind(a.store.sessions)
    const bothRead = deferred()
    let reads = 0
    vi.spyOn(a.store.sessions, 'draftForEdit').mockImplementation(async (id) => {
      const row = await read(id)
      if (++reads === 2) bothRead.resolve()
      await bothRead.promise
      return row
    })
    await Promise.all([
      a.edit('Fix the login', seeded ? 1 : 0, 'laptop'),
      b.edit('Fix the build', seeded ? 1 : 0, 'phone'),
    ])
    const stored = await a.store.sessions.draftDocOf(ID)
    expect(['Fix the login', 'Fix the build']).toContain(stored?.text)
    expect(stored?.rev).toBe(seeded ? 2 : 1)
    const refused = [...a.deliverToClient.mock.calls, ...b.deliverToClient.mock.calls]
    expect(refused).toHaveLength(1)
    expect(refused[0]?.[1]).toMatchObject({
      type: 'sessionDraftChanged',
      text: stored?.text,
      rev: stored?.rev,
    })
    expect(a.broadcastToClients.mock.calls.length + b.broadcastToClients.mock.calls.length).toBe(1)
  })
  it('keeps arrival order for one connection while its first read is held', async () => {
    const w = await world(),
      a = w.instance()
    const entered = deferred(),
      release = deferred()
    const read = a.store.sessions.draftForEdit.bind(a.store.sessions)
    vi.spyOn(a.store.sessions, 'draftForEdit').mockImplementationOnce(async (id) => {
      const row = await read(id)
      entered.resolve()
      await release.promise
      return row
    })
    const control = new SessionClientControl({
      editDraft: async (...args: Parameters<SessionClientControlPorts['editDraft']>) =>
        await a.state.handleDraftEdit(principal(a.store), args[2]),
      sessionOwner: async () => ({ owner: OWNER }),
    } as unknown as SessionClientControlPorts)
    const conn = w.connections[0]!
    const first = control.onFrame(conn.principal, conn, {
      type: 'draftEdit',
      sessionId: ID,
      baseRev: 0,
      text: 'older',
    })
    await entered.promise
    const second = control.onFrame(conn.principal, conn, {
      type: 'draftEdit',
      sessionId: ID,
      baseRev: 0,
      text: 'newer',
    })
    release.resolve()
    await Promise.all([first, second])
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('newer')
    expect(conn.draftFrameTail).toBeUndefined()
  })
  it('runs an accepted typing edit as one guarded root statement and measures its lock', async () => {
    const w = await world(),
      a = w.instance()
    await a.edit('first')
    const writes: StatementObservation[] = [],
      locks: WorkspaceWriteObservation[] = []
    const detach = probeStatements(a.store as unknown as StatementProbeHolder, (sample) => {
      if (sample.intent === 'write') writes.push(sample)
    })
    const detachLock = workspaceWriteMetrics.probe((sample) => {
      if (sample.workspaceId === a.store.workspaceId) locks.push(sample)
    })
    const started = performance.now()
    try {
      await a.edit('second', 1)
    } finally {
      detach()
      detachLock()
    }
    expect(writes).toHaveLength(1)
    expect(writes[0]!.sql).toContain('rev')
    const pg = process.env.PODIUM_TEST_STORE_ENGINE === 'pg'
    if (pg) {
      expect(locks).toHaveLength(1)
      expect(locks[0]!.roundTrips).toBe(1)
    }
    console.info(
      'DRAFT_WRITE_MEASUREMENT',
      JSON.stringify({
        engine: process.env.PODIUM_TEST_STORE_ENGINE ?? 'sqlite',
        editMs: performance.now() - started,
        statementMs: writes[0]!.durationMs,
        lockHoldMs: locks[0]?.holdMs ?? writes[0]!.durationMs,
        lockMeasurement: pg
          ? 'driver workspace lock probe'
          : 'synchronous statement duration (lock upper bound)',
        roundTrips: locks[0]?.roundTrips ?? 1,
      }),
    )
  })
  it('stores before acknowledgement and a new instance replays exactly the stored rows', async () => {
    const w = await world(),
      a = w.instance()
    const acknowledgedRows: Promise<string | undefined>[] = []
    a.broadcastToClients.mockImplementation(() => {
      acknowledgedRows.push(a.store.sessions.draftDocOf(ID).then((row) => row?.text))
    })
    await a.edit('acknowledged')
    expect(await Promise.all(acknowledgedRows)).toEqual(['acknowledged'])
    const received = vi.fn()
    await w.instance().state.replayDrafts(principal(a.store), received)
    expect(received).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: ID, text: 'acknowledged', rev: 1 }),
    )
  })
  it('rolls back a killed write, sends no false acknowledgement and permits a reconnect offer', async () => {
    const w = await world(),
      a = w.instance()
    w.fault.arm()
    await expect(a.edit('still local')).rejects.toBeInstanceOf(TransactionFaultError)
    expect(w.fault.fired).toBe(1)
    expect(await a.store.sessions.draftDocOf(ID)).toBeUndefined()
    expect(a.deliverToClient).not.toHaveBeenCalled()
    expect(a.broadcastToClients).not.toHaveBeenCalled()
    const restarted = w.instance(),
      replay = vi.fn()
    await restarted.state.replayDrafts(principal(a.store), replay)
    expect(replay).not.toHaveBeenCalled()
    await restarted.edit('still local')
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('still local')
  })
  it('a failing hot-path statement leaves the saved row and acknowledgements unchanged', async () => {
    const w = await world(),
      a = w.instance()
    await a.edit('saved')
    a.broadcastToClients.mockClear()
    vi.spyOn(a.store.sessions, 'compareDraftDoc').mockRejectedValueOnce(
      new Error('statement failed'),
    )
    await expect(a.edit('unsaved', 1)).rejects.toThrow('statement failed')
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('saved')
    expect(a.broadcastToClients).not.toHaveBeenCalled()
    expect(a.deliverToClient).not.toHaveBeenCalled()
  })
  it('acknowledges identical text to its sender without a write', async () => {
    const w = await world(),
      a = w.instance()
    await a.edit('confirmed')
    const write = vi.spyOn(a.store.sessions, 'compareDraftDoc')
    a.broadcastToClients.mockClear()
    await a.edit('confirmed', 1)
    expect(write).not.toHaveBeenCalled()
    expect(a.deliverToClient).toHaveBeenCalledExactlyOnceWith(
      'window-a',
      expect.objectContaining({ text: 'confirmed', rev: 1 }),
    )
    expect(a.broadcastToClients).not.toHaveBeenCalled()
  })
  it('a server seed loses a stale decision without retrying over newer typing', async () => {
    const w = await world(),
      a = w.instance(),
      b = w.instance()
    await a.edit('saved')
    const read = a.store.sessions.draftForEdit.bind(a.store.sessions)
    vi.spyOn(a.store.sessions, 'draftForEdit').mockImplementationOnce(async (id) => {
      const row = await read(id)
      await b.edit('new typing', 1, 'phone')
      return row
    })
    await a.state.setDraft({ sessionId: ID, text: 'seed' }, 'seed-client')
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('new typing')
    expect(a.deliverToClient).toHaveBeenCalledWith(
      'seed-client',
      expect.objectContaining({ text: 'new typing' }),
    )
  })
})
describe('inbox draft statements', () => {
  it('keeps the clear revision for the next edit and hides cleared rows from lists and replay', async () => {
    const w = await world(),
      a = w.instance()
    await a.edit('before clear')
    await a.edit('', 1)
    expect(await a.store.sessions.draftDocOf(ID)).toMatchObject({ text: '', rev: 2 })
    expect(await a.store.sessions.loadDrafts()).toEqual({})
    expect(await a.store.sessions.loadDraftDocs()).toEqual({})
    expect(await a.store.sessions.draftTimesOf([ID])).toEqual(new Map())
    const replay = vi.fn()
    await w.instance().state.replayDrafts(principal(a.store), replay)
    expect(replay).not.toHaveBeenCalled()
    await a.edit('after clear', 2)
    expect(await a.store.sessions.draftDocOf(ID)).toMatchObject({ text: 'after clear', rev: 3 })
    expect(a.deliverToClient).not.toHaveBeenCalled()
  })
  it('restores a cleared row at the next revision', async () => {
    const w = await world(),
      a = w.instance()
    await a.edit('before clear')
    await a.edit('', 1)
    a.broadcastToClients.mockClear()
    await a.state.restoreDraftIfEmpty({ sessionId: ID, text: 'recovered' })
    expect(await a.store.sessions.draftDocOf(ID)).toMatchObject({ text: 'recovered', rev: 3 })
    expect(a.broadcastToClients).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'recovered', rev: 3 }),
      expect.anything(),
    )
  })
  it('refuses a stale decision across a clear and a new draft (ABA)', async () => {
    const w = await world(),
      a = w.instance(),
      b = w.instance()
    await a.edit('first')
    const read = a.store.sessions.draftForEdit.bind(a.store.sessions)
    vi.spyOn(a.store.sessions, 'draftForEdit').mockImplementationOnce(async (id) => {
      const basis = await read(id)
      await b.edit('', 1, 'phone')
      await b.edit('new document', 2, 'phone')
      return basis
    })
    await a.edit('stale decision', 1)
    expect(await a.store.sessions.draftDocOf(ID)).toMatchObject({ text: 'new document', rev: 3 })
    expect(a.deliverToClient).toHaveBeenCalledWith(
      'window-a',
      expect.objectContaining({ text: 'new document', rev: 3 }),
    )
  })
  it('refuses a recovery whose empty-row read raced newer typing', async () => {
    const w = await world(),
      a = w.instance(),
      b = w.instance()
    await a.edit('before clear')
    await a.edit('', 1)
    const read = a.store.sessions.draftForEdit.bind(a.store.sessions)
    vi.spyOn(a.store.sessions, 'draftForEdit').mockImplementationOnce(async (id) => {
      const basis = await read(id)
      await b.edit('human typing', 2, 'phone')
      return basis
    })
    a.broadcastToClients.mockClear()
    await a.state.restoreDraftIfEmpty({ sessionId: ID, text: 'old recovery' })
    expect(await a.store.sessions.draftDocOf(ID)).toMatchObject({ text: 'human typing', rev: 3 })
    expect(a.broadcastToClients).not.toHaveBeenCalled()
  })
  it('delivery settlement cannot clear a newer human edit', async () => {
    const w = await world(),
      a = w.instance()
    await a.edit('deploy')
    const authorization = deferred(),
      entered = deferred()
    const row = {
      id: 'delivered',
      text: 'deploy',
      sourceMessageId: 'message',
    } as QueuedInboxMessage
    const inbox = new SessionInbox({
      getSession: () => w.sessions[0],
      authorization: {
        applied: async () => {
          entered.resolve()
          await authorization.promise
        },
      },
      clearDraftIfText: (input: Parameters<SessionStateService['clearDraftIfText']>[0]) =>
        a.state.clearDraftIfText(input),
      queue: {
        list: async () => [row],
        claim: async () => row,
        count: async () => 0,
      },
      transact: async (run: () => Promise<unknown>) => await run(),
      afterCommit: (run: () => void) => run(),
      broadcast: vi.fn(),
    } as unknown as SessionInboxDeps)
    const settle = inbox.deliveryOutcome(ID, { rowId: row.id, outcome: 'delivered' })
    await entered.promise
    await a.edit('deploy now', 1)
    authorization.resolve()
    await settle
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('deploy now')
    a.broadcastToClients.mockClear()
    await a.state.clearDraftIfText({ sessionId: ID, text: 'deploy now' })
    expect(await a.store.sessions.draftDocOf(ID)).toMatchObject({ text: '', rev: 3 })
    expect(a.broadcastToClients).toHaveBeenCalledTimes(1)
  })
  it('restore inserts into an empty composer and never replaces an existing draft', async () => {
    const w = await world(),
      a = w.instance()
    await a.state.restoreDraftIfEmpty({ sessionId: ID, text: 'recovered' })
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('recovered')
    a.broadcastToClients.mockClear()
    await a.state.restoreDraftIfEmpty({ sessionId: ID, text: 'older recovery' })
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('recovered')
    expect(a.broadcastToClients).not.toHaveBeenCalled()
  })
})
describe('draft visibility and replay', () => {
  it('isolates rows and delivered frames between two workspaces with the same session id', async () => {
    const w = await world(),
      a = w.instance(),
      b = w.instance(1)
    await a.edit('workspace a')
    expect(await b.store.sessions.draftDocOf(ID)).toBeUndefined()
    for (const conn of w.connections)
      expect(conn.send).toHaveBeenCalledTimes(conn.workspaceId === a.store.workspaceId ? 1 : 0)
    await b.edit('workspace b')
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('workspace a')
    expect((await b.store.sessions.draftDocOf(ID))?.text).toBe('workspace b')
  })
  it('refuses another member and another workspace edits and replay without disclosing text', async () => {
    const w = await world(),
      a = w.instance()
    await a.edit('private')
    a.broadcastToClients.mockClear()
    for (const denied of [
      principal(a.store, 'stranger', asUserId('mem_other_draft_reader')),
      principal(w.stores[1]),
    ]) {
      await a.state.handleDraftEdit(denied, {
        type: 'draftEdit',
        sessionId: ID,
        baseRev: 0,
        text: 'probe',
      })
      const send = vi.fn()
      await a.state.replayDrafts(denied, send)
      expect(send).not.toHaveBeenCalled()
    }
    expect(a.deliverToClient).not.toHaveBeenCalled()
    expect(a.broadcastToClients).not.toHaveBeenCalled()
    expect((await a.store.sessions.draftDocOf(ID))?.text).toBe('private')
  })
  it.each([
    'newer',
    '',
  ])('refreshes stored rows after replay authorization while an edit to %j lands', async (text) => {
    const w = await world(),
      a = w.instance()
    await a.edit('older')
    const entered = deferred(),
      release = deferred()
    a.sessionOwner.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return { owner: OWNER }
    })
    const send = vi.fn(),
      replay = a.state.replayDrafts(principal(a.store), send)
    await entered.promise
    await a.edit(text, 1)
    release.resolve()
    await replay
    if (text)
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text, rev: 2 }))
    else expect(send).not.toHaveBeenCalled()
  })
})
