import { asMachineId, asUserId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'
import type { CredentialRecord } from './credentials'

const OWNER = asUserId('user:owner')
const OTHER = asUserId('user:other')
const MACHINE = asMachineId('machine-1')

const seal = (s: SessionStore, c: CredentialRecord, version: number) =>
  s.vault.seal({ credentialId: c.id, type: c.type, version }, Buffer.from(`fake-v${version}`))

describe('CredentialsRepository', () => {
  let store: SessionStore | undefined

  afterEach(async () => {
    await store?.close()
    store = undefined
  })

  async function open(): Promise<SessionStore> {
    store = await openTestStore(':memory:')
    return store
  }

  it('inserts, reads, lists, renames and sets the status of a credential', async () => {
    const s = await open()
    const added = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'Work key',
      type: 'anthropic.api-key',
      identity: { fingerprint: 'fp-1', email: 'someone@example.invalid' },
    })
    expect(added.id).toMatch(/^cred_[0-9a-f-]{36}$/)
    expect(added).toMatchObject({ status: 'ok', label: 'Work key', ownerUserId: OWNER })

    await s.credentials.insert({ ownerUserId: OTHER, label: 'Not mine', type: 'openai.api-key' })
    expect((await s.credentials.listVisibleTo(OWNER)).map((c) => c.id)).toEqual([added.id])

    await s.credentials.rename(added.id, 'Renamed')
    await s.credentials.setStatus(added.id, 'attention', 'expired')
    expect(await s.credentials.get(added.id)).toMatchObject({
      label: 'Renamed',
      status: 'attention',
      statusReason: 'expired',
      identity: { fingerprint: 'fp-1', email: 'someone@example.invalid' },
    })
  })

  it('finds a credential by its legacy id and by its identity', async () => {
    const s = await open()
    const legacy = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'Old key',
      type: 'anthropic.api-key',
      legacyId: 'managed:anthropic@user:owner',
    })
    const login = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'Claude',
      type: 'anthropic.claude-login',
      identity: { fingerprint: 'fp-claude' },
    })
    expect((await s.credentials.findByLegacyId('managed:anthropic@user:owner'))?.id).toBe(legacy.id)
    expect(await s.credentials.findByLegacyId('managed:openai@user:owner')).toBeUndefined()
    const keyed = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'Keyed',
      type: 'openai.api-key',
      legacyId: 'managed:openai@user:owner',
      legacyKey: 'managed:openai',
    })
    expect((await s.credentials.findByLegacyKey(OWNER, 'managed:openai'))?.id).toBe(keyed.id)
    expect(await s.credentials.findByLegacyKey(OTHER, 'managed:openai')).toBeUndefined()
    await expect(
      s.credentials.insert({
        ownerUserId: OWNER,
        label: 'Same key twice',
        type: 'openai.api-key',
        legacyKey: 'managed:openai',
      }),
    ).rejects.toThrow()
    expect(
      (
        await s.credentials.findByIdentity({
          ownerUserId: OWNER,
          type: 'anthropic.claude-login',
          fingerprint: 'fp-claude',
        })
      )?.id,
    ).toBe(login.id)
    expect(
      await s.credentials.findByIdentity({
        ownerUserId: OTHER,
        type: 'anthropic.claude-login',
        fingerprint: 'fp-claude',
      }),
    ).toBeUndefined()
  })

  it('stores secret versions and returns the newest', async () => {
    const s = await open()
    const c = await s.credentials.insert({ ownerUserId: OWNER, label: 'k', type: 'openai.api-key' })
    expect(await s.credentials.latestSecret(c.id)).toBeNull()
    expect(await s.credentials.putSecret(c.id, await seal(s, c, 1), 0)).toBe(1)
    const second = await seal(s, c, 2)
    expect(await s.credentials.putSecret(c.id, second, 1)).toBe(2)
    const latest = await s.credentials.latestSecret(c.id)
    expect(latest?.version).toBe(2)
    expect(latest?.sealed).toEqual(second)
  })

  it('refuses a stale key id without replacing the current secret', async () => {
    const s = await open()
    const c = await s.credentials.insert({ ownerUserId: OWNER, label: 'k', type: 'openai.api-key' })
    const stale = await seal(s, c, 2)
    await s.vault.reset()
    const first = await seal(s, c, 1)
    expect(await s.credentials.putSecret(c.id, first, 0)).toBe(1)
    expect(await s.credentials.putSecret(c.id, stale, 1)).toBe('stale-key')
    expect(await s.credentials.latestSecret(c.id)).toMatchObject({ version: 1, sealed: first })
  })

  it('refuses a stale expectedVersion with conflict and keeps the stored secret', async () => {
    const s = await open()
    const c = await s.credentials.insert({ ownerUserId: OWNER, label: 'k', type: 'openai.api-key' })
    const first = await seal(s, c, 1)
    expect(await s.credentials.putSecret(c.id, first, 0)).toBe(1)

    expect(await s.credentials.putSecret(c.id, await seal(s, c, 1), 0)).toBe('conflict')
    expect(await s.credentials.putSecret(c.id, await seal(s, c, 6), 5)).toBe('conflict')

    const latest = await s.credentials.latestSecret(c.id)
    expect(latest?.version).toBe(1)
    expect(latest?.sealed).toEqual(first)
  })

  it('removes a credential: secrets deleted, record kept as revoked and hidden from lists', async () => {
    const s = await open()
    const c = await s.credentials.insert({ ownerUserId: OWNER, label: 'k', type: 'openai.api-key' })
    expect(await s.credentials.putSecret(c.id, await seal(s, c, 1), 0)).toBe(1)
    await s.credentials.remove(c.id)
    expect(await s.credentials.latestSecret(c.id)).toBeNull()
    expect((await s.credentials.get(c.id))?.status).toBe('revoked')
    expect(await s.credentials.listVisibleTo(OWNER)).toEqual([])
  })

  it('pages every owned credential for removal, including revoked records', async () => {
    const s = await open()
    const owned = []
    for (let i = 0; i < 101; i++) {
      owned.push(
        await s.credentials.insert({
          ownerUserId: OWNER,
          label: `Key ${i}`,
          type: 'openai.api-key',
        }),
      )
    }
    await s.credentials.insert({ ownerUserId: OTHER, label: 'Other key', type: 'openai.api-key' })
    const revoked = owned[50]
    if (!revoked) throw new Error('missing fixture credential')
    await s.credentials.remove(revoked.id)
    const firstRead = await countStatements(s, () => s.credentials.listForRemoval(OWNER))
    expect(firstRead.statements).toBe(1)
    const first = firstRead.result
    expect(first).toHaveLength(100)
    const secondRead = await countStatements(s, () =>
      s.credentials.listForRemoval(OWNER, first.at(-1)),
    )
    expect(secondRead.statements).toBe(1)
    const second = secondRead.result
    expect(second).toHaveLength(1)
    expect([...first, ...second]).toEqual(
      owned
        .map(({ id, createdAt }) => ({ id, createdAt }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    )
    expect([...first, ...second].some((row) => row.id === revoked.id)).toBe(true)
    expect(await s.credentials.listForRemoval(OWNER, second.at(-1))).toEqual([])
  })

  it('records placements and machine allowances', async () => {
    const s = await open()
    const c = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'login',
      type: 'anthropic.claude-login',
    })
    await s.credentials.recordPlacement({ credentialId: c.id, machineId: MACHINE, kind: 'home' })
    await s.credentials.recordPlacement({ credentialId: c.id, machineId: MACHINE, kind: 'home' })
    expect(await s.credentials.listPlacements(c.id)).toEqual([
      expect.objectContaining({ machineId: MACHINE, kind: 'home', state: 'present' }),
    ])
    await s.credentials.setPlacementState(
      { credentialId: c.id, machineId: MACHINE, kind: 'home' },
      'removed',
    )
    expect((await s.credentials.listPlacements(c.id))[0]).toMatchObject({
      state: 'removed',
      removedAt: expect.any(String),
    })

    // A copied login file names no home.
    expect((await s.credentials.listPlacements(c.id))[0]?.homeId).toBeUndefined()

    expect(await s.credentials.isMachineAllowed(c.id, MACHINE)).toBe(false)
    await s.credentials.allowMachine(c.id, MACHINE, OWNER)
    await s.credentials.allowMachine(c.id, MACHINE, OWNER)
    expect(await s.credentials.isMachineAllowed(c.id, MACHINE)).toBe(true)
    await s.credentials.disallowMachine(c.id, MACHINE)
    expect(await s.credentials.isMachineAllowed(c.id, MACHINE)).toBe(false)
  })

  it('a home placement records the home it is, and a second record names the newer one (Task 9)', async () => {
    const s = await open()
    const c = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'login',
      type: 'anthropic.claude-login',
    })
    const ref = { credentialId: c.id, machineId: MACHINE, kind: 'home' as const }
    await s.credentials.recordPlacement({ ...ref, homeId: 'cred_other:claude-code' })
    expect(await s.credentials.listPlacements(c.id)).toEqual([
      expect.objectContaining({ homeId: 'cred_other:claude-code', state: 'present' }),
    ])
    await s.credentials.startPlacementRemoval(ref)
    expect((await s.credentials.listPlacements(c.id))[0]?.homeId).toBe('cred_other:claude-code')
    await s.credentials.recordPlacement({ ...ref, homeId: `${c.id}:claude-code` })
    expect(await s.credentials.listPlacements(c.id)).toEqual([
      expect.objectContaining({ homeId: `${c.id}:claude-code`, state: 'present' }),
    ])
  })

  it('a removal run: started from present or failed, ended only for its own run (POD-8075)', async () => {
    const s = await open()
    const c = await s.credentials.insert({
      ownerUserId: OWNER,
      label: 'login',
      type: 'anthropic.claude-login',
    })
    const ref = { credentialId: c.id, machineId: MACHINE, kind: 'propagated-file' as const }
    expect(await s.credentials.startPlacementRemoval(ref)).toBeUndefined()
    await s.credentials.recordPlacement(ref)
    const first = await s.credentials.startPlacementRemoval(ref)
    expect(first).toMatchObject({ state: 'removal-pending', removalSeq: 1, removalReason: null })
    // Already pending: its command exists; no second run.
    expect(await s.credentials.startPlacementRemoval(ref)).toBeUndefined()
    // Another run's end changes nothing.
    expect(await s.credentials.endPlacementRemoval(ref, 2, { state: 'removed' })).toBeUndefined()
    expect(
      await s.credentials.endPlacementRemoval(ref, 1, {
        state: 'removal-failed',
        reason: 'remove-failed',
      }),
    ).toMatchObject({ state: 'removal-failed', removalReason: 'remove-failed' })
    // The same end twice: the row has moved on.
    expect(await s.credentials.endPlacementRemoval(ref, 1, { state: 'removed' })).toBeUndefined()
    expect((await s.credentials.listLivePlacementsOfOwner(OWNER))[0]).toMatchObject({
      state: 'removal-failed',
      removalReason: 'remove-failed',
    })
    // Try again: a new run number.
    expect(await s.credentials.startPlacementRemoval(ref)).toMatchObject({
      state: 'removal-pending',
      removalSeq: 2,
      removalReason: null,
    })
    expect(await s.credentials.dismissPlacementRemoval(ref)).toBeUndefined()
    await s.credentials.endPlacementRemoval(ref, 2, { state: 'removal-failed', reason: 'unknown' })
    expect(await s.credentials.dismissPlacementRemoval(ref)).toMatchObject({
      state: 'removed',
      removedAt: expect.any(String),
    })
    // Placed again: present, the run number kept, so its next removal is run 3.
    await s.credentials.recordPlacement(ref)
    expect(await s.credentials.startPlacementRemoval(ref)).toMatchObject({ removalSeq: 3 })
  })
})
