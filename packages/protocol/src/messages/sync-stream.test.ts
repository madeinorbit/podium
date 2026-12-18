import { describe, expect, it } from 'vitest'
import { CLIENT_WIRE_VERSION, MIN_CLIENT_WIRE_VERSION } from '../version'
import { SyncPolicy } from './collections'
import { FEED_ENTITY_KINDS } from './feed'
import {
  parseSyncDeltaQuery,
  parseSyncRecord,
  SYNC_LINE_MAX_BYTES,
  SYNC_UNSTATED_WIRE_VERSION,
  SyncBootstrapRequired,
  SyncErrorReason,
  SyncMeta,
  SyncRecord,
  type SyncRecordLenient,
  syncRecoveryReason,
  syncRequestWireVersion,
  validateSyncDeltaChain,
} from './sync-stream'
import { SYNC_WIRE_FIXTURES } from './sync-stream.fixtures'
import { WelcomeMessage } from './terminal'
import golden from './wire-golden.json'

const { URLSearchParams } = globalThis as unknown as {
  URLSearchParams: new (
    query: string,
  ) => { getAll(name: string): string[]; set(name: string, value: string): void }
}

const meta = SyncRecord.parse(SYNC_WIRE_FIXTURES[1]!.value)
const delta = SyncRecord.parse(SYNC_WIRE_FIXTURES[3]!.value)
const complete = SyncRecord.parse(SYNC_WIRE_FIXTURES[4]!.value)
const chain = [meta, delta, complete]

describe('HTTP sync records', () => {
  for (const fixture of SYNC_WIRE_FIXTURES) {
    it(`round trips and pins ${fixture.name}`, () => {
      const parsed = fixture.schema.parse(fixture.value)
      const line = JSON.stringify(parsed)
      expect(line).toBe(golden[fixture.name as keyof typeof golden])
      expect(parseSyncRecord(line)).toEqual({ kind: 'record', record: parsed })
    })
  }
  it('enforces meta mode and cursor requirements', () => {
    expect(SyncMeta.safeParse({ ...meta, fromSeq: undefined }).success).toBe(false)
    expect(SyncRecord.safeParse({ ...meta, fromSeq: 11 }).success).toBe(false)
    expect(SyncRecord.safeParse({ ...meta, mode: 'snapshot' }).success).toBe(false)
  })
  it('requires shape tokens in transfer headers and the welcome', () => {
    expect(SyncMeta.safeParse({ ...meta, kindTokens: undefined }).success).toBe(false)
    expect(parseSyncRecord(JSON.stringify({ ...meta, kindTokens: undefined }))).toEqual({
      kind: 'refused',
      reason: 'invalid-record',
    })
    // `/client` carries no saved data since wire 6 (POD-7769): its welcome has no kind tokens.
    expect(
      WelcomeMessage.parse({ type: 'welcome', clientId: 'client-1' }).kindTokens,
    ).toBeUndefined()
    expect(
      WelcomeMessage.parse({ type: 'welcome', clientId: 'client-1', kindTokens: {} }).kindTokens,
    ).toEqual({})
  })
  it('ignores unknown types and tolerates unknown entity kinds only for consumers', () => {
    expect(parseSyncRecord('{"type":"futureRecord","extra":1}')).toEqual({
      kind: 'ignored',
      type: 'futureRecord',
    })
    const next = {
      ...delta,
      changes: [
        { seq: 8, entity: 'futureEntity', entityId: 'x', op: 'upsert', value: { text: 'a\nb' } },
      ],
    }
    expect(SyncRecord.safeParse(next).success).toBe(false)
    expect(parseSyncRecord(JSON.stringify(next)).kind).toBe('record')
    // Use the current feed vocabulary: `issue` has no producer arm. Every
    // known kind must reject a malformed value rather than use the catch-all.
    for (const entity of FEED_ENTITY_KINDS) {
      const malformed = { ...next, changes: [{ ...next.changes[0], entity, value: null }] }
      expect(SyncRecord.safeParse(malformed).success, entity).toBe(false)
      expect(parseSyncRecord(JSON.stringify(malformed)), entity).toEqual({
        kind: 'refused',
        reason: 'invalid-record',
      })
    }
  })
  it('refuses malformed JSON, malformed known records, and oversized UTF-8 lines', () => {
    expect(parseSyncRecord('{')).toEqual({ kind: 'refused', reason: 'invalid-json' })
    for (const line of ['null', '[]', '{}', '{"type":"syncComplete"}']) {
      expect(parseSyncRecord(line)).toEqual({ kind: 'refused', reason: 'invalid-record' })
    }
    const prefix = '{"type":"future","text":"'
    const suffix = '"}'
    const exact = prefix + 'x'.repeat(SYNC_LINE_MAX_BYTES - prefix.length - suffix.length) + suffix
    expect(parseSyncRecord(exact).kind).toBe('ignored')
    expect(parseSyncRecord(exact + ' ')).toEqual({ kind: 'refused', reason: 'line-too-large' })
    expect(parseSyncRecord(prefix + 'é'.repeat(SYNC_LINE_MAX_BYTES / 2) + suffix).kind).toBe(
      'refused',
    )
  })
  it('closes error and bootstrap refusal vocabularies', () => {
    for (const reason of SyncErrorReason.options)
      expect(SyncRecord.safeParse({ type: 'syncError', transferId: 't', reason }).success).toBe(
        true,
      )
    expect(
      SyncRecord.safeParse({ type: 'syncError', transferId: 't', reason: 'other' }).success,
    ).toBe(false)
    for (const reason of [
      'feed-identity-mismatch',
      'compacted-or-unknown',
      'corrupt-payload',
      'rescope',
      'future-cursor',
      'invalid-target',
    ]) {
      expect(SyncBootstrapRequired.parse({ kind: 'bootstrap-required', reason })).toEqual({
        kind: 'bootstrap-required',
        reason,
      })
    }
    expect(
      SyncBootstrapRequired.safeParse({ kind: 'bootstrap-required', reason: 'other' }).success,
    ).toBe(false)
  })
})

