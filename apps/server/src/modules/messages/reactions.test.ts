import { firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { composeLedger } from '../../ledger-composition'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'
import {
  applyMailMove,
  MAIL_MOVE_A,
  MAIL_MOVE_B,
  MAIL_MOVE_SESSION,
  seedMailMove,
} from '../../test-support/mail-move'
import { openTestStore } from '../../test-support/open-test-store'
import { expectReactionsSettle, scheduledReactions } from '../../test-support/reactions'
import { countStatements } from '../../test-support/statement-count'
import { effectPublication } from '../effects/published-input'
import { createJobKinds } from '../jobs/kinds'
import { MACHINE_LINK_ALLOWLIST } from '../jobs/machine-link-allowlist'
import { createReactionRegistry } from '../reactions/define'
import { serverReactions } from '../reactions/server-reactions'
import { messagesRecheckAfterMove } from './reactions'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

/** Scheduling checks run the real reaction with an available link and an empty mail sweep. */
async function settle(store: SessionStore) {
  const kinds = createJobKinds(MACHINE_LINK_ALLOWLIST)
  const kind = messagesRecheckAfterMove.jobKind
  kinds.define({
    ...kind,
    run: async (ctx) =>
      await kind.run({
        ...ctx,
        modules: {
          machines: { onlineMachineIds: () => [store.hostMachine!.id] },
          messages: { sweep: async () => {} },
        } as RegistryModules,
      }),
  })
  return await expectReactionsSettle(store, { kinds })
}

async function world(watching = true) {
  const store = await openTestStore(':memory:')
  stores.push(store)
  if (!store.hostMachine) throw new Error('fixture needs a machine')
  await store.machines.upsertMachine({
    id: store.hostMachine.id,
    name: 'Mail move machine',
    hostname: 'mail-move-test',
    tokenHash: 'mail-move-token',
    ownerUserId: firstAdminMemberId(store),
  })
  await seedMailMove(store, store.hostMachine.id)
  await store.attachChangeLog()
  composeLedger(store, {
    now: Date.now,
    effectExecutors: effectPublication([]),
    reactions: watching ? serverReactions : createReactionRegistry({ jobKinds: createJobKinds() }),
  })
  return store
}

describe('waiting mail after a move', () => {
  it('is declared once on the machine-link lane with the removal task', () => {
    expect(serverReactions.all()).toContain(messagesRecheckAfterMove)
    expect(messagesRecheckAfterMove.key).toBe('workspace')
    expect(messagesRecheckAfterMove.jobKind).toMatchObject({ lane: 'machine-link', maxItems: 1 })
    expect(MACHINE_LINK_ALLOWLIST.get(messagesRecheckAfterMove.jobKind.kind)).toBe('POD-7344')
  })

  it('keeps the sweep pending without a local link, and finishes when no machine is enrolled', async () => {
    const store = await world()
    let sweeps = 0
    const kind = messagesRecheckAfterMove.jobKind
    const modules = {
      machines: { onlineMachineIds: () => [] },
      messages: {
        sweep: async () => {
          sweeps++
        },
      },
    } as unknown as RegistryModules
    const run = async (attempt: number) =>
      await kind.run({
        kind: kind.kind,
        key: '',
        workspaceId: store.workspaceId,
        store,
        database: store.database,
        modules,
        payload: {
          recordKind: 'session',
          recordId: MAIL_MOVE_SESSION,
          seq: 1,
          op: 'upsert',
          depth: 0,
        },
        attempt,
        maxItems: 1,
        signal: new AbortController().signal,
        commit: async () => {
          throw new Error('the sweep does not write through ctx.commit')
        },
      })
    expect(await run(1)).toEqual({ again: { delayMs: 1_000 } })
    expect(await run(2)).toEqual({ again: { delayMs: 1_000 } })
    expect(await run(100)).toEqual({ again: { delayMs: 1_000 } })
    expect(sweeps).toBe(0)
    const empty = await openTestStore(':memory:', null)
    stores.push(empty)
    expect(await empty.machines.listMachines()).toEqual([])
    expect(
      await kind.run({
        kind: kind.kind,
        key: '',
        workspaceId: empty.workspaceId,
        store: empty,
        database: empty.database,
        modules,
        payload: {
          recordKind: 'session',
          recordId: MAIL_MOVE_SESSION,
          seq: 1,
          op: 'upsert',
          depth: 0,
        },
        attempt: 1,
        maxItems: 1,
        signal: new AbortController().signal,
        commit: async () => {
          throw new Error('no write needed')
        },
      }),
    ).toBe('done')
  })

  it.each(['session', 'cwd', 'worktree'] as const)('schedules from a raw %s move', async (kind) => {
    const store = await world()
    if (kind === 'cwd') {
      const row = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
      await store.sessions.upsertSession(fixtureWriteScope(), { ...row, issueId: null })
      await settle(store)
    }
    await applyMailMove(store, { kind })
    expect(await scheduledReactions(store)).toMatchObject([
      { kind: 'reaction.messages.recheck-after-move', key: '', lane: 'machine-link' },
    ])
    expect(await settle(store)).toHaveLength(1)
  })

  it('schedules on session deletion and issue deletion and restoration', async () => {
    const store = await world()
    await store.sessions.purgeSession(fixtureWriteScope(), MAIL_MOVE_SESSION)
    expect(await scheduledReactions(store)).toHaveLength(1)
    await settle(store)
    const row = (await store.issues.getIssueLive(MAIL_MOVE_A))!
    for (const deletedAt of [new Date().toISOString(), null]) {
      await store.issues.upsertIssue(fixtureWriteScope(), { ...row, deletedAt })
      expect(await scheduledReactions(store)).toHaveLength(1)
      await settle(store)
    }
  })

  it('schedules when a kill or retirement tombstones a session without moving its routing columns', async () => {
    const store = await world()
    await store.sessions.softDeleteSessions(
      fixtureWriteScope(),
      [MAIL_MOVE_SESSION],
      new Date().toISOString(),
      'standalone',
    )
    const row = await store.sessions.getSession(MAIL_MOVE_SESSION)
    expect(row).toMatchObject({ issueId: MAIL_MOVE_A, cwd: '/mail-move/a' })
    expect(row?.deletedAt).toBeTruthy()
    expect(await scheduledReactions(store)).toHaveLength(1)
    expect(await settle(store)).toHaveLength(1)
  })

  it('a rename, agent state change and unchanged routing schedule nothing', async () => {
    const store = await world()
    const row = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
    await store.sessions.upsertSession(fixtureWriteScope(), {
      ...row,
      title: 'Renamed',
      agentState: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
    })
    const issue = (await store.issues.getIssueLive(MAIL_MOVE_A))!
    await store.issues.upsertIssue(fixtureWriteScope(), { ...issue, title: 'Renamed issue' })
    expect(await scheduledReactions(store)).toEqual([])
  })

  it('a rollback rolls the pending sweep back with the move', async () => {
    const store = await world()
    await expect(
      store.transact(async () => {
        await applyMailMove(store, { kind: 'session' })
        expect(await scheduledReactions(store)).toHaveLength(1)
        throw new Error('roll back move')
      }),
    ).rejects.toThrow('roll back move')
    expect(await scheduledReactions(store)).toEqual([])
    expect((await store.sessions.getSession(MAIL_MOVE_SESSION))?.issueId).toBe(MAIL_MOVE_A)
  })

  it('a burst of 50 session and worktree moves leaves one pending workspace row', async () => {
    const store = await world()
    for (let i = 0; i < 50; i++) {
      const session = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
      await store.sessions.upsertSession(fixtureWriteScope(), {
        ...session,
        issueId: i % 2 === 0 ? MAIL_MOVE_B : MAIL_MOVE_A,
      })
      const issue = (await store.issues.getIssueLive(MAIL_MOVE_A))!
      await store.issues.upsertIssue(fixtureWriteScope(), {
        ...issue,
        worktreePath: `/mail-move/moved-${i}`,
      })
    }
    expect(await scheduledReactions(store)).toHaveLength(1)
    expect(await settle(store)).toHaveLength(1)
  })

  it.each([
    'session',
    'cwd',
    'worktree',
    'rename',
  ] as const)('adds only the scheduling statement for %s writes', async (kind) => {
    const counts: number[] = []
    for (const watching of [false, true]) {
      const store = await world(watching)
      const row = (await store.sessions.getSession(MAIL_MOVE_SESSION))!
      const issue = (await store.issues.getIssueLive(MAIL_MOVE_A))!
      const measured = await countStatements(store, async () => {
        if (kind === 'worktree') {
          await store.issues.upsertIssue(fixtureWriteScope(), {
            ...issue,
            worktreePath: '/mail-move/cost',
          })
        } else {
          await store.sessions.upsertSession(fixtureWriteScope(), {
            ...row,
            ...(kind === 'rename' ? { title: 'Rename only' } : {}),
            ...(kind === 'session' ? { issueId: MAIL_MOVE_B } : {}),
            ...(kind === 'cwd' ? { cwd: '/mail-move/cost' } : {}),
          })
        }
      })
      counts.push(measured.statements)
    }
    expect(counts[1]).toBe(counts[0]! + (kind === 'rename' ? 0 : 1))
  })
})
