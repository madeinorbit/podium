/**
 * THE SAVED STOPS OF AN ACCESS CHANGE (POD-7880).
 *
 * `DurableStops` over a real store, with no session runtime and no machine link, as a background
 * worker runs it: what it saves is a `session.park` command with a `stop` part (or a
 * `session.interrupt` for a headless session), and nothing else. The daemon's half is
 * `apps/daemon/src/runtime/session-park-command.test.ts`; the hand-over and the reconnect to
 * another process are `member-access-follow-up.core-process.bun.test.ts`.
 */
import {
  asCredentialId,
  asMachineId,
  asSessionId,
  asUserId,
  type CredentialId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import type { SessionRow } from '../../store/types'
import { assignHostMachine } from '../../test-support/host-daemon'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { openAccessStopsOf } from '../sessions/access-stop-command'
import { DurableStops } from './durable-stops'
import { TURN_STOP_CEILING_MS } from './health'

const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const BOB = asUserId('user:durable-stops-bob')
const CAROL = asUserId('user:durable-stops-carol')

let store: SessionStore
let stops: DurableStops

beforeEach(async () => {
  store = await openTestStore(':memory:')
  // A stop is a command for the session's machine, which must be known.
  await assignHostMachine(store)
  for (const id of [BOB, CAROL]) {
    await memberFacts(store).create({
      id,
      displayName: id === BOB ? 'Bob' : 'Carol',
      role: 'member',
      createdAt: '2026-12-01T00:00:00.000Z',
      disabledAt: null,
    })
  }
  stops = new DurableStops({ store, now: () => NOW })
})

afterEach(async () => {
  await store.close()
})

async function session(
  id: string,
  owner: UserId,
  opts: {
    status?: SessionRow['status']
    credentialId?: CredentialId
    headless?: boolean
  } = {},
): Promise<SessionId> {
  const sessionId = asSessionId(id)
  await seedSessionRow(store, fixtureWriteScope(), {
    id: sessionId,
    ownerUserId: owner,
    agentKind: 'claude-code',
    cwd: `/stops/${id}`,
    title: id,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: opts.status ?? 'live',
    exitCode: null,
    spawnFailure: null,
    durableLabel: `label-${id}`,
    createdAt: '2026-12-04T00:00:00.000Z',
    lastActiveAt: '2026-12-04T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    archived: false,
    workState: null,
    machineId: asMachineId(store.hostMachine!.id),
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
    spawnedBy: null,
    ...(opts.credentialId ? { credentialId: opts.credentialId } : {}),
    ...(opts.headless ? { headless: true } : {}),
  })
  return sessionId
}

const open = async (sessionId: SessionId) =>
  await openAccessStopsOf(store, { sessionId, machineId: store.hostMachine!.id })

async function bodyOf(sessionId: SessionId) {
  const [stop] = await open(sessionId)
  const row = stop ? await store.machineCommands.get(stop.commandId) : undefined
  return row ? JSON.parse(row.bodyJson) : undefined
}

async function credential(owner: UserId, label = 'Key'): Promise<CredentialId> {
  const record = await store.credentials.insert({
    id: asCredentialId(`cred_durable_${label.toLowerCase()}`),
    ownerUserId: owner,
    type: 'anthropic.api-key',
    label,
  })
  return record.id
}

describe('a member who left', () => {
  it('a removal saves a stop now for each running session they own, whatever it runs on', async () => {
    const live = await session('ses_bob_live', BOB)
    const starting = await session('ses_bob_starting', BOB, { status: 'starting' })
    const parked = await session('ses_bob_parked', BOB, { status: 'hibernated' })
    const carols = await session('ses_carol', CAROL)
    await stops.memberLeft(BOB, 'removed')
    for (const id of [live, starting]) {
      expect(await open(id)).toEqual([
        expect.objectContaining({ sessionId: id, for: { member: BOB }, mode: 'now' }),
      ])
      expect((await bodyOf(id)).stop).toEqual({ for: { member: BOB } })
      expect((await bodyOf(id)).durableLabel).toBe(`label-${id}`)
    }
    expect(await open(parked)).toEqual([])
    expect(await open(carols)).toEqual([])
  })

  it('a disable saves a stop at the end of the turn, by the ceiling', async () => {
    const live = await session('ses_bob_live', BOB)
    await stops.memberLeft(BOB, 'disabled')
    expect(await open(live)).toEqual([expect.objectContaining({ mode: 'at-turn-end' })])
    expect((await bodyOf(live)).stop.afterTurn).toEqual({
      by: new Date(NOW + TURN_STOP_CEILING_MS).toISOString(),
    })
  })

  it('a second follow-up adds nothing; a removal after a disable takes its place now', async () => {
    const live = await session('ses_bob_live', BOB)
    await stops.memberLeft(BOB, 'disabled')
    const [waiting] = await open(live)
    await stops.memberLeft(BOB, 'disabled')
    expect(await open(live)).toEqual([waiting])
    await stops.memberLeft(BOB, 'removed')
    expect(await open(live)).toEqual([expect.objectContaining({ mode: 'now' })])
    expect((await store.machineCommands.get(waiting!.commandId))?.state).toBe('cancelled')
    await stops.memberLeft(BOB, 'disabled')
    expect(await open(live)).toEqual([expect.objectContaining({ mode: 'now' })])
  })

  it('a headless session gets its turn cut when removed, and nothing when disabled', async () => {
    const headless = await session('ses_bob_headless', BOB, { headless: true })
    await stops.memberLeft(BOB, 'disabled')
    expect(
      await store.machineCommands.openOfKind(store.hostMachine!.id, 'session.interrupt'),
    ).toEqual([])
    await stops.memberLeft(BOB, 'removed')
    const interrupts = await store.machineCommands.openOfKind(
      store.hostMachine!.id,
      'session.interrupt',
    )
    expect(interrupts.map((command) => command.partition)).toEqual([`session:${headless}`])
    expect(await open(headless)).toEqual([])
  })

  it("judges another member's session on a key its owner did not make; a revoked key stops it now", async () => {
    const bobsKey = await credential(BOB, 'Bobs')
    const carolsOnBobs = await session('ses_carol_on_bobs', CAROL, { credentialId: bobsKey })
    await store.credentials.setStatus(bobsKey, 'revoked')
    await stops.memberLeft(BOB, 'removed')
    expect(await open(carolsOnBobs)).toEqual([
      expect.objectContaining({ for: { credential: bobsKey, refusal: 'revoked' }, mode: 'now' }),
    ])
  })
})

describe('a member enabled again', () => {
  it('cancels the stops their disable left waiting, and leaves other stops', async () => {
    const bobs = await session('ses_bob_live', BOB)
    const carols = await session('ses_carol', CAROL)
    await stops.memberLeft(BOB, 'disabled')
    await stops.memberLeft(CAROL, 'disabled')
    const [waiting] = await open(bobs)
    await stops.memberReturned(BOB)
    expect(await open(bobs)).toEqual([])
    expect((await store.machineCommands.get(waiting!.commandId))?.state).toBe('cancelled')
    expect(await open(carols)).toHaveLength(1)
  })
})

describe('a credential removed', () => {
  it('saves a stop now for every running session on it', async () => {
    const key = await credential(CAROL, 'Shared')
    const bobs = await session('ses_bob_on_key', BOB, { credentialId: key })
    const parked = await session('ses_bob_parked_on_key', BOB, {
      credentialId: key,
      status: 'exited',
    })
    await stops.credentialRemoved(key)
    expect(await open(bobs)).toEqual([
      expect.objectContaining({ for: { credential: key, refusal: 'revoked' }, mode: 'now' }),
    ])
    expect(await open(parked)).toEqual([])
  })
})

describe('a credential withdrawn from one session', () => {
  it('saves its stop now, or at the end of the turn by the ceiling, and the row shows it', async () => {
    const key = await credential(CAROL, 'Withdrawn')
    const cut = await session('ses_bob_grant_taken', BOB, { credentialId: key })
    const waits = await session('ses_bob_machine_withdrawn', BOB, { credentialId: key })
    expect(await stops.credentialWithdrawn(cut, key, 'not-yours', 'now')).toBe('saved')
    expect(await stops.credentialWithdrawn(waits, key, 'machine-not-allowed', 'at-turn-end')).toBe(
      'saved',
    )
    expect(await open(cut)).toEqual([
      expect.objectContaining({ for: { credential: key, refusal: 'not-yours' }, mode: 'now' }),
    ])
    expect((await bodyOf(waits)).stop).toEqual({
      for: { credential: key, refusal: 'machine-not-allowed' },
      afterTurn: { by: new Date(NOW + TURN_STOP_CEILING_MS).toISOString() },
    })
    expect(await store.sessions.stoppingOf(waits)).toMatchObject({
      when: 'at-turn-end',
      for: { credential: key, refusal: 'machine-not-allowed' },
    })
  })

  it('one stop per session: a second adds nothing, a stop now takes the place of a waiting one', async () => {
    const key = await credential(CAROL, 'Twice')
    const live = await session('ses_bob_twice', BOB, { credentialId: key })
    expect(await stops.credentialWithdrawn(live, key, 'machine-not-allowed', 'at-turn-end')).toBe(
      'saved',
    )
    expect(await stops.credentialWithdrawn(live, key, 'machine-not-allowed', 'at-turn-end')).toBe(
      'already',
    )
    const [waiting] = await open(live)
    expect(await stops.credentialWithdrawn(live, key, 'not-yours', 'now')).toBe('saved')
    expect(await stops.credentialWithdrawn(live, key, 'machine-not-allowed', 'at-turn-end')).toBe(
      'already',
    )
    const [now] = await open(live)
    expect(now).toMatchObject({ mode: 'now' })
    expect(now!.commandId).not.toBe(waiting!.commandId)
    expect((await store.sessions.stoppingOf(live))?.commandId).toBe(now!.commandId)
  })

  it('a session that does not run gets none', async () => {
    const key = await credential(CAROL, 'Parked')
    const parked = await session('ses_bob_parked', BOB, { credentialId: key, status: 'exited' })
    expect(await stops.credentialWithdrawn(parked, key, 'revoked', 'now')).toBe('not-running')
    expect(await open(parked)).toEqual([])
  })
})

describe('a stop that did not end the process', () => {
  it('is saved again for the end of the turn, so its session stays held', async () => {
    const live = await session('ses_bob_live', BOB)
    await stops.memberLeft(BOB, 'removed')
    const [first] = await open(live)
    await endCommandAsMachine(store, first!.commandId, {
      state: 'failed',
      reason: 'the session’s process did not confirm its end',
      result: { wasRunning: true },
    })
    expect(await open(live)).toEqual([
      expect.objectContaining({ for: { member: BOB }, mode: 'at-turn-end' }),
    ])
  })

  it('a stop that succeeded, or was cancelled, is not saved again', async () => {
    const live = await session('ses_bob_live', BOB)
    await stops.memberLeft(BOB, 'removed')
    const [first] = await open(live)
    await endCommandAsMachine(store, first!.commandId, {
      state: 'succeeded',
      result: { wasRunning: true },
    })
    expect(await open(live)).toEqual([])
  })
})