describe('issue stubs across a server upgrade', () => {
  // POD-2666: `type` joined the issue stub after servers were already running
  // without it. A phone updated before its server must still read those stubs:
  // client-graph treats a stub with no type as "shape still loading".
  const stub = { id: 'issue-1', repoId: 'repo-1', seq: 1, stage: 'done', archived: false }
  const stubs = (value: Record<string, unknown>) =>
    JSON.stringify({
      type: 'feedStubs',
      feedId: 'feed-1',
      epoch: 'epoch-1',
      fromSeq: 0,
      seq: 10,
      minAvailableSeq: 0,
      changes: [
        {
          seq: 9,
          entity: 'issueProjection',
          entityId: 'issue-1',
          op: 'upsert',
          part: 'stub',
          value,
        },
      ],
    })
  it('accepts a stub with its task type', () => {
    expect(parseSyncRecord(stubs({ ...stub, type: 'task' })).kind).toBe('record')
  })
  it('accepts a stub from a server that predates the task type', () => {
    expect(parseSyncRecord(stubs(stub)).kind).toBe('record')
  })
  it('still refuses a stub with an unknown task type', () => {
    expect(parseSyncRecord(stubs({ ...stub, type: 'milestone' }))).toEqual({
      kind: 'refused',
      reason: 'invalid-record',
    })
  })
})

describe('finite delta certificates', () => {
  it('accepts rows, watermarks, chained pages, and an already current cursor', () => {
    expect(validateSyncDeltaChain(chain)).toEqual([])
    expect(
      validateSyncDeltaChain([
        meta,
        { ...delta, changes: [] } as SyncRecordLenient,
        { ...complete, rows: 0 } as SyncRecordLenient,
      ]),
    ).toEqual([])
    expect(
      validateSyncDeltaChain([
        meta,
        { ...delta, seq: 7, changes: [] } as SyncRecordLenient,
        { ...delta, fromSeq: 7 } as SyncRecordLenient,
        { ...complete, records: 2 } as SyncRecordLenient,
      ]),
    ).toEqual([])
    expect(
      validateSyncDeltaChain([
        { ...meta, fromSeq: 10 } as SyncRecordLenient,
        { ...complete, records: 0, rows: 0 } as SyncRecordLenient,
      ]),
    ).toEqual([])
  })
  it('rejects gaps, rows outside the certificate, and a mismatched completion cursor', () => {
    expect(
      validateSyncDeltaChain([meta, { ...delta, fromSeq: 6 } as SyncRecordLenient, complete]),
    ).toContain('non-chaining')
    expect(
      validateSyncDeltaChain([meta, { ...delta, seq: 7 } as SyncRecordLenient, complete]),
    ).toContain('row-outside-range')
    expect(
      validateSyncDeltaChain([meta, delta, { ...complete, seq: 9 } as SyncRecordLenient]),
    ).toContain('complete-seq-mismatch')
  })
  it('requires one meta, matching identity and counts, and exactly one successful terminal', () => {
    expect(validateSyncDeltaChain([])).toContain('meta-required')
    expect(validateSyncDeltaChain([meta, complete])).toContain('incomplete-range')
    expect(validateSyncDeltaChain([meta, meta, delta, complete])).toContain('delta-required')
    expect(
      validateSyncDeltaChain([meta, { ...delta, epoch: 'other' } as SyncRecordLenient, complete]),
    ).toContain('identity-mismatch')
    expect(
      validateSyncDeltaChain([meta, delta, { ...complete, rows: 9 } as SyncRecordLenient]),
    ).toContain('count-mismatch')
    expect(
      validateSyncDeltaChain([
        meta,
        delta,
        { ...complete, transferId: 'other' } as SyncRecordLenient,
      ]),
    ).toContain('transfer-mismatch')
    expect(validateSyncDeltaChain([meta, delta])).toContain('complete-required')
    expect(validateSyncDeltaChain([...chain, complete])).toContain('delta-required')
    expect(
      validateSyncDeltaChain([
        meta,
        delta,
        { type: 'syncError', transferId: 'transfer-1', reason: 'deadline' },
      ]),
    ).toContain('complete-required')
  })
})

