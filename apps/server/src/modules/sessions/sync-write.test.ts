/**
 * THE SESSION FAMILY'S OUTBOX COMMANDS ON THE SYNC WRITE ENTRY POINT (POD-6350).
 *
 * For every command: through `sync.submit` the rows it writes carry its
 * provenance, its receipt is the head after the call, and a replay returns the
 * recorded result and runs nothing. Then the refusals the family's gates make,
 * and the old routes as adapters.
 */

import type { SessionId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appliedReply,
  envelope,
  expectAppliedOnPath,
  rowsOf,
  submit,
} from '../sync-write/outbox-test-support'
import { disposeOracles, makeOracle, type Oracle } from './oracle-support'

afterEach(() => disposeOracles())

async function shellSession(o: Oracle): Promise<SessionId> {
  return (await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })).sessionId
}

/** Each queued session command, its input for a session, and whether it
 *  appends a change row (some of these rows are not synced kinds yet). */
const CASES: ReadonlyArray<{
  command: string
  input: (sessionId: SessionId) => Record<string, unknown>
  writes: boolean
  before?: (o: Oracle, sessionId: SessionId) => Promise<void>
}> = [
  {
    command: 'sessions.rename',
    input: (sessionId) => ({ sessionId, name: 'renamed' }),
    writes: true,
  },
  {
    command: 'sessions.setArchived',
    input: (sessionId) => ({ sessionId, archived: true }),
    writes: true,
  },
  {
    command: 'sessions.setWorkState',
    input: (sessionId) => ({ sessionId, workState: 'testing' }),
    writes: true,
  },
  { command: 'sessions.markRead', input: (sessionId) => ({ sessionId }), writes: true },
  {
    // A marker the member never set is already absent: deleting it changes
    // nothing and logs nothing (POD-6920). The member reads the session first.
    command: 'sessions.markUnread',
    input: (sessionId) => ({ sessionId }),
    writes: true,
    before: async (o, sessionId) => {
      appliedReply(
        await submit(
          o,
          envelope('sessions.markRead', { sessionId }, 'msg_00000000-0000-4000-8000-0000000000bb'),
        ),
      )
    },
  },
  {
    command: 'snoozes.set',
    input: (sessionId) => ({ sessionId, until: '2099-01-01T00:00:00.000Z' }),
    writes: true,
  },
  { command: 'snoozes.clear', input: (sessionId) => ({ sessionId }), writes: false },
  {
    command: 'sessions.dismissOffer',
    input: (sessionId) => ({ sessionId, offerCreatedAt: '2026-11-04T00:00:00.000Z' }),
    writes: false,
  },
  {
    command: 'sessions.sendText',
    input: (sessionId) => ({ sessionId, text: 'hello over the path' }),
    writes: false,
  },
  {
    command: 'sessions.resumeAndSend',
    input: (sessionId) => ({ sessionId, text: 'hello and wake' }),
    writes: false,
  },
]

describe('the session family on sync.submit', () => {
  for (const c of CASES) {
    it(`${c.command}: provenance, the receipt at the head, a replay runs nothing`, async () => {
      const o = await makeOracle()
      const sessionId = await shellSession(o)
      await c.before?.(o, sessionId)
      const mutationId = `msg_00000000-0000-4000-8000-${String(CASES.indexOf(c)).padStart(12, '0')}`

      await expectAppliedOnPath(o, envelope(c.command, c.input(sessionId), mutationId), {
        writes: c.writes,
      })
    })
  }

  it('a chat send stores its message under the envelope id when the input omits it', async () => {
    const o = await makeOracle()
    const sessionId = await shellSession(o)
    const id = 'msg_00000000-0000-4000-8000-0000000000aa'

    appliedReply(
      await submit(
        o,
        envelope('sessions.sendText', { sessionId, text: 'named by the envelope' }, id),
      ),
    )

    expect(await o.store.messages.getMessage(id)).not.toBeNull()
  })

  it('a send naming a model to a running session answers the plane refusal and stores nothing', async () => {
    // A wake choice is the plane's to take since POD-6415: a woken session gets
    // a `session.launch` resume record (wake-model-selection.test.ts); a
    // running one is not respawned, and no message is queued for it.
    const o = await makeOracle()
    const sessionId = await shellSession(o)
    const id = 'msg_00000000-0000-4000-8000-0000000000ab'

    const reply = appliedReply(
      await submit(o, envelope('sessions.sendText', { sessionId, text: 'hi', model: 'opus' }, id)),
    )

    expect(reply.result).toEqual({
      ok: false,
      reason:
        '--model/--effort apply only when the session is woken; this session is already running and will not respawn.',
      disposition: 'dead_letter',
    })
    expect(await o.store.messages.getMessage(id)).toBeNull()
  })

  it('a write to a session that does not exist is refused, and nothing is written', async () => {
    const o = await makeOracle()

    const reply = await submit(
      o,
      envelope('sessions.setArchived', { sessionId: 'ses_ghost', archived: true }, 'm-ghost'),
    )

    expect(reply).toEqual({ outcome: 'rejected', refusal: { kind: 'unauthorized' } })
    expect(await rowsOf(o, 'm-ghost')).toEqual([])
  })

  it('a chat send to a session that does not exist answers the pinned dead letter', async () => {
    const o = await makeOracle()

    const reply = appliedReply(
      await submit(
        o,
        envelope(
          'sessions.sendText',
          { sessionId: 'ses_ghost', text: 'anyone' },
          'msg_00000000-0000-4000-8000-0000000000ac',
        ),
      ),
    )

    expect(reply.result).toMatchObject({ ok: false, disposition: 'dead_letter' })
  })
})

describe('the old session routes are adapters onto sync.submit', () => {
  it('a session-state route deduplicates by its mutationId and archive reports missing targets', async () => {
    const o = await makeOracle()
    const sessionId = await shellSession(o)

    await o.call.sessions.setWorkState({
      sessionId,
      workState: 'testing',
      mutationId: 'm-ws',
    } as never)
    await o.call.sessions.setWorkState({
      sessionId,
      workState: 'done',
      mutationId: 'm-ws',
    } as never)

    expect((await o.meta(sessionId)).workState).toBe('testing')
    expect((await rowsOf(o, 'm-ws')).length).toBeGreaterThan(0)
    // Archive reports absent and private targets alike; sync.submit keeps its normalized refusal.
    await expect(
      o.call.sessions.setArchived({ sessionId: 'ses_ghost' as SessionId, archived: true }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'no session found for ses_ghost',
    })
  })

  it('rename keeps its void reply and records its provenance', async () => {
    const o = await makeOracle()
    const sessionId = await shellSession(o)

    await expect(
      o.call.sessions.rename({ sessionId, name: 'via route', mutationId: 'm-rename' } as never),
    ).resolves.toBeUndefined()

    expect((await o.meta(sessionId)).name).toBe('via route')
    expect((await rowsOf(o, 'm-rename')).length).toBeGreaterThan(0)
  })
})
