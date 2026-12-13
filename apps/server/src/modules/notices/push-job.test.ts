import {
  asUserId,
  firstAdminMemberId,
  type NoticeKind,
  noticeRowId,
  type UserId,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeLedger } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { probeStatements, type StatementProbeHolder } from '../../store/executor/statement-probe'
import { memberFacts } from '../../store/fixtures/test-support'
import { crashBetweenEffectAndFinish, runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { countStatements, expectConstantStatements } from '../../test-support/statement-count'
import { effectPublication } from '../effects/published-input'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { createReactionRegistry } from '../reactions/define'
import { serverReactions } from '../reactions/server-reactions'
import { type EmitNoticeInput, NOTICE_BODY_MAX, NoticeService } from './emit'
import { runNoticePush } from './push-job'
import { noticePushReaction } from './reactions'

const at = '2026-12-01T10:00:00.000Z'
const bob = asUserId('mem_bob')
const kind = noticePushReaction.jobKind.kind
const ntfy = vi.fn(async (_topic: string, _notice: { title: string; body: string }) => {})
let store: SessionStore
let stores: ReturnType<typeof testRecordWritingStores>
let service: NoticeService
let kinds: JobKinds
let owner: UserId

function mention(overrides: Partial<EmitNoticeInput> = {}): EmitNoticeInput {
  return {
    recipientUserId: owner,
    kind: 'mention',
    subject: { kind: 'issue', id: 'iss_1', anchor: 'cmt_1' },
    title: 'Bob mentioned you on POD-1: Fix the sign-in',
    body: '@Alice can you look?',
    dedupeKey: 'mention:cmt_1',
    ...overrides,
  }
}

const pending = () => store.database.jobs.ofKind(store.workspaceId, kind)
const target = (key: string) => ({ kind, key, workspace: store.workspaceId })
async function drain() {
  for (const row of await pending()) {
    expect((await runJobNow(store.database, kinds, target(row.key)))?.error).toBeUndefined()
  }
}

beforeEach(async () => {
  store = await openTestStore(':memory:')
  owner = firstAdminMemberId()
  // Seed members before attaching the change log; this suite exercises notice writes.
  await memberFacts(store).create(
    {
      id: bob,
      displayName: 'Bob',
      email: 'person@example.com',
      role: 'member',
      createdAt: at,
      disabledAt: null,
    },
    'unused',
  )
  const settings = await store.settings.getSettingsFor(owner)
  await store.settings.setSettingsFor(
    owner,
    {
      ...settings,
      notifications: {
        ...settings.notifications,
        ntfyTopic: 'owner-topic',
      },
    },
    at,
  )
  stores = testRecordWritingStores(
    { workspace: async () => store },
    { now: Date.now, effectExecutors: effectPublication([]) },
  )
  await stores.store(store.workspaceId)
  let next = 0
  service = new NoticeService({
    notices: store.notices,
    now: () => at,
    mintId: () => `ntc_${next++}`,
  })
  ntfy.mockClear()
  kinds = createJobKinds()
  kinds.define({
    ...noticePushReaction.jobKind,
    holdMs: 200,
    run: async (ctx) =>
      await runNoticePush(
        { ...ctx, recordId: ctx.payload.recordId },
        {
          ntfy,
        },
      ),
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await stores.close()
  await store.close()
})

describe('durable inbox notice pushes', () => {
  it('pins one scheduling statement per notice insert beside 5 and 200 other inbox rows', async () => {
    const options = { now: Date.now, effectExecutors: effectPublication([]) }
    const quiet = createReactionRegistry({ jobKinds: createJobKinds() })
    await expectConstantStatements(
      {
        name: 'one notice insert saves its reaction in one additional statement',
        setup: async (size) => {
          for (let i = 0; i < size; i++)
            await service.emitNotice(mention({ dedupeKey: `pin-history-${size}-${i}` }))
          composeLedger(store, { ...options, reactions: quiet })
          const baseline = await countStatements(
            store,
            async () => await service.emitNotice(mention({ dedupeKey: `pin-baseline-${size}` })),
          )
          composeLedger(store, { ...options, reactions: serverReactions })
          const measured = new NoticeService({
            notices: store.notices,
            now: () => at,
            mintId: () => `ntc_measured_${size}`,
          })
          return { baseline, measured }
        },
        target: () => store,
        count: async ({ baseline }, run) => {
          const actual = await countStatements(store, run)
          expect(actual.statements).toBe(baseline.statements + 1)
          return { ...actual, statements: actual.statements - baseline.statements }
        },
        run: async ({ measured }, size) =>
          await measured.emitNotice(mention({ dedupeKey: `pin-measured-${size}` })),
        check: async (_result, _fixture, size) => {
          const id = `ntc_measured_${size}`
          expect(await store.notices.openByIds([id])).toMatchObject([{ id }])
          expect(
            await store.database.jobs.get(store.workspaceId, kind, noticeRowId(owner, id)),
          ).toMatchObject({ lane: 'worker', revision: 1 })
          expect(ntfy).not.toHaveBeenCalled()
        },
      },
      1,
    )
  })

  it('queues once with the row, sends nothing inline, and never requeues a read or duplicate', async () => {
    await store.transact(async () => {
      await service.emitNotice(mention())
      expect(await pending()).toHaveLength(1)
      expect(ntfy).not.toHaveBeenCalled()
    })
    await service.emitNotice(mention({ title: 'duplicate wording' }))
    expect(await pending()).toMatchObject([{ lane: 'worker', revision: 1 }])
    await drain()
    expect(ntfy).toHaveBeenCalledExactlyOnceWith('owner-topic', {
      title: 'Bob mentioned you on POD-1: Fix the sign-in',
      body: '@Alice can you look?',
    })
    await service.markAllRead(owner)
    await service.emitNotice(mention())
    expect(await pending()).toEqual([])
    await service.resolveNotices('mention:cmt_1')
    await service.emitNotice(mention())
    expect(await pending()).toHaveLength(1)
    await drain()
    expect(ntfy).toHaveBeenCalledTimes(2)
  })

  it('rolls the job back with its notice, including a failed nested savepoint', async () => {
    await expect(
      store.transact(async () => {
        await service.emitNotice(mention())
        expect(await pending()).toHaveLength(1)
        throw new Error('outer rollback')
      }),
    ).rejects.toThrow('outer rollback')
    expect(await pending()).toEqual([])
    expect(await service.unreadCount(owner)).toBe(0)
    await store.transact(async () => {
      await service.emitNotice(mention())
      await expect(
        store.transact(async () => {
          await service.emitNotice(mention({ dedupeKey: 'rolled-back-child' }))
          throw new Error('child rollback')
        }),
      ).rejects.toThrow('child rollback')
    })
    expect(await pending()).toHaveLength(1)
    await drain()
    expect(ntfy).toHaveBeenCalledTimes(1)
  })

  it.each<NoticeKind>([
    'mention',
    'credential-attention',
    'credential-shared',
    'harness-install-failing',
    'harness-ledger-rebuilt',
    'projector-lagging',
    'runtime-event-set-aside',
    'concertmaster-ask',
  ])('checks current per-kind preferences for %s and sends only bounded notice text', async (noticeKind) => {
    await service.emitNotice(mention({ kind: noticeKind, body: 'x'.repeat(NOTICE_BODY_MAX + 1) }))
    // Flip every kind off after emit; the worker, not the emitting process, owns this decision.
    const settings = await store.settings.getSettingsFor(owner)
    await store.settings.setSettingsFor(
      owner,
      {
        ...settings,
        notifications: {
          ...settings.notifications,
          notices: {
            mention: false,
            credentialAttention: false,
            credentialShared: false,
            harnessInstalls: false,
            serverHealth: false,
            concertmasterAsk: false,
          },
        },
      },
      at,
    )
    await drain()
    expect(ntfy).not.toHaveBeenCalled()
    await service.resolveNotices('mention:cmt_1')
    await service.emitNotice(mention({ kind: noticeKind, title: 'x'.repeat(250), body: undefined }))
    await store.settings.setSettingsFor(
      owner,
      {
        ...settings,
        notifications: {
          ...settings.notifications,
          notices: {
            mention: true,
            credentialAttention: true,
            credentialShared: true,
            harnessInstalls: true,
            serverHealth: true,
            concertmasterAsk: true,
          },
        },
      },
      at,
    )
    await drain()
    if (noticeKind === 'runtime-event-set-aside') {
      expect(ntfy).not.toHaveBeenCalled()
    } else {
      expect(ntfy).toHaveBeenCalledExactlyOnceWith('owner-topic', {
        title: 'x'.repeat(200),
        body: '',
      })
    }
  })

  it("pushes a Concertmaster's ask only while no window of its person is visible", async () => {
    const ask = (dedupeKey: string) =>
      mention({
        kind: 'concertmaster-ask',
        subject: { kind: 'session', id: 'ses_cm' },
        title: 'Maestro needs you',
        body: 'Ship today?',
        dedupeKey,
      })
    await store.database.memberWindowPresence.update(store.workspaceId, owner, 'visible', true)
    await service.emitNotice(ask('concertmaster-ask:cme_1'))
    await drain()
    expect(ntfy).not.toHaveBeenCalled()
    await store.database.memberWindowPresence.update(store.workspaceId, owner, 'visible', false)
    await service.emitNotice(ask('concertmaster-ask:cme_2'))
    await drain()
    expect(ntfy).toHaveBeenCalledExactlyOnceWith('owner-topic', {
      title: 'Maestro needs you',
      body: 'Ship today?',
    })
  })

  it('keeps the default mention, attention and share policy', async () => {
    for (const noticeKind of ['mention', 'credential-attention', 'credential-shared'] as const)
      await service.emitNotice(
        mention({ kind: noticeKind, title: noticeKind, dedupeKey: noticeKind }),
      )
    await drain()
    expect(ntfy.mock.calls.map((call) => call[1].title).sort()).toEqual([
      'credential-attention',
      'mention',
    ])
  })

  it('does not send a resolved or mismatched recipient notice, and never falls back to the legacy chat', async () => {
    await service.emitNotice(mention())
    await service.resolveNotices('mention:cmt_1')
    await drain()
    expect(ntfy).not.toHaveBeenCalled()
    await service.emitNotice(mention())
    const [row] = await pending()
    const payload = JSON.parse(row!.payloadJson!)
    await store.database.jobs.schedule({
      workspace: store.workspaceId,
      kind,
      key: row!.key,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({
        ...payload,
        recordId: noticeRowId(asUserId('other-member'), 'ntc_1'),
      }),
    })
    await drain()
    expect(ntfy).not.toHaveBeenCalled()
    await service.emitNotice(mention({ dedupeKey: 'no-binding' }))
    await drain()
    expect(ntfy).toHaveBeenCalledOnce()
  })

  it('fans out to each recipient’s current routes even while their windows are visible', async () => {
    const settings = await store.settings.getSettingsFor(bob)
    await store.settings.setSettingsFor(
      bob,
      {
        ...settings,
        notifications: { ...settings.notifications, ntfyTopic: 'bob-topic' },
      },
      at,
    )
    await store.transact(async () => {
      for (const recipientUserId of [owner, bob]) {
        await service.emitNotice(mention({ recipientUserId }))
      }
    })
    await store.database.memberWindowPresence.update(store.workspaceId, owner, 'visible', true)
    const [first, second] = [
      new JobRunner({ database: store.database, kinds, lane: 'worker', holder: 'a' }),
      new JobRunner({ database: store.database, kinds, lane: 'worker', holder: 'b' }),
    ]
    try {
      for (const row of await pending())
        await Promise.all([
          first.runNow(kind, store.workspaceId, row.key),
          second.runNow(kind, store.workspaceId, row.key),
        ])
    } finally {
      await first.close(0)
      await second.close(0)
    }
    expect(ntfy.mock.calls.map((call) => call[0]).sort()).toEqual(['bob-topic', 'owner-topic'])
  })

  it('a crash after sending permits one duplicate and a third attempt sends nothing', async () => {
    await service.emitNotice(mention())
    const [row] = await pending()
    await crashBetweenEffectAndFinish(store.database, kinds, target(row!.key))
    expect(ntfy).toHaveBeenCalledTimes(2)
    expect(await pending()).toEqual([])
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'finished',
    })
    try {
      expect(await runner.runNow(kind, store.workspaceId, row!.key)).toBeUndefined()
    } finally {
      await runner.close(0)
    }
    await runNoticePush(
      {
        store,
        database: store.database,
        commit: async () => {
          throw new Error('unexpected write')
        },
        attempt: 3,
        recordId: row!.key,
        signal: new AbortController().signal,
      },
      { ntfy },
    )
    expect(ntfy).toHaveBeenCalledTimes(2)
  })

  it('a failed external send leaves the inbox row and retries only up to the bound', async () => {
    ntfy.mockRejectedValueOnce(new Error('ntfy down')).mockRejectedValueOnce(new Error('ntfy down'))
    await expect(service.emitNotice(mention())).resolves.toBeUndefined()
    const [row] = await pending()
    expect((await runJobNow(store.database, kinds, target(row!.key)))?.error).toContain('ntfy down')
    expect((await runJobNow(store.database, kinds, target(row!.key)))?.error).toContain('ntfy down')
    expect(await pending()).toEqual([])
    expect(await service.unreadCount(owner)).toBe(1)
    expect(ntfy).toHaveBeenCalledTimes(2)
  })

  it('does no database work after the first irreversible send and pins its bounded route reads', async () => {
    await service.emitNotice(mention())
    const [row] = await pending()
    let sending = false
    const afterSend: string[] = []
    const detach = probeStatements(store as unknown as StatementProbeHolder, ({ sql }) => {
      if (sending) afterSend.push(sql)
    })
    try {
      const reads = await countStatements(store, async () => {
        await runNoticePush(
          {
            store,
            database: store.database,
            commit: async () => {
              throw new Error('unexpected write')
            },
            attempt: 1,
            recordId: row!.key,
            signal: new AbortController().signal,
          },
          {
            ntfy: async () => {
              sending = true
            },
          },
        )
      })
      // Notice, base settings and member preferences.
      expect(reads.statements).toBe(3)
      expect(afterSend).toEqual([])
    } finally {
      detach()
    }
  })
})
