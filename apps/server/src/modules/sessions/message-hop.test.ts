/** The hop row ends in the same transaction as the agent's non-replayed idle edge. */
import { asMachineId, asSessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { applySessionAgentState } from '../../test-support/machine-reports'
import {
  countHopStatements,
  HOP_AT,
  HOP_IDLE,
  HOP_SESSION,
  HOP_WORKING,
  hopWriter,
  runHopSession,
  seedMessageHop,
} from '../../test-support/message-hop'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { expectConstantStatements, quietBackgroundWork } from '../../test-support/statement-count'

const MACHINE = asMachineId('message-hop-machine')

async function fixture() {
  const store = await openTestStore(':memory:', MACHINE)
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await quietBackgroundWork(registry)
  await seedMessageHop(store, MACHINE)
  await runHopSession(store)
  await store.messages.setTurnHop(HOP_SESSION, 2, HOP_AT)
  return {
    store,
    registry,
    close: async () => {
      await registry.dispose()
      await store.close()
    },
  }
}

describe('the state report ends a message-triggered turn', () => {
  it('rolls back the idle state and the hop delete together, then commits both', async () => {
    const f = await fixture()
    const reports = f.registry.modules.sessions.machineReports
    try {
      await expect(
        reports.hold(
          [HOP_SESSION],
          [HOP_SESSION],
          () =>
            f.store.transact(async () => {
              await reports.agentState(MACHINE, { sessionId: HOP_SESSION, state: HOP_IDLE })
              expect((await f.store.sessions.loadSession(HOP_SESSION))?.agentState?.phase).toBe(
                'idle',
              )
              expect(await f.store.messages.turnHopOf(HOP_SESSION)).toBeUndefined()
              throw new Error('roll back report batch')
            }),
          async () => {},
        ),
      ).rejects.toThrow('roll back report batch')
      expect((await f.store.sessions.loadSession(HOP_SESSION))?.agentState).toEqual(HOP_WORKING)
      expect(await f.store.messages.turnHopOf(HOP_SESSION)).toBe(2)
      // The real report batch repairs rolled-back live drafts before a retry.
      reports.freshen([HOP_SESSION])
      await applySessionAgentState(f.registry, MACHINE, { sessionId: HOP_SESSION, state: HOP_IDLE })
      expect((await f.store.sessions.loadSession(HOP_SESSION))?.agentState?.phase).toBe('idle')
      expect(await f.store.messages.turnHopOf(HOP_SESSION)).toBeUndefined()
    } finally {
      await f.close()
    }
  })

  for (const kind of [
    'idle',
    'working',
    'needs_user',
    'replayed',
    'same',
    'already-idle',
    'stopped',
  ] as const) {
    it(`${kind} report: pinned hop deletes at 5 and 200 rows`, async () => {
      await expectConstantStatements(
        {
          name: `${kind} report hop delete`,
          setup: async (size) => {
            const f = await fixture()
            for (let i = 0; i < size; i++)
              await f.store.messages.setTurnHop(asSessionId(`other-${i}`), i, HOP_AT)
            if (kind === 'already-idle') {
              await applySessionAgentState(f.registry, MACHINE, {
                sessionId: HOP_SESSION,
                state: HOP_IDLE,
              })
              await f.store.messages.setTurnHop(HOP_SESSION, 2, HOP_AT)
            }
            if (kind === 'stopped') {
              const row = await f.store.sessions.loadSession(HOP_SESSION)
              if (!row) throw new Error('hop session is missing')
              await hopWriter(f.store).commit({
                write: async (scope) =>
                  await seedSessionRow(f.store, scope, { ...row, status: 'hibernated' }),
              })
            }
            return f
          },
          target: (f) => f.store,
          count: async (f, run) => {
            const tally = await countHopStatements(f.store, run)
            for (const sql of tally.byQuery.keys())
              expect(sql).toMatch(/^delete .* where .*workspace_id.*session_id/is)
            return tally
          },
          run: async (f) =>
            await applySessionAgentState(f.registry, MACHINE, {
              sessionId: HOP_SESSION,
              state:
                kind === 'same'
                  ? HOP_WORKING
                  : {
                      ...HOP_IDLE,
                      since: '2026-12-01T00:02:00.000Z',
                      phase: kind === 'working' || kind === 'needs_user' ? kind : 'idle',
                    },
              ...(kind === 'replayed' ? { replayed: true } : {}),
            }),
          check: async (_result, f) =>
            expect(await f.store.messages.turnHopOf(HOP_SESSION)).toBe(
              kind === 'idle' ? undefined : 2,
            ),
          teardown: async (f) => await f.close(),
        },
        kind === 'idle' ? 1 : 0,
      )
    })
  }

  it('removing the session deletes its hop row', async () => {
    const f = await fixture()
    try {
      vi.spyOn(f.registry.modules.rpc, 'runtimeLifecycle').mockImplementation(async (input) => ({
        sessionId: input.sessionId,
        result: { ok: true, retirement: 'confirmed' },
      }))
      await f.registry.modules.sessions.killSession(hopWriter(f.store), { sessionId: HOP_SESSION })
      expect((await f.store.sessions.loadSession(HOP_SESSION))?.deletedAt).toBeTruthy()
      expect(await f.store.messages.turnHopOf(HOP_SESSION)).toBeUndefined()
    } finally {
      await f.close()
    }
  })
})
