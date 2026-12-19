/**
 * STATEMENT COUNTS OF AN EFFECT'S LIFE (docs/agents/server-data.md rule 8, POD-6357).
 *
 * One create through `sync.submit`, its local refresh dispatch, the run and the
 * settlement: the same statements whether the table holds 5 other records or
 * 200. And one sweep over a table of ended records that it has nothing to do
 * with. Driven through the composed server, as production runs them.
 */

import { mintDeviceId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { EffectsRunner } from '../../live/effects-runner'
import { probeStatements } from '../../store/executor/statement-probe'
import { settledEffects } from '../../test-support/effects'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { relayFeed } from '../../test-support/relay-feed'
import {
  countStatements,
  type EngineStatementCounts,
  expectArmed,
  expectConstantStatements,
  type StatementPin,
} from '../../test-support/statement-count'
import { localRefreshOf } from '../local-refresh'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'
import { NO_TARGET } from '../sync-write/registry'
import { declareEffectKind } from './declared-kinds'

afterEach(() => disposeOracles())

const KIND = 'test.count'

// The test's kind, declared beside the static table (`declared-kinds.ts`): its request half.
declareEffectKind({
  kind: KIND,
  input: z.object({ n: z.number() }),
  target: async () => NO_TARGET,
  deadlineMs: 60_000,
})

const COMPLETE_RUN: EngineStatementCounts = {
  sqlite: 31,
  pg: 33,
  reason:
    "Postgres's local refresh observes each lifecycle commit separately: a name read and an effect batch per commit.",
}

interface Fixture {
  readonly o: Oracle
  readonly runner: EffectsRunner
}

async function fixture(size: number): Promise<Fixture> {
  const clock = Date.parse('2026-11-04T10:00:00.000Z')
  const o = await makeOracle({ now: () => clock, wakeUp: { pollIntervalMs: 0 } })
  // The oracle's client app also holds a `/feed` socket on a test edge in this process. A
  // writing process serves no saved data (POD-7769), and that edge's log tail, woken after
  // each commit, ran its passes inside the window on some runs and not others.
  await relayFeed(o.reg).stop()
  // The machine-nudge and member-access healing polls read every few seconds; a long
  // Postgres window caught a nudge read at one size and not the other. Signals still wake
  // both (see quietBackgroundWork, which also stops the local refresh these runs need).
  o.reg.machineNudges.stopPolling()
  o.reg.memberAccess.stopPolling()
  const effects = o.reg.services.effects
  const liveEffects = o.reg.live.effects
  if (effects === undefined) throw new Error('no effects module')
  liveEffects.executors.register({
    kind: KIND,
    run: async () => ({ status: 'succeeded' }),
  })
  // `size` other records on the same target, ended and still on the feed.
  for (let i = 0; i < size; i++) {
    const id = mintDeviceId('eff_')
    await o.store.effects.insert(
      fixtureWriteScope(),
      {
        id,
        kind: KIND,
        target: { kind: 'issue', id: 'iss_x' },
        input: { n: i },
        deadlineAt: clock + 60_000,
        createdBy: null,
      },
      clock,
    )
    await o.store.effects.claim(fixtureWriteScope(), id, clock)
    await o.store.effects.settle(fixtureWriteScope(), id, 'succeeded', {}, clock)
  }
  // The setup's own deliveries run before the count, not inside it (POD-7068):
  // its 3 x size commits queue as many delivery passes, and at 200 records the
  // last of them still ran inside the counted window, which read as a query
  // that grows with the table.
  await settled({ o, runner: liveEffects.runner })
  return { o, runner: liveEffects.runner }
}

/** Every delivery pass queued so far has run, and so has the work it started. */
async function settled(f: Fixture): Promise<void> {
  await f.o.reg.changeLedger.authority.settled()
  await settledEffects(f.o.store, f.runner)
  await f.o.reg.changeLedger.authority.settled()
  // Admission/access publication can still be scoping a batch after the
  // authority and executor have finished on Postgres.
  await f.o.reg.memberAccess.settled()
  // The process's own change-log reader is the local refresh feed: the fixture
  // stopped the test feed, so no log tail follows the log here (POD-7769). Its pass
  // trails the commits, and before POD-7769 the wait on the feed's tail happened to
  // cover it.
  await localRefreshOf(f.o.store).drain()
  await f.runner.idle()
  await f.o.reg.changeLedger.authority.settled()
}

const createAndRun: StatementPin<Fixture> = {
  name: 'effects.create, its dispatch, the run and the settlement',
  setup: fixture,
  target: (f) => f.o.store,
  run: async (f) => {
    const id = mintDeviceId('eff_')
    appliedReply(
      await submit(
        f.o,
        envelope(
          'effects.create',
          { id, kind: KIND, target: { kind: 'issue', id: 'iss_x' }, input: { n: -1 } },
          `m-${id}`,
        ),
      ),
    )
    // Its deliveries are counted whole: they trail the commits after the
    // caller resumes, so without this the window ended part way through them.
    await settled(f)
    return id
  },
  check: async (id, f) => {
    expect((await f.o.store.effects.get(id as string))?.status).toBe('succeeded')
  },
}

const idleSweep: StatementPin<Fixture> = {
  name: 'a sweep with nothing due',
  setup: async (size) => {
    const f = await fixture(size)
    // Nothing needs dispatching here. A feed-head healing poll and its names read
    // belong to the follower, not the idle sweep's nine statements.
    await localRefreshOf(f.o.store).stopReading()
    return f
  },
  target: (f) => f.o.store,
  run: async (f) => {
    await f.runner.sweep()
    await settled(f)
  },
}

describe('statement counts of effect records', () => {
  it('a create and its run do not grow with the records the table holds', async () => {
    // POD-7068: the window now holds the operation's own delivery passes whole and
    // none of the setup's. Measured at 3d7eb8ad6c, 22 held part of the deliveries
    // by timing (a grants, two effects-by-id and two issues reads) and the
    // change_latest statements; change capture (sync_capture) replaced them (25).
    // Local refresh adds nine fixed reads: the shared log follower and the
    // current effect batches, including the settlement's trailing delivery.
    // Measured at b201ad113c: 34 at both 5 and 200 records.
    // With publication drained, Postgres is 45 at every measured size: each
    // lifecycle commit has its own refresh and access-publication reads.
    // POD-7769: a writing process serves no saved data, and the fixture stops the
    // oracle's test feed; its log tail's page reads, batch preparation and head
    // read leave the window. Measured at ff09cc7f5e: 31 (SQLite) and 33 (Postgres)
    // at 5 and 200 records and at 1/10 and 10/100.
    await expectConstantStatements(createAndRun, COMPLETE_RUN)
  })

  it.each([
    [1, 10],
    [10, 100],
  ] as const)('keeps the complete run fixed with %i and %i other effects', async (small, large) => {
    const counts = await expectConstantStatements(
      {
        ...createAndRun,
        sizes: [small, large],
        count: async (f, run) => {
          // The normal keys are truncated; this breakdown needs the complete
          // WHERE clause to distinguish a batch from a single id.
          const byQuery = new Map<string, number>()
          const off = probeStatements(f.o.store.database, ({ sql }) => {
            const query = sql.replace(/\s+/g, ' ').trim().toLowerCase()
            byQuery.set(query, (byQuery.get(query) ?? 0) + 1)
          })
          try {
            return { ...(await countStatements(f.o.store, run)), byQuery }
          } finally {
            off()
          }
        },
      },
      COMPLETE_RUN,
    )
    for (const [size, tally] of [
      [small, counts.small],
      [large, counts.large],
    ] as const) {
      const groups = { names: 0, batches: 0, tail: 0, bounds: 0, captureBoundary: 0 }
      for (const [query, n] of tally.byQuery) {
        // POD-7981 (a3bf7511d7): changeRefsBetween also selects command provenance.
        if (
          query.startsWith('select "seq", "entity", "entity_id", ') &&
          query.includes(' as "provenance" from "changes"')
        )
          groups.names += n
        if (
          query.includes('from "effects"') &&
          query.includes('"input_json"') &&
          query.includes('"id" in (') &&
          !query.includes('"deleted_at" is null')
        )
          groups.batches += n
        if (
          query.startsWith('select ') &&
          query.includes('from "changes"') &&
          query.includes('"payload"')
        )
          groups.tail += n
        if (query.startsWith('select "head_seq", "floor_seq" from "sync_feed"')) groups.bounds += n
        if (query.startsWith('select coalesce(max("id"), 0) from "sync_capture"'))
          groups.captureBoundary += n
      }
      // POD-7769: no feed log tail in a writing process, so no page reads (`tail`) and
      // only the operation's own head read (`bounds`).
      expect(groups).toEqual(
        testStoreEngine() === 'pg'
          ? { names: 3, batches: 3, tail: 0, bounds: 1, captureBoundary: 1 }
          : { names: 2, batches: 2, tail: 0, bounds: 1, captureBoundary: 1 },
      )
      console.log(
        'effect run statement groups',
        JSON.stringify({ size, total: tally.statements, ...groups }),
      )
    }
  })

  it('is armed: a read per stored record on the run path fails it', async () => {
    await expectArmed(createAndRun, COMPLETE_RUN, (f, size) => {
      const repo = f.o.store.effects
      const original = repo.get.bind(repo)
      repo.get = async (id) => {
        for (let i = 0; i < size; i++) await original(`eff_absent_${i}`)
        return await original(id)
      }
      return () => {
        repo.get = original
      }
    })
  })

  it('a sweep with nothing due does not grow with the records the table holds', async () => {
    // POD-7068: 10 at 3d7eb8ad6c held five delivery reads of the setup's writes
    // by timing (grants, two effects-by-id, two issues). With the setup settled
    // the sweep is its own statements only: its delete, two updates, two effects
    // reads and the change-capture drain of its three commits (8). The ninth is
    // the purge of the server's own ended scans (POD-6970).
    await expectConstantStatements(idleSweep, 9)
  })
})