describe('delta query', () => {
  it('parses a shared full identity and optional finite target', () => {
    expect(parseSyncDeltaQuery(new URLSearchParams('feedId=f&epoch=e&from=0&to=10'))).toEqual({
      success: true,
      data: { feedId: 'f', epoch: 'e', from: 0, to: 10 },
    })
    expect(parseSyncDeltaQuery(new URLSearchParams('feedId=f&epoch=e&from=10')).success).toBe(true)
  })
  it.each([
    '-1',
    '1.1',
    'NaN',
    'Infinity',
    '',
    '1e2',
    ' 1',
    '9007199254740992',
  ])('rejects malformed sequence %s', (value) => {
    for (const key of ['from', 'to']) {
      const query = new URLSearchParams('feedId=f&epoch=e&from=0')
      query.set(key, value)
      expect(parseSyncDeltaQuery(query).success).toBe(false)
    }
  })
  it.each([
    'feedId=f&epoch=e',
    'feedId=f&from=0',
    'epoch=e&from=0',
    'feedId=f&epoch=e&from=2&to=1',
    'feedId=f&epoch=e&from=0&from=1',
    'feedId=f&feedId=g&epoch=e&from=0',
  ])('rejects missing, inverted, or duplicate query fields: %s', (query) => {
    expect(parseSyncDeltaQuery(new URLSearchParams(query)).success).toBe(false)
  })
})

describe('the policy in the load header (POD-7161)', () => {
  const policy = {
    clientType: 'phone',
    steps: [
      { step: 'always', collections: ['session.live'] },
      { step: 'view', collections: [] },
    ],
    recentDays: 7,
    memoryBudgetMb: 20,
    diskBudgetMb: 150,
    diskMaxIdleDays: 14,
  }
  it('round trips the device budgets in the meta of a first download', () => {
    const parsed = SyncRecord.parse({ ...meta, policy })
    const line = JSON.stringify(parsed)
    expect(parseSyncRecord(line)).toEqual({ kind: 'record', record: parsed })
    expect((parsed as { policy?: unknown }).policy).toEqual(policy)
  })
  it('requires every budget, as whole positive numbers; the record cap is gone', () => {
    expect(SyncPolicy.safeParse(policy).success).toBe(true)
    for (const field of ['memoryBudgetMb', 'diskBudgetMb', 'diskMaxIdleDays'] as const) {
      const { [field]: _gone, ...without } = policy
      expect(SyncPolicy.safeParse(without).success, field).toBe(false)
      expect(SyncPolicy.safeParse({ ...policy, [field]: 0 }).success, field).toBe(false)
      expect(SyncPolicy.safeParse({ ...policy, [field]: 1.5 }).success, field).toBe(false)
    }
    // A policy of the release before (a record cap, no budgets) is refused.
    const { memoryBudgetMb: _m, diskBudgetMb: _d, diskMaxIdleDays: _a, ...old } = policy
    expect(SyncPolicy.safeParse({ ...old, cacheCap: 1_000 }).success).toBe(false)
  })
})

describe('the gap cutoff refusal and the stated wire version (POD-7979)', () => {
  it('parses gap-too-large and maps it to its own recovery reason', () => {
    expect(
      SyncBootstrapRequired.parse({ kind: 'bootstrap-required', reason: 'gap-too-large' }),
    ).toEqual({ kind: 'bootstrap-required', reason: 'gap-too-large' })
    expect(syncRecoveryReason('gap-too-large')).toBe('gap-cutoff')
    expect(syncRecoveryReason('gap-cutoff')).toBe('gap-cutoff')
    expect(syncRecoveryReason('compacted-or-unknown')).toBe('retention')
  })

  it('reads the version a request states; none is version 6, now outside the window', () => {
    expect(SYNC_UNSTATED_WIRE_VERSION).toBe(6)
    expect(SYNC_UNSTATED_WIRE_VERSION).toBeLessThan(MIN_CLIENT_WIRE_VERSION)
    expect(syncRequestWireVersion(null)).toBeUndefined()
    expect(syncRequestWireVersion(String(CLIENT_WIRE_VERSION))).toBe(CLIENT_WIRE_VERSION)
    for (const stated of [
      '6',
      '7',
      String(MIN_CLIENT_WIRE_VERSION - 1),
      String(CLIENT_WIRE_VERSION + 1),
      '',
      '08',
      'x',
      '8.0',
    ])
      expect(syncRequestWireVersion(stated)).toBeUndefined()
  })
})
