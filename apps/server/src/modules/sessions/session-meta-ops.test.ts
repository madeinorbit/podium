import { asSessionId, firstAdminMemberId } from '@podium/model'
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { messageTestWriter } from '../../test-support/message-writer'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { storeSql } from '../../test-support/store-sql'
import { Session } from './session'
import { SessionMetaOps, type SessionMetaOpsPorts } from './session-meta-ops'

/** The writer the asking command would pass: a commit with a fixture scope. */
const writer = { ...fixtureCommitWriter(), capture: async () => [] }

const stamp = '2026-09-01T12:00:00.000Z'
const offer = { message: 'Ready to review', actions: [], createdAt: stamp }
const sessionId = asSessionId('offer-session')
const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

async function fixture() {
  const store = await openTestStore(':memory:')
  cleanups.push(() => store.close())
  const sessions = new Map<typeof sessionId, Session>()
  const session = new Session({
    sessionId,
    ownerUserId: firstAdminMemberId(),
    agentKind: 'claude-code',
    cwd: '/offer-test',
    title: 'Offer test',
    origin: { kind: 'spawn' },
    createdAt: stamp,
    geometry: { cols: 80, rows: 24 },
    machineId: store.hostMachine!.id,
    durableLabel: 'offer-test',
    toDaemon: () => {},
  })
  const repository = {
    write: vi.fn<SessionMetaOpsPorts['repository']['write']>(
      async (_writer, live, mutate, write) => {
        const draft = live.captureDurableState()
        const extra = mutate(draft)
        await (extra ?? write)?.(fixtureWriteScope())
        live.installDurableState(draft)
      },
    ),
  } satisfies SessionMetaOpsPorts['repository']
  const ports: SessionMetaOpsPorts = {
    store,
    repository,
    sessions,
    broadcastSessions: vi.fn(),
    now: () => Date.parse(stamp),
    sessionTeardown: { tryAutoArchiveStoppedObserved: vi.fn() },
    userState: {
      markRead: vi.fn(),
      markUnread: vi.fn(),
      setSnooze: vi.fn(),
      clearSnooze: vi.fn(),
      clearAllSnoozes: vi.fn(),
    },
    toPtyInput: vi.fn(),
    sendContinue: vi.fn(async () => ({ ok: true as const })),
    view: {
      buildProjectionPass: async () => ({}) as never,
      principalForTrustedUser: vi.fn(),
      overlay: vi.fn(),
      wire: vi.fn((s: Session) => s.toMeta()),
    },
  }
  return { store, session, sessions, repository, ports, ops: new SessionMetaOps(ports) }
}

describe('async offer persistence', () => {
  // The dismissal is one statement on the offer's stamp (POD-8156), in any process.
  it('dismisses the named offer by its stamp, returning true once', async () => {
    const { store } = await fixture()
    await store.sessions.setOffer(fixtureWriteScope(), sessionId, offer)
    expect(await store.sessions.dismissOffer(fixtureWriteScope(), sessionId, stamp)).toBe(true)
    expect(await store.sessions.offerCreatedAt(sessionId)).toBeUndefined()
    expect(await store.sessions.dismissOffer(fixtureWriteScope(), sessionId, stamp)).toBe(false)
  })

  it('leaves a replacement offer intact when an old stamp is dismissed', async () => {
    const { store } = await fixture()
    await store.sessions.setOffer(fixtureWriteScope(), sessionId, offer)
    expect(await store.sessions.dismissOffer(fixtureWriteScope(), sessionId, 'old-stamp')).toBe(
      false,
    )
    expect(await store.sessions.offerCreatedAt(sessionId)).toBe(stamp)
  })

  it('does not write or broadcast when neither memory nor storage has an offer', async () => {
    const { store, ops, ports } = await fixture()
    const clear = vi.spyOn(store.sessions, 'clearOffer')
    await ops.clearOffer(writer, sessionId)
    expect(clear).not.toHaveBeenCalled()
    expect(ports.broadcastSessions).not.toHaveBeenCalled()
  })

  // `offers.actions` is a json column on Postgres, which refuses the broken text at the write:
  // the corrupt offer exists only on SQLite.
  it.skipIf(testStoreEngine() === 'pg')(
    'clears a corrupt durable offer that boot omitted from memory',
    async () => {
      const { store, ops, sessions, session, repository } = await fixture()
      await store.sessions.setOffer(fixtureWriteScope(), sessionId, offer)
      await storeSql(store).run(
        sql`UPDATE offers SET actions = ${'{broken'} WHERE session_id = ${sessionId}`,
      )
      expect(await store.sessions.listOffers()).toEqual({})
      sessions.set(sessionId, session)
      await ops.clearOffer(writer, sessionId)
      expect(await store.sessions.offerCreatedAt(sessionId)).toBeUndefined()
      expect(repository.write).toHaveBeenCalledOnce()
    },
  )
})

