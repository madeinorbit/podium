/**
 * Dock claims through the real sync-write entry and its workspace transaction (POD-8110).
 * Each call carries a different mutation id: receipt replay must not hide a second claim.
 * The requested machine is offline, so its launch stays active without delaying a create.
 */
import { randomUUID } from 'node:crypto'
import {
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  type MachineId,
  type MutationId,
  type SessionId,
} from '@podium/model'
import { MutationLedger } from '@podium/sync'
import { userCommandPrincipal } from '../command-principal'
import { composedLedgerOf, composeWorkspaceLedger } from '../ledger-composition'
import { SESSION_LAUNCH_KIND } from '../modules/sessions/session-launch-effect'
import { DockShellService, type ForWorktreeResult } from '../modules/shells/service'
import { registerShellCommands } from '../modules/shells/sync-write'
import { SyncWriteEntry } from '../modules/sync-write/entry'
import { SyncWriteRegistry } from '../modules/sync-write/registry'
import type { RegistryModules, SessionRegistry } from '../relay'
import type { SessionStore } from '../store'
import { spanOpen } from '../store/executor/executor'
import type { TransactionFault } from './effect-once'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { seedSessionRow } from './session-row-seed'

export const DOCK_WORKTREE = '/repo/.worktrees/dock-claim'
export const DOCK_MACHINE = asMachineId('dock-claim-offline')
export const DEAD_DOCK_SESSION = asSessionId('81100000-0000-4000-8000-000000000001')
const FAILED_LAUNCH = 'eff_dock-claim-failed'

export type DockSeed = 'fresh' | 'failed-launch' | 'exited'

type DockStore = Pick<SessionRegistry, 'sessionStore'>
type DockEntry = DockStore & { modules: Pick<RegistryModules, 'syncWrite'> }

async function person(registry: DockStore) {
  const store = registry.sessionStore
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the dock claim fixture needs an administrator')
  return userCommandPrincipal(store.workspaceId, asUserId(owner.id), 'admin')
}

export async function seedDockShell(registry: DockStore, state: DockSeed): Promise<void> {
  const store = registry.sessionStore
  const principal = await person(registry)
  const owner = principal.user
  await store.machines.upsertMachine({
    id: DOCK_MACHINE,
    name: 'Offline shell machine',
    hostname: 'shell-machine',
    tokenHash: 'test-only',
    ownerUserId: owner,
    assignment: { server: false, agentExecution: true },
  })
  if (state === 'fresh') return
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('the dock claim fixture needs the writing composition')
  await composition.writes.system('boot.reconcile').commit({
    write: async (scope) => {
      await store.dockShells.set(owner, DOCK_WORKTREE, DEAD_DOCK_SESSION, new Date().toISOString())
      if (state === 'failed-launch') {
        await store.effects.insert(
          scope,
          {
            id: FAILED_LAUNCH,
            kind: SESSION_LAUNCH_KIND,
            target: { kind: 'session', id: DEAD_DOCK_SESSION },
            input: { agentKind: 'shell', cwd: DOCK_WORKTREE, machineId: DOCK_MACHINE },
            deadlineAt: undefined,
            createdBy: owner,
          },
          Date.now(),
        )
        await store.effects.claim(scope, FAILED_LAUNCH, Date.now())
        const ended = await store.effects.settle(
          scope,
          FAILED_LAUNCH,
          'failed',
          {
            error: { code: 'launch-failed', message: 'the shell did not start' },
          },
          Date.now(),
        )
        if (!ended) throw new Error('the failed launch fixture did not settle')
      } else {
        await seedSessionRow(store, scope, {
          id: DEAD_DOCK_SESSION,
          ownerUserId: owner,
          agentKind: 'shell',
          cwd: DOCK_WORKTREE,
          title: 'Exited dock shell',
          name: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'exited',
          exitCode: 0,
          durableLabel: 'podium-dock-claim',
          createdAt: '2026-12-01T00:00:00.000Z',
          lastActiveAt: '2026-12-01T00:00:00.000Z',
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
          archived: false,
          workState: null,
          machineId: DOCK_MACHINE,
        })
      }
    },
  })
}

