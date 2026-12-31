/** WHEN A PERSON LAST SENT A MESSAGE TO A TASK (POD-9612): the sidebar can sort by it. */
import {
  actorAgent,
  actorUser,
  asAgentIdentityId,
  asSessionId,
  firstAdminMemberId,
} from '@podium/model'
import { describe, expect, it } from 'vitest'
import { messageTestWriter } from '../../test-support/message-writer'
import { mailHarness } from './characterization-support'

async function harness() {
  const h = await mailHarness()
  const me = await firstAdminMemberId(h.store)
  const person = { actor: actorUser(me), onBehalfOf: me }
  const issue = await h.createIssue({ title: 'work' })
  h.put({ sessionId: asSessionId('s1'), issueId: issue.id, status: 'live' })
  const toSession = { to: { kind: 'session' as const, id: 's1' }, body: 'go on' }
  const state = async () => await h.store.issues.getIssueUserState(me, issue.id)
  return { h, me, person, issue, toSession, state }
}

describe('the last message a person sent to a task', () => {
  it('is recorded for a message to its session, at the message’s own time', async () => {
    const { h, person, toSession, state } = await harness()
    const { message } = await h.svc.send(
      messageTestWriter(),
      { kind: 'operator', attribution: person },
      toSession,
    )
    expect((await state())?.lastSentAt).toBe(message.createdAt)
  })

  it('is recorded for a message to the task itself', async () => {
    const { h, person, issue, state } = await harness()
    await h.svc.send(
      messageTestWriter(),
      { kind: 'operator', attribution: person },
      { to: { kind: 'issue', id: issue.id }, body: 'note' },
    )
    expect((await state())?.lastSentAt).toEqual(expect.any(String))
  })

  it('does not count what an agent or an assistant sends for them', async () => {
    const { h, me, person, toSession, state } = await harness()
    const agent = { actor: actorAgent(asAgentIdentityId('s9')), onBehalfOf: me }
    await h.svc.send(
      messageTestWriter(),
      { kind: 'agent', sessionId: asSessionId('s9'), attribution: agent, delegationRef: 's9' },
      toSession,
    )
    await h.svc.send(
      messageTestWriter(),
      { kind: 'operator', attribution: person, delegationRef: 'connection' },
      toSession,
    )
    expect((await state())?.lastSentAt ?? null).toBeNull()
  })

  it('and the markers do not overwrite each other', async () => {
    const { h, me, person, issue, toSession, state } = await harness()
    const writer = messageTestWriter()
    await h.svc.send(writer, { kind: 'operator', attribution: person }, toSession)
    const sent = (await state())?.lastSentAt
    const before = await state()
    const mark = async (tuckedAt: string | null) =>
      await h.issues.reports.store.serverWriter.commit({
        write: async (scope) =>
          await h.store.issues.setIssueUserState(scope, me, issue.id, {
            tuckedAt,
            readAt: null,
            joinedAt: null,
            joinedVia: null,
          }),
      })
    await mark('2026-12-31T00:00:00.000Z')
    expect(await state()).toMatchObject({
      lastSentAt: sent,
      tuckedAt: '2026-12-31T00:00:00.000Z',
    })
    // Every marker gone: the time keeps the row.
    await mark(null)
    expect((await state())?.lastSentAt).toBe(before?.lastSentAt)
  })
})
