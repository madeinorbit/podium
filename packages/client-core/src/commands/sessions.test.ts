import { asMutationId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { OutboxEntry } from '../outbox'
import { harness, sessionId } from './commands.test.fixture'

describe('engine action ownership boundary', () => {
  it('answers a question as a session.answer record created at once, never queued (POD-6415)', async () => {
    const h = harness()

    const id = await h.actions.answerSession(sessionId, {
      via: 'menu',
      interactionId: 'ask-1',
      choices: [{ optionIndices: [2] }],
    })

    expect(id).toMatch(/^eff_/)
    // Online-only: an answer that reached the server later would land on a
    // later menu, so it is never in the durable queue.
    expect(h.queued).toEqual([])
    expect(h.submit).toHaveBeenCalledTimes(1)
    expect(h.submit.mock.calls[0]?.[0]).toMatchObject({
      command: 'effects.create',
      input: {
        id,
        kind: 'session.answer',
        target: { kind: 'session', id: sessionId },
        input: { via: 'menu', interactionId: 'ask-1', choices: [{ optionIndices: [2] }] },
      },
    })
  })
})
describe('engine action ownership boundary', () => {
  it('a refused answer rejects in words, and nothing is queued', async () => {
    const h = harness()
    h.submit.mockResolvedValueOnce({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found' },
    } as never)
    await expect(h.actions.answerSession(sessionId, { via: 'menu', skip: true })).rejects.toThrow(
      /answer the question/,
    )
    expect(h.queued).toEqual([])
  })
})

describe('session lifecycle as edits of the session record (POD-6399)', () => {
  const sessionEdit = (input: unknown) =>
    input as { kind: string; id: string; patch: unknown; expectedRevision?: number }

  it('stop, hibernate and resume queue records.session edits against the replica revision', async () => {
    const h = harness({}, undefined, { sessionRevision: () => 4 })
    expect(await h.actions.endSession(sessionId)).toEqual({ ok: true })
    await h.actions.hibernateSession(sessionId)
    expect(await h.actions.resurrectSession(sessionId)).toEqual({ ok: true })
    const edits = h.queued.filter((q) => q.kind === 'recordEdit').map((q) => sessionEdit(q.input))
    expect(edits.map((e) => [e.kind, e.id, e.patch])).toEqual([
      ['session', sessionId, { desired: 'stopped' }],
      ['session', sessionId, { desired: 'hibernated' }],
      ['session', sessionId, { desired: 'running' }],
    ])
    expect(edits.every((e) => e.expectedRevision === 4)).toBe(true)
  })

  it('a second edit queued behind an unconfirmed one names the revision the first will make', async () => {
    const h = harness({}, undefined, { sessionRevision: () => 2 })
    h.pending.push({
      mutationId: asMutationId('m-earlier'),
      kind: 'recordEdit',
      input: { kind: 'session', id: sessionId, patch: { desired: 'stopped' }, expectedRevision: 2 },
      queuedAt: 0,
    } as OutboxEntry)
    await h.actions.endSession(sessionId, true)
    const edit = sessionEdit(h.queued.filter((q) => q.kind === 'recordEdit').at(-1)?.input)
    expect(edit).toMatchObject({ patch: { desired: 'stopped', force: true }, expectedRevision: 3 })
  })

  it('kill removes the session record against its revision', async () => {
    const h = harness({}, undefined, { sessionRevision: () => undefined })
    await h.actions.killSession(sessionId)
    const removes = h.queued
      .filter((q) => q.kind === 'recordRemove')
      .map((q) => sessionEdit(q.input))
    expect(removes).toEqual([{ kind: 'session', id: sessionId, expectedRevision: 1 }])
  })
})