/** All launches for this worktree, including an old failed launch and orphan targets. */
export async function dockLaunches(registry: DockStore) {
  const found = []
  for await (const page of registry.sessionStore.effects.livePages()) {
    for (const row of page) {
      if (row.kind === SESSION_LAUNCH_KIND && (row.input as { cwd?: string }).cwd === DOCK_WORKTREE)
        found.push(row)
    }
  }
  return found
}

export async function submitDockShell(
  registry: DockEntry,
  mutationId: MutationId = asMutationId(randomUUID()),
  options: { machineId?: MachineId } = { machineId: DOCK_MACHINE },
): Promise<ForWorktreeResult> {
  const reply = await registry.modules.syncWrite.submit(
    {
      mutationId,
      command: 'shells.forWorktree',
      version: 1,
      input: { worktreePath: DOCK_WORKTREE, ...options },
    },
    await person(registry),
    'trpc',
  )
  if (reply.outcome !== 'applied')
    throw new Error(`the dock claim was refused: ${JSON.stringify(reply)}`)
  if (reply.replayed) throw new Error('distinct dock calls must not replay a mutation receipt')
  return reply.result as ForWorktreeResult
}

/**
 * Test-only data composition: the real command, entry, ledger, service and repositories.
 * Production still wires this command in the live composition. This fixture proves the
 * database claim without treating that missing API route or resident archiving as converted.
 * The optional archive port is deliberately absent; the live-path regression stays in
 * claim.test.ts. No Session or daemon service can be reached through these modules.
 */
export async function composeDockClaimData(
  store: SessionStore,
  fault?: Pick<TransactionFault, 'wrap'>,
) {
  await store.attachChangeLog()
  const composition =
    composedLedgerOf(store) ?? composeWorkspaceLedger(store, { now: Date.now }).ledger
  const transact = async <T>(fn: () => Promise<T>) => await store.transact(fn)
  const dockShells = new DockShellService({
    dockShells: store.dockShells,
    sessions: {
      sessionById: async (sessionId) => {
        const row = await store.sessions.getSession(sessionId)
        if (row && !row.deletedAt)
          return { sessionId, agentKind: row.agentKind, archived: row.archived, status: row.status }
        const launch = await store.effects.newestOnTarget(
          SESSION_LAUNCH_KIND,
          { kind: 'session', id: sessionId },
          'active',
        )
        return launch === undefined
          ? undefined
          : { sessionId, agentKind: 'shell', archived: false, status: 'starting' }
      },
      createShell: async ({ writer, sessionId, cwd, ownerUserId, machineId, actor }) => {
        await writer.commit({
          write: async (scope) =>
            await store.effects.insert(
              scope,
              {
                id: `eff_${randomUUID()}`,
                kind: SESSION_LAUNCH_KIND,
                target: { kind: 'session', id: sessionId },
                input: { agentKind: 'shell', cwd, machineId: machineId ?? DOCK_MACHINE },
                deadlineAt: undefined,
                createdBy: ownerUserId,
                actor: actor ?? ownerUserId,
              },
              Date.now(),
            ),
        })
        return { sessionId }
      },
    },
  })
  const liveModuleAccesses: string[] = []
  const modules = new Proxy(
    { dockShells },
    {
      get(target, key) {
        if (key === 'dockShells') return target.dockShells
        liveModuleAccesses.push(String(key))
        throw new Error(`the dock claim data fixture cannot use ${String(key)}`)
      },
    },
  ) as RegistryModules
  const registry = new SyncWriteRegistry()
  registerShellCommands(registry, {
    modules: () => modules,
    roleOf: (user) => store.users.roleOf(user),
  })
  const syncWrite = new SyncWriteEntry({
    workspaceId: store.workspaceId,
    registry,
    mutations: new MutationLedger(store.sync, Date.now, async (fn) => await store.transact(fn)),
    legacyFallback: () => undefined,
    unitOfWork: fault ? fault.wrap(transact) : transact,
    afterCommit: (step, label) => store.effect(step, label),
    spanOpen,
    writer: (id) => composition.writes.sync(id),
    receipt: async () => ({
      feedId: 'dock-claim-fixture',
      epoch: 'dock-claim-fixture',
      seq: await composition.ledger.cursor(),
    }),
  })
  return { sessionStore: store, modules: { syncWrite }, liveModuleAccesses }
}

