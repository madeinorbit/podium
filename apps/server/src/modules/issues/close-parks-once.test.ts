/**
 * A CLOSE PARKS THE CLOSER'S SESSIONS ONCE (POD-8114), on the real store and the real wiring. The
 * close and its parks are one write transaction (`issue-close-once.ts` says how), so:
 *
 *  - twice: a second close in one process reads the issue closed and parks nothing;
 *  - restart: a close whose transaction fails before its commit leaves the issue open and no
 *    park; a new instance's close parks each session once, and another new one parks nothing;
 *  - a second closer: the sessions parked are the first closer's, and the row keeps its closer;
 *  - 30 sessions: one close parks every one of them once;
 *  - two workspaces in one process: each close parks its own workspace's sessions.
 *
 * The two-process check (two api processes close at the same moment) is
 * `issue-close.core-process.bun.test.ts`.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId, type IssueId, type UserId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import {
  type EffectOnceCase,
  expectEffectOnce,
  TransactionFault,
} from '../../test-support/effect-once'
import {
  type CloseFixture,
  closeSessionIds,
  freesOf,
  parksOf,
  seedCloseFixture,
  seedRunning,
  uniformParks,
} from '../../test-support/issue-close-once'
import { openTestStore } from '../../test-support/open-test-store'
import { openWorkspaceStores } from '../../test-support/workspace-stores'

const MACHINE = asMachineId('close-once-machine')
const CLOSER = asUserId('user:closer')
const SECOND = asUserId('user:second')

interface Instance {
  readonly store: SessionStore
  readonly registry: SessionRegistry
  readonly fault: TransactionFault
}

/** The two members and the machine, once per workspace store. */
async function prepare(store: SessionStore): Promise<void> {
  // One account per person across the workspaces of a database, found by its address.
  for (const [id, role, email] of [
    [CLOSER, 'admin', 'closer@example.com'],
    [SECOND, 'member', 'second@example.com'],
  ] as const)
    await memberFacts(store).create({
      id,
      displayName: id,
      email,
      role,
      createdAt: '2026-12-01T00:00:00.000Z',
      disabledAt: null,
    })
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'Close machine',
    hostname: 'close-machine',
    tokenHash: 'test-only',
    ownerUserId: CLOSER,
    // A machine that runs agents, so the issue can be placed on it.
    assignment: { server: false, agentExecution: true },
  })
}

async function open(file: string, fault: TransactionFault): Promise<Instance> {
  const store = await openTestStore(file, MACHINE)
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  return { store, registry, fault }
}

async function close({ store, registry }: Instance): Promise<void> {
  await registry.dispose()
  await store.close()
}

/** `by`'s close, in one write transaction as the request runs it; `fault` may break it. */
async function closeIssue(instance: Instance, issueId: IssueId, by: UserId): Promise<void> {
  const issues = instance.registry.services.issues
  const transact = instance.fault.wrap(instance.store.transact.bind(instance.store))
  await transact(
    async () =>
      await issues.crud.close(issues.reports.store.serverWriter, issueId, 'done', { caller: by }),
  )
}

/** A database holding the issue and `sessions` running sessions of the closer on it. */
async function closeCase(sessions: number): Promise<EffectOnceCase<Instance>> {
  const file = join(mkdtempSync(join(tmpdir(), 'podium-close-once-')), 'podium.db')
  const seeded = await open(file, new TransactionFault())
  let fixture: CloseFixture
  try {
    await prepare(seeded.store)
    fixture = await seedCloseFixture(seeded.store, seeded.registry.services.issues, {
      machineId: MACHINE,
      sessions,
      owner: CLOSER,
    })
  } finally {
    await close(seeded)
  }
  return {
    open: async (fault) => await open(file, fault),
    trigger: async (instance) => await closeIssue(instance, fixture.issueId, CLOSER),
    // -1 when the sessions' parks differ, or when the worktree got a second free command.
    count: async ({ store }) =>
      (await freesOf(store)) > 1 ? -1 : await uniformParks(store, fixture.sessionIds),
    close,
  }
}

