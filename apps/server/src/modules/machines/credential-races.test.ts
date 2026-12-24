/**
 * A MACHINE'S CREDENTIAL CHANGES WITH NO LOCK IN A PROCESS'S MEMORY (POD-8107).
 *
 * Pair and hello frames reach the workspace's one machine-role process; two processes hear frames
 * of one machine only while its link moves from one machine process to the next. So the races of
 * two frames are played by two `MachinesService` instances over ONE database in one test process,
 * each with its own pairing manager, as two processes would have. For S3, S4 and S6 each instance
 * also has its own store connection to the database (two stores over one file or one Postgres
 * database), so nothing is shared between them but the database and its write lock. S2 and the
 * two-workspace case need the local refresh of the machine rows, which hears a commit through the
 * change log of the store that made it: there the two instances share one store.
 *
 *  - S2: a hello that read the row before a revoke committed never leaves a live link.
 *  - S3: two pairs with one code: one enrols, the other answers "invalid or expired code".
 *  - S4: two pairs of one new machine id with two live codes: one row; the loser answers
 *    "machine id already registered", its code used up.
 *  - S6: replacement codes for one revoked credential, minted and paired on the two instances:
 *    one replacement wins; the other pair answers one of the two named refusals.
 *  - S7: the link a replacement pairs on stays, whenever the local refresh reads the row; a later
 *    revoke still ends it (POD-9227).
 *  - Two workspaces in one process with the same machine id: a revoke in one does not close the
 *    other's link.
 *
 * A barrier before `redeem` holds each racer until both passed their early checks, so the
 * enrolment transaction, not the early read, decides.
 *
 * The local refresh hears a commit through the workspace wake-up: on Postgres a notification
 * that arrives after the commit returns, so a check of what a refresh did waits for it, bounded.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { asMachineId, firstAdminMemberId, type MachineId } from '@podium/model'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { PairingManager } from '../../hub/pairing'
import { composeLedger } from '../../ledger-composition'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { changeLogCommit } from '../../store/change-log-commit'
import { memberFacts } from '../../store/fixtures/test-support'
import { settleLocalRefresh } from '../../test-support/local-refresh'
import { openTestStore } from '../../test-support/open-test-store'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { sha256 } from './enrollment'
import { MachinesService } from './service'

/** How long a check of what the local refresh did waits for it. */
const REFRESHED = { timeout: 5_000, interval: 10 }
const INSTALLATION = 'installation-race'
const ADMIN = firstAdminMemberId()
const REPLACEMENT_REFUSALS = ['replacement credential has changed', 'machine id already registered']

const HOST = asMachineId('race-host')
const opened: SessionStore[] = []
const directories: string[] = []
afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A database file of its own: on Postgres the path names one database for the test file. */
function databaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'podium-credential-races-'))
  directories.push(directory)
  return join(directory, 'podium.db')
}

async function seedAdmin(store: SessionStore): Promise<void> {
  if (await store.users.get(ADMIN)) return
  await memberFacts(store).create(
    {
      id: ADMIN,
      displayName: 'Pairer',
      role: 'admin',
      createdAt: new Date().toISOString(),
      disabledAt: null,
    },
    'hash',
  )
}

/** Resolves for every caller once `parties` have arrived, or after a bounded wait. */
function barrier(parties: number): () => Promise<void> {
  let arrived = 0
  let open!: () => void
  const all = new Promise<void>((resolve) => {
    open = resolve
  })
  return async () => {
    if (++arrived >= parties) open()
    await Promise.race([all, delay(5_000)])
  }
}

/** A store whose machine writes commit through the change log, so the local refresh hears them. */
async function prepared(store: SessionStore): Promise<SessionStore> {
  await store.attachChangeLog()
  const { writes } = composeLedger(store, {
    effectExecutors: { get: () => undefined },
    now: Date.now,
  })
  const commit = changeLogCommit(writes.system('machines.records'))
  store.grants.machineRecordWrites.compare = async (write) =>
    await asSystemWrite(() => commit(write))
  await seedAdmin(store)
  return store
}

