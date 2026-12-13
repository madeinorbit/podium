/**
 * A PERSON'S BROWSER SIGN-INS ON A MACHINE (POD-7732): THE SUMMARY IS A MACHINE QUERY, THE CLEAR A
 * MACHINE COMMAND (POD-8075).
 */
import { asMachineId, asSessionId, asUserId, type UserId } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import type { ApiServices } from '../../api-services'
import type { CommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import {
  createMachineCommand,
  effectIdOfCommand,
  expireDueCommands,
  getMachineCommand,
  machineCommandKinds,
} from '../machine-commands'
import { machineQueryKinds } from '../machine-queries/kinds'
import { NO_TARGET } from '../sync-write/registry'
import { desktopPersonKey } from './service'
import {
  buildClearSignIns,
  clearSignInsTarget,
  DESKTOP_CLEAR_SIGN_INS_KIND,
  DESKTOP_CLEAR_START_BY_MS,
} from './sign-ins'

const MACHINE = asMachineId('m-desk')
const OWNER = asUserId('owner-1')
const COLLEAGUE = asUserId('colleague-1')
const ADMIN = asUserId('admin-1')
const SESSION = asSessionId('s-desk')

const user = (id: UserId, role: 'admin' | 'worker' = 'worker'): CommandPrincipal => ({
  kind: 'user',
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
  user: id,
  capability: {
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    role,
    scope: { kind: 'all' },
    actorUser: id,
    onBehalfOf: id,
  },
})
const ownersAgent: CommandPrincipal = {
  kind: 'agent',
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
  agentSessionId: SESSION,
  onBehalfOf: OWNER,
  capability: {
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    role: 'worker',
    scope: { kind: 'none' },
    actorSessionId: SESSION,
  },
  chain: [],
}

/** The owner's machine: custody and `use` are theirs alone. */
const services = {
  machines: {
    ownershipRows: () => [{ id: MACHINE, daemonAssigned: true, daemonAvailable: true }],
    grantsForMachine: () => [
      { grantee: OWNER, verb: 'use' },
      { grantee: OWNER, verb: 'manage', custody: true },
    ],
  },
} as unknown as ApiServices

const target = { kind: 'machine' as const, id: MACHINE }

describe('who may clear (the person’s own settings, today’s permission)', () => {
  it('the person who may use the machine; anyone else, an admin and an agent are refused', async () => {
    expect(await clearSignInsTarget(target, user(OWNER), { services })).toBe(NO_TARGET)
    for (const principal of [user(COLLEAGUE), user(ADMIN, 'admin'), ownersAgent]) {
      expect(await clearSignInsTarget(target, principal, { services })).toBeUndefined()
    }
    expect(
      await clearSignInsTarget({ kind: 'session', id: 's' }, user(OWNER), { services }),
    ).toBeUndefined()
  })

  it('builds the person’s own home, one partition per home, a 60 s start-by', () => {
    const built = buildClearSignIns(target, user(OWNER), 1_000)
    expect(built).toEqual({
      machineId: MACHINE,
      partition: `desktop-home:${desktopPersonKey(OWNER)}`,
      body: { person: desktopPersonKey(OWNER) },
      startBy: 1_000 + DESKTOP_CLEAR_START_BY_MS,
    })
    expect(buildClearSignIns(target, ownersAgent, 1_000)).toEqual({ kind: 'unauthorized' })
  })

  it('the kind is a person’s request, with no recheck', () => {
    const kind = machineCommandKinds.get(DESKTOP_CLEAR_SIGN_INS_KIND)
    expect(kind?.status?.request).toBeDefined()
    expect(kind?.recheck).toBeUndefined()
  })
})

describe('the summary is a machine query (5)', () => {
  const kind = machineQueryKinds.get(MACHINE_QUERY_KINDS.desktopSignInSummary.kind)

  it('asks for the asker’s own home, never one the request names', async () => {
    expect(kind?.serverFields).toEqual(['person'])
    expect(
      await kind?.forMachine?.(
        { person: 'someone-else' },
        {
          member: OWNER,
          machineId: MACHINE,
          store: {} as SessionStore,
        },
      ),
    ).toEqual({ person: desktopPersonKey(OWNER) })
  })

  it('refuses a member who may not use the machine', async () => {
    const input = (may: boolean) => ({
      member: COLLEAGUE,
      machineId: MACHINE,
      request: {},
      machines: {} as never,
      mayUseMachine: async () => may,
      store: {} as SessionStore,
    })
    await expect(kind?.mayAsk?.(input(false))).rejects.toMatchObject({ reason: 'forbidden' })
    await expect(kind?.mayAsk?.(input(true))).resolves.toBeUndefined()
  })
})

describe('C: the start-by on both sides of the hand-over, in a worker composition', () => {
  async function worker(): Promise<SessionStore> {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: MACHINE,
      name: 'Desk',
      hostname: 'desk.invalid',
      tokenHash: 'h',
      ownerUserId: null,
    })
    await testRecordWritingStores(store.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(store.workspaceId)
    return store
  }

  it('waiting past its start-by: the expiry job ends it expired, "not connected"; not before', async () => {
    const store = await worker()
    try {
      const T = Date.now()
      const built = buildClearSignIns(target, user(OWNER), T)
      if ('kind' in built) throw new Error('refused')
      const { command } = await createMachineCommand(
        store,
        { kind: DESKTOP_CLEAR_SIGN_INS_KIND, ...built, onBehalfOf: OWNER },
        { now: T },
      )
      await store.transact(
        async () => await expireDueCommands(store, 10, { now: () => T + 59_000 }),
      )
      expect((await getMachineCommand(store, command.id))?.state).toBe('waiting')
      await store.transact(
        async () => await expireDueCommands(store, 10, { now: () => T + 61_000 }),
      )
      expect((await getMachineCommand(store, command.id))?.state).toBe('expired')
      expect(await store.effects.get(effectIdOfCommand(command.id) as string)).toMatchObject({
        status: 'expired',
        error: { code: 'start-by-passed', message: expect.stringContaining('is not connected') },
      })
    } finally {
      await store.close()
    }
  })

  it('handed over before its start-by: the expiry job leaves it to the daemon’s own limit', async () => {
    const store = await worker()
    try {
      const T = Date.now()
      const built = buildClearSignIns(target, user(OWNER), T)
      if ('kind' in built) throw new Error('refused')
      const { command } = await createMachineCommand(
        store,
        { kind: DESKTOP_CLEAR_SIGN_INS_KIND, ...built, onBehalfOf: OWNER },
        { now: T },
      )
      await store.transact(async () => {
        const row = await store.machineCommands.get(command.id)
        await store.machineCommands.handOver({
          id: command.id,
          afterSeq: (row?.seq ?? 1) - 1,
          epoch: 1,
          bodyJson: row?.bodyJson ?? 'null',
          now: T + 1_000,
        })
      })
      await store.transact(
        async () => await expireDueCommands(store, 10, { now: () => T + 120_000 }),
      )
      expect((await getMachineCommand(store, command.id))?.state).not.toBe('expired')
    } finally {
      await store.close()
    }
  })
})
