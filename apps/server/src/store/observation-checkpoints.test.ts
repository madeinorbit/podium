import { asSessionId, firstAdminMemberId } from '@podium/model'
import { expect, it } from 'vitest'
import { seedSessionRow } from '../test-support/session-row-seed'

const at = '2026-07-18T12:00:00.000Z'

it('durably fences observation generations and binds the identity only on the current lease', async () => {
  const store = await openTestStore(':memory:')
  try {
    const s1 = asSessionId('s1')
    const lease = await store.observationCheckpoints.advanceGeneration(s1, 'codex', null)
    expect(lease).toMatchObject({
      sessionId: s1,
      provider: 'codex',
      providerSessionId: null,
      bindingVersion: 1,
      observationGeneration: 1,
    })
    expect(lease).not.toHaveProperty('checkpoint')
    const identity = {
      sessionId: s1,
      provider: 'codex' as const,
      providerSessionId: 'thread-1',
      bindingVersion: 1,
      observationGeneration: 1,
    }
    // POD-7757: a report of another lease changes nothing: an older or not yet fenced
    // generation, another binding version, another provider, or no provider session at all.
    for (const other of [
      { observationGeneration: 0 },
      { observationGeneration: 2 },
      { bindingVersion: 2 },
      { provider: 'claude-code' as const },
      { providerSessionId: null },
    ])
      expect(await store.observationCheckpoints.applyIdentity({ ...identity, ...other })).toBe(
        false,
      )
    expect((await store.observationCheckpoints.get(s1))?.providerSessionId).toBeNull()
    // The current lease learns its provider session, once.
    expect(await store.observationCheckpoints.applyIdentity(identity)).toBe(true)
    expect(await store.observationCheckpoints.applyIdentity(identity)).toBe(false)
    expect(
      await store.observationCheckpoints.applyIdentity({ ...identity, providerSessionId: 'other' }),
    ).toBe(false)
    expect((await store.observationCheckpoints.get(s1))?.providerSessionId).toBe('thread-1')

    const nextLease = await store.observationCheckpoints.advanceGeneration(s1, 'codex', 'thread-1')
    expect(nextLease.observationGeneration).toBe(2)
    expect(nextLease.providerSessionId).toBe('thread-1')
    const rebound = await store.observationCheckpoints.rebindExact({
      sessionId: s1,
      provider: 'codex',
      providerSessionId: 'thread-1',
      bindingVersion: 1,
      observationGeneration: 2,
      nextProviderSessionId: 'thread-2',
    })
    expect(rebound).toMatchObject({
      kind: 'accepted',
      disposition: 'advanced',
      lease: { providerSessionId: 'thread-2', bindingVersion: 2, observationGeneration: 3 },
    })
    // A late identity of the lease before the rebound names the old thread: no change.
    expect(
      await store.observationCheckpoints.applyIdentity({ ...identity, observationGeneration: 2 }),
    ).toBe(false)
    expect(
      await store.observationCheckpoints.rebindExact({
        sessionId: s1,
        provider: 'codex',
        providerSessionId: 'thread-1',
        bindingVersion: 1,
        observationGeneration: 2,
        nextProviderSessionId: 'thread-3',
      }),
    ).toMatchObject({
      kind: 'rejected',
      rejectionReason: 'stale_observer_generation',
      lease: { providerSessionId: 'thread-2', bindingVersion: 2, observationGeneration: 3 },
    })
    expect(
      await store.observationCheckpoints.rebindExact({
        sessionId: s1,
        provider: 'codex',
        providerSessionId: 'thread-2',
        bindingVersion: 2,
        observationGeneration: 3,
        nextProviderSessionId: 'thread-2',
      }),
    ).toMatchObject({
      kind: 'accepted',
      disposition: 'unchanged',
      lease: { bindingVersion: 2, observationGeneration: 3 },
    })
    await store.sessions.purgeSession(fixtureWriteScope(), s1)
    expect(await store.observationCheckpoints.get(s1)).toBeNull()
  } finally {
    await store.close()
  }
})