/** One "process": a machines service with its own pairing manager over the shared store. */
function instance(store: SessionStore, name: string, gate: { beforeRedeem?: () => Promise<void> }) {
  const manager = new PairingManager({ store, installationId: INSTALLATION })
  return new MachinesService({
    instanceId: `race-${name}`,
    installationId: INSTALLATION,
    store,
    hostMachine: store.hostMachine ? { id: store.hostMachine.id } : null,
    pairing: {
      mint: async (grant) => await manager.mint(grant),
      prepareMint: async () => await manager.prepareMint(),
      mintPrepared: async (prepared, grant) => await manager.mintPrepared(prepared, grant),
      peek: async (code) => await manager.peek(code),
      redeem: async (code) => {
        await gate.beforeRedeem?.()
        return await manager.redeem(code)
      },
    },
  })
}

/**
 * Two instances, `a` and `b`. `separate`: each over its own store connection to one database
 * (no change log, so no local refresh); otherwise both over one store with its change log.
 */
async function world({ separate }: { separate: boolean }) {
  let store: SessionStore
  let other: SessionStore
  if (separate) {
    const file = databaseFile()
    store = await openTestStore(file, HOST)
    opened.push(store)
    await seedAdmin(store)
    other = await openTestStore(file, HOST)
    opened.push(other)
  } else {
    store = await prepared(await openTestStore(':memory:', HOST))
    opened.push(store)
    other = store
  }
  const gates = { a: {}, b: {} } as Record<'a' | 'b', { beforeRedeem?: () => Promise<void> }>
  return {
    store,
    a: instance(store, 'a', gates.a),
    b: instance(other, 'b', gates.b),
    /** Hold both instances' next redeem until both reached it. */
    holdRedeems() {
      const meet = barrier(2)
      gates.a.beforeRedeem = meet
      gates.b.beforeRedeem = meet
    },
    releaseRedeems() {
      delete gates.a.beforeRedeem
      delete gates.b.beforeRedeem
    },
  }
}

function pairFrame(code: string, machineId: MachineId) {
  return {
    type: 'pair' as const,
    publicKey: publicKeyWire(mintSigningKeyPair()),
    code,
    machineId,
    hostname: `${machineId}.race`,
  }
}

let serial = 0
const newMachineId = () => asMachineId(`race-machine-${++serial}`)

/** The answers of two authentications, winner first. */
function ordered<T extends { ok: boolean }>(results: readonly T[]): T[] {
  return [...results].sort((x, y) => Number(y.ok) - Number(x.ok))
}

describe('two pair frames on two instances over one database', () => {
  test('S3: one code on both: one enrols, the other answers "invalid or expired code"', async () => {
    const { store, a, b, holdRedeems } = await world({ separate: true })
    for (const sameMachine of [true, false]) {
      const code = await a.mintPairingCode({ ownerUserId: ADMIN })
      const first = newMachineId()
      const second = sameMachine ? first : newMachineId()
      holdRedeems()
      const results = await Promise.all([
        a.authenticateDaemon(pairFrame(code, first)),
        b.authenticateDaemon(pairFrame(code, second)),
      ])
      const [winner, loser] = ordered(results)
      expect(winner?.ok).toBe(true)
      expect(loser).toEqual({ ok: false, reason: 'invalid or expired code' })
      const enrolled = (
        await Promise.all([first, second].map((id) => store.machines.getMachine(id)))
      ).filter((row) => row !== undefined)
      expect(new Set(enrolled.map((row) => row.id)).size).toBe(1)
    }
  })

  test('S4: one new machine id, two live codes: one row; the loser answers "machine id already registered"', async () => {
    const { store, a, b, holdRedeems, releaseRedeems } = await world({ separate: true })
    for (const held of [true, false]) {
      const machineId = newMachineId()
      const codes = [
        await a.mintPairingCode({ ownerUserId: ADMIN }),
        await b.mintPairingCode({ ownerUserId: ADMIN }),
      ] as const
      const frames = [pairFrame(codes[0], machineId), pairFrame(codes[1], machineId)] as const
      if (held) holdRedeems()
      else releaseRedeems()
      const results = await Promise.all([
        a.authenticateDaemon(frames[0]),
        b.authenticateDaemon(frames[1]),
      ])
      const winnerAt = results.findIndex((result) => result.ok)
      expect(winnerAt).toBeGreaterThanOrEqual(0)
      expect(results[1 - winnerAt]).toEqual({ ok: false, reason: 'machine id already registered' })
      // One row, the winner's key: written by one enrolment, not both.
      expect(await store.machines.credentialIncarnation(machineId)).toBe(
        frames[winnerAt]?.publicKey,
      )
      expect((await store.machines.getMachine(machineId))?.revokedAt).toBeNull()
      if (held) {
        // Both passed the existence check and redeemed: both codes are used up (single use).
        const now = Date.now()
        for (const code of codes)
          expect(await store.machinePairingCodes.peek(code, now)).toBeUndefined()
      }
    }
  })
})

