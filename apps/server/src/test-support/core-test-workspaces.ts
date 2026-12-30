/**
 * WORKSPACES LOADED ON DEMAND IN A CORE TEST PROCESS (POD-8102). A Core started with
 * `PODIUM_CORE_TEST_WORKSPACES` provisions those workspaces before it starts, holds none of them
 * and loads each on its first use, as a hosted process does. These operations act on one named
 * workspace through the process's hosts: each takes a hold for its own run and releases it, so
 * the workspace stays loaded only for the idle time afterwards
 * (`PODIUM_CORE_TEST_IDLE_DROP_MS`).
 */

import { appendFileSync } from 'node:fs'
import { joinKey, keySegment } from '@podium/blob-store'
import { asMachineId, asSessionId, asUserId, asWorkspaceId } from '@podium/model'
import { logDir } from '@podium/runtime/run-registry'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import type { DataEventMap } from '../data-events'
import { SessionRegistry } from '../live/relay'
import { jobKinds } from '../modules/jobs/kinds'
import { scheduleJob } from '../modules/jobs/schedule'
import { createMachineCommand, getMachineCommand } from '../modules/machine-commands/commands'
import { SessionToolTokens } from '../modules/sessions/session-tool-tokens'
import type { startServer } from '../server'
import { afterCommit, postCommit } from '../store/executor/executor'
import { runAssistantOp } from './core-test-assistants'
import { coreLogRecords } from './core-test-log-records'
import {
  CORE_SHARED_IDENTITY_ENV,
  type CoreWorkspaceHosts,
  type CoreWorkspaceOp,
  onDemandWorkspaces,
} from './core-test-on-demand'
import { corePluginTrace } from './core-test-plugin'
import { seedSessionRow } from './session-row-seed'
import { storeSql } from './store-sql'
import { cookieOf } from './test-identity'

type Server = Awaited<ReturnType<typeof startServer>>

const dropped: { host: 'data' | 'live'; id: string; reason: string }[] = []
const authLogins: (DataEventMap['auth.login'] & { workspaceId: string })[] = []

const running = new Set<unknown>()
/**
 * Count the intervals this process sets and clears, from now on (acceptance 6: a failed load
 * leaves none running). Call once, before the server starts.
 */
export function countIntervals(): void {
  const set = globalThis.setInterval
  const clear = globalThis.clearInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = set(...args)
    running.add(timer)
    return timer
  }) as typeof setInterval
  globalThis.clearInterval = ((timer?: Parameters<typeof clearInterval>[0]) => {
    running.delete(timer)
    clear(timer)
  }) as typeof clearInterval
}

let loopStallMs: number | null = null
/**
 * Measure the longest event-loop stall of this process from now on (POD-8180): a timer due every
 * 100 ms, and how late each one fires.
 */
export function measureLoopStalls(): void {
  loopStallMs = 0
  const every = 100
  let due = Date.now() + every
  const tick = () => {
    const now = Date.now()
    loopStallMs = Math.max(loopStallMs ?? 0, now - due)
    due = now + every
    setTimeout(tick, every).unref?.()
  }
  setTimeout(tick, every).unref?.()
}

let hydrateFaults = 0
/** The live loads of `workspaceId` fail at the end of `hydrate`, `count` times (acceptance 6). */
export function failHydrate(workspaceId: string, count: number): void {
  let left = count
  SessionRegistry.hydrateFaultForTests = (id) => {
    if (id !== workspaceId || left <= 0) return undefined
    left -= 1
    hydrateFaults += 1
    return new Error('core test: this load fails at the end of hydrate')
  }
}

/**
 * Record every drop and drain of the process's hosts, for the `hosts` op, and, with a sequence
 * file, each live composition's close steps in the order they ran. Call once, at start.
 */