/** Capture attempts as well as retained objects: even a session evicted before reply counts. */
export function watchDockResidency(registry: SessionRegistry) {
  const residency = registry.modules.sessions.residency
  const prior = residency.withSession
  const original = prior.bind(residency)
  const opened: SessionId[] = []
  residency.withSession = (sessionId, reason, run) => {
    opened.push(sessionId)
    return original(sessionId, reason, run)
  }
  return {
    opened,
    restore: () => {
      residency.withSession = prior
    },
  }
}

export interface DockClaimAnswer {
  readonly result: ForWorktreeResult
  readonly mapping: Record<string, SessionId>
  readonly launches: readonly SessionId[]
  readonly activeLaunch: boolean
  readonly liveModuleAccesses: readonly string[]
}

async function triggerDockClaim(registry: SessionRegistry) {
  const watch = watchDockResidency(registry)
  try {
    const result = await submitDockShell(registry)
    const principal = await person(registry)
    return {
      result,
      mapping: await registry.sessionStore.dockShells.listForUser(principal.user),
      launches: (await dockLaunches(registry)).map((row) => row.target.id as SessionId),
      activeLaunch:
        (await registry.sessionStore.effects.newestOnTarget(
          SESSION_LAUNCH_KIND,
          { kind: 'session', id: result.sessionId },
          'active',
        )) !== undefined,
      openedSessions: watch.opened,
      residentSessions: [...registry.modules.sessions.sessions.keys()],
      daemonLinks: registry.modules.machines.onlineMachineIds(),
    }
  } finally {
    watch.restore()
  }
}

async function dockClaimAnswer(
  registry: DockStore,
  result: ForWorktreeResult,
  liveModuleAccesses: readonly string[],
): Promise<DockClaimAnswer> {
  const principal = await person(registry)
  return {
    result,
    mapping: await registry.sessionStore.dockShells.listForUser(principal.user),
    launches: (await dockLaunches(registry)).map((row) => row.target.id as SessionId),
    activeLaunch:
      (await registry.sessionStore.effects.newestOnTarget(
        SESSION_LAUNCH_KIND,
        { kind: 'session', id: result.sessionId },
        'active',
      )) !== undefined,
    liveModuleAccesses,
  }
}

export const DOCK_SHELL_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> =
  Object.fromEntries(
    (['fresh', 'failed-launch', 'exited'] as const).map((state) => [
      `shells.claim-${state}`,
      {
        data: {
          seed: async (store: SessionStore) => await seedDockShell({ sessionStore: store }, state),
          trigger: async (store: SessionStore) => {
            const data = await composeDockClaimData(store)
            // No named machine: target authorization needs only the member's role.
            const result = await submitDockShell(data, undefined, {})
            return await dockClaimAnswer(data, result, data.liveModuleAccesses)
          },
          count: async (store: SessionStore) =>
            (await dockLaunches({ sessionStore: store })).filter(
              (row) => row.target.id !== DEAD_DOCK_SESSION,
            ).length,
        },
        seed: async (registry: SessionRegistry) => await seedDockShell(registry, state),
        trigger: triggerDockClaim,
        count: async (registry: SessionRegistry) =>
          (await dockLaunches(registry)).filter((row) => row.target.id !== DEAD_DOCK_SESSION)
            .length,
      },
    ]),
  )
