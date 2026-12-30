// POD-6789: two model-table builds replace the stored-copy comparison; source queue and registry writes publish atomically. Pins measured at both fixture sizes on the agents VM.
/**
 * A WRITE TO A PARKED SESSION RUNS A FIXED NUMBER OF STATEMENTS (POD-6210).
 *
 * Since the session map holds running sessions only (POD-6160 D2g), a rename of
 * a stopped session finds it out of memory, and its lease restores it from its
 * row (`residency.ts`). The server-data bench renames sessions across the whole
 * table (1,860/min), so this is the operation that carried D2's extra reads, not
 * the daemon frames (they go to running sessions, which are resident). Pinned
 * through the real tRPC procedure, one operation (`trpc.ts` `oneOperation`), at
 * 5 and 200 parked sessions.
 *
 * 17 statements, by what they are for (18 until POD-9054 read transcript presence from the row):
 * - access: the machines and their grants for the caller's machine-use
 *   snapshot (2), the session's row (1) through the operation's session
 *   loader;
 * - the restore for the lease: the row again from the same loader (0), then its
 *   satellites, one read per table (6: offers, draft times, observation
 *   checkpoint, runtime turn state, runtime transcript presence, conversation
 *   id). The published meta carries every one of them;
 * - the write: the row upsert, the change and its latest copy (3), the
 *   projection pass's queued-input count and pending-mail count (2), the folder
 *   owner (1), the stored latest change it is compared with (1), the change
 *   log's lowest sequence (1);
 * - the publication's visibility pass reads the written row again (1).
 * Before POD-6210 the access check read the row with its own statement and the
 * lease read it a second time: 20. Until a30edff62f (POD-6283) the access check
 * also read the session's grant edges through the operation's grant loader:
 * 19. Session grants are inert now and the owner alone decides (design §4.1).
 *
 * The sync write adapter adds a net statement (POD-6350): the two
 * machine snapshot reads go away; dedup lookup/record and receipt head add three.
 * The combined expected pin is 19; it has not been remeasured in this merge.
 */

import { asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { RUNTIME_EVENT_LOG_KIND } from '../../store/events'
import { OPERATOR } from '../../test-support/capabilities'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { requestPartsOf } from '../../test-support/request-parts'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { expectConstantStatements, quietBackgroundWork } from '../../test-support/statement-count'

interface Fixture {
  store: SessionStore
  reg: SessionRegistry
  ids: SessionId[]
  call: ReturnType<typeof appRouter.createCaller>
}

const at = '2026-10-16T12:00:00.000Z'

async function fixture(size: number): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  const owner = firstAdminMemberId()
  const ids: SessionId[] = []
  await store.transact(async () => {
    for (let i = 0; i < size; i++) {
      const id = asSessionId(`parked-${String(i).padStart(4, '0')}`)
      ids.push(id)
      await seedSessionRow(store, fixtureWriteScope(), {
        id,
        ownerUserId: owner,
        agentKind: 'claude-code',
        cwd: `/w/${i}`,
        title: `Session ${i}`,
        name: null,
        originKind: 'resume',
        conversationId: `conv-${i}`,
        resumeKind: 'claude',
        resumeValue: `conv-${i}`,
        status: i % 4 === 0 ? 'hibernated' : 'exited',
        exitCode: 0,
        durableLabel: `podium-${id}`,
        createdAt: `2026-09-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        finalActivityAt: '2026-09-02T00:00:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId: store.hostMachine!.id,
        issueId: null,
        stoppedAt: '2026-09-02T00:00:00.000Z',
        spawnedBy: null,
      } as never)
    }
  })
  for (const [index, id] of ids.entries()) {
    await store.sessions.setOffer(fixtureWriteScope(), id, {
      message: 'next',
      actions: [{ label: 'Go', prompt: 'go' }],
      createdAt: at,
    })
    await store.sessions.setDraftDoc(id, {
      text: 'draft',
      updatedAt: at,
      rev: 1,
      origin: null,
      history: [],
    })
    await store.events.appendEvent({
      ts: at,
      kind: RUNTIME_EVENT_LOG_KIND,
      subject: id,
      payload: {
        t: 'item',
        item: {
          kind: 'complete',
          item: { id: `item-${index}`, role: 'assistant', text: 'hi', ts: at },
        },
        at,
        provenance: 'live',
        observerGeneration: 1,
        turnEpoch: 1,
        cursor: { segmentId: 'segment', components: { seq: index } },
      },
    })
  }
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    sessionResidency: { evictParked: true, sweepIntervalMs: 0 },
  })
  await attachHostDaemon(reg, () => {})
  await quietBackgroundWork(reg)
  const repos = reg.services.repos

  const call = appRouter.createCaller({
    ...requestPartsOf(reg),
    repos,
    capability: OPERATOR,
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, owner, 'admin'),
  })
  await settle(reg)
  return { store, reg, ids, call }
}

async function settle(reg: SessionRegistry): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.live.sessions.flushBroadcasts()
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('a write to a parked session: constant statements', () => {
  it('renames a parked session over tRPC', async () => {
    await expectConstantStatements<Fixture>(
      {
        name: 'sessions.rename (parked)',
        setup: fixture,
        target: (f) => f.store,
        run: async (f) => {
          const id = f.ids.at(-1)!
          expect(f.reg.live.sessions.sessions.has(id)).toBe(false)
          await f.call.sessions.rename({ sessionId: id, name: 'Renamed' })
          await settle(f.reg)
          return id
        },
        check: async (id, f) => {
          expect((await f.store.sessions.loadSession(id as SessionId))?.name).toBe('Renamed')
        },
        teardown: async (f) => await f.reg.dispose(),
      },
      // POD-6920: derived change capture (no build before the write; one drain after it): 34 -> 29.
      // POD-7682: the agent state is on the row; both record reads drop the runtime
      // checkpoint's turn state: 29 -> 27.
      // POD-7843: the mail re-check after a saved change is a local refresh now, outside the counted operation: 27 -> 25.
      // POD-8045: the session record reads no draft time: 25 -> 24.
      // POD-8186: a rename is one statement on the row; nothing loads the parked session: 24 -> 18.
      // POD-9054: transcript presence is the row's has_transcript, no read of its own: 18 -> 17.
      17,
    )
  })
})
