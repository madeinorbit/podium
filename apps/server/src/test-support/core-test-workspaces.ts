/**
 * WORKSPACES LOADED ON DEMAND IN A CORE TEST PROCESS (POD-8102). A Core started with
 * `PODIUM_CORE_TEST_WORKSPACES` provisions those workspaces before it starts, holds none of them
 * and loads each on its first use, as a hosted process does. These operations act on one named
 * workspace through the process's hosts: each takes a hold for its own run and releases it, so
 * the workspace stays loaded only for the idle time afterwards
 * (`PODIUM_CORE_TEST_IDLE_DROP_MS`).
 */

import { asMachineId, asUserId, asWorkspaceId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { createMachineCommand, getMachineCommand } from '../modules/machine-commands/commands'
import { SessionRegistry } from '../relay'
import type { startServer } from '../server'
import type { CoreWorkspaceHosts, CoreWorkspaceOp } from './core-test-on-demand'
import { cookieOf } from './test-identity'

type Server = Awaited<ReturnType<typeof startServer>>

export async function runWorkspaceOp(server: Server, op: CoreWorkspaceOp): Promise<unknown> {
  if (op.op === 'hosts') return hostsOf(server)
  const id = asWorkspaceId(op.workspaceId)
  if (op.op === 'member') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const identity = held.workspace.identity.workspace
      // A placeholder address on the reserved example domain; nothing is mailed in a test.
      const email = `${op.name}@example.com`
      const { invitation } = await identity.memberships.invite({
        actor: { system: 'host' },
        role: op.role,
        email,
      })
      const accepted = await identity.memberships.accept({
        token: invitation.token,
        account:
          op.accountId === undefined
            ? { kind: 'new', name: op.name, email, password: 'core-test-password' }
            : { kind: 'existing', accountId: op.accountId },
      })
      const signIn =
        op.accountId === undefined
          ? await identity.core.deviceSignIns.create(
              accepted.accountId,
              { kind: 'browser' },
              'cookie',
              { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
            )
          : undefined
      return {
        memberId: accepted.memberId,
        accountId: accepted.accountId,
        ...(signIn === undefined
          ? {}
          : { cookie: cookieOf(signIn), signInId: signIn.deviceSignInId }),
      }
    } finally {
      held.release()
    }
  }
  if (
    op.op === 'createMachineCommand' ||
    op.op === 'getMachineCommand' ||
    op.op === 'createScanEffect' ||
    op.op === 'getEffect' ||
    op.op === 'linkRow'
  ) {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const { store } = held.workspace
      if (op.op === 'createMachineCommand') {
        return (
          await createMachineCommand(store, {
            id: op.commandId,
            machineId: asMachineId(op.machineId),
            kind: 'test.probe',
            partition: `probe:${op.commandId}`,
            body: op.body,
          })
        ).command
      }
      if (op.op === 'getMachineCommand') return await getMachineCommand(store, op.commandId)
      if (op.op === 'getEffect') return (await store.effects.get(op.effectId)) ?? null
      if (op.op === 'linkRow')
        return (await store.machineLinks.of(asMachineId(op.machineId))) ?? null
      await store.effects.insert(
        fixtureWriteScope(),
        {
          id: op.effectId,
          kind: 'machine.scan',
          target: { kind: 'machine', id: op.machineId },
          input: { deep: false },
          deadlineAt: undefined,
          createdBy: null,
        },
        Date.now(),
      )
      return null
    } finally {
      held.release()
    }
  }
  if (op.op === 'signOut' || op.op === 'disableMember') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const identity = held.workspace.identity.workspace
      if (op.op === 'disableMember') {
        await identity.memberships.disable({ actor: { system: 'host' }, memberId: op.memberId })
        return null
      }
      const ended = await identity.core.deviceSignIns.revoke(op.signInId)
      held.workspace.signInEnded(op.signInId, ended.accountId)
      return ended
    } finally {
      held.release()
    }
  }
  const live = server.hosts.live
  if (!live) throw new Error(`this core (${[...server.roles].join(',')}) has no live host`)
  const held = await live.acquire(id, 'request')
  try {
    const { registry, data } = held.workspace
    if (op.op === 'pairingCode') {
      const owner = await data.store.users.earliestAdmin()
      if (!owner) throw new Error(`workspace ${id} has no administrator`)
      const ownerUserId = asUserId(owner.id)
      const machines = registry.modules.machines
      const generation = await machines.ownerAuthzGeneration(ownerUserId)
      return {
        code: await machines.mintPairingCode({
          ownerUserId,
          ...(generation === undefined ? {} : { ownerAuthzGeneration: generation }),
          podiumManaged: false,
        }),
      }
    }
    const { sessionId } = await registry.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/proj',
      machineId: asMachineId(op.machineId),
    })
    return { sessionId }
  } finally {
    held.release()
  }
}

function hostsOf(server: Server): CoreWorkspaceHosts {
  const live = server.hosts.live
  const liveIds = live?.loadedIds() ?? []
  return {
    data: { ...server.hosts.data.counts(), ids: [...server.hosts.data.loadedIds()] },
    live: live ? { ...live.counts(), ids: [...liveIds] } : null,
    registriesConstructed: SessionRegistry.constructed,
    recoveryPasses: Object.fromEntries(
      liveIds.map((id) => [id, live?.loaded(id)?.registry.recoveryPasses ?? 0]),
    ),
  }
}
