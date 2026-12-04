/**
 * THE ONE WAY IN (POD-6881, spec §13): `emitNotice` and `resolveNotices` over
 * the real store. Acceptance 2 (one open notice per key, a new one after
 * resolving, the count). Durable push policy is exercised in push-job.test.ts.
 */

import { asUserId, type UserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import {
  type EmitNoticeInput,
  NOTICE_BODY_MAX,
  NoticeService,
  READ_EVENT_NOTICES_KEPT,
} from './emit'

const ALICE: UserId = asUserId('mem_notice_alice')
const BOB: UserId = asUserId('mem_notice_bob')

let store: SessionStore
let service: NoticeService
let clock = 0

function mention(over: Partial<EmitNoticeInput> = {}): EmitNoticeInput {
  return {
    recipientUserId: ALICE,
    kind: 'mention',
    subject: { kind: 'issue', id: 'iss_1', anchor: 'cmt_1' },
    title: 'Bob mentioned you on POD-1: Fix the sign-in',
    body: '@Alice can you look?',
    dedupeKey: `mention:cmt_1:${ALICE}`,
    ...over,
  }
}

beforeEach(async () => {
  store = await openTestStore(':memory:')
  service = new NoticeService({
    notices: store.notices,
    now: () => new Date(Date.UTC(2026, 10, 13, 0, 0, clock++)).toISOString(),
  })
})

afterEach(async () => {
  await store.close()
})

describe('emitNotice and resolveNotices (acceptance 2)', () => {
  it('the same dedupeKey twice while unresolved gives one notice', async () => {
    await service.emitNotice(mention())
    await service.emitNotice(mention({ title: 'a second wording' }))

    const open = await service.list(ALICE, {})
    expect(open).toHaveLength(1)
    expect(open[0]?.title).toBe('Bob mentioned you on POD-1: Fix the sign-in')
    expect(await service.unreadCount(ALICE)).toBe(1)
  })

  it('after resolveNotices a new emit gives a new notice, and resolving removes it from the count', async () => {
    const key = 'credential-attention:cred_1'
    const attention = mention({
      kind: 'credential-attention',
      subject: { kind: 'credential', id: 'cred_1' },
      title: 'Work key needs attention',
      body: 'Renew it or pick another.',
      dedupeKey: key,
    })
    await service.emitNotice(attention)
    expect(await service.unreadCount(ALICE)).toBe(1)

    await service.resolveNotices(key)
    expect(await service.unreadCount(ALICE)).toBe(0)
    expect(await service.list(ALICE, {})).toEqual([])

    await service.emitNotice(attention)
    const open = await service.list(ALICE, {})
    expect(open).toHaveLength(1)
    expect(await service.unreadCount(ALICE)).toBe(1)
  })

  it('stores a long body cut to the limit', async () => {
    await service.emitNotice(mention({ body: 'x'.repeat(NOTICE_BODY_MAX + 50) }))
    expect((await service.list(ALICE, {}))[0]?.body).toHaveLength(NOTICE_BODY_MAX)
  })
})

describe('reading and the cap', () => {
  it('marks one notice read only for its recipient', async () => {
    await service.emitNotice(mention())
    const [notice] = await service.list(ALICE, {})
    expect(await service.markRead(BOB, notice?.noticeId ?? '')).toBe(false)
    expect(await service.unreadCount(ALICE)).toBe(1)
    expect(await service.markRead(ALICE, notice?.noticeId ?? '')).toBe(true)
    expect(await service.unreadCount(ALICE)).toBe(0)
    expect((await service.list(ALICE, {}))[0]?.readAt).toBeDefined()
  })

  it('mark all read clears the count and leaves another person’s alone', async () => {
    await service.emitNotice(mention())
    await service.emitNotice(mention({ dedupeKey: 'mention:cmt_2:alice' }))
    await service.emitNotice(mention({ recipientUserId: BOB, dedupeKey: 'mention:cmt_1:bob' }))

    expect(await service.markAllRead(ALICE)).toBe(2)
    expect(await service.unreadCount(ALICE)).toBe(0)
    expect(await service.unreadCount(BOB)).toBe(1)
  })

  it('keeps at most the cap of read event notices', async () => {
    for (let i = 0; i < READ_EVENT_NOTICES_KEPT + 2; i++) {
      await service.emitNotice(mention({ dedupeKey: `mention:cmt_${i}:alice` }))
    }
    await service.markAllRead(ALICE)
    expect(await service.list(ALICE, { limit: 200 })).toHaveLength(READ_EVENT_NOTICES_KEPT)
  })
})
