/**
 * One account reported concurrently, after a failed commit, and after restart (POD-8111).
 * Both production writers run in the machine process. Separate service instances and
 * store connections model a link hand-over without two live machine-role processes.
 * openTestStore runs these checks on SQLite and Postgres.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asUserId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import {
  bindCredentialIdentity,
  CREDENTIAL_IDENTITY_FINGERPRINT,
  CREDENTIAL_IDENTITY_HOME,
  CREDENTIAL_IDENTITY_ID,
  CREDENTIAL_IDENTITY_MACHINE,
  CREDENTIAL_IDENTITY_TYPE,
  credentialIdentityDeps,
  credentialIdentityRows,
  findCredentialIdentity,
  seedCredentialIdentity,
} from '../../test-support/credential-identity-scenarios'
import {
  type EffectOnceCase,
  expectEffectOnce,
  TransactionFault,
} from '../../test-support/effect-once'
import { openTestStore } from '../../test-support/open-test-store'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import type { FoundLoginsDeps } from './found-logins'
import { bindHomeLogin } from './sign-in'

const OWNER = asUserId('user:credential-identity')
const directories: string[] = []
const stores = new Set<SessionStore>()

afterEach(async () => {
  for (const store of [...stores].reverse()) await close(store)
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function databaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'podium-credential-identity-'))
  directories.push(directory)
  return join(directory, 'podium.db')
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function open(file: string): Promise<SessionStore> {
  const store = await openTestStore(file, CREDENTIAL_IDENTITY_MACHINE)
  stores.add(store)
  return store
}

async function close(store: SessionStore): Promise<void> {
  await store.close()
  stores.delete(store)
}

async function seed(store: SessionStore): Promise<void> {
  await memberFacts(store).create({
    id: OWNER,
    displayName: 'Credential owner',
    role: 'member',
    createdAt: '2026-12-10T00:00:00.000Z',
    disabledAt: null,
  })
  await seedCredentialIdentity(store, OWNER)
}

async function credentialEvents(store: SessionStore) {
  return (await store.settingsAudit.list()).filter((row) => row.command.startsWith('credentials.'))
}

async function expectNoBinding(store: SessionStore): Promise<void> {
  expect(await credentialIdentityRows(store)).toEqual([])
  expect(await store.credentials.listPlacements(CREDENTIAL_IDENTITY_ID)).toEqual([])
  expect(await store.credentials.listLivePlacementsOfOwner(OWNER)).toEqual([])
  expect(await credentialEvents(store)).toEqual([])
}

async function raceFixture(separate: boolean) {
  const file = databaseFile()
  const first = await open(file)
  await seed(first)
  // Repository fixtures attach no change log, so both connections use the normal
  // opener. The production second-writer opener requires installed capture triggers.
  const second = separate ? await open(file) : first
  const left = credentialIdentityDeps(first)
  const right = separate ? credentialIdentityDeps(second) : left
  return { first, second, left, right }
}

for (const separate of [false, true]) {
  describe(
    separate ? 'two service instances during link hand-over' : 'one service instance',
    () => {
      it('two found-login reports create one credential and one add event', async () => {
        const { first, second, left, right } = await raceFixture(separate)
        const created = await Promise.all([
          findCredentialIdentity(left),
          findCredentialIdentity(right),
        ])
        const rows = await credentialIdentityRows(first)
        expect(rows).toHaveLength(1)
        expect(created.flat()).toEqual([rows[0]?.id])
        expect(await credentialIdentityRows(second)).toEqual(rows)
        expect((await credentialEvents(first)).map((row) => row.command)).toEqual([
          'credentials.add',
        ])
      })

      for (const foundFirst of [false, true]) {
        it(`a sign-in and a found-login report share one credential (${foundFirst ? 'report' : 'sign-in'} starts first)`, async () => {
          const { first, second, left, right } = await raceFixture(separate)
          const [bound, created] = foundFirst
            ? await Promise.all([findCredentialIdentity(right), bindCredentialIdentity(left)]).then(
                ([created, bound]) => [bound, created] as const,
              )
            : await Promise.all([bindCredentialIdentity(left), findCredentialIdentity(right)])
          const rows = await credentialIdentityRows(first)
          expect(rows).toHaveLength(1)
          expect(bound.credentialId).toBe(rows[0]?.id)
          expect(bound.outcome).toBe(created.length ? 'attached' : 'new')
          expect(created.length + Number(bound.outcome === 'new')).toBe(1)
          expect(await credentialIdentityRows(second)).toEqual(rows)
          expect(await first.credentials.listPlacements(bound.credentialId)).toEqual([
            expect.objectContaining({ homeId: CREDENTIAL_IDENTITY_HOME, state: 'present' }),
          ])
          expect(
            (await credentialEvents(first)).filter((row) => row.command === 'credentials.add'),
          ).toHaveLength(1)
        })
      }
    },
  )
}

interface Instance {
  store: SessionStore
  deps: FoundLoginsDeps
}

/** A new store connection for each simulated restart, always over the same database. */
async function identityCase(home: boolean): Promise<EffectOnceCase<Instance>> {
  const file = databaseFile()
  const seeded = await open(file)
  await seed(seeded)
  await close(seeded)
  return {
    open: async (fault) => {
      const store = await open(file)
      const transact = fault.wrap(async (fn) => await store.transact(fn))
      return {
        store,
        deps: credentialIdentityDeps({
          credentials: store.credentials,
          machines: store.machines,
          settingsAudit: store.settingsAudit,
          credentialSignInAttempts: store.credentialSignInAttempts,
          transact: async (fn) => await transact(async () => await fn()),
        }),
      }
    },
    trigger: async ({ deps }) => {
      if (home) await bindCredentialIdentity(deps)
      else await findCredentialIdentity(deps)
    },
    count: async ({ store }) => {
      const rows = await credentialIdentityRows(store)
      const events = await credentialEvents(store)
      const placements = await store.credentials.listPlacements(CREDENTIAL_IDENTITY_ID)
      if (rows.length === 0) {
        expect(placements, 'the failed transaction left no placement').toEqual([])
        expect(events, 'the failed transaction left no credential event').toEqual([])
      } else {
        expect(events.filter((row) => row.command === 'credentials.add')).toHaveLength(1)
        expect(placements).toHaveLength(home ? 1 : 0)
      }
      return rows.length
    },
    close: async ({ store }) => await close(store),
  }
}