describe('a close parks the closer’s sessions once', () => {
  it('twice in one process, after a rolled-back close, and in two new instances', async () => {
    await expectEffectOnce(async () => await closeCase(3))
  })

  it('a rolled-back close leaves the issue open and its sessions running', async () => {
    const target = await closeCase(2)
    const fault = new TransactionFault()
    const instance = await target.open(fault)
    try {
      const [first] = closeSessionIds(2)
      const issueId = (await instance.store.sessions.getSession(first!))!.issueId as IssueId
      fault.arm()
      await expect(closeIssue(instance, issueId, CLOSER)).rejects.toThrow('before the commit')
      expect((await instance.store.issues.getIssue(issueId))?.closedAt).toBeNull()
      const rows = await Promise.all(
        closeSessionIds(2).map(async (id) => await instance.store.sessions.getSession(id)),
      )
      expect(rows.map((row) => row?.status)).toEqual(['live', 'live'])
      expect(await parksOf(instance.store, closeSessionIds(2))).toEqual([0, 0])
    } finally {
      await target.close?.(instance)
    }
  })

  it('a second close by another person parks nothing more; the row keeps the first closer', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'podium-close-once-'))
    const instance = await open(join(directory, 'podium.db'), new TransactionFault())
    try {
      await prepare(instance.store)
      const fixture = await seedCloseFixture(instance.store, instance.registry.services.issues, {
        machineId: MACHINE,
        sessions: 2,
        owner: CLOSER,
      })
      // The second person's own running session on the issue: the first close leaves it.
      const [theirs] = closeSessionIds(1, 'second')
      await seedRunning(instance.store, theirs!, SECOND, fixture.issueId, { machineId: MACHINE })

      await closeIssue(instance, fixture.issueId, CLOSER)
      await closeIssue(instance, fixture.issueId, SECOND)

      expect(await parksOf(instance.store, fixture.sessionIds)).toEqual([1, 1])
      expect(await parksOf(instance.store, [theirs!])).toEqual([0])
      expect((await instance.store.sessions.getSession(theirs!))?.status).toBe('live')
      expect((await instance.store.issues.getIssue(fixture.issueId))?.closedByUserId).toBe(CLOSER)
    } finally {
      await close(instance)
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('an issue with 30 sessions: one close parks each once, and asks at most one free', async () => {
    const target = await closeCase(30)
    const instance = await target.open(new TransactionFault())
    try {
      await target.trigger(instance)
      await target.trigger(instance)
      const parks = await parksOf(instance.store, closeSessionIds(30))
      expect(parks).toEqual(Array.from({ length: 30 }, () => 1))
      expect(await freesOf(instance.store)).toBeLessThanOrEqual(1)
    } finally {
      await target.close?.(instance)
    }
  })

  it('two workspaces in one process: each close parks its own sessions, concurrently', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'podium-close-once-'))
    const stores = await openWorkspaceStores(['ws_close_a', 'ws_close_b'], {
      path: join(directory, 'store.db'),
    })
    const instances: Instance[] = []
    try {
      for (const store of stores) await prepare(store)
      for (const store of stores) {
        const registry = await SessionRegistry.create(store, undefined, {
          instanceId: 'workspace-test',
          recoveryOnly: true,
        })
        instances.push({ store, registry, fault: new TransactionFault() })
      }
      const fixtures = await Promise.all(
        instances.map(
          async (instance) =>
            await seedCloseFixture(instance.store, instance.registry.services.issues, {
              machineId: MACHINE,
              sessions: 2,
              owner: CLOSER,
            }),
        ),
      )
      await Promise.all(
        instances.map(
          async (instance, index) => await closeIssue(instance, fixtures[index]!.issueId, CLOSER),
        ),
      )
      for (const [index, instance] of instances.entries()) {
        expect(await parksOf(instance.store, fixtures[index]!.sessionIds)).toEqual([1, 1])
        const issue = await instance.store.issues.getIssue(fixtures[index]!.issueId)
        expect(issue?.closedByUserId).toBe(CLOSER)
      }
    } finally {
      for (const instance of instances) await instance.registry.dispose()
      await stores[0].close()
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