describe('replacement of one revoked credential, on two instances', () => {
  async function revokedMachine() {
    const w = await world({ separate: true })
    const machineId = newMachineId()
    const enrolled = await w.a.authenticateDaemon(
      pairFrame(await w.a.mintPairingCode({ ownerUserId: ADMIN }), machineId),
    )
    expect(enrolled.ok).toBe(true)
    await w.b.revokeMachine(machineId, { by: ADMIN })
    return { ...w, machineId }
  }

  test('S6: two replacement codes for one incarnation, paired at once: one wins, the other is refused by name', async () => {
    const { store, a, b, machineId, holdRedeems } = await revokedMachine()
    const incarnation = await store.machines.credentialIncarnation(machineId)
    const codes = [
      await a.mintReplacementPairingCode(machineId, { ownerUserId: ADMIN }),
      await b.mintReplacementPairingCode(machineId, { ownerUserId: ADMIN }),
    ] as const
    holdRedeems()
    const frames = [pairFrame(codes[0], machineId), pairFrame(codes[1], machineId)] as const
    const results = await Promise.all([
      a.authenticateDaemon(frames[0]),
      b.authenticateDaemon(frames[1]),
    ])
    const winnerAt = results.findIndex((result) => result.ok)
    expect(winnerAt).toBeGreaterThanOrEqual(0)
    const loser = results[1 - winnerAt]
    expect(loser?.ok).toBe(false)
    expect(REPLACEMENT_REFUSALS).toContain(loser && !loser.ok ? loser.reason : '')
    // One replacement: the winner's key, one audit row, the row live again.
    expect(await store.machines.credentialIncarnation(machineId)).toBe(frames[winnerAt]?.publicKey)
    expect(await store.machines.credentialIncarnation(machineId)).not.toBe(incarnation)
    expect((await store.machines.getMachine(machineId))?.revokedAt).toBeNull()
    const replaced = (await store.settingsAudit.list()).filter(
      (row) => row.command === 'machines.replace',
    )
    expect(replaced).toHaveLength(1)
  })

  test('S6: a code minted on one instance while a replacement enrols on the other is refused by name when used', async () => {
    const { a, b, machineId, releaseRedeems } = await revokedMachine()
    releaseRedeems()
    for (const reRevoke of [false, true]) {
      if (reRevoke) await a.revokeMachine(machineId, { by: ADMIN })
      const enrolling = await b.mintReplacementPairingCode(machineId, { ownerUserId: ADMIN })
      // The mint on A races B's replacement: it reads the row first (a code for incarnation
      // K) or after B's commit (the row is live: no replacement).
      const [minted, paired] = await Promise.all([
        a.mintReplacementPairingCode(machineId, { ownerUserId: ADMIN }).then(
          (code) => ({ code }),
          (error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) }),
        ),
        b.authenticateDaemon(pairFrame(enrolling, machineId)),
      ])
      expect(paired.ok).toBe(true)
      if ('refused' in minted) {
        expect(minted.refused).toBe('replacement requires a revoked machine')
        continue
      }
      // Used now (the row is live) or after a further revoke (a new incarnation): one of the two.
      if (reRevoke) await b.revokeMachine(machineId, { by: ADMIN })
      const late = await a.authenticateDaemon(pairFrame(minted.code, machineId))
      expect(late.ok).toBe(false)
      expect(REPLACEMENT_REFUSALS).toContain(late.ok ? '' : late.reason)
    }
  })
})