describe('continueSession contract routing', () => {
  it('writes no raw PTY bytes for a contract-routed session', async () => {
    const { ops, ports, sessions, session } = await fixture()
    session.status = 'live'
    session.agentState = {
      phase: 'errored',
      since: stamp,
      nativeSubagentCount: 0,
      error: { class: 'server_error', retryable: true },
    }
    // A server-family session has no PTY bridge: the daemon discards typed
    // bytes without an error, so any 'continue\r' here is bytes into nothing.
    session.hasBoundDriver = true
    session.driverId = 'opencode-server'
    sessions.set(sessionId, session)
    await ops.continueSession(messageTestWriter(), { sessionId })
    expect(ports.toPtyInput).not.toHaveBeenCalled()
  })

  // Arms the shell carve-out: agents continue through the driver contract even
  // when no rollout flag says so (POD-4279). Flip the site back to the flag and
  // a terminal agent types a raw 'continue\r' again.
  it('routes a terminal agent continue through the contract with no raw bytes', async () => {
    const { ops, ports, sessions, session } = await fixture()
    session.status = 'live'
    session.agentState = {
      phase: 'errored',
      since: stamp,
      nativeSubagentCount: 0,
      error: { class: 'server_error', retryable: true },
    }
    sessions.set(sessionId, session)
    expect(await ops.continueSession(messageTestWriter(), { sessionId })).toEqual({ ok: true })
    // With no runtime checkpoint, the errored turn is when the phase began.
    expect(ports.sendContinue).toHaveBeenCalledWith(expect.anything(), {
      sessionId,
      erroredTurn: `since:${stamp}`,
    })
    expect(ports.toPtyInput).not.toHaveBeenCalled()
  })

  // One message per errored turn (POD-4846): the runtime gate's turn epoch
  // names the turn when the session has one.
  it("names the errored turn by the runtime gate's turn epoch", async () => {
    const { ops, ports, sessions, session, store } = await fixture()
    session.status = 'live'
    session.agentState = {
      phase: 'errored',
      since: stamp,
      nativeSubagentCount: 0,
      error: { class: 'server_error', retryable: true },
    }
    sessions.set(sessionId, session)
    await store.events.saveRuntimeEventCheckpoint({
      sessionId,
      observerGeneration: 1,
      cursor: { segmentId: 'runtime-segment', components: { seq: 4 } },
      turnEpoch: 7,
      closedTurnEpoch: 7,
      updatedAt: stamp,
    })
    expect(await ops.continueSession(messageTestWriter(), { sessionId })).toEqual({ ok: true })
    expect(ports.sendContinue).toHaveBeenCalledWith(expect.anything(), {
      sessionId,
      erroredTurn: 'epoch:7',
    })
  })

  it('types a raw continue for a shell, which has no driver to call', async () => {
    const { ops, ports, sessions, session, store } = await fixture()
    session.status = 'live'
    ;(session as unknown as { agentKind: string }).agentKind = 'shell'
    session.agentState = {
      phase: 'errored',
      since: stamp,
      nativeSubagentCount: 0,
      error: { class: 'server_error', retryable: true },
    }
    sessions.set(sessionId, session)
    expect(await ops.continueSession(messageTestWriter(), { sessionId })).toEqual({ ok: true })
    expect(ports.sendContinue).not.toHaveBeenCalled()
    expect(ports.toPtyInput).toHaveBeenCalledWith(
      store.hostMachine!.id,
      expect.objectContaining({
        sessionId,
        inputOrigin: 'auto_continue',
      }),
    )
  })
})
