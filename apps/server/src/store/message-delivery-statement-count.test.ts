/**
 * Message delivery reads run a fixed number of statements, whatever the
 * number of queued messages [POD-6149, server-data rule 8], with the same
 * counts on both engines: the repository runs over the two-engine slice store.
 */

import { asSessionId, asThreadId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { type MessageStoreSlice, openMessageStoreSlice } from '../test-support/message-store-slice'
import { expectConstantStatements, type StatementPin } from '../test-support/statement-count'
import type { MessageRow } from './types'

const message = (id: string, toId: string, createdAt: string): MessageRow => ({
  id,
  threadId: asThreadId(id),
  inReplyTo: null,
  fromKind: 'agent',
  fromSession: null,
  fromIssue: null,
  toKind: 'issue',
  toId,
  kind: 'message',
  urgency: 'fyi',
  lifecycle: 'wait',
  body: id,
  expiresAt: null,
  createdAt,
  deliveryStatus: 'stored',
  deliveredAt: null,
  deliveredTo: null,
  ackedBy: null,
  hop: 0,
  clampedFrom: null,
  remindedAt: null,
  expectsResponse: false,
})

/** `size` queued messages to one issue, and one more to each of `size` other issues. */
async function fixture(size: number): Promise<MessageStoreSlice> {
  const store = await openMessageStoreSlice()
  for (let i = 0; i < size; i++) {
    const at = `2026-10-15T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`
    await store.messages.addMessage(fixtureWriteScope(), message(`busy-${i}`, 'iss_busy', at))
    await store.messages.addMessage(fixtureWriteScope(), message(`spread-${i}`, `iss_${i}`, at))
  }
  return store
}

const pin = (
  name: string,
  run: (store: MessageStoreSlice, size: number) => Promise<unknown>,
  check: (result: unknown, size: number) => void,
): StatementPin<MessageStoreSlice> => ({
  name,
  setup: fixture,
  target: (store) => store.probeTarget,
  run,
  check: (result, _store, size) => check(result, size),
  teardown: async (store) => await store.close(),
})

describe('message delivery: pinned statement counts at 5 and 200 queued messages', () => {
  it('latestPendingOperatorForSession: one read with the same timestamp tie-break at both sizes', async () => {
    const sessionId = asSessionId('sess-pending')
    await expectConstantStatements<MessageStoreSlice>(
      {
        name: 'latestPendingOperatorForSession',
        setup: async (size) => {
          const store = await openMessageStoreSlice()
          // Insert the largest id first: row order must not decide a timestamp tie.
          for (let i = size; i > 0; i--) {
            await store.messages.addMessage(fixtureWriteScope(), {
              ...message(
                `pending-${String(i).padStart(3, '0')}`,
                sessionId,
                '2026-10-15T00:00:00.000Z',
              ),
              fromKind: 'operator',
              toKind: 'session',
            })
          }
          return store
        },
        target: (store) => store.probeTarget,
        run: async (store) =>
          (await store.undrained.messages.latestPendingOperatorForSession(sessionId))?.id,
        check: (id, _store, size) => expect(id).toBe(`pending-${String(size).padStart(3, '0')}`),
        teardown: async (store) => await store.close(),
      },
      1,
    )
  })

  it('wasSpawnedFor: one indexed read whatever other messages and launches exist', async () => {
    await expectConstantStatements<MessageStoreSlice>(
      {
        name: 'wasSpawnedFor',
        setup: async (size) => {
          const store = await fixture(size)
          const launches = Array.from({ length: size }, (_, i) => {
            const input = JSON.stringify({ spawnAgent: { wakeMessageId: `busy-${i}` } })
            return sql`(${SELF_HOSTED_WORKSPACE_ID}, ${`eff_${i}`}, 'session.launch', 'session',
              ${`spawned-${i}`}, ${input}, 'pending', 1, 1)`
          })
          await store.run(sql`INSERT INTO effects
            (workspace_id, id, kind, target_kind, target_id, input_json, status, created_at, updated_at)
            VALUES ${sql.join(launches, sql`, `)}`)
          return store
        },
        target: (store) => store.probeTarget,
        run: (store) => store.undrained.messages.wasSpawnedFor('busy-0', asSessionId('spawned-0')),
        check: (found) => expect(found).toBe(true),
        teardown: async (store) => await store.close(),
      },
      1,
    )
  })

  it('waitingForPages: one keyset page of every target', async () => {
    await expectConstantStatements(
      pin(
        'waitingForPages',
        (store, size) =>
          store.undrained.messages.waitingForPages(
            [
              { kind: 'issue' as const, id: 'iss_busy' },
              ...Array.from({ length: size }, (_, i) => ({
                kind: 'issue' as const,
                id: `iss_${i}`,
              })),
            ].map((to) => ({ to })),
            500,
          ),
        (pages, size) => {
          const [busy, ...spread] = pages as MessageRow[][]
          expect(busy).toHaveLength(size)
          expect(spread.map((page) => page.length)).toEqual(Array.from({ length: size }, () => 1))
        },
      ),
      1,
    )
  })

  it('waitingTargets: one check of every target', async () => {
    await expectConstantStatements(
      pin(
        'waitingTargets',
        (store, size) =>
          store.undrained.messages.waitingTargets([
            { kind: 'issue' as const, id: 'iss_busy' },
            ...Array.from({ length: size }, (_, i) => ({ kind: 'issue' as const, id: `iss_${i}` })),
            { kind: 'session' as const, id: 'sess_nobody' },
          ]),
        (hits, size) =>
          expect(hits).toEqual([...Array.from({ length: size + 1 }, () => true), false]),
      ),
      1,
    )
  })

  it('waitingAddressPage: one keyset page of the addresses of every waiting row', async () => {
    await expectConstantStatements(
      pin(
        'waitingAddressPage',
        (store) => store.undrained.messages.waitingAddressPage({ limit: 2000 }),
        (rows, size) => expect(rows).toHaveLength(size * 2),
      ),
      1,
    )
  })

  it('waitingAddressKinds: one read, whatever waits', async () => {
    await expectConstantStatements(
      pin(
        'waitingAddressKinds',
        (store) => store.undrained.messages.waitingAddressKinds(),
        (kinds) => expect(kinds).toEqual({ session: false, issue: true }),
      ),
      1,
    )
  })

  // Every target with a waiting row gets its delivery job (POD-7917): one page read and one
  // schedule a page. Both sizes fit one page of 500 here; the schedule is recorded, not written,
  // so this counts the page read alone (the write is pinned in delivery-job.test.ts).
  it('scheduleEveryWaitingTarget: one read a page, each target scheduled once', async () => {
    await expectConstantStatements<{ store: MessageStoreSlice; scheduled: string[] }>(
      {
        name: 'scheduleEveryWaitingTarget',
        setup: async (size) => {
          const store = await fixture(size)
          const scheduled: string[] = []
          store.undrained.messages.setDeliveryJobs({
            inserted: async () => {},
            schedule: async (targets) => {
              scheduled.push(...targets.map((target) => `${target.kind}:${target.id}`))
            },
          })
          return { store, scheduled }
        },
        target: ({ store }) => store.probeTarget,
        run: async ({ store, scheduled }) => {
          const finished = await store.undrained.messages.scheduleEveryWaitingTarget()
          return { finished, scheduled: new Set(scheduled).size, calls: scheduled.length }
        },
        check: (result, _fixture, size) =>
          expect(result).toEqual({ finished: true, scheduled: size + 1, calls: size + 1 }),
        teardown: async ({ store }) => await store.close(),
      },
      1,
    )
  })
})