describe('the account identity is saved with its binding', () => {
  for (const home of [false, true]) {
    it(`${home ? 'home sign-in' : 'found login'}: twice, failed commit, and new instances after restart`, async () => {
      await expectEffectOnce(async () => await identityCase(home))
    })
  }

  it('joins the caller’s transaction: an outer rollback removes credential, placement and events', async () => {
    const { first, left } = await raceFixture(false)
    const fault = new TransactionFault()
    fault.arm()
    await expect(
      fault.wrap(async (fn) => await first.transact(fn))(async () => {
        await bindCredentialIdentity(left)
        await findCredentialIdentity(left)
      }),
    ).rejects.toThrow('the process died before the commit')
    await expectNoBinding(first)
    await bindCredentialIdentity(left)
    expect(await credentialIdentityRows(first)).toHaveLength(1)
  })

  it('the same owner, type and fingerprint in two workspaces creates one credential in each', async () => {
    const [first, second] = await openWorkspaceStores(['ws_credential_a', 'ws_credential_b'])
    stores.add(first)
    await seed(first)
    await seed(second)
    const left = credentialIdentityDeps(first)
    const right = credentialIdentityDeps(second)
    const [a, b] = await Promise.all([
      bindCredentialIdentity(left),
      bindCredentialIdentity(right),
      findCredentialIdentity(left),
      findCredentialIdentity(right),
    ])
    for (const [store, bound] of [
      [first, a],
      [second, b],
    ] as const) {
      const rows = await credentialIdentityRows(store)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.id).toBe(bound.credentialId)
      expect(await store.credentials.listPlacements(bound.credentialId)).toHaveLength(1)
      expect(
        (await credentialEvents(store)).filter((row) => row.command === 'credentials.add'),
      ).toHaveLength(1)
    }
  })

  it('re-signing reads the latest credential identity after taking the workspace write lock', async () => {
    const { first, second, left } = await raceFixture(true)
    await first.credentials.insert({
      id: CREDENTIAL_IDENTITY_ID,
      ownerUserId: OWNER,
      type: CREDENTIAL_IDENTITY_TYPE,
      label: 'Existing account',
      identity: { fingerprint: 'fp-FAKE-before', email: 'before@example.invalid' },
    })
    const written = deferred()
    const release = deferred()
    const entered = deferred()
    const newer = second.transact(async () => {
      await second.credentials.setIdentity(CREDENTIAL_IDENTITY_ID, {
        fingerprint: 'fp-FAKE-newer',
        email: 'newer@example.invalid',
      })
      written.resolve()
      await release.promise
    })
    await written.promise
    const binding = bindHomeLogin(
      {
        ...left,
        store: {
          ...left.store,
          transact: async (fn) => {
            entered.resolve()
            return await first.transact(fn)
          },
        },
      },
      {
        ownerUserId: OWNER,
        actorUserId: OWNER,
        type: CREDENTIAL_IDENTITY_TYPE,
        machineId: CREDENTIAL_IDENTITY_MACHINE,
        login: {
          homeId: CREDENTIAL_IDENTITY_HOME,
          identity: { fingerprint: CREDENTIAL_IDENTITY_FINGERPRINT },
        },
        newId: CREDENTIAL_IDENTITY_ID,
        existing: CREDENTIAL_IDENTITY_ID,
      },
    )
    await entered.promise
    release.resolve()
    const [result] = await Promise.all([binding, newer])
    expect(result).toMatchObject({
      outcome: 'identity-changed',
      previousEmail: 'newer@example.invalid',
    })
    expect((await first.credentials.get(CREDENTIAL_IDENTITY_ID))?.identity).toEqual({
      fingerprint: CREDENTIAL_IDENTITY_FINGERPRINT,
      email: 'newer@example.invalid',
    })
  })
})
