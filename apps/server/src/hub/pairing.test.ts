/**
 * Machine pairing codes over a real store, on both engines (POD-7998): the code is a row, saved
 * as its workspace-keyed HMAC-SHA256, redeemed once, refused after its ten minutes, and its mint schedules the
 * expiry job in the same transaction. Its limits count in the database (POD-7831).
 */

import { createHash, createHmac } from 'node:crypto'
import { asMachineId, asUserId } from '@podium/model'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MACHINE_PAIRING_CODE_EXPIRY } from '../modules/machines/pairing-code-expiry-refs'
import { MachinesService } from '../modules/machines/service'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import { storeSql, workspaceRows } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { PAIR_CODE_TTL_MS, PairingManager } from './pairing'

let store: SessionStore
beforeEach(async () => {
  store = await openTestStore(':memory:')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await store.close()
})

const codeRows = async () => await workspaceRows(store, 'machine_pairing_codes', store.workspaceId)
const expiryJob = async () =>
  await store.database.jobs.get(store.workspaceId, MACHINE_PAIRING_CODE_EXPIRY.kind, '')

describe('PairingManager', () => {
  it('redeems a freshly minted code exactly once', async () => {
    let n = 0
    const p = new PairingManager({ store, randomCode: () => `CODE-000${n++}`, ttlMs: 1000 })
    const code = await p.mint({ copyAgentCredentials: true }, 0)
    expect(await p.peek(code, 100)).toEqual({ copyAgentCredentials: true })
    expect(await p.redeem(code, 100)).toEqual({ copyAgentCredentials: true })
    expect(await p.redeem(code, 100)).toBeUndefined() // single-use
    expect(await p.peek(code, 100)).toBeUndefined()
  })
  it('rejects an expired code', async () => {
    const p = new PairingManager({ store, randomCode: () => 'CODE-0001', ttlMs: 1000 })
    const code = await p.mint({}, 0)
    expect(await p.peek(code, 2000)).toBeUndefined()
    expect(await p.redeem(code, 2000)).toBeUndefined()
  })
  it('expires default codes after ten minutes, whether or not the expiry job has run', async () => {
    let n = 0
    const p = new PairingManager({ store, randomCode: () => `CODE-000${n++}` })
    const code = await p.mint({}, 0)
    expect(await p.peek(code, PAIR_CODE_TTL_MS - 1)).toEqual({})
    expect(await p.redeem(code, PAIR_CODE_TTL_MS - 1)).toEqual({})

    const expired = await p.mint({}, 0)
    // The row is still there: no job has run.
    expect(await codeRows()).toHaveLength(1)
    expect(await p.peek(expired, PAIR_CODE_TTL_MS)).toBeUndefined()
    expect(await p.redeem(expired, PAIR_CODE_TTL_MS)).toBeUndefined()
    // The refused redeem burnt it too.
    expect(await codeRows()).toHaveLength(0)
  })
  it('rejects an unknown code', async () => {
    const p = new PairingManager({ store, randomCode: () => 'CODE-0001', ttlMs: 1000 })
    expect(await p.peek('NOPE-NOPE', 0)).toBeUndefined()
    expect(await p.redeem('NOPE-NOPE', 0)).toBeUndefined()
  })
  it('a code minted by one manager is redeemed by another over the same store', async () => {
    const minter = new PairingManager({ store, installationId: 'installation-a' })
    const redeemer = new PairingManager({ store, installationId: 'installation-a' })
    const code = await minter.mint({ ownerUserId: asUserId('member-a') })
    expect(await redeemer.redeem(code)).toEqual({
      ownerUserId: 'member-a',
      installationId: 'installation-a',
    })
    expect(await minter.redeem(code)).toBeUndefined()
  })
})