export function watchHostDrops(server: Server, sequenceFile?: string): void {
  server.hosts.data.onLoaded((data) => {
    data.events.on('auth.login', (event) => {
      authLogins.push({ ...event, workspaceId: data.id })
    })
  })
  server.hosts.data.onDropped((id, reason) => dropped.push({ host: 'data', id, reason }))
  server.hosts.live?.onDropped((id, reason) => dropped.push({ host: 'live', id, reason }))
  if (!sequenceFile) return
  const note = (step: string, id: string, passes?: number) =>
    appendFileSync(
      sequenceFile,
      `${Date.now()} ${step} ${id}${passes === undefined ? '' : ` ${passes}`}\n`,
    )
  server.hosts.live?.onLoaded((composition) => {
    const id = composition.data.id
    note('load', id)
    const close = composition.close.bind(composition)
    const endSockets = composition.endSockets.bind(composition)
    const passes = () => composition.registry.recoveryPasses
    Object.assign(composition, {
      close: async () => {
        note('close-start', id, passes())
        try {
          await close()
        } finally {
          note('close-end', id, passes())
        }
      },
      endSockets: (reason: Parameters<typeof endSockets>[0]) => {
        note('end-sockets', id)
        endSockets(reason)
      },
    })
  })
}

export async function runWorkspaceOp(server: Server, op: CoreWorkspaceOp): Promise<unknown> {
  if (op.op === 'hosts') return hostsOf(server)
  if (op.op === 'authLogins') return authLogins
  if (op.op === 'pluginTrace') return corePluginTrace(server)
  if (op.op === 'logRecords') return coreLogRecords(op.msgs)
  if (op.op === 'logDir') return logDir()
  const id = asWorkspaceId(op.workspaceId)
  if (op.op === 'assistantConnect' || op.op === 'assistantRevoke') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      return await runAssistantOp(held.workspace, id, op)
    } finally {
      held.release()
    }
  }
  if (op.op === 'seedSession') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const { store } = held.workspace
      const owner = op.ownerUserId ?? (await store.users.earliestAdmin())?.id
      if (!owner) throw new Error('Core fixture workspace has no administrator')
      await seedSessionRow(store, fixtureWriteScope(), {
        id: asSessionId(op.sessionId),
        ownerUserId: asUserId(owner),
        agentKind: 'shell',
        cwd: '/core-test',
        title: op.title,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'exited',
        exitCode: 0,
        durableLabel: `podium-${op.sessionId}`,
        createdAt: '2026-12-01T00:00:00.000Z',
        finalActivityAt: '2026-12-01T00:00:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: asMachineId(op.machineId),
      })
      return null
    } finally {
      held.release()
    }
  }
  if (op.op === 'seedArtifact') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      await held.workspace.files.put(
        joinKey('artifacts', op.issueId, op.artifactId, ...op.path.split('/').map(keySegment)),
        new TextEncoder().encode(op.text),
      )
      return null
    } finally {
      held.release()
    }
  }
  if (op.op === 'toolToken') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      return await new SessionToolTokens(held.workspace.store).tokenFor(asSessionId(op.sessionId))
    } finally {
      held.release()
    }
  }
  if (op.op === 'clientRoles') {
    return [...(server.hosts.live?.loaded(id)?.registry.clientGateway.registry.values() ?? [])].map(
      (conn) => ({ memberId: conn.principal.user, role: conn.principal.role }),
    )
  }
  if (op.op === 'renewalSignIn') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const issued = await held.workspace.identity.workspace.core.deviceSignIns.create(
        op.accountId,
        { kind: 'browser' },
        'cookie',
        { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
        { expiresAt: new Date(Date.now() + 28 * 24 * 60 * 60 * 1000), fixed: false },
      )
      return { cookie: cookieOf(issued), signInId: issued.deviceSignInId }
    } finally {
      held.release()
    }
  }
  if (op.op === 'scheduleJob') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const database = held.workspace.store.database
      if (op.unknown === true) {
        await database.jobs.schedule({
          workspace: id,
          kind: op.kind,
          key: op.key,
          lane: 'worker',
          delayMs: 0,
          payloadJson: null,
        })
        return null
      }
      const kind = jobKinds.get(op.kind)
      if (!kind) throw new Error(`unknown job kind ${op.kind}`)
      return await scheduleJob(database, kind, {
        workspaceId: id,
        key: op.key,
        payload: op.payload,
      })
    } finally {
      held.release()
    }
  }
  if (op.op === 'member') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const identity = held.workspace.identity.workspace
      const sharedAccounts = process.env[CORE_SHARED_IDENTITY_ENV] === '1'
      // A placeholder address on the reserved example domain; nothing is mailed in a test.
      const email = `${op.name}@example.com`
      let accountId = op.accountId
      if (sharedAccounts && accountId === undefined) {
        // A hosted account must have proved its address before accepting an
        // invitation. Seed that fact explicitly, without changing production rules.
        const created = await identity.core.accounts.create({
          name: op.name,
          email,
          password: 'core-test-password',
        })
        accountId = created.id
        // The identity package's Postgres schema calls this table `user`;
        // SQLite uses `identity_user`. This is the shared core's global account.
        const accountTable = sql.identifier(
          held.workspace.store.identityDatabase().dialect === 'pg' ? 'user' : 'identity_user',
        )
        await storeSql(held.workspace.store).run(
          sql`UPDATE ${accountTable} SET email_verified = true WHERE id = ${accountId}`,
        )
        if (!(await identity.core.accounts.isEmailVerified(accountId)))
          throw new Error('the shared account fixture must be verified')
      }
      const account =
        accountId === undefined
          ? { kind: 'new' as const, name: op.name, email, password: 'core-test-password' }
          : { kind: 'existing' as const, accountId }
      const invitation =
        op.memberId === undefined
          ? (
              await identity.memberships.invite({
                actor: { system: 'host' },
                role: op.role,
                email,
              })
            ).invitation
          : undefined
      const accepted = invitation
        ? await identity.memberships.accept({
            token: invitation.token,
            account,
          })
        : await identity.memberships
            .adopt({
              by: 'organisation',
              memberId: op.memberId,
              role: 'admin',
              status: 'active',
              account,
            })
            .then((member) => {
              if (!member.account) throw new Error('an adopted active member needs an account')
              return { memberId: member.memberId, accountId: member.account.id }
            })
      if (sharedAccounts) await identity.catchUp()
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
    op.op === 'linkRow' ||
    op.op === 'liveHolder' ||
    op.op === 'takeLive' ||
    op.op === 'availability' ||
    op.op === 'replayDetach' ||
    op.op === 'peekPairingCode' ||
    op.op === 'sealSecret'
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
      if (op.op === 'peekPairingCode')
        return (await store.machinePairingCodes.peek(op.code, Date.now())) !== undefined
      if (op.op === 'sealSecret') {
        await store.vault.seal(
          { credentialId: 'core-test', type: 'core-test', version: 1 },
          Buffer.from('core-test'),
        )
        return null
      }
      if (op.op === 'getEffect') return (await store.effects.get(op.effectId)) ?? null
      if (op.op === 'linkRow')
        return (await store.machineLinks.of(asMachineId(op.machineId))) ?? null
      if (op.op === 'liveHolder') return (await store.liveHolder.read()) ?? null
      if (op.op === 'takeLive') {
        const seen = (await store.liveHolder.read())?.holder ?? null
        return (await store.liveHolder.take(op.holder, op.address, seen)) ?? null
      }
      if (op.op === 'availability')
        return (await store.machines.getMachine(op.machineId))?.availability ?? null
      if (op.op === 'replayDetach') {
        await store.machines.setAvailability(
          op.machineId,
          { epoch: op.epoch, server: false, daemon: false, supervisor: false },
          { onlyInEpoch: op.epoch },
        )
        return (await store.machines.getMachine(op.machineId))?.availability ?? null
      }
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
  if (op.op === 'jobRow') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const { store } = held.workspace
      return (await store.database.jobs.get(store.workspaceId, op.kind, op.key)) ?? null
    } finally {
      held.release()
    }
  }
  if (op.op === 'drain') {
    await server.hosts.live?.drain(id, 'moved')
    await server.hosts.data.drain(id, 'moved')
    return null
  }
  if (op.op === 'slowAfterCommit') {
    const held = await server.hosts.data.acquire(id, 'request')
    const { store } = held.workspace
    let report: (outcome: string) => void = () => undefined
    const reported = new Promise<string>((resolve) => {
      report = resolve
    })
    try {
      await store.transact(async () => {
        await store.effects.insert(
          fixtureWriteScope(),
          {
            id: `eff_after_${crypto.randomUUID()}`,
            kind: 'machine.scan',
            target: { kind: 'machine', id: 'mac_core_test_after' },
            input: { deep: false },
            deadlineAt: undefined,
            createdBy: null,
          },
          Date.now(),
        )
        afterCommit(async () => {
          await new Promise((resolve) => setTimeout(resolve, op.ms))
          try {
            await store.effects.get('eff_core_test_absent')
            report('read')
          } catch (error) {
            report(`failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }, 'core-test-slow')
      })
    } finally {
      held.release()
    }
    return await reported
  }
  if (op.op === 'holdWrite') {
    const held = await server.hosts.data.acquire(id, 'request')
    const { store } = held.workspace
    let wrote: () => void = () => undefined
    const written = new Promise<void>((resolve) => {
      wrote = resolve
    })
    const transaction = store
      .transact(async () => {
        await store.effects.insert(
          fixtureWriteScope(),
          {
            id: `eff_hold_${crypto.randomUUID()}`,
            kind: 'machine.scan',
            target: { kind: 'machine', id: 'mac_core_test_hold' },
            input: { deep: false },
            deadlineAt: undefined,
            createdBy: null,
          },
          Date.now(),
        )
        wrote()
        await new Promise((resolve) => setTimeout(resolve, op.ms))
      })
      .finally(() => held.release())
    transaction.catch(() => undefined)
    await Promise.race([written, transaction])
    return 'holding'
  }
  if (op.op === 'failCommit') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      return await held.workspace.store
        .transact(() => {
          postCommit().applyCommit(() => {
            throw new Error('core test: this commit application fails')
          }, 'core-test')
        })
        .then(
          () => 'applied',
          (error: unknown) => (error instanceof Error ? error.name : String(error)),
        )
    } finally {
      held.release()
    }
  }
  if (op.op === 'signOut' || op.op === 'disableMember' || op.op === 'removeMember') {
    const held = await server.hosts.data.acquire(id, 'request')
    try {
      const identity = held.workspace.identity.workspace
      if (op.op === 'disableMember' || op.op === 'removeMember') {
        const input = { actor: { system: 'host' as const }, memberId: op.memberId }
        if (op.op === 'removeMember') await identity.memberships.remove(input)
        else await identity.memberships.disable(input)
        if (process.env[CORE_SHARED_IDENTITY_ENV] === '1') await identity.catchUp()
        return null
      }
      const ended = await identity.core.deviceSignIns.revoke(op.signInId)
      await held.workspace.signInEnded(op.signInId, ended.accountId)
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
      const machines = registry.live.machines
      const generation = await machines.ownerAuthzGeneration(ownerUserId)
      return {
        code: await machines.mintPairingCode({
          ownerUserId,
          ...(generation === undefined ? {} : { ownerAuthzGeneration: generation }),
          podiumManaged: false,
        }),
      }
    }
    const { sessionId } = await registry.live.sessions.createSession({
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
    dropped: [...dropped],
    stores: server.database.workspaceDiagnostics.stores,
    wakeUpSubscribers: Object.fromEntries(
      (onDemandWorkspaces(process.env) ?? []).map((id) => [
        id,
        server.database.wakeUps.subscriberCount(asWorkspaceId(id)),
      ]),
    ),
    intervals: running.size,
    hydrateFaults,
    loopStallMs,
  }
}
