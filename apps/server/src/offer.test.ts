import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import { CHANGE_LOG_OBSERVER } from '@podium/sync'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import { feedDelta } from './test-support/feed-delta'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { sessionColumns } from './test-support/session-columns'

// Agent action offer — service-level set/replace/clear, meta
// surfacing, persistence across a restart, and clear-on-turn (queue path).

const tmpDirs: string[] = []
function trackTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

const OFFER = {
  message: 'Tests are red on main',
  actions: [
    { label: 'Fix them', prompt: 'Please fix the failing tests' },
    // Feedback-collecting action — `input` must survive set + persistence.
    { label: 'Send back', prompt: 'Revise per this feedback:', input: true },
  ],
}

/**
 * A person typed into the session at `atIso`: the daemon's keeper reports the input (POD-7679),
 * the way it does before it hands the keystrokes to the session.
 */
async function personTyped(reg: SessionRegistry, sessionId: string, atIso: string) {
  await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionActivity', {
    sessionId: asSessionId(sessionId),
    active: true,
    busy: false,
    lastInputAt: atIso,
    lastHumanInputAt: atIso,
    lastOutputAt: null,
    activityAt: null,
    submittedAt: null,
    personSubmittedAt: null,
    observedAt: atIso,
  })
}

async function metaOffer(reg: SessionRegistry, sessionId: string) {
  return (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
    (s) => s.sessionId === sessionId,
  )?.offer
}

/**
 * Input after the offer hid it (`offers.input_seen_at`, POD-8050): it reads absent, and its row
 * stays, because no turn retired it.
 */
async function hiddenNotRetired(reg: SessionRegistry, sessionId: string) {
  expect(await metaOffer(reg, sessionId)).toBeUndefined()
  expect(await reg.sessionStore.sessions.offerCreatedAt(asSessionId(sessionId))).toBeTypeOf(
    'string',
  )
}