it('reads which sessions are bound from the lease, tombstones excluded (POD-7757)', async () => {
  const store = await openTestStore(':memory:')
  try {
    const owner = await firstAdminMemberId(store)
    const bound = asSessionId('f-bound')
    const reported = asSessionId('f-reported')
    const unbound = asSessionId('f-unbound')
    const deleted = asSessionId('f-deleted')
    const noLease = asSessionId('f-no-lease')
    const ids = [bound, reported, unbound, deleted, noLease]
    for (const id of ids) {
      await seedSessionRow(store, fixtureWriteScope(), {
        id,
        ownerUserId: owner,
        agentKind: 'codex',
        cwd: '/repo',
        title: id,
        name: null,
        nameSource: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'exited',
        exitCode: 0,
        spawnFailure: null,
        durableLabel: `label-${id}`,
        createdAt: at,
        lastActiveAt: at,
        geometry: { cols: 80, rows: 24 },
        archived: false,
        workState: null,
        machineId: store.hostMachine!.id,
        lastOutputAt: null,
        lastInputAt: null,
        lastResumedAt: null,
        spawnedBy: null,
      } as never)
      if (id === noLease) continue
      await store.observationCheckpoints.advanceGeneration(
        id,
        'codex',
        id === bound || id === deleted ? `thread-${id}` : null,
      )
    }
    // Bound after the start, by the daemon's identity report.
    await store.observationCheckpoints.applyIdentity({
      sessionId: reported,
      provider: 'codex',
      providerSessionId: `thread-${reported}`,
      bindingVersion: 1,
      observationGeneration: 1,
    })
    await store.sessions.softDeleteSessions(fixtureWriteScope(), [deleted], at, 'standalone')
    expect([...(await store.observationCheckpoints.boundOf(ids))].sort()).toEqual(
      [bound, reported].sort(),
    )
    expect(await store.observationCheckpoints.boundOf([])).toEqual(new Set())
  } finally {
    await store.close()
  }
})