describe('before the first mint', () => {
  it.each([
    'peek',
    'redeem',
  ] as const)('%s refuses without creating workspace secrets', async (operation) => {
    await store.close()
    const [boot, unused] = await openWorkspaceStores(['ws_pair_boot', 'ws_pair_unused'], {
      path: ':memory:',
    })
    store = boot
    const secrets = () => workspaceRows(unused, 'workspace_secrets', unused.workspaceId)
    const vaultKeys = () => workspaceRows(unused, 'vault_key', unused.workspaceId)
    expect((await secrets()).length).toBe(0)
    expect((await vaultKeys()).length).toBe(0)

    const refused = await countStatements(unused, async () =>
      operation === 'peek'
        ? await unused.machinePairingCodes.peek('NO-SUCH-CODE', 1_001)
        : await unused.machinePairingCodes.redeem('NO-SUCH-CODE'),
    )
    expect(refused.result).toBeUndefined()
    expect(refused.statements).toBe(1)
    expect([...refused.byQuery.keys()].every((query) => /^select\b/i.test(query))).toBe(true)
    expect((await secrets()).length).toBe(0)
    expect((await vaultKeys()).length).toBe(0)

    // Refusal must not poison a later first mint or cache the missing key.
    const pairing = new PairingManager({ store: unused, randomCode: () => 'ABCD-EFGH' })
    const code = await pairing.mint({}, 1_000)
    expect((await secrets()).length).toBe(1)
    expect((await vaultKeys()).length).toBe(1)
    expect(await pairing.peek(code, 1_001)).toEqual({})
    expect(await pairing.redeem(code, 1_001)).toEqual({})
    expect(await pairing.redeem(code, 1_001)).toBeUndefined()
  })
})

