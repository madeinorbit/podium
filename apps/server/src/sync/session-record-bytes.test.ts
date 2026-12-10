/**
 * A SESSION RECORD READS ONE FACT OF ITS OBSERVER LEASE (POD-7575, POD-7757, server-data
 * rule 5).
 *
 * The browser's session list is built from `session` records (`build(ids)` for a change,
 * `streamAll` for a first download or a rebuild after an update). A record reads of its lease
 * only whether it names a provider session (a bound conversation). It used to read and parse a
 * copy of the daemon's whole checkpoint, about 11 KB of cursors and transition ids on a live
 * install, which cost dev.56 1-2.5 s per rebuild; since POD-7757 the server keeps no copy. The
 * statement count stays one read per 500 ids, so a byte budget pins it: the lease read carries
 * a session id per bound session and nothing else.
 */
import { asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { TEST_MACHINE_ID } from '../test-support/machine-id'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { countResultBytes, type ResultBytesTally } from '../test-support/statement-count'
import { type RecordReads, serverRecordBuilders } from './record-builders'

const AT = '2026-11-24T00:00:00.000Z'
const SESSIONS = 40
/** The bytes the lease read may carry per session: its id. */
const LEASE_BYTES_PER_SESSION = 64

const registry = serverRecordBuilders()

interface Fixture {
  store: SessionStore
  reads: RecordReads
  ids: SessionId[]
}

/** `SESSIONS` exited sessions, each with a lease bound to its provider session. */
async function world(): Promise<Fixture> {
  // One machine id for every fixture, so the two sizes build comparable records.
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  const owner = await firstAdminMemberId(store)
  const ids: SessionId[] = []
  for (let i = 0; i < SESSIONS; i++) {
    const id = asSessionId(`bytes-${String(i).padStart(3, '0')}`)
    ids.push(id)
    await seedSessionRow(store, fixtureWriteScope(), {
      id,
      ownerUserId: owner,
      agentKind: 'codex',
      cwd: '/repo',
      title: `Session ${i}`,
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
      createdAt: AT,
      lastActiveAt: AT,
      geometry: { cols: 80, rows: 24 },
      archived: false,
      workState: null,
      machineId: store.hostMachine!.id,
      lastOutputAt: null,
      lastInputAt: null,
      lastResumedAt: null,
      spawnedBy: null,
    } as never)
    await store.observationCheckpoints.advanceGeneration(id, 'codex', `thread-${id}`)
  }
  const reads: RecordReads = { store, effectExecutors: { get: () => undefined }, now: Date.now }
  return { store, reads, ids }
}

/** The bytes of the queries that read the lease table. */
function leaseBytes(tally: ResultBytesTally): number {
  let bytes = 0
  for (const [key, weight] of tally.byQuery)
    if (key.includes('session_observation_checkpoints')) bytes += weight
  return bytes
}

async function weigh(
  operation: (f: Fixture) => Promise<unknown[]>,
): Promise<{ tally: ResultBytesTally; records: unknown[] }> {
  const f = await world()
  try {
    const { result, ...tally } = await countResultBytes(f.store, () => operation(f))
    expect(result).toHaveLength(SESSIONS)
    return { tally, records: result }
  } finally {
    await f.store.close()
  }
}

const buildSessions = async (f: Fixture): Promise<unknown[]> =>
  await registry.build(f.reads, 'session', f.ids)

const operations: [string, (f: Fixture) => Promise<unknown[]>][] = [
  ['build(session ids)', buildSessions],
  [
    'streamAll(session)',
    async (f) => {
      const out: unknown[] = []
      for await (const page of registry.streamAll(f.reads, 'session')) out.push(...page)
      return out
    },
  ],
]

describe('session records: lease bytes (POD-7575, POD-7757)', () => {
  for (const [name, operation] of operations) {
    it(`${name} reads a session id per bound session of the lease table`, async () => {
      const { tally } = await weigh(operation)
      expect(leaseBytes(tally)).toBeGreaterThan(0)
      expect(leaseBytes(tally)).toBeLessThanOrEqual(SESSIONS * LEASE_BYTES_PER_SESSION)
    })
  }
})