describe('agent action offer', () => {
  it('setOffer surfaces on session meta with a createdAt; a second offer replaces it', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })

    expect(await metaOffer(reg, sessionId)).toBeUndefined()

    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, { sessionId, ...OFFER })
    const surfaced = await metaOffer(reg, sessionId)
    expect(surfaced?.message).toBe(OFFER.message)
    expect(surfaced?.actions).toEqual(OFFER.actions)
    expect(typeof surfaced?.createdAt).toBe('string')

    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
      sessionId,
      message: 'Ready to land',
      actions: [],
    })
    expect((await metaOffer(reg, sessionId))?.message).toBe('Ready to land')
    expect((await metaOffer(reg, sessionId))?.actions).toEqual([])
  })

  it('carries artifact references [POD-120] on meta and across a restart', async () => {
    const dir = trackTmp('podium-offer-')
    const file = join(dir, 'store.db')
    const reg = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    const artifacts = ['e2e/header-after.png', 'docs/proposal.md']
    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
      sessionId,
      ...OFFER,
      artifacts,
    })
    expect((await metaOffer(reg, sessionId))?.artifacts).toEqual(artifacts)
    await reg.dispose()

    const reg2 = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    expect((await metaOffer(reg2, sessionId))?.artifacts).toEqual(artifacts)

    // A replacing offer WITHOUT artifacts drops them (no sticky column).
    await sessionColumns(reg2).setOffer(reg2.modules.sessions.serverWriter, {
      sessionId,
      ...OFFER,
    })
    expect((await metaOffer(reg2, sessionId))?.artifacts).toBeUndefined()
    await reg2.dispose()

    const reg3 = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    expect((await metaOffer(reg3, sessionId))?.artifacts).toBeUndefined()
    await reg3.dispose()
  })

  it('clearOffer removes it', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, { sessionId, ...OFFER })
    await reg.modules.sessions.clearOffer(reg.modules.sessions.serverWriter, sessionId)
    expect(await metaOffer(reg, sessionId)).toBeUndefined()
  })

  /**
   * THE USER'S DISMISSAL, and the race it must not lose.
   *
   * `dismissOffer` names the offer it dismisses, so the interesting case is not
   * the happy one — it is the click that lands after the agent has already
   * replaced the offer. That click must do NOTHING: the operator has not seen
   * the new offer, so consuming it would drop a question nobody answered.
   */
  it('dismissOffer clears the offer it names, and leaves one that replaced it', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    // The clock is pinned so the two offers cannot share a millisecond — the
    // whole test is about telling them apart by their stamps.
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-08-12T10:00:00.000Z'))
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId,
        ...OFFER,
      })
      const first = (await metaOffer(reg, sessionId))?.createdAt as string

      // A stamp nobody posted is not a licence to clear whatever is standing.
      expect(
        await sessionColumns(reg).dismissOffer(
          reg.modules.sessions.serverWriter,
          sessionId,
          '1999-01-01T00:00:00.000Z',
        ),
      ).toBe(false)
      expect((await metaOffer(reg, sessionId))?.createdAt).toBe(first)

      vi.setSystemTime(new Date('2026-08-12T10:00:05.000Z'))
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId,
        message: 'Ready to land',
        actions: [],
      })
      const second = (await metaOffer(reg, sessionId))?.createdAt as string
      expect(second).not.toBe(first)

      // The click aimed at the FIRST offer arrives late; the second survives it.
      expect(
        await sessionColumns(reg).dismissOffer(reg.modules.sessions.serverWriter, sessionId, first),
      ).toBe(false)
      expect((await metaOffer(reg, sessionId))?.message).toBe('Ready to land')

      expect(
        await sessionColumns(reg).dismissOffer(
          reg.modules.sessions.serverWriter,
          sessionId,
          second,
        ),
      ).toBe(true)
      expect(await metaOffer(reg, sessionId)).toBeUndefined()
      // Dismissing nothing is a no-op, not a throw.
      expect(
        await sessionColumns(reg).dismissOffer(
          reg.modules.sessions.serverWriter,
          sessionId,
          second,
        ),
      ).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * THE DURABLE ARM OF BOTH OFFER GUARDS [POD-3511].
   *
   * Every offer test above this point uses a session the server still holds in
   * memory, and both guards short-circuit before their durable read on that
   * path: `dismissOffer` takes `session?.offer?.createdAt` and never evaluates
   * the right-hand side of the `??`, and `clearOffer` answers from
   * `clearedInMemory` and never reaches `offerCreatedAt`. So the resident tests
   * cannot see the durable read at all, and stayed green all the way through the
   * defect — which is precisely why the fix needs its own cases.
   *
   * What was wrong: the store went async and both reads were consumed as if they
   * were data. A promise is never `=== undefined` and never `!==`-equal to a
   * stamp string, so neither comparison could go the way it was written. Note
   * these pin the ANSWERS — a `true`, a `false`, a call that must not happen —
   * and not the absence of a throw, because the defect never threw.
   */
  describe('the durable arm of the offer guards [POD-3511]', () => {
    /**
     * THE USER-VISIBLE ONE. "None of these" on a parked or restarted session.
     *
     * `dismissOffer` fell back to the durable stamp, compared a promise against
     * the stamp the user clicked, and refused. It returned false, wrote nothing,
     * and reported no error: the button did nothing and said nothing.
     */
    it('dismisses the offer of a session the server does not hold in memory', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const gone = asSessionId('dismiss-me-not-in-memory')
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId: gone,
        ...OFFER,
      })
      const stamp = await reg.sessionStore.sessions.offerCreatedAt(gone)
      expect(stamp).toBeTypeOf('string')

      // The TRUE is the claim. An assertion that merely awaited the call would
      // have passed against the defect just as happily.
      expect(
        await sessionColumns(reg).dismissOffer(
          reg.modules.sessions.serverWriter,
          gone,
          stamp as string,
        ),
      ).toBe(true)
      expect(await reg.sessionStore.sessions.offerCreatedAt(gone)).toBeUndefined()
    })

    /**
     * ...and the stamp still DISCRIMINATES on that same arm. Without this, a
     * `dismissOffer` that returned true unconditionally would satisfy the case
     * above. The pair is what makes the guard load-bearing rather than merely
     * reachable.
     */
    it('refuses a stamp that does not name the standing offer, durably too', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const gone = asSessionId('refuse-me-not-in-memory')
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId: gone,
        ...OFFER,
      })

      expect(
        await sessionColumns(reg).dismissOffer(
          reg.modules.sessions.serverWriter,
          gone,
          '1999-01-01T00:00:00.000Z',
        ),
      ).toBe(false)
      // The offer the click did not name is still standing.
      expect(await reg.sessionStore.sessions.offerCreatedAt(gone)).toBeTypeOf('string')
    })

    /**
     * THE DEAD EARLY RETURN. `clearOffer`'s "there is nothing to clear" guard
     * compared a promise to `undefined`, which is never true, so the guard never
     * fired and a clear aimed at a session with no row fell straight through to
     * a DELETE for a row that was not there.
     *
     * The resident twin of this is 'clearing when there is no offer writes
     * nothing and says nothing' above; it short-circuits on memory, which is how
     * it stayed green while this arm was broken.
     */
    it('a non-resident session with no offer row is not cleared at all', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const gone = asSessionId('never-had-an-offer-at-all')
      const deleted = vi.spyOn(reg.sessionStore.sessions, 'clearOffer')

      await reg.modules.sessions.clearOffer(reg.modules.sessions.serverWriter, gone)

      expect(deleted).not.toHaveBeenCalled()
      deleted.mockRestore()
    })
  })

  /**
   * WHAT REACHES CLIENTS, not what reaches the database (POD-1104).
   *
   * Both offer writes have an arm that changes the durable `offers` row without
   * going through `repository.persist` — the seam that captures a session change.
   * `broadcastSessions()` does NOT cover for that: it flushes captures, it does
   * not create one, so an arm that marks nothing dirty emits nothing and every
   * client keeps the last SessionMeta it was sent — offer and all.
   *
   * These pin the publication contract on each arm rather than the row alone,
   * which is what the DB-level assertions elsewhere in this file check.
   */
  describe('the durable write and the feed row travel together', () => {
    /** Session changes on the feed since `cursor`, newest state per change. */
    async function sessionChangesSince(reg: SessionRegistry, cursor: number) {
      const res = await feedDelta(reg, cursor, CHANGE_LOG_OBSERVER)
      return res.changes.filter((c) => c.entity === 'session')
    }

    async function seeded() {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
      })
      // The machine's clear acts on the resident copy; the offer is a row write the follower
      // installs into it (POD-8156).
      await reg.modules.sessions.residency.ensure(asSessionId(sessionId), 'test fixture')
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId,
        ...OFFER,
      })
      reg.modules.sessions.flushBroadcasts()
      return { reg, sessionId, cursor: await reg.changeLedger.cursor() }
    }

    it('clearing a standing offer puts the offer-free meta on the feed', async () => {
      const { reg, sessionId, cursor } = await seeded()
      // The hot path must not pay the durable stamp read: memory answered, so
      // the row is never consulted. Every frequent caller lands here.
      const stampRead = vi.spyOn(reg.sessionStore.sessions, 'offerCreatedAt')
      await reg.modules.sessions.clearOffer(
        reg.modules.sessions.serverWriter,
        asSessionId(sessionId),
      )
      reg.modules.sessions.flushBroadcasts()
      expect(stampRead).not.toHaveBeenCalled()
      stampRead.mockRestore()

      const changes = await sessionChangesSince(reg, cursor)
      expect(changes).toHaveLength(1)
      expect((changes[0]?.value as { offer?: unknown }).offer).toBeUndefined()
    })

    /**
     * THE REGRESSION. A session still in memory whose durable row outlived its
     * in-memory offer took the early return: DELETE, then a broadcast with
     * nothing marked. The row went, the feed said nothing, and the offer stayed
     * on screen until a reload. Clearing memory's copy directly is how the state
     * is reached here; what matters is that the clear still publishes.
     */
    it('republishes when only the durable row still holds the offer', async () => {
      const { reg, sessionId, cursor } = await seeded()
      const live = (reg as any).modules.sessions.sessions.get(sessionId)
      expect(live.clearOffer()).toBe(true) // memory only — the row survives
      expect(await reg.sessionStore.sessions.offerCreatedAt(asSessionId(sessionId))).toBeTypeOf(
        'string',
      )

      await reg.modules.sessions.clearOffer(
        reg.modules.sessions.serverWriter,
        asSessionId(sessionId),
      )
      reg.modules.sessions.flushBroadcasts()

      expect(await reg.sessionStore.sessions.offerCreatedAt(asSessionId(sessionId))).toBeUndefined()
      const changes = await sessionChangesSince(reg, cursor)
      expect(changes).toHaveLength(1)
      expect((changes[0]?.value as { offer?: unknown }).offer).toBeUndefined()
    })

    /**
     * …and the way that state is reached WITHOUT reaching into memory. A row
     * whose `actions` JSON is corrupt is dropped by `listOffers` ("corrupt row
     * -> treat as no offer") but still answers `offerCreatedAt`, which reads
     * `created_at` without parsing `actions`. Boot therefore installs a session
     * with no in-memory offer over a row that is still there — and, since the
     * auto-clear callers all gate on the in-memory copy, that row would outlive
     * every turn and every restart. A clear must still retire it.
     */
    it('retires a row that boot could not parse into an in-memory offer', async () => {
      const dir = trackTmp('podium-offer-')
      const file = join(dir, 'store.db')
      const reg = await SessionRegistry.create(await openTestStore(file), undefined, {
        instanceId: 'default',
      })
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
      })
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId,
        ...OFFER,
      })
      await reg.dispose()

      const db = openDatabase(file)
      db.prepare('UPDATE offers SET actions = ? WHERE session_id = ?').run('{not json', sessionId)
      db.close()

      const reg2 = await SessionRegistry.create(await openTestStore(file), undefined, {
        instanceId: 'default',
      })
      // Boot dropped it from memory but left the row standing.
      expect(await metaOffer(reg2, sessionId)).toBeUndefined()
      expect(await reg2.sessionStore.sessions.offerCreatedAt(asSessionId(sessionId))).toBeTypeOf(
        'string',
      )

      await reg2.modules.sessions.clearOffer(
        reg2.modules.sessions.serverWriter,
        asSessionId(sessionId),
      )
      reg2.modules.sessions.flushBroadcasts()
      expect(
        await reg2.sessionStore.sessions.offerCreatedAt(asSessionId(sessionId)),
      ).toBeUndefined()
      await reg2.dispose()
    })

    /** The common case. Nothing to clear must cost neither a DELETE nor a feed
     *  row — and must not cost the durable read either, which is why the callers
     *  that clear a standing offer gate on the in-memory copy first. */
    it('clearing when there is no offer writes nothing and says nothing', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
      })
      reg.modules.sessions.flushBroadcasts()
      const cursor = await reg.changeLedger.cursor()
      const deleted = vi.spyOn(reg.sessionStore.sessions, 'clearOffer')

      await reg.modules.sessions.clearOffer(
        reg.modules.sessions.serverWriter,
        asSessionId(sessionId),
      )
      reg.modules.sessions.flushBroadcasts()
      expect(deleted).not.toHaveBeenCalled()
      expect(await sessionChangesSince(reg, cursor)).toEqual([])
      deleted.mockRestore()
    })

    /**
     * A session the server does not hold in memory has no wire value to publish,
     * so both arms stay silent BY DESIGN — the row write is bookkeeping for the
     * next boot's replay. Safe only because such a session is absent from the
     * change baseline too (kill and issue-delete publish removes; the boot
     * reconcile drops a row it could not load), so no client is holding it.
     */
    it('a non-resident session is durable-only, on both set and clear', async () => {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      reg.modules.sessions.flushBroadcasts()
      const cursor = await reg.changeLedger.cursor()
      const gone = asSessionId('a-session-not-in-memory')

      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId: gone,
        ...OFFER,
      })
      reg.modules.sessions.flushBroadcasts()
      expect(await reg.sessionStore.sessions.offerCreatedAt(gone)).toBeTypeOf('string')
      expect(await sessionChangesSince(reg, cursor)).toEqual([])

      await reg.modules.sessions.clearOffer(reg.modules.sessions.serverWriter, gone)
      reg.modules.sessions.flushBroadcasts()
      expect(await reg.sessionStore.sessions.offerCreatedAt(gone)).toBeUndefined()
      expect(await sessionChangesSince(reg, cursor)).toEqual([])
    })
  })

  it('persists the offer across a restart (reload from the same store file)', async () => {
    const dir = trackTmp('podium-offer-')
    const file = join(dir, 'store.db')
    const reg = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, { sessionId, ...OFFER })
    await reg.dispose()

    const reg2 = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    const surfaced = await metaOffer(reg2, sessionId)
    expect(surfaced?.message).toBe(OFFER.message)
    expect(surfaced?.actions).toEqual(OFFER.actions)
    await reg2.dispose()
  })

  it('an offer input followed reads absent on reload, and its row stays, hidden', async () => {
    const dir = trackTmp('podium-offer-')
    const file = join(dir, 'store.db')
    const reg = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    await attachHostDaemon(reg, () => {})
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, { sessionId, ...OFFER })
    const createdAt = (await metaOffer(reg, sessionId))?.createdAt as string
    await reg.dispose()

    // Input followed the offer: the activity report marked it seen (POD-8050).
    const seenAt = new Date(Date.parse(createdAt) + 60_000).toISOString()
    const db = openDatabase(file)
    db.prepare('UPDATE offers SET input_seen_at = ? WHERE session_id = ?').run(seenAt, sessionId)
    db.close()

    const reg2 = await SessionRegistry.create(await openTestStore(file), undefined, {
      instanceId: 'default',
    })
    expect(await metaOffer(reg2, sessionId)).toBeUndefined()
    await reg2.dispose()

    // The boot writes nothing: the row is kept, marked seen.
    const check = openDatabase(file)
    expect(check.prepare('SELECT input_seen_at FROM offers').all()).toEqual([
      { input_seen_at: seenAt },
    ])
    check.close()
  })

  it('clears the offer when a message is queued to the session (a user turn)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    // A session with no live daemon parks the send into the durable queue, which
    // is the clear-on-turn path a button click also rides through.
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, { sessionId, ...OFFER })
    await reg.modules.sessions.queueText({
      writer: reg.modules.sessions.serverWriter,
      sessionId,
      text: 'do the thing',
    })
    expect(await metaOffer(reg, sessionId)).toBeUndefined()
  })

  // The USER moving the conversation past the offer makes it stale — a NEW
  // turn (entry into 'working' after the offer's createdAt) that follows raw
  // controller keystrokes clears it, catching the path sendText never sees.
  // A turn WITHOUT user input (stop-hook continuation, mail/cron wake) must
  // preserve the standing offer the human never saw [POD-118].
  describe('staleness: a user-driven new turn after the offer clears it', () => {
    const working = (since: string) => ({
      phase: 'working' as const,
      since,
      nativeSubagentCount: 0,
    })
    const idle = (since: string) => ({
      phase: 'idle' as const,
      since,
      nativeSubagentCount: 0,
    })

    async function seed() {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/p',
      })
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId,
        ...OFFER,
      })
      const createdAt = (await metaOffer(reg, sessionId))?.createdAt as string
      return { reg, sessionId, createdAt }
    }
    // Raw PTY keystrokes from the controlling client: the daemon's keeper reports the person's
    // input (POD-7679). Pinned a minute after the offer: same-ms input would not count as
    // "after" (strictly-greater, matching the boot reconcile).
    async function typeIntoPty(reg: SessionRegistry, sessionId: string, afterIso: string) {
      await personTyped(reg, sessionId, new Date(Date.parse(afterIso) + 60_000).toISOString())
    }
    const plusMinute = (iso: string) => new Date(Date.parse(iso) + 60_000).toISOString()
    const minusMinute = (iso: string) => new Date(Date.parse(iso) - 60_000).toISOString()

    it('entering working after the user typed into the PTY consumes it', async () => {
      const { reg, sessionId, createdAt } = await seed()
      await typeIntoPty(reg, sessionId, createdAt)
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: working(plusMinute(createdAt)),
      })
      expect(await metaOffer(reg, sessionId)).toBeUndefined()
    })

    it('a forced turn with NO user input (stop-hook/mail wake) preserves it [POD-118]', async () => {
      const { reg, sessionId, createdAt } = await seed()
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: working(plusMinute(createdAt)),
      })
      expect((await metaOffer(reg, sessionId))?.message).toBe(OFFER.message)
    })

    it('typing hides it; a boot replay of the turn that produced the offer (older event-time) retires nothing', async () => {
      const { reg, sessionId, createdAt } = await seed()
      await typeIntoPty(reg, sessionId, createdAt)
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: working(minusMinute(createdAt)),
      })
      await hiddenNotRetired(reg, sessionId)
    })

    it('typing hides it; non-working phases and continued working retire nothing', async () => {
      const { reg, sessionId, createdAt } = await seed()
      await typeIntoPty(reg, sessionId, createdAt)
      // Turn end after the offer — the offer is exactly for this moment.
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: idle(plusMinute(createdAt)),
      })
      await hiddenNotRetired(reg, sessionId)
      // working → working (hook updates mid-turn) never re-triggers: only the
      // ENTRY into working counts, so an offer set mid-turn survives its turn.
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: working(plusMinute(createdAt)),
      })
      // The offer is posted mid-turn, after the turn opened; the person types after that.
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(Date.parse(createdAt) + 90_000)
        await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
          sessionId,
          ...OFFER,
        })
      } finally {
        vi.useRealTimers()
      }
      await typeIntoPty(reg, sessionId, plusMinute(createdAt))
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: working(plusMinute(plusMinute(createdAt))),
      })
      await hiddenNotRetired(reg, sessionId)
    })
  })

  // Since POD-7682 every harness reports its state through the daemon's one `sessionAgentState`
  // report, which carries no input origin: a new turn retires the offer only after input a
  // person is responsible for, the rule the runtime-event path kept (POD-378, POD-118).
  describe('staleness when the daemon reports a new turn [POD-378]', () => {
    const shift = (iso: string, seconds: number) =>
      new Date(Date.parse(iso) + seconds * 1000).toISOString()
    const state = (phase: 'idle' | 'working', since: string) => ({
      phase,
      since,
      workingMsTotal: 0,
      nativeSubagentCount: 0,
    })

    async function seed(agentKind: 'claude-code' | 'codex') {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({ agentKind, cwd: '/p' })
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId,
        ...OFFER,
      })
      const createdAt = (await metaOffer(reg, sessionId))?.createdAt as string
      const delivery = 0
      const report = (next: ReturnType<typeof state>) =>
        reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
          sessionId,
          state: next,
        })
      // The state before the offer: idle, from before it was posted.
      await report(state('idle', shift(createdAt, -120)))
      /** The next turn opening, a minute after the offer was posted. */
      const turnOpened = () => state('working', shift(createdAt, 60))
      return { reg, sessionId, createdAt, report, turnOpened }
    }

    // Raw PTY keystrokes from the controlling client — the continuation the
    // chat composer never sees, and the one that left cards standing. The daemon's keeper
    // reports them (POD-7679).
    const typeIntoPty = personTyped

    it('a new turn consumes it only after the user typed', async () => {
      const withoutTyping = await seed('codex')
      await withoutTyping.report(withoutTyping.turnOpened())
      expect((await metaOffer(withoutTyping.reg, withoutTyping.sessionId))?.message).toBe(
        OFFER.message,
      )

      const withTyping = await seed('claude-code')
      await typeIntoPty(withTyping.reg, withTyping.sessionId, shift(withTyping.createdAt, 30))
      await withTyping.report(withTyping.turnOpened())
      expect(await metaOffer(withTyping.reg, withTyping.sessionId)).toBeUndefined()
    })

    // A mail wake types into the PTY too, so "any input since the offer" is not
    // evidence of a person — only user-origin input counts. The delivery must
    // not consume the offer on its own way in either [POD-118].
    it('a mail delivery neither clears the offer nor counts as input evidence', async () => {
      const { reg, sessionId, report, turnOpened } = await seed('codex')
      await reg.modules.sessions.sendText({
        writer: reg.modules.sessions.serverWriter,
        sessionId: asSessionId(sessionId),
        text: 'a message from another agent',
        inputOrigin: 'mail',
      })
      expect((await metaOffer(reg, sessionId))?.message).toBe(OFFER.message)
      await report(turnOpened())
      expect((await metaOffer(reg, sessionId))?.message).toBe(OFFER.message)
    })

    it('a chat send still clears it on the way in', async () => {
      const { reg, sessionId } = await seed('codex')
      await reg.modules.sessions.sendText({
        writer: reg.modules.sessions.serverWriter,
        sessionId: asSessionId(sessionId),
        text: 'carry on',
      })
      expect(await metaOffer(reg, sessionId)).toBeUndefined()
    })

    it('typing hides it; a turn that opened BEFORE the offer retires nothing', async () => {
      const { reg, sessionId, createdAt, report } = await seed('claude-code')
      await typeIntoPty(reg, sessionId, shift(createdAt, 30))
      await report(state('working', shift(createdAt, -30)))
      await hiddenNotRetired(reg, sessionId)
    })

    it('the turn end that posts the offer leaves it', async () => {
      const { reg, sessionId, createdAt, report } = await seed('claude-code')
      await report(state('idle', shift(createdAt, 90)))
      expect((await metaOffer(reg, sessionId))?.message).toBe(OFFER.message)
    })
  })
})

