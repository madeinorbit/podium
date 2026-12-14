import {
  asSessionId,
  concertmasterEntryRowId,
  firstAdminMemberId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { serverFeatureFacts } from '../../features'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { effectPublication } from '../effects/published-input'
import { jobKinds } from '../jobs/kinds'
import {
  concertmasterAskNoticeKey,
  reconcileAskNotice,
} from './ask-attention'
import { concertmasterAskAttention } from './reactions'

const SESSION = asSessionId('concertmaster-ask-session')
const at = '2026-12-01T10:00:00.000Z'
let store: SessionStore
let stores: ReturnType<typeof testRecordWritingStores>
let owner: UserId

async function ask(id: string, title = 'Ship today?') {
  return await store.concertmaster.addAsk({
    id,
    sessionId: SESSION,
    askKind: 'question',
    title,
    createdAt: at,
  })
}

const reconcile = async (entryId: string) => {
  const facts = serverFeatureFacts()
  return await store.transact(async () => await reconcileAskNotice(store, entryId, facts, () => at))
}

/** The person's open notices of asks. */
const open = async () =>
  (await store.notices.listOpen(owner, { limit: 50 })).filter(
    (row) => row.kind === 'concertmaster-ask',
  )

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await seedAgentSessions(store, [SESSION])
  const row = (await store.sessions.getSession(SESSION))!
  await seedSessionRow(store, fixtureWriteScope(), { ...row, name: 'Maestro', concertmaster: true })
  owner = firstAdminMemberId()
  const settings = await store.settings.getSettings()
  await store.settings.setSettings({ ...settings, experimental: { concertmaster: true } })
  stores = testRecordWritingStores(
    { workspace: async () => store },
    { now: Date.now, effectExecutors: effectPublication([]) },
  )
  await stores.store(store.workspaceId)
})
afterEach(async () => {
  await stores.close()
  await store.close()
})

describe("a Concertmaster's ask is an inbox notice while it is open (POD-8422)", () => {
  it('raises "needs you" with the ask as its body, about the session, once per ask', async () => {
    const opened = await ask('cme_1')
    expect(await reconcile(opened.id)).toBe('raised')
    expect(await open()).toMatchObject([
      {
        recipientUserId: owner,
        subjectKind: 'session',
        subjectId: SESSION,
        subjectAnchor: opened.id,
        title: 'Maestro needs you',
        body: 'Ship today?',
        dedupeKey: concertmasterAskNoticeKey(opened.id),
      },
    ])
    // A second run of the same ask (a repeated job) opens no second notice.
    expect(await reconcile(opened.id)).toBe('raised')
    expect(await open()).toHaveLength(1)
  })

  it('resolves the notice once the ask is settled', async () => {
    const opened = await ask('cme_2')
    await reconcile(opened.id)
    await store.concertmaster.settleAsk(opened.id, {
      status: 'resolved',
      settledAt: at,
      settledBy: 'agent',
      answer: 'done',
    })
    expect(await reconcile(opened.id)).toBe('resolved')
    expect(await open()).toEqual([])
  })

  it('raises nothing for a session no longer marked, or while the feature is off', async () => {
    const first = await ask('cme_3')
    const row = (await store.sessions.getSession(SESSION))!
    await seedSessionRow(store, fixtureWriteScope(), { ...row, concertmaster: false })
    expect(await reconcile(first.id)).toBe('resolved')
    await seedSessionRow(store, fixtureWriteScope(), { ...row, concertmaster: true })
    const settings = await store.settings.getSettings()
    await store.settings.setSettings({ ...settings, experimental: { concertmaster: false } })
    expect(await reconcile(first.id)).toBe('resolved')
    expect(await open()).toEqual([])
  })

  it('reads the ask named by the feed id of its record when it runs as a job', async () => {
    const opened = await ask('cme_4')
    const kind = concertmasterAskAttention.jobKind.kind
    const key = concertmasterEntryRowId(SESSION, opened.id)
    await store.database.jobs.schedule({
      workspace: store.workspaceId,
      kind,
      key,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({
        recordKind: 'concertmasterEntry',
        recordId: key,
        seq: 1,
        op: 'upsert',
        depth: 0,
      }),
    })
    const run = await runJobNow(store.database, jobKinds, {
      kind,
      key,
      workspace: store.workspaceId,
    })
    expect(run?.error).toBeUndefined()
    expect(await open()).toMatchObject([{ dedupeKey: concertmasterAskNoticeKey(opened.id) }])
  })
})
