/**
 * A DEVICE'S OWN MESSAGES, BY ID (POD-4811).
 *
 * The catch-up read beside the feed answers, in one request:
 *   1. each record exactly as the feed would carry it — including one the feed
 *      has long let go (confirmed and pushed out of its session's window), and
 *      one whose notice its sender dismissed, which says so;
 *   2. only to the feed's own readers: the sender and the target session's
 *      owner; anyone else, and an id with no row, gets nothing back — the same
 *      nothing;
 *   3. only to a person: an agent has no feed of chat records to catch up on.
 */

import {
  actorAgent,
  actorUser,
  asAgentIdentityId,
  asSessionId,
  asThreadId,
  asUserId,
  type Capability,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import type { MessageRow, SessionRow } from '../../store/types'
import { openTestStore } from '../../test-support/open-test-store'
import { mailHarness } from '../messages/characterization-support'
import { readMessageRecords } from './records'

const S1 = asSessionId('ses_one')
const ALICE = asUserId('usr_alice')
const BOB = asUserId('usr_bob')
const CAROL = asUserId('usr_carol')

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

let clock = 0
function chat(id: string, over: Partial<MessageRow> = {}): MessageRow {
  clock += 1
  return {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'operator',
    fromSession: null,
    fromIssue: null,
    attribution: { actor: actorUser(ALICE), onBehalfOf: ALICE },
    toKind: 'session',
    toId: S1,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wait',
    body: `text of ${id}`,
    expiresAt: null,
    createdAt: `2026-09-29T00:00:${String(clock).padStart(2, '0')}.000Z`,
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
    expectsResponse: false,
    ...over,
  }
}

/** The real messages table; session owners as the feed reads them. */
async function harness(owners: Record<string, UserId> = { [S1]: BOB }) {
  const store = await openTestStore(':memory:')
  stores.push(store)
  const reads: string[][] = []
  const deps = {
    messages: store.messages,
    queued: store.sync,
    sessions: {
      getSessions: async (ids: readonly string[]) => {
        reads.push([...ids])
        return new Map(
          ids.flatMap((id) =>
            owners[id] ? [[id, { id, ownerUserId: owners[id] } as unknown as SessionRow]] : [],
          ),
        )
      },
    },
  }
  const read = async (user: UserId, ids: string[]) =>
    (await readMessageRecords(deps, user, ids)).map((record) => record.id).sort()
  return { store, deps, read, reads }
}

describe('a device’s own messages, by id', () => {
  it('answers a confirmed message the feed no longer carries, and one whose notice was dismissed', async () => {
    const { store, deps } = await harness()
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_done'))
    await store.messages.markDispatched(fixtureWriteScope(), 'msg_done', S1, 't1')
    await store.messages.markDelivered(fixtureWriteScope(), 'msg_done', S1, 't2')
    await store.messages.nameTranscriptItem(fixtureWriteScope(), 'msg_done', S1, {
      id: 'entry-1',
      cursor: 'c1',
    })
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_lost'))
    await store.messages.markDispatched(fixtureWriteScope(), 'msg_lost', S1, 't3')
    await store.messages.markDeliveryAbandoned(
      fixtureWriteScope(),
      'msg_lost',
      S1,
      't4',
      'never-live',
    )
    expect(
      await store.messages.dismissNotice(
        fixtureWriteScope(),
        'msg_lost',
        '2026-09-29T01:00:00.000Z',
      ),
    ).toBe(true)
    const records = await readMessageRecords(deps, ALICE, ['msg_done', 'msg_lost'])
    expect(records.find((record) => record.id === 'msg_done')).toMatchObject({
      status: 'confirmed',
      transcriptItem: { id: 'entry-1', cursor: 'c1' },
    })
    expect(records.find((record) => record.id === 'msg_lost')).toMatchObject({
      status: 'failed',
      noticeDismissedAt: '2026-09-29T01:00:00.000Z',
    })
  })

  it('carries where the session’s queue holds a message, from the queued row that carries it (POD-8292)', async () => {
    const { store, deps } = await harness()
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_q'))
    await store.messages.markDispatched(fixtureWriteScope(), 'msg_q', S1, 't1')
    const queue = async () =>
      (await readMessageRecords(deps, ALICE, ['msg_q'])).find((record) => record.id === 'msg_q')
        ?.queue
    expect(await queue()).toBeUndefined()
    // Queued: on the server, waiting its turn.
    await store.sync.enqueueMessage({
      id: 'msg_q',
      sessionId: S1,
      text: 'text of msg_q',
      queuedAt: 1,
      sourceMessageId: 'msg_q',
    })
    expect(await queue()).toEqual({})
    // The server could not hand it on yet, and says why.
    await store.sync.markQueuedWaiting('msg_q', 'partition-backlog-full')
    expect(await queue()).toEqual({ waitingReason: 'partition-backlog-full' })
    // Handed to the machine.
    await store.sync.markQueuedWaiting('msg_q', null)
    await store.sync.reserveQueuedDelivery('msg_q')
    expect(await queue()).toEqual({ atMachine: true })
    // A withdraw waits for the machine, then could not be withdrawn.
    await store.sync.markQueuedRetract('msg_q', 'waiting')
    expect(await queue()).toEqual({ atMachine: true, retract: 'waiting' })
    await store.sync.markQueuedRetract('msg_q', 'failed')
    expect(await queue()).toEqual({ atMachine: true, retract: 'failed' })
    // Settled: no queue carries it.
    await store.sync.claimQueuedMessage('msg_q')
    expect(await queue()).toBeUndefined()
  })

  it('reads no queue from a row that carries something else under the same id', async () => {
    const { store, deps } = await harness()
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_x'))
    await store.sync.enqueueMessage({ id: 'msg_x', sessionId: S1, text: 'other', queuedAt: 1 })
    const [record] = await readMessageRecords(deps, ALICE, ['msg_x'])
    expect(record?.queue).toBeUndefined()
  })

  it('answers the sender and the session’s owner, and nobody else', async () => {
    const { store, read } = await harness()
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_a'))
    expect(await read(ALICE, ['msg_a'])).toEqual(['msg_a'])
    expect(await read(BOB, ['msg_a'])).toEqual(['msg_a'])
    expect(await read(CAROL, ['msg_a'])).toEqual([])
  })

  it('leaves out an id with no row, and a row that is not a person’s chat message', async () => {
    const { store, read } = await harness()
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_mine'))
    await store.messages.addMessage(
      fixtureWriteScope(),
      chat('msg_agent', {
        fromKind: 'agent',
        fromSession: asSessionId('ses_other'),
        attribution: { actor: actorAgent(asAgentIdentityId('agt_1')), onBehalfOf: ALICE },
      }),
    )
    expect(await read(ALICE, ['msg_mine', 'msg_agent', 'msg_never'])).toEqual(['msg_mine'])
  })

  it('asks for the owners of the sessions only for messages the reader did not send, all at once', async () => {
    const S2 = asSessionId('ses_two')
    const { store, read, reads } = await harness({ [S1]: BOB, [S2]: BOB })
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_1'))
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_2', { toId: S2 }))
    await store.messages.addMessage(fixtureWriteScope(), chat('msg_3', { toId: S2 }))
    expect(await read(ALICE, ['msg_1', 'msg_2'])).toEqual(['msg_1', 'msg_2'])
    expect(reads).toEqual([])
    expect(await read(BOB, ['msg_1', 'msg_2', 'msg_3'])).toEqual(['msg_1', 'msg_2', 'msg_3'])
    expect(reads.map((ids) => [...ids].sort())).toEqual([[S1, S2]])
  })
})

describe('mail.records, through the gate the tRPC router reaches', () => {
  const person = (user: UserId): Capability => ({
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    role: 'worker',
    scope: { kind: 'owned', userId: user },
    actorUser: user,
    onBehalfOf: user,
  })

  it('answers a person their own messages by id, in one request', async () => {
    const h = await mailHarness()
    await h.store.messages.addMessage(fixtureWriteScope(), chat('msg_g1'))
    await h.store.messages.addMessage(fixtureWriteScope(), chat('msg_g2'))
    const answer = (await h.gate.dispatch(
      person(ALICE),
      undefined,
      'records',
      {
        ids: ['msg_g1', 'msg_g2', 'msg_unknown'],
      },
      'trpc',
    )) as { records: { id: string }[] }
    expect(answer.records.map((record) => record.id).sort()).toEqual(['msg_g1', 'msg_g2'])
    const stranger = (await h.gate.dispatch(
      person(CAROL),
      undefined,
      'records',
      {
        ids: ['msg_g1'],
      },
      'trpc',
    )) as { records: unknown[] }
    expect(stranger.records).toEqual([])
  })

  it('answers an agent nothing, even one acting for the sender', async () => {
    const h = await mailHarness()
    await h.store.messages.addMessage(fixtureWriteScope(), chat('msg_g3'))
    const agent: Capability = { ...person(ALICE), actorSessionId: asSessionId('ses_agent') }
    const answer = (await h.gate.dispatch(
      agent,
      undefined,
      'records',
      {
        ids: ['msg_g3'],
      },
      'trpc',
    )) as { records: unknown[] }
    expect(answer.records).toEqual([])
  })

  it('loads historical attachments by session and transcript identity with the same visibility', async () => {
    const h = await mailHarness()
    const attachment = {
      id: '758cc885-68cc-44ec-83c3-531f071689a4',
      filename: 'image.png',
      mediaType: 'image/png',
      kind: 'image' as const,
      path: `/home/podium/.podium/uploads/${S1}/758cc885-68cc-44ec-83c3-531f071689a4.png`,
    }
    for (const row of [
      chat('msg_image', { attachments: [attachment] }),
      chat('msg_text'),
      chat('msg_other_session', { attachments: [attachment], toId: asSessionId('ses_other') }),
    ]) {
      await h.store.messages.addMessage(fixtureWriteScope(), row)
      await h.store.messages.markDispatched(
        fixtureWriteScope(),
        row.id,
        row.toId as typeof S1,
        't1',
      )
      await h.store.messages.markDelivered(fixtureWriteScope(), row.id, row.toId as typeof S1, 't2')
      await h.store.messages.nameTranscriptItem(
        fixtureWriteScope(),
        row.id,
        row.toId as typeof S1,
        { id: row.id === 'msg_text' ? 'text-item' : 'image-item' },
      )
    }
    const input = { sessionId: S1, transcriptItemIds: ['image-item', 'text-item', 'unknown'] }
    const answer = (await h.gate.dispatch(person(ALICE), undefined, 'records', input, 'trpc')) as {
      records: unknown[]
    }
    expect(answer.records).toEqual([
      expect.objectContaining({
        id: 'msg_image',
        transcriptItem: { id: 'image-item' },
        attachments: [
          { id: attachment.id, filename: 'image.png', mediaType: 'image/png', kind: 'image' },
        ],
      }),
    ])
    expect(await h.gate.dispatch(person(CAROL), undefined, 'records', input, 'trpc')).toEqual({
      records: [],
    })
    expect(
      await h.gate.dispatch(
        { ...person(ALICE), actorSessionId: asSessionId('ses_agent') },
        undefined,
        'records',
        input,
        'trpc',
      ),
    ).toEqual({ records: [] })
    await expect(
      h.gate.dispatch(
        person(ALICE),
        undefined,
        'records',
        { sessionId: S1, transcriptItemIds: [] },
        'trpc',
      ),
    ).rejects.toThrow()
    await expect(
      h.gate.dispatch(
        person(ALICE),
        undefined,
        'records',
        { sessionId: S1, transcriptItemIds: Array.from({ length: 101 }, (_, i) => `item-${i}`) },
        'trpc',
      ),
    ).rejects.toThrow()
  })

  it('refuses a read naming no id, or more than one request may', async () => {
    const h = await mailHarness()
    await expect(
      h.gate.dispatch(person(ALICE), undefined, 'records', { ids: [] }, 'trpc'),
    ).rejects.toThrow()
    const many = Array.from({ length: 101 }, (_, i) => `msg_${i}`)
    await expect(
      h.gate.dispatch(person(ALICE), undefined, 'records', { ids: many }, 'trpc'),
    ).rejects.toThrow()
  })
})
