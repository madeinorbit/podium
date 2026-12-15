import { asSessionId, firstAdminMemberId, type UserId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { publicServerInfo } from '../../readiness-route'
import { serverCapabilities } from '../../server-mode'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { crashBetweenEffectAndFinish, runJobNow, runJobTwice } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { type EmitNoticeInput, NOTICE_BODY_MAX, NoticeService } from '../notices/emit'
import { noticePushReaction } from '../notices/reactions'
import { scheduleAttentionPush } from './attention-push'
import { attentionPushJob } from './attention-push-job'
import { type NoticeMailPort, registerUnsubscribe, unsubscribeUrl } from './mail'
import { noticeMailJob } from './mail-job'

const send = vi.fn<NoticeMailPort['send']>(async () => {})
const address = vi.fn(async () => 'person@example.com' as string | undefined)
const workspace = 'https://app.example.com/w/example'
const mail = {
  port: { apiOrigin: 'https://api.example.com', workspaceUrl: async () => workspace, send },
  address,
}
const sessionId = asSessionId('waiting')
let kinds: JobKinds
let store: SessionStore
let owner: UserId
let service: NoticeService
let index: number
const target = (kind: string, key: string) => ({ workspace: store.workspaceId, kind, key })
const email = (kind = 'mention') => target(noticeMailJob.kind, kind + ':' + owner)
const jobs = () => store.database.jobs.ofKind(store.workspaceId, noticeMailJob.kind)
async function run(t: ReturnType<typeof target>) {
  const result = await runJobNow(store.database, kinds, t)
  expect(result?.error).toBeUndefined()
  expect(result).toBeDefined()
}
async function push(kind: EmitNoticeInput['kind'] = 'mention') {
  await service.emitNotice({
    recipientUserId: owner,
    kind,
    title: 'Review this',
    body: 'x'.repeat(280) + 'PRIVATE',
    dedupeKey: 'key' + index,
    subject: { kind: 'issue', id: 'iss_example' },
  })
  const [job] = await store.database.jobs.ofKind(store.workspaceId, noticePushReaction.jobKind.kind)
  if (!job) throw Error('missing notice job')
  await run(target(job.kind, job.key))
}

beforeEach(async () => {
  send.mockClear()
  address.mockClear()
  index = 0
  store = await openTestStore(':memory:', undefined, {
    capabilities: serverCapabilities({ mode: 'hosted', noticeEmail: true }),
  })
  owner = firstAdminMemberId()
  await seedAgentSessions(store, [sessionId])
  await store.attachChangeLog()
  composeWorkspaceLedger(store, { now: Date.now })
  service = new NoticeService({ notices: store.notices, mintId: () => 'ntc_' + ++index })
  kinds = createJobKinds()
  const reaction = noticePushReaction.jobKind
  kinds.define({ ...reaction, run: (ctx) => reaction.run({ ...ctx, mail }) })
  kinds.define({ ...attentionPushJob, run: (ctx) => attentionPushJob.run({ ...ctx, mail }) })
  kinds.define({ ...noticeMailJob, holdMs: 250, run: (ctx) => noticeMailJob.run({ ...ctx, mail }) })
})
afterEach(async () => await store.close())

describe('away email', () => {
  it('sends one bounded mention after a crash before finish and a replay', async () => {
    expect((await store.settings.getSettingsFor(owner)).notifications.email).toBe(true)
    await push()
    await crashBetweenEffectAndFinish(store.database, kinds, email())
    expect(send).toHaveBeenCalledTimes(1)
    const message = send.mock.calls[0]?.[0]
    const link = message?.headers['List-Unsubscribe'].slice(1, -1)
    expect(link).toMatch(/^https:\/\/api.example.com\/notifications\/unsubscribe\?t=/)
    expect(message).toEqual({
      to: 'person@example.com',
      subject: 'Review this',
      text:
        'x'.repeat(NOTICE_BODY_MAX) + '\n\nOpen Podium: ' + workspace + '\n\nUnsubscribe: ' + link,
      headers: {
        'List-Unsubscribe': '<' + link + '>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    })
    expect(await jobs()).toEqual([])
  })
  it('folds four more notices into one job due ten minutes later', async () => {
    await push()
    await runJobTwice(store.database, kinds, email())
    expect(send).toHaveBeenCalledTimes(1)
    for (let n = 0; n < 4; n++) await push()
    const { state } = await store.settings.noticeMailState(owner, 'mention')
    expect(await jobs()).toMatchObject([{ dueAt: state.lastSentAt + 600000 }])
    expect(state.pending).toBe(4)
    await run(email())
    expect(send).toHaveBeenCalledTimes(1)
    await store.transact(
      async () =>
        await store.settings.saveNoticeMailState(owner, 'mention', {
          ...state,
          lastSentAt: state.lastSentAt - 600000,
        }),
    )
    await run(email())
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]?.[0].subject).toBe('Review this (and 3 more)')
  })
  it('checks presence both at push and when a digest becomes due', async () => {
    const visible = (on: boolean) =>
      store.database.memberWindowPresence.update(store.workspaceId, owner, 'other-edge', on)
    await visible(true)
    await push()
    expect(await jobs()).toEqual([])
    await visible(false)
    await push()
    await visible(true)
    await run(email())
    expect(send).not.toHaveBeenCalled()
  })
  it('refuses a forged token and unsubscribes only the signed email kind without login', async () => {
    await push()
    await run(email())
    const app = new Hono()
    registerUnsubscribe(app, () => store)
    const url = new URL(send.mock.calls[0]?.[0].headers['List-Unsubscribe'].slice(1, -1) ?? '')
    const bad = new URL(url)
    bad.searchParams.set('t', 'x' + bad.searchParams.get('t')?.slice(1))
    expect((await app.request(bad.href, { method: 'POST' })).status).toBe(400)
    expect((await app.request(url.href, { method: 'POST' })).status).toBe(200)
    expect((await app.request(url.href, { method: 'POST' })).status).toBe(200)
    expect((await store.settings.getSettingsFor(owner)).notifications).toMatchObject({
      emailMuted: ['mention'],
      notices: { mention: true },
    })
    await push()
    expect(await jobs()).toEqual([])
    await push('concertmaster-ask')
    await run(email('concertmaster-ask'))
    await push('credential-attention')
    await run(email('credential-attention'))
    expect(send).toHaveBeenCalledTimes(3)
  })
  it('leaves preferences unchanged when a scanner GETs a confirmation page', async () => {
    const url = await unsubscribeUrl(store, mail.port.apiOrigin, owner, 'mention')
    const app = new Hono()
    registerUnsubscribe(app, () => store)
    const before = (await store.settings.getSettingsFor(owner)).notifications
    const response = await app.request(url)
    expect((await store.settings.getSettingsFor(owner)).notifications).toEqual(before)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('text/html')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
    const html = await response.text()
    expect(html).toMatch(/<form[^>]+method="post"/)
    expect(html).toContain('<button type="submit">Unsubscribe</button>')
    const action = html.match(/<form[^>]+action="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
    expect(action).toBe(new URL(url).pathname + new URL(url).search)
    expect((await app.request(url, { method: 'HEAD' })).status).toBe(405)
    expect((await store.settings.getSettingsFor(owner)).notifications).toEqual(before)
    const posted = await app.request(new URL(action ?? '', url).href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })
    expect(posted.status).toBe(200)
    expect((await store.settings.getSettingsFor(owner)).notifications.emailMuted).toEqual([
      'mention',
    ])
  })
  it('refuses expired links on GET and POST without changing preferences', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 60 * 24 * 60 * 60_000 - 1_000)
    let url: string
    try {
      url = await unsubscribeUrl(store, mail.port.apiOrigin, owner, 'mention')
    } finally {
      clock.mockRestore()
    }
    const app = new Hono()
    registerUnsubscribe(app, () => store)
    const before = (await store.settings.getSettingsFor(owner)).notifications
    expect((await app.request(url)).status).toBe(400)
    expect((await app.request(url, { method: 'POST' })).status).toBe(400)
    expect((await store.settings.getSettingsFor(owner)).notifications).toEqual(before)
  })
  it('accepts a one-click POST without cookies or a browser origin', async () => {
    const url = await unsubscribeUrl(store, mail.port.apiOrigin, owner, 'concertmaster-ask')
    const app = new Hono()
    registerUnsubscribe(app, () => store)
    for (const body of [
      new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }),
      (() => {
        const form = new FormData()
        form.set('List-Unsubscribe', 'One-Click')
        return form
      })(),
    ]) {
      expect((await app.request(url, { method: 'POST', body })).status).toBe(200)
    }
    expect((await store.settings.getSettingsFor(owner)).notifications.emailMuted).toEqual([
      'concertmaster-ask',
    ])
  })
  it('accepts a link at the 60-day boundary and refuses it one millisecond later', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const url = await unsubscribeUrl(store, mail.port.apiOrigin, owner, 'mention')
      const app = new Hono()
      registerUnsubscribe(app, () => store)
      clock.mockReturnValue(now + 60 * 24 * 60 * 60_000)
      expect((await app.request(url)).status).toBe(200)
      clock.mockReturnValue(now + 60 * 24 * 60 * 60_000 + 1)
      expect((await app.request(url)).status).toBe(400)
      expect((await app.request(url, { method: 'POST' })).status).toBe(400)
      expect((await store.settings.getSettingsFor(owner)).notifications.emailMuted ?? []).toEqual(
        [],
      )
    } finally {
      clock.mockRestore()
    }
  })
  it('refuses malformed, future and other-workspace claims even with a valid MAC', async () => {
    const url = new URL(await unsubscribeUrl(store, mail.port.apiOrigin, owner, 'mention'))
    const app = new Hono()
    registerUnsubscribe(app, () => store)
    const before = (await store.settings.getSettingsFor(owner)).notifications
    const now = Date.now()
    for (const value of [
      'not JSON',
      JSON.stringify([store.workspaceId, owner, 'mention']),
      JSON.stringify([store.workspaceId, owner, 'mention', -1]),
      JSON.stringify([store.workspaceId, owner, 'mention', now + 60_000]),
      JSON.stringify(['ws_other', owner, 'mention', now]),
    ]) {
      const payload = Buffer.from(value).toString('base64url')
      const mac = await store.vault.unsubscribeMac(payload, false)
      if (!mac) throw Error('missing notification signing key')
      url.searchParams.set('t', payload + '.' + mac.toString('base64url'))
      expect((await app.request(url.href)).status).toBe(400)
      expect((await app.request(url.href, { method: 'POST' })).status).toBe(400)
    }
    expect((await store.settings.getSettingsFor(owner)).notifications).toEqual(before)
  })
  it('honors both switches, exclusions and missing identity', async () => {
    await push('harness-install-failing')
    await push('projector-lagging')
    expect(await jobs()).toEqual([])
    await store.settings.applyPreferencePatch(
      owner,
      { 'notifications.notices.mention': false },
      new Date().toISOString(),
    )
    await push()
    expect(await jobs()).toEqual([])
    await push('credential-attention')
    address.mockResolvedValueOnce(undefined)
    await run(email('credential-attention'))
    await store.settings.applyPreferencePatch(
      owner,
      { 'notifications.email': false },
      new Date().toISOString(),
    )
    await push('concertmaster-ask')
    expect(await jobs()).toEqual([])
    expect(send).not.toHaveBeenCalled()
  })
  it('mails the waiting session owner without sending a machine path', async () => {
    const session = await store.sessions.getSession(sessionId)
    if (!session) throw Error('missing session')
    const state = {
      phase: 'needs_user' as const,
      since: new Date().toISOString(),
      nativeSubagentCount: 0,
    }
    await store.transact(async () => {
      await seedSessionRow(store, fixtureWriteScope(), {
        ...session,
        status: 'live',
        agentStateLive: true,
        agentState: state,
      })
      await scheduleAttentionPush(store, sessionId, owner, undefined, state)
    })
    await run(target(attentionPushJob.kind, sessionId))
    await run(email('agent-attention'))
    expect(send.mock.calls[0]?.[0].subject).toBe('An agent needs you')
    expect(address).toHaveBeenCalledWith(owner)
  })
  it('omits email on self-hosted and hosted without the port', async () => {
    for (const capabilities of [serverCapabilities(), serverCapabilities({ mode: 'hosted' })]) {
      expect(publicServerInfo(capabilities).capabilities).not.toHaveProperty('noticeEmail')
      const local = await openTestStore(':memory:', undefined, { capabilities })
      try {
        expect((await local.settings.getSettingsFor(owner)).notifications).not.toHaveProperty(
          'email',
        )
      } finally {
        await local.close()
      }
    }
  })
})