describe('S2: a hello that read the row before the revoke committed', () => {
  async function seeded() {
    const w = await world({ separate: false })
    const machineId = newMachineId()
    const token = `token-${machineId}`
    await w.store.machines.upsertMachine({
      id: machineId,
      hostname: `${machineId}.race`,
      name: machineId,
      tokenHash: sha256(token),
      ownerUserId: ADMIN,
    })
    await settleLocalRefresh(w.store)
    const hello = { type: 'hello' as const, machineId, hostname: `${machineId}.race`, token }
    return { ...w, machineId, hello }
  }

  /** Hold the hello's one write (`touchMachine`) until released: it has read the row by then. */
  function holdTouch(store: SessionStore) {
    const original = store.machines.touchMachine
    let reached!: () => void
    let release!: () => void
    const atTouch = new Promise<void>((resolve) => {
      reached = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    store.machines.touchMachine = async (...args) => {
      reached()
      await released
      return await original.apply(store.machines, args)
    }
    return { atTouch, release, restore: () => (store.machines.touchMachine = original) }
  }

  test('the fence refuses an attach after the revoke; an attach before it is retired', async () => {
    // The machine process (b) answers the hello; the revoke is served by another process (a).
    const { store, a, b, machineId, hello } = await seeded()
    const fence = b.credentialFence()
    const touch = holdTouch(store)
    const answered = b.authenticateDaemon(hello)
    await touch.atTouch
    await a.revokeMachine(machineId, { by: ADMIN })
    // b's local refresh hears the revoke before the hello returns.
    await vi.waitFor(() => expect(fence(machineId)).toBe(false), REFRESHED)
    touch.release()
    // The hello read a live row, so it answers ok; the fence taken before it says the
    // credential changed, and the gateway does not attach.
    expect((await answered).ok).toBe(true)
    touch.restore()
    expect(fence(machineId)).toBe(false)
    // A connection registered anyway is closed at once.
    let closedLate = 0
    b.registerCredentialConnection(machineId, () => closedLate++)
    expect(closedLate).toBe(1)

    // The other order: attached before the revoke reached b; b's local refresh retires it.
    const second = await seeded()
    const freshFence = second.b.credentialFence()
    expect((await second.b.authenticateDaemon(second.hello)).ok).toBe(true)
    expect(freshFence(second.machineId)).toBe(true)
    let closed = 0
    second.b.registerCredentialConnection(second.machineId, () => closed++)
    await second.a.revokeMachine(second.machineId, { by: ADMIN })
    await vi.waitFor(() => expect(closed).toBe(1), REFRESHED)
    // The revoking instance held no connection of the machine at any point.
    expect(connectionsOf(second.a, second.machineId)).toBe(0)
    expect(connectionsOf(second.b, second.machineId)).toBe(0)
  })
})

describe('S7: a removed machine pairs again on the link that carries the code', () => {
  async function paired(service: MachinesService, machineId: MachineId, code: string) {
    // As the gateway does: the fence before the handshake, the registration right after it.
    const fence = service.credentialFence()
    const answer = await service.authenticateDaemon(pairFrame(code, machineId))
    expect(answer).toMatchObject({ ok: true })
    expect(fence(machineId)).toBe(true)
    const link = { closed: 0 }
    service.registerCredentialConnection(machineId, () => link.closed++)
    return link
  }

  async function revoked() {
    const store = await prepared(await openTestStore(':memory:', HOST))
    opened.push(store)
    const service = instance(store, 'one', {})
    const machineId = newMachineId()
    await paired(service, machineId, await service.mintPairingCode({ ownerUserId: ADMIN }))
    return { store, service, machineId }
  }

  test('the link stays, attaches, and ends at the next revoke', async () => {
    const { store, service, machineId } = await revoked()
    await service.revokeMachine(machineId, { by: ADMIN })
    await vi.waitFor(() => expect(connectionsOf(service, machineId)).toBe(0), REFRESHED)
    const link = await paired(
      service,
      machineId,
      await service.mintReplacementPairingCode(machineId, { ownerUserId: ADMIN }),
    )
    expect(link.closed).toBe(0)
    expect(await service.attachSupervisor(machineId, () => {}, {}, [])).toBe('attached')
    await settleLocalRefresh(store)
    expect(link.closed).toBe(0)

    await service.revokeMachine(machineId, { by: ADMIN })
    await vi.waitFor(() => expect(link.closed).toBe(1), REFRESHED)
  })

  test('a refresh that read the row before the replacement committed does not end the link', async () => {
    const { store, service, machineId } = await revoked()
    await settleLocalRefresh(store)
    const read = store.machines.getMachines
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let held!: () => void
    const reading = new Promise<void>((resolve) => {
      held = resolve
    })
    store.machines.getMachines = async (...args) => {
      const rows = await read.apply(store.machines, args)
      held()
      await released
      return rows
    }
    await service.revokeMachine(machineId, { by: ADMIN })
    await reading
    const link = await paired(
      service,
      machineId,
      await service.mintReplacementPairingCode(machineId, { ownerUserId: ADMIN }),
    )
    release()
    store.machines.getMachines = read
    await settleLocalRefresh(store)
    expect(link.closed).toBe(0)
    expect(connectionsOf(service, machineId)).toBe(1)
  })

  test('a revoke newer than the replaced one keeps its fence', async () => {
    const { store, service, machineId } = await revoked()
    await service.revokeMachine(machineId, { by: ADMIN })
    await settleLocalRefresh(store)
    service.replaceIncarnation(machineId, '2020-01-01T00:00:00.000Z')
    let closed = 0
    service.registerCredentialConnection(machineId, () => closed++)
    expect(closed).toBe(1)
  })
})

function connectionsOf(service: MachinesService, machineId: MachineId): number {
  const held = service as unknown as {
    credentialConnections: ReadonlyMap<MachineId, ReadonlySet<unknown>>
  }
  return held.credentialConnections.get(machineId)?.size ?? 0
}

describe('two workspaces in one process, one machine id', () => {
  test('a revoke in one workspace does not close the other workspace’s link', async () => {
    const [storeA, storeB] = await openWorkspaceStores(['ws_cred_a', 'ws_cred_b'])
    opened.push(storeA)
    const machineId = asMachineId('machine-shared-id')
    const services = [] as MachinesService[]
    for (const store of [storeA, storeB]) {
      await prepared(store)
      await store.machines.upsertMachine({
        id: machineId,
        hostname: 'shared.race',
        name: 'shared',
        tokenHash: sha256(`token-${store.workspaceId}`),
        ownerUserId: ADMIN,
      })
      services.push(instance(store, store.workspaceId, {}))
    }
    const [inA, inB] = services as [MachinesService, MachinesService]
    let closedA = 0
    let closedB = 0
    inA.registerCredentialConnection(machineId, () => closedA++)
    inB.registerCredentialConnection(machineId, () => closedB++)
    const fenceB = inB.credentialFence()
    await inA.revokeMachine(machineId, { by: ADMIN })
    await vi.waitFor(() => expect(closedA).toBe(1), REFRESHED)
    await settleLocalRefresh(storeB)
    expect(closedB).toBe(0)
    expect(connectionsOf(inB, machineId)).toBe(1)
    // B's fence, its revoked set and its connections are B's service's own fields.
    expect(fenceB(machineId)).toBe(true)
    expect((await storeB.machines.getMachine(machineId))?.revokedAt).toBeNull()
  })
})