describe('the saved row', () => {
  it('cannot be guessed from an unkeyed SHA-256 digest', async () => {
    const p = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
    const code = await p.mint({}, 1_000)
    const [row] = await codeRows()
    expect(row?.code_hash).not.toBe(createHash('sha256').update(code).digest('hex'))
    expect(await p.redeem(code, 1_001)).toEqual({})
  })

  it('uses different hashes for the same code in two workspaces', async () => {
    await store.close()
    const [first, second] = await openWorkspaceStores(['ws_pair_a', 'ws_pair_b'])
    store = first
    const a = new PairingManager({ store: first, randomCode: () => 'ABCD-EFGH' })
    const b = new PairingManager({ store: second, randomCode: () => 'ABCD-EFGH' })
    const code = await a.mint({ ownerUserId: asUserId('member-a') }, 1_000)
    expect(await b.mint({ ownerUserId: asUserId('member-b') }, 1_000)).toBe(code)
    const [rowA] = await workspaceRows(first, 'machine_pairing_codes', first.workspaceId)
    const [rowB] = await workspaceRows(second, 'machine_pairing_codes', second.workspaceId)
    expect(rowA?.code_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(rowB?.code_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(rowA?.code_hash).not.toBe(rowB?.code_hash)
    expect(await a.redeem(code, 1_001)).toEqual({ ownerUserId: 'member-a' })
    expect(await a.redeem(code, 1_001)).toBeUndefined()
    expect(await b.peek(code, 1_001)).toEqual({ ownerUserId: 'member-b' })
    expect(await b.redeem(code, 1_001)).toEqual({ ownerUserId: 'member-b' })
    await expect(b.mintPrepared(await a.prepareMint())).rejects.toThrow('another workspace')
  })

  it('holds only the workspace-keyed HMAC of the code, the grant and the times', async () => {
    const p = new PairingManager({
      store,
      installationId: 'installation-a',
      randomCode: () => 'ABCD-EFGH',
    })
    const code = await p.mint({ ownerUserId: asUserId('member-a'), podiumManaged: true }, 1_000)
    const rows = await codeRows()
    expect(rows).toHaveLength(1)
    const row = rows[0] as Record<string, unknown>
    expect(row.code_hash).toBe(
      createHmac('sha256', await store.secrets.fingerprintKey())
        .update(code)
        .digest('hex'),
    )
    expect(Number(row.created_at)).toBe(1_000)
    expect(Number(row.expires_at)).toBe(1_000 + PAIR_CODE_TTL_MS)
    // The code appears nowhere in the row, in any spelling.
    const text = JSON.stringify(row)
    for (const spelling of [code, code.replace('-', ''), code.toLowerCase()])
      expect(text).not.toContain(spelling)
  })

  it('refuses old unkeyed hashes, which the expiry job can still remove', async () => {
    const code = 'ABCD-EFGH'
    const hash = createHash('sha256').update(code).digest('hex')
    await storeSql(store).run(sql`INSERT INTO machine_pairing_codes
      (workspace_id, code_hash, grant_json, created_at, expires_at)
      VALUES (${store.workspaceId}, ${hash}, '{}', 1000, 2000)`)
    const p = new PairingManager({ store })
    expect(await p.peek(code, 1_001)).toBeUndefined()
    expect(await p.redeem(code, 1_001)).toBeUndefined()
    expect(await codeRows()).toHaveLength(1)
    expect(await store.machinePairingCodes.removeExpired(2_000, 100)).toBe(1)
    expect(await codeRows()).toEqual([])
  })

  it('fails closed when the fingerprint key cannot be opened, even after a successful mint', async () => {
    const p = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
    const code = await p.mint({}, 1_000)
    const key = vi.spyOn(store.secrets, 'fingerprintKey').mockRejectedValue(new Error('key locked'))
    await expect(p.peek(code, 1_001)).rejects.toThrow('key locked')
    await expect(p.redeem(code, 1_001)).rejects.toThrow('key locked')
    await expect(p.mint({}, 1_001)).rejects.toThrow('key locked')
    expect(await codeRows()).toHaveLength(1)
    key.mockRestore()
    expect(await p.redeem(code, 1_001)).toEqual({})
  })

  it('schedules the expiry job at the expiry, in the transaction that saves the code', async () => {
    const p = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
    expect(await expiryJob()).toBeUndefined()
    await p.mint({}, 5_000)
    expect(await expiryJob()).toMatchObject({ dueAt: 5_000 + PAIR_CODE_TTL_MS, lane: 'worker' })
  })

  it('saves no code when its expiry job cannot be scheduled', async () => {
    const p = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
    vi.spyOn(store.database.jobs, 'schedule').mockRejectedValueOnce(new Error('queue down'))
    await expect(p.mint({}, 0)).rejects.toThrow('queue down')
    expect(await codeRows()).toEqual([])
  })

  it('prepares hashes before enrollment and rolls the code and expiry job back together', async () => {
    const p = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
    const prepared = await p.prepareMint()
    const key = vi
      .spyOn(store.secrets, 'fingerprintKey')
      .mockRejectedValue(new Error('vault in writer'))
    await expect(
      store.transact(async () => {
        await p.mintPrepared(prepared, {}, 1_000)
        throw new Error('enrollment rolled back')
      }),
    ).rejects.toThrow('enrollment rolled back')
    expect(await codeRows()).toEqual([])
    expect(await expiryJob()).toBeUndefined()
    const code = await store.transact(async () => await p.mintPrepared(prepared, {}, 1_000))
    expect(await codeRows()).toHaveLength(1)
    expect(await expiryJob()).toMatchObject({ dueAt: 1_000 + PAIR_CODE_TTL_MS })
    key.mockRestore()
    expect(await p.redeem(code, 1_001)).toEqual({})
  })

  it('mints another code once on a collision, and refuses after a second', async () => {
    const codes = ['SAME-CODE', 'UNUSED00', 'SAME-CODE', 'NEXT-CODE', 'SAME-CODE', 'SAME-CODE']
    const p = new PairingManager({ store, randomCode: () => codes.shift() ?? 'LAST-CODE' })
    expect(await p.mint({}, 0)).toBe('SAME-CODE')
    expect(await p.mint({}, 0)).toBe('NEXT-CODE')
    await expect(p.mint({}, 0)).rejects.toThrow('pairing code collision')
    expect(await codeRows()).toHaveLength(2)
  })
})

describe('two redeems of one code at the same moment', () => {
  it('exactly one gets the grant; the other reads as an invalid or expired code', async () => {
    const minter = new PairingManager({ store, randomCode: () => 'RACE-CODE' })
    const code = await minter.mint({ podiumManaged: true })
    const [a, b] = [new PairingManager({ store }), new PairingManager({ store })]
    const results = await Promise.all([a.redeem(code), b.redeem(code)])
    expect(results.filter((grant) => grant !== undefined)).toEqual([{ podiumManaged: true }])
    expect(results.filter((grant) => grant === undefined)).toHaveLength(1)
    expect(await codeRows()).toEqual([])
  })
})

describe('statement counts', () => {
  it('pins mint, budgeted peek and redeem to their counter, key and credential statements', async () => {
    // Provision the key before counting: first use can mint and seal it.
    await store.secrets.fingerprintKey()
    const p = new PairingManager({ store, randomCode: () => 'ABCD-EFGH' })
    const mint = await countStatements(store, () => p.mint({}, 0))
    expect(mint.statements).toBe(4)
    const mintQueries = [...mint.byQuery.keys()]
    expect(mintQueries.filter((q) => /insert into "?machine_pairing_codes/i.test(q))).toHaveLength(
      1,
    )
    expect(mintQueries.filter((q) => /insert into "?jobs/i.test(q))).toHaveLength(1)

    const peek = await countStatements(store, () => p.peek('ABCD-EFGH', 1))
    expect(peek.result).toEqual({})
    expect(peek.statements).toBe(3)

    const redeem = await countStatements(store, () => p.redeem('ABCD-EFGH', 1))
    expect(redeem.result).toEqual({})
    expect(redeem.statements).toBe(3)
    expect(
      [...redeem.byQuery.keys()].filter((q) => /^delete from "?machine_pairing_codes/i.test(q)),
    ).toHaveLength(1)
  })
})

describe('pairing boundaries', () => {
  it('stamps the authoritative installation and bounds mints per member', async () => {
    let n = 0
    const p = new PairingManager({
      store,
      installationId: 'installation-a',
      randomCode: () => `code-${n++}`,
    })
    const grant = { ownerUserId: asUserId('member-a'), installationId: 'forged' }
    const code = await p.mint(grant, 0)
    expect((await p.redeem(code, 1))?.installationId).toBe('installation-a')
    for (let i = 0; i < 4; i++) await p.mint(grant, 1)
    await expect(p.mint(grant, 1)).rejects.toThrow('rate limit')
    await expect(p.mint(grant, 60_000)).resolves.toEqual(expect.any(String))
  })
  it.each([
    'peek',
    'redeem',
  ] as const)('bounds %s attempts in the shared budget, including unknown codes and new managers', async (operation) => {
    const p = new PairingManager({ store })
    const code = await p.mint({}, 0)
    for (let i = 0; i < 120; i++)
      expect(await new PairingManager({ store })[operation](`wrong-${i}`, 1)).toBeUndefined()
    // Over the limit, only the counter statement runs; the code is not burnt.
    for (const check of ['peek', 'redeem'] as const) {
      const refused = await countStatements(store, () => p[check](code, 1))
      expect(refused.result).toBeUndefined()
      expect(refused.statements).toBe(1)
    }
    expect(await p.redeem(code, 60_001)).toEqual({})
  })

  it('keeps the shared code-check budget separate for each workspace', async () => {
    await store.close()
    const [first, second] = await openWorkspaceStores(['ws_budget_a', 'ws_budget_b'])
    store = first
    const a = new PairingManager({ store: first, randomCode: () => 'ABCD-EFGH' })
    const b = new PairingManager({ store: second, randomCode: () => 'ABCD-EFGH' })
    const code = await a.mint({}, 1_000)
    await b.mint({}, 1_000)
    for (let i = 0; i < 120; i++) await a.peek(`wrong-${i}`, 1_001)
    expect(await a.peek(code, 1_001)).toBeUndefined()
    expect(await b.peek(code, 1_001)).toEqual({})
    expect(await b.redeem(code, 1_001)).toEqual({})
  })
})

describe('the burn rule (kept)', () => {
  it('a redeem burns the code even when the enrolment that follows is refused', async () => {
    const pairing = new PairingManager({ store, installationId: 'installation-a' })
    const machines = new MachinesService({
      instanceId: 'burn-test',
      installationId: 'installation-a',
      store,
      hostMachine: store.hostMachine ? { id: store.hostMachine.id } : null,
      pairing,
    })
    try {
      // Minted for a member who is not in the directory: the enrolment refuses after the redeem.
      const code = await pairing.mint({ ownerUserId: asUserId('member-gone') })
      const frame = {
        type: 'pair' as const,
        publicKey: publicKeyWire(mintSigningKeyPair()),
        code,
        machineId: asMachineId('burn-machine'),
        hostname: 'burn.local',
      }
      expect(await machines.authenticateDaemon(frame)).toEqual({
        ok: false,
        reason: 'invalid or expired code',
      })
      expect(await codeRows()).toEqual([])
      expect(await pairing.peek(code)).toBeUndefined()
      expect(await store.machines.getMachine(frame.machineId)).toBeUndefined()
    } finally {
      machines.dispose()
    }
  })
})
