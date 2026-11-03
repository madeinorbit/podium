/**
 * THE oidc-provider ADAPTER OVER `oauth_records` (POD-6318), against the real
 * migrated store: the seven adapter questions, hashed keys, expiry, the
 * janitor's batch delete, and a pinned statement count per operation (each is
 * one statement, whatever the table holds; docs/agents/server-data.md rule 8).
 */

import type { SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { expectConstantStatements } from '../../test-support/statement-count'
import { oauthAdapter, recordKey, retainClient } from './adapter'
import { UNUSED_CLIENT_TTL_S } from './provider'

let store: SessionStore
let clock: number

beforeEach(async () => {
  store = await openTestStore(':memory:')
  clock = Date.parse('2026-11-03T12:00:00.000Z')
})

afterEach(async () => {
  await store.close()
})

function adapterFor(model: string, s: SessionStore = store) {
  const Adapter = oauthAdapter(s.oauthRecords, () => clock)
  return new Adapter(model)
}

function rawRows(s: SessionStore = store): Array<Record<string, unknown>> {
  // @ts-expect-error private database: read the table as stored
  const db: SqlDatabase = s.db
  return db.prepare('SELECT * FROM oauth_records ORDER BY model, key').all() as Array<
    Record<string, unknown>
  >
}

describe('oauthAdapter', () => {
  it('stores under sha256(id), without the raw id, and restores jti on find', async () => {
    const tokens = adapterFor('RefreshToken')
    await tokens.upsert(
      'raw-refresh-token-value',
      { jti: 'raw-refresh-token-value', grantId: 'g1', kind: 'RefreshToken' },
      60,
    )
    const [row] = rawRows()
    expect(row).toMatchObject({
      model: 'RefreshToken',
      key: recordKey('raw-refresh-token-value'),
      grant_id: 'g1',
    })
    expect(JSON.stringify(row)).not.toContain('raw-refresh-token-value')
    expect(await tokens.find('raw-refresh-token-value')).toEqual({
      jti: 'raw-refresh-token-value',
      grantId: 'g1',
      kind: 'RefreshToken',
    })
    expect(await tokens.find('another-value')).toBeUndefined()
  })

  it('keeps models apart under the same id', async () => {
    await adapterFor('AuthorizationCode').upsert('same', { kind: 'AuthorizationCode' }, 60)
    expect(await adapterFor('RefreshToken').find('same')).toBeUndefined()
  })

  it('marks a record consumed', async () => {
    const codes = adapterFor('AuthorizationCode')
    await codes.upsert('code-1', { kind: 'AuthorizationCode' }, 60)
    await codes.consume('code-1')
    expect(await codes.find('code-1')).toMatchObject({ consumed: Math.floor(clock / 1000) })
  })

  it('hides an expired record, and the janitor batch deletes it', async () => {
    const codes = adapterFor('AuthorizationCode')
    await codes.upsert('short', { kind: 'AuthorizationCode' }, 60)
    await codes.upsert('long', { kind: 'AuthorizationCode' }, 3600)
    await adapterFor('Client').upsert('client-a', { client_id: 'client-a' })
    clock += 61_000
    expect(await codes.find('short')).toBeUndefined()
    expect(await codes.find('long')).toBeDefined()
    const now = Math.floor(clock / 1000)
    expect(await store.oauthRecords.countExpired(now)).toBe(1)
    expect(await store.oauthRecords.deleteExpiredBatch(now, 10)).toBe(1)
    expect(rawRows().map((r) => r.model)).toEqual(['AuthorizationCode', 'Client'])
  })

  it('[POD-6331] a registered client expires unless it obtained a token', async () => {
    const clients = adapterFor('Client')
    await clients.upsert('unused', { client_id: 'unused' })
    await clients.upsert('used', { client_id: 'used' })
    const registeredAt = Math.floor(clock / 1000)
    expect(rawRows().map((r) => r.expires_at)).toEqual([
      registeredAt + UNUSED_CLIENT_TTL_S,
      registeredAt + UNUSED_CLIENT_TTL_S,
    ])
    await retainClient(store.oauthRecords, 'used')
    // Retaining twice, or a client that is not stored (CIMD), changes nothing.
    await retainClient(store.oauthRecords, 'used')
    await retainClient(store.oauthRecords, 'https://assistant.example/client.json')
    clock += (UNUSED_CLIENT_TTL_S + 1) * 1000
    expect(await clients.find('unused')).toBeUndefined()
    expect(await clients.find('used')).toEqual({ client_id: 'used', jti: 'used' })
    expect(await store.oauthRecords.deleteExpiredBatch(Math.floor(clock / 1000), 10)).toBe(1)
    expect(rawRows().map((r) => [r.key, r.expires_at])).toEqual([[recordKey('used'), null]])
  })

  it('destroys one record', async () => {
    const sessions = adapterFor('Session')
    await sessions.upsert('sid', { kind: 'Session', uid: 'u1' }, 60)
    await sessions.destroy('sid')
    expect(await sessions.find('sid')).toBeUndefined()
  })

  it('finds a session by uid', async () => {
    const sessions = adapterFor('Session')
    await sessions.upsert('sid', { kind: 'Session', uid: 'u1', accountId: 'user:alice' }, 60)
    expect(await sessions.findByUid('u1')).toMatchObject({ uid: 'u1', accountId: 'user:alice' })
    expect(await sessions.findByUid('u2')).toBeUndefined()
    expect(await sessions.findByUserCode('anything')).toBeUndefined()
  })

  it('revokes every record that names a grant, across models, and nothing else', async () => {
    await adapterFor('RefreshToken').upsert('rt', { grantId: 'g1' }, 60)
    await adapterFor('AuthorizationCode').upsert('code', { grantId: 'g1' }, 60)
    await adapterFor('Grant').upsert('g1', { kind: 'Grant' }, 60)
    await adapterFor('RefreshToken').upsert('other', { grantId: 'g2' }, 60)
    await adapterFor('Grant').revokeByGrantId('g1')
    // The Grant record itself carries no grantId: the provider destroys it by
    // id, as its own memory adapter expects.
    expect(rawRows().map((r) => [r.model, r.grant_id])).toEqual([
      ['Grant', null],
      ['RefreshToken', 'g2'],
    ])
  })
})

describe('statement counts (server-data rule 8)', () => {
  const ops: Array<[string, (a: ReturnType<typeof adapterFor>) => Promise<unknown>]> = [
    ['upsert', (a) => a.upsert('probe', { grantId: 'g-probe', uid: 'u-probe' }, 60)],
    ['find', (a) => a.find('row-1')],
    ['findByUid', (a) => a.findByUid('u-1')],
    ['consume', (a) => a.consume('row-1')],
    ['destroy', (a) => a.destroy('row-2')],
    ['revokeByGrantId', (a) => a.revokeByGrantId('g-3')],
  ]
  for (const [name, op] of ops) {
    it(`${name} runs one statement at any table size`, async () => {
      await expectConstantStatements(
        {
          name: `oauth adapter ${name}`,
          setup: async (size) => {
            const s = await openTestStore(':memory:')
            const adapter = adapterFor('RefreshToken', s)
            for (let i = 0; i < size; i++) {
              await adapter.upsert(`row-${i}`, { grantId: `g-${i}`, uid: `u-${i}` }, 3600)
            }
            return { store: s, adapter }
          },
          target: (f) => f.store,
          run: (f) => op(f.adapter),
          teardown: (f) => f.store.close(),
        },
        1,
      )
    })
  }

  it('[POD-6331] retainClient runs one statement at any table size', async () => {
    await expectConstantStatements(
      {
        name: 'oauth retain client',
        setup: async (size) => {
          const s = await openTestStore(':memory:')
          const adapter = adapterFor('Client', s)
          for (let i = 0; i < size; i++) await adapter.upsert(`client-${i}`, {})
          return { store: s }
        },
        target: (f) => f.store,
        run: (f) => retainClient(f.store.oauthRecords, 'client-0'),
        teardown: (f) => f.store.close(),
      },
      1,
    )
  })

  it('the janitor batch delete runs one statement at any table size', async () => {
    await expectConstantStatements(
      {
        name: 'oauth expired batch delete',
        setup: async (size) => {
          const s = await openTestStore(':memory:')
          const adapter = adapterFor('AuthorizationCode', s)
          for (let i = 0; i < size; i++) await adapter.upsert(`c-${i}`, {}, 1)
          return { store: s }
        },
        target: (f) => f.store,
        run: (f) => f.store.oauthRecords.deleteExpiredBatch(Math.floor(clock / 1000) + 10, 3),
        check: (deleted) => expect(deleted).toBe(3),
        teardown: (f) => f.store.close(),
      },
      1,
    )
  })
})
