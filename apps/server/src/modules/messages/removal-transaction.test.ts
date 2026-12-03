import { asSessionId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it, vi } from 'vitest'
import { failureNoticeId } from '../../message-ids'
import { afterCommit } from '../../store/executor/executor'
import { messageTestWriter } from '../../test-support/message-writer'
import { countStatements, settledCommand } from '../../test-support/statement-count'
import { mailHarness } from './characterization-support'

const w = messageTestWriter()

describe('session removal rows share their cause', () => {
  it.each([
    false,
    true,
  ])('session removal saves its failure notice and audit together (rollback=%s)', async (rollback) => {
    const sender = asSessionId('sX')
    const target = asSessionId('s1')
    const h = await mailHarness()
    h.put({ sessionId: sender, cwd: '/sender' }, { sessionId: target, cwd: '/target' })
    const { svc, store, pushes: queued } = h
    const sent = await svc.send(
      w,
      { kind: 'agent', sessionId: sender },
      { to: { kind: 'session', id: target }, body: 'remove while waiting' },
    )
    const noticeId = failureNoticeId(sent.message.id)
    const audits = () =>
      store.events.listEventsSince(0, { kinds: ['message.dead_letter'], subject: sent.message.id })
    const queuedAudit = () =>
      store.events.listEventsSince(0, { kinds: ['message.queued'], subject: noticeId })
    const queuedBefore = queued.length
    const write = store.transact(async () => {
      await svc.failMessagesToRemovedSessions(fixtureWriteScope(), [target])
      expect((await store.messages.getMessage(sent.message.id))?.deliveryStatus).toBe('failed')
      expect(await store.messages.getMessage(noticeId)).toMatchObject({
        kind: 'notification',
        toId: sender,
      })
      expect(await audits()).toHaveLength(1)
      expect(await queuedAudit()).toHaveLength(1)
      expect(queued).toHaveLength(queuedBefore)
      await store.events.appendEvent({
        ts: new Date().toISOString(),
        kind: 'test.after-removal',
        subject: target,
      })
      if (rollback) throw new Error('roll back removal')
    })
    if (rollback) await expect(write).rejects.toThrow('roll back removal')
    else await write
    expect((await store.messages.getMessage(sent.message.id))?.deliveryStatus).toBe(
      rollback ? 'dispatched' : 'failed',
    )
    if (rollback) expect(await store.messages.getMessage(noticeId)).toBeNull()
    else expect(await store.messages.getMessage(noticeId)).toBeDefined()
    expect(await audits()).toHaveLength(rollback ? 0 : 1)
    expect(await queuedAudit()).toHaveLength(rollback ? 0 : 1)
  })

  it('saving the removal audit uses no more statements than appending it after commit', async () => {
    const measure = async (defer: boolean) => {
      const sender = asSessionId('sX')
      const target = asSessionId('s1')
      const h = await mailHarness()
      h.put({ sessionId: sender, cwd: '/sender' }, { sessionId: target, cwd: '/target' })
      const { svc, store } = h
      const sent = await svc.send(
        w,
        { kind: 'agent', sessionId: sender },
        { to: { kind: 'session', id: target }, body: 'removal audit probe' },
      )
      const append = store.events.appendEvent.bind(store.events)
      if (defer)
        vi.spyOn(store.events, 'appendEvent').mockImplementation(async (event, options) => {
          if (
            event.kind === 'message.dead_letter' ||
            (event.kind === 'message.queued' && event.subject === failureNoticeId(sent.message.id))
          ) {
            afterCommit(async () => {
              await append(event, options)
            }, 'test-old-removal-audit')
            return 0
          }
          return await append(event, options)
        })
      const tally = await countStatements(store, () =>
        settledCommand(() =>
          store.transact(async () => {
            await svc.failMessagesToRemovedSessions(fixtureWriteScope(), [target])
          }),
        ),
      )
      expect(
        await store.events.listEventsSince(0, {
          kinds: ['message.dead_letter'],
          subject: sent.message.id,
        }),
      ).toHaveLength(1)
      expect(await store.messages.getMessage(failureNoticeId(sent.message.id))).toBeDefined()
      return tally.statements
    }
    expect(await measure(false)).toBeLessThanOrEqual(await measure(true))
  })
})