it('keeps exact rebind retries idempotent across repository reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-observation-rebind-'))
  const path = join(dir, 'podium.sqlite')
  try {
    const first = await openTestStore(path)
    await first.observationCheckpoints.advanceGeneration(asSessionId('s1'), 'codex', null)
    expect(
      await first.observationCheckpoints.rebindExact({
        sessionId: asSessionId('s1'),
        provider: 'codex',
        providerSessionId: null,
        bindingVersion: 1,
        observationGeneration: 1,
        nextProviderSessionId: 'thread-1',
      }),
    ).toMatchObject({
      kind: 'accepted',
      disposition: 'advanced',
      lease: { providerSessionId: 'thread-1', bindingVersion: 2, observationGeneration: 2 },
    })
    await first.close()

    const reopened = await openTestStore(path)
    expect(
      await reopened.observationCheckpoints.rebindExact({
        sessionId: asSessionId('s1'),
        provider: 'codex',
        providerSessionId: null,
        bindingVersion: 1,
        observationGeneration: 1,
        nextProviderSessionId: 'thread-1',
      }),
    ).toMatchObject({
      kind: 'accepted',
      disposition: 'duplicate',
      lease: { providerSessionId: 'thread-1', bindingVersion: 2, observationGeneration: 2 },
    })
    expect(
      await reopened.observationCheckpoints.rebindExact({
        sessionId: asSessionId('s1'),
        provider: 'codex',
        providerSessionId: null,
        bindingVersion: 1,
        observationGeneration: 1,
        nextProviderSessionId: 'thread-2',
      }),
    ).toMatchObject({ kind: 'rejected', rejectionReason: 'stale_observer_generation' })
    await reopened.observationCheckpoints.rebindExact({
      sessionId: asSessionId('s1'),
      provider: 'codex',
      providerSessionId: 'thread-1',
      bindingVersion: 2,
      observationGeneration: 2,
      nextProviderSessionId: 'thread-2',
    })
    expect(
      await reopened.observationCheckpoints.rebindExact({
        sessionId: asSessionId('s1'),
        provider: 'codex',
        providerSessionId: null,
        bindingVersion: 1,
        observationGeneration: 1,
        nextProviderSessionId: 'thread-1',
      }),
    ).toMatchObject({ kind: 'rejected', rejectionReason: 'stale_observer_generation' })
    await reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// POD-7574: a daemon attach fences every survivor it probes, a set at a time.
describe('advanceGenerations', () => {
  const ids = (n: number, prefix = 'g') =>
    Array.from({ length: n }, (_, index) => asSessionId(`${prefix}${index}`))

  it('fences each session as advanceGeneration would, in one call', async () => {
    const store = await openTestStore(':memory:')
    try {
      const oc = store.observationCheckpoints
      const [known, unnamed, missing, kept] = ids(4)
      await oc.advanceGeneration(known!, 'codex', 'thread-known')
      await oc.advanceGeneration(known!, 'codex', 'thread-known')
      await oc.advanceGeneration(unnamed!, 'claude-code', null)
      await oc.advanceGeneration(kept!, 'codex', 'thread-kept')
      const leases = await oc.advanceGenerations([
        { sessionId: known!, provider: 'codex', providerSessionId: 'thread-known' },
        { sessionId: unnamed!, provider: 'claude-code', providerSessionId: 'thread-learned' },
        { sessionId: missing!, provider: 'codex', providerSessionId: 'thread-new' },
        // A stored provider id is never replaced by a conflicting hint.
        { sessionId: kept!, provider: 'codex', providerSessionId: 'thread-other' },
      ])
      expect([...leases.keys()].sort()).toEqual([known, unnamed, missing, kept].sort())
      expect(leases.get(known!)).toMatchObject({
        provider: 'codex',
        providerSessionId: 'thread-known',
        observationGeneration: 3,
      })
      expect(leases.get(unnamed!)).toMatchObject({
        provider: 'claude-code',
        providerSessionId: 'thread-learned',
        observationGeneration: 2,
      })
      expect(leases.get(missing!)).toMatchObject({
        provider: 'codex',
        providerSessionId: 'thread-new',
        bindingVersion: 1,
        observationGeneration: 1,
      })
      expect(leases.get(kept!)).toMatchObject({
        providerSessionId: 'thread-kept',
        observationGeneration: 2,
      })
      for (const [sessionId, lease] of leases) expect(await oc.get(sessionId)).toEqual(lease)
      expect(await oc.advanceGenerations([])).toEqual(new Map())
    } finally {
      await store.close()
    }
  })

  // Review F5: where advanceGeneration throws, the set fence fails that row alone.
  it('leaves a lease another provider holds untouched, and fences the rest', async () => {
    const store = await openTestStore(':memory:')
    try {
      const oc = store.observationCheckpoints
      const [mine, theirs] = ids(2, 'p')
      await oc.advanceGeneration(mine!, 'codex', 'thread-mine')
      await oc.advanceGeneration(theirs!, 'claude-code', 'thread-theirs')
      const before = await oc.get(theirs!)
      const leases = await oc.advanceGenerations([
        { sessionId: mine!, provider: 'codex', providerSessionId: 'thread-mine' },
        { sessionId: theirs!, provider: 'codex', providerSessionId: 'thread-theirs' },
      ])
      expect([...leases.keys()]).toEqual([mine])
      expect(leases.get(mine!)?.observationGeneration).toBe(2)
      expect(await oc.get(theirs!)).toEqual(before)
      expect(
        await oc.advanceGenerations([
          { sessionId: theirs!, provider: 'codex', providerSessionId: 'thread-theirs' },
        ]),
      ).toEqual(new Map())
    } finally {
      await store.close()
    }
  })

  it('runs the same statements for 5 and 200 sessions', async () => {
    await expectConstantStatements(
      {
        name: 'advanceGenerations',
        async setup(size) {
          const store = await openTestStore(':memory:')
          const sessions = ids(size, 'n')
          for (const [index, sessionId] of sessions.entries()) {
            await store.observationCheckpoints.advanceGeneration(
              sessionId,
              index % 2 === 0 ? 'codex' : 'claude-code',
              `thread-${sessionId}`,
            )
          }
          return { store, sessions }
        },
        target: ({ store }) => store,
        run: ({ store, sessions }) =>
          store.observationCheckpoints.advanceGenerations(
            sessions.map((sessionId, index) => ({
              sessionId,
              provider: index % 2 === 0 ? ('codex' as const) : ('claude-code' as const),
              providerSessionId: `thread-${sessionId}`,
            })),
          ),
        check: (result, _fixture, size) => {
          const leases = result as Map<string, { observationGeneration: number }>
          expect(leases.size).toBe(size)
          for (const lease of leases.values()) expect(lease.observationGeneration).toBe(2)
        },
        teardown: ({ store }) => store.close(),
      },
      // The lease read, one update per provider, the leases read back. POD-7757 took out the read
      // of the terminal candidates the fence consumed: 5 -> 4.
      4,
    )
  })
})

// POD-7684: a daemon that picked a session up by itself took a generation of its own; the
// lease copy follows it, and a generation only ever grows, in whatever order the two sides start.
describe('raiseGenerations', () => {
  it("only raises, and a server-ordered start counts on from the daemon's generation", async () => {
    const store = await openTestStore(':memory:')
    try {
      const oc = store.observationCheckpoints
      const s = asSessionId('raise-1')
      await oc.advanceGeneration(s, 'codex', 'thread-raise')
      // The daemon recovered it twice while the link was down.
      expect(await oc.raiseGenerations([{ sessionId: s, observationGeneration: 3 }])).toEqual([s])
      expect((await oc.get(s))?.observationGeneration).toBe(3)
      // An older report, or the same one again, lowers nothing and writes nothing.
      expect(await oc.raiseGenerations([{ sessionId: s, observationGeneration: 2 }])).toEqual([])
      expect(await oc.raiseGenerations([{ sessionId: s, observationGeneration: 3 }])).toEqual([])
      expect((await oc.get(s))?.observationGeneration).toBe(3)
      // The server's next start takes the highest it knows plus one.
      expect((await oc.advanceGeneration(s, 'codex', 'thread-raise')).observationGeneration).toBe(4)
      // Then a daemon recovery again: one more.
      await oc.raiseGenerations([{ sessionId: s, observationGeneration: 5 }])
      expect((await oc.get(s))?.observationGeneration).toBe(5)
      // A session without a lease is left alone.
      expect(
        await oc.raiseGenerations([
          { sessionId: asSessionId('raise-none'), observationGeneration: 9 },
        ]),
      ).toEqual([])
      expect(await oc.get(asSessionId('raise-none'))).toBeNull()
    } finally {
      await store.close()
    }
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe } from 'vitest'
import { openTestStore } from '../test-support/open-test-store'
import { expectConstantStatements } from '../test-support/statement-count'
