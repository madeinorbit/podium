/**
 * PERSON MEMORY FACTS AS SYNCED RECORDS (POD-7745, person memory design §9.2).
 *
 * The record is built from the stored row (`sync/row-records.ts`, declared in
 * `sync/record-sources.ts`): every fact is a `memoryFact` record, history
 * included, so the Memory screen shows what changed. The feed id names the owner
 * first, and the class is `per-user-state` (`feed-visibility.ts`): a fact reaches
 * its owner's devices and nobody else's, workspace admins included (D7). A
 * forgotten fact leaves as a remove.
 */

import { asUserId, type MemoryFactWire } from '@podium/model'
import type { LedgerWriter } from '@podium/sync'
import { changeLogCommit } from '../../store/change-log-commit'
import type { MemoryFactRow, PersonMemoryFeedCapture } from '../../store/person-memory'

export function memoryFactWireOf(row: MemoryFactRow): MemoryFactWire {
  return {
    factId: row.id,
    ownerUserId: asUserId(row.ownerUserId),
    scope: row.scope,
    ...(row.botId !== '' ? { botId: row.botId } : {}),
    text: row.text,
    tier: row.tier,
    saidByPerson: row.saidByPerson,
    ...(row.learnedBySessionId !== null ? { learnedBySessionId: row.learnedBySessionId } : {}),
    ...(row.learnedByName !== null ? { learnedByName: row.learnedByName } : {}),
    createdAt: row.createdAt,
    ...(row.halfLifeMs !== null ? { halfLifeMs: row.halfLifeMs } : {}),
    reinforcedAtMs: row.reinforcedAtMs,
    ...(row.fadesAtMs !== null ? { fadesAtMs: row.fadesAtMs } : {}),
    ...(row.replacedBy !== null ? { replacedBy: row.replacedBy } : {}),
    ...(row.validUntil !== null ? { validUntil: row.validUntil } : {}),
    pinned: row.pinned,
  }
}

/**
 * The hook installed on the repository: every write to `memory_facts` runs as one
 * change-log commit through the Ledger, which drains the database's change capture
 * and appends the `memoryFact` records the write reached (POD-6920).
 */
export function makePersonMemoryFeedCapture(
  ledger: Pick<LedgerWriter, 'commit'>,
): PersonMemoryFeedCapture {
  return changeLogCommit(ledger)
}
