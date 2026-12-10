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
  type MutationId,
  type SessionId,
} from '@podium/model'
import { userCommandPrincipal } from '../command-principal'
import { composedLedgerOf } from '../ledger-composition'
import { SESSION_LAUNCH_KIND } from '../modules/sessions/session-launch-effect'
import type { ForWorktreeResult } from '../modules/shells/service'
import type { SessionRegistry } from '../relay'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { seedSessionRow } from './session-row-seed'

export const DOCK_WORKTREE = '/repo/.worktrees/dock-claim'
export const DOCK_MACHINE = asMachineId('dock-claim-offline')
export const DEAD_DOCK_SESSION = asSessionId('81100000-0000-4000-8000-000000000001')
const FAILED_LAUNCH = 'eff_dock-claim-failed'

export type DockSeed = 'fresh' | 'failed-launch' | 'exited'

async function person(registry: SessionRegistry) {
  const store = registry.sessionStore
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the dock claim fixture needs an administrator')
  return userCommandPrincipal(store.workspaceId, asUserId(owner.id), 'admin')
}

export async function seedDockShell(registry: SessionRegistry, state: DockSeed): Promise<void> {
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
export async function dockLaunches(registry: SessionRegistry) {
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
  registry: SessionRegistry,
  mutationId: MutationId = asMutationId(randomUUID()),
): Promise<ForWorktreeResult> {
  const reply = await registry.modules.syncWrite.submit(
    {
      mutationId,
      command: 'shells.forWorktree',
      version: 1,
      input: { worktreePath: DOCK_WORKTREE, machineId: DOCK_MACHINE },
    },
    await person(registry),
    'trpc',
  )
  if (reply.outcome !== 'applied')
    throw new Error(`the dock claim was refused: ${JSON.stringify(reply)}`)
  if (reply.replayed) throw new Error('distinct dock calls must not replay a mutation receipt')
  return reply.result as ForWorktreeResult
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
  readonly openedSessions: readonly SessionId[]
  readonly residentSessions: readonly SessionId[]
  readonly daemonLinks: readonly string[]
}

async function triggerDockClaim(registry: SessionRegistry): Promise<DockClaimAnswer> {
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

export const DOCK_SHELL_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> =
  Object.fromEntries(
    (['fresh', 'failed-launch', 'exited'] as const).map((state) => [
      `shells.claim-${state}`,
      {
        seed: async (registry: SessionRegistry) => await seedDockShell(registry, state),
        trigger: triggerDockClaim,
        count: async (registry: SessionRegistry) =>
          (await dockLaunches(registry)).filter((row) => row.target.id !== DEAD_DOCK_SESSION)
            .length,
      },
    ]),
  )