describe('offer retirement across awaited owner notification', () => {
  it.each([false, true])('clears only the original offer (replacement: %s)', async (replace) => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    let resume!: () => void
    let entered!: () => void
    const paused = new Promise<void>((resolve) => {
      entered = resolve
    })
    const released = new Promise<void>((resolve) => {
      resume = resolve
    })
    let transition: Promise<void> | undefined
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-09-07T12:00:00.000Z'))
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'shell',
        cwd: '/p',
      })
      await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
        sessionId,
        ...OFFER,
      })
      await vi.waitFor(async () =>
        expect((await metaOffer(reg, sessionId))?.message).toBe(OFFER.message),
      )
      vi.setSystemTime(new Date('2026-09-07T12:01:00.000Z'))
      await personTyped(reg, sessionId, '2026-09-07T12:01:00.000Z')
      expect(
        (await reg.modules.savedReadings!.readSavedReading('session.activity', sessionId))?.value
          .lastHumanInputAt,
      ).toBe('2026-09-07T12:01:00.000Z')
      vi.spyOn(reg.modules.sessions.inbox, 'stateChanged').mockImplementationOnce(async () => {
        entered()
        await released
      })
      transition = reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: { phase: 'working', since: '2026-09-07T12:02:00.000Z', nativeSubagentCount: 0 },
      }).then(() => undefined)
      await paused
      if (replace) {
        vi.setSystemTime(new Date('2026-09-07T12:00:30.000Z'))
        // Both offers precede the event and input timestamps. Only identity,
        // not the existing event-time guard, can distinguish the replacement.
        await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
          sessionId,
          message: 'Replacement must survive',
          actions: [],
        })
        await vi.waitFor(async () =>
          expect((await metaOffer(reg, sessionId))?.message).toBe('Replacement must survive'),
        )
      }
      resume()
      await transition
      await vi.waitFor(async () =>
        expect((await metaOffer(reg, sessionId))?.message).toBe(
          replace ? 'Replacement must survive' : undefined,
        ),
      )
    } finally {
      resume()
      await transition
      vi.restoreAllMocks()
      vi.useRealTimers()
      reg.dispose()
    }
  })
})
