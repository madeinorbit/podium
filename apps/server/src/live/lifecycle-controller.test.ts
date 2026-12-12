/**
 * The lifecycle controller's level rules (POD-6356), over fake ports: what is
 * pending, when it acts, what it acknowledges, how passes coalesce, and the self-stop
 * marks (POD-8158). The composed behaviour (sync.submit, the daemon) is
 * `desired-state.test.ts`; across processes, `lifecycle-wish-across-processes.test.ts`.
 */

import { asMachineId, asUserId, type SessionDesired, type SessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  type LifecycleOutcome,
  type LifecycleSnapshot,
  satisfied,
} from '../modules/sessions/lifecycle-wish'
import type { SessionLifecycleRow, SessionStatusPersisted } from '../store'
import {
  type LifecycleControllerPorts,
  SessionLifecycleController,
  type WishAuthor,
} from './lifecycle-controller'

const M = asMachineId('m1')
const S = 's1' as SessionId

interface Row {
  status: SessionStatusPersisted
  lifecycle: SessionLifecycleRow
}

function fixture(rows: Record<string, Row>, opts: { connected?: boolean } = {}) {
  const calls: string[] = []
  /** The session's open `session.run` command, by session (POD-7680). */
  const open: Record<string, string | undefined> = {}
  const cancelled: string[] = []
  /** The author each stop was asked with, in order. */
  const authors: (WishAuthor | undefined)[] = []
  const acks: { id: string; revision: number; failure?: string }[] = []
  let answer: (verb: string) => Promise<LifecycleOutcome> = async () => ({ ok: true })
  const act = (verb: string, id: SessionId) => {
    calls.push(`${verb}:${id}:${rows[id]?.lifecycle.revision}`)
    return answer(verb)
  }
  const ports: LifecycleControllerPorts = {
    read: async (id): Promise<LifecycleSnapshot | undefined> => {
      const row = rows[id]
      return row
        ? { sessionId: id, machineId: M, status: row.status, lifecycle: row.lifecycle }
        : undefined
    },
    pending: async () =>
      Object.entries(rows)
        .filter(([, r]) => r.lifecycle.revision > r.lifecycle.observedRevision)
        .map(([id]) => id as SessionId),
    connected: () => opts.connected ?? true,
    stop: async (id, _revision, _force, author) => {
      authors.push(author)
      return await act('stop', id)
    },
    hibernate: async (id) => await act('hibernate', id),
    run: async ({ sessionId }) => await act('run', sessionId),
    openRun: async (id) => {
      const command = open[id]
      return command ? { id: command } : undefined
    },
    cancelRun: async (command) => {
      cancelled.push(command)
    },
    acknowledge: async (id, { revision, failure }) => {
      acks.push({ id, revision, ...(failure ? { failure } : {}) })
      const row = rows[id]
      if (row && row.lifecycle.revision === revision) {
        row.lifecycle = {
          ...row.lifecycle,
          observedRevision: revision,
          failure: failure ? { revision, reason: failure } : null,
        }
      }
    },
  }
  return {
    controller: new SessionLifecycleController(ports),
    calls,
    authors,
    acks,
    open,
    cancelled,
    answerWith: (fn: (verb: string) => Promise<LifecycleOutcome>) => {
      answer = fn
    },
  }
}

const row = (
  status: SessionStatusPersisted,
  desired: SessionDesired | null,
  revision: number,
  observedRevision: number,
): Row => ({
  status,
  lifecycle: {
    desired,
    force: false,
    revision,
    observedRevision,
    failure: null,
    byUser: null,
    byAgent: null,
  },
})

describe('satisfied', () => {
  it('running is a live process only; hibernated any parked one; stopped is never status alone', () => {
    expect(satisfied('running', 'live')).toBe(true)
    // `starting` is on its way: a run command says how it ends (POD-7680).
    expect(satisfied('running', 'starting')).toBe(false)
    expect(satisfied('running', 'hibernated')).toBe(false)
    expect(satisfied('hibernated', 'exited')).toBe(true)
    expect(satisfied('hibernated', 'live')).toBe(false)
    expect(satisfied('stopped', 'hibernated')).toBe(false)
  })
})

describe('SessionLifecycleController', () => {
  it('acts on a pending session once and acknowledges its revision', async () => {
    const f = fixture({ [S]: row('live', 'stopped', 2, 1) })
    expect(await f.controller.reconcile(S)).toMatchObject({ kind: 'acknowledged', revision: 2 })
    expect(f.calls).toEqual(['stop:s1:2'])
    expect(await f.controller.reconcile(S)).toEqual({ kind: 'idle' })
    expect(f.calls).toHaveLength(1)
  })

  it('does nothing for a session that is not pending, whatever its status says', async () => {
    // Desired running, exited on its own: no edit asked for anything since.
    const f = fixture({ [S]: row('exited', 'running', 2, 2) })
    expect(await f.controller.reconcile(S)).toEqual({ kind: 'idle' })
    await f.controller.reconcileMachine(M)
    expect(f.calls).toEqual([])
    expect(f.acks).toEqual([])
  })

  it('acknowledges without acting when the observed state already is the desired one', async () => {
    const f = fixture({ [S]: row('live', 'running', 2, 1) })
    expect(await f.controller.reconcile(S)).toMatchObject({ kind: 'acknowledged', revision: 2 })
    expect(f.calls).toEqual([])
    expect(f.acks).toEqual([{ id: S, revision: 2 }])
  })

  it('stores a stop while the machine is offline; its park command waits there', async () => {
    const f = fixture({ [S]: row('live', 'stopped', 2, 1) }, { connected: false })
    expect(await f.controller.reconcile(S)).toMatchObject({ kind: 'acknowledged', revision: 2 })
    expect(f.calls).toEqual([`stop:${S}:2`])
    expect(f.acks).toEqual([{ id: S, revision: 2 }])
  })

  it('records a refusal as the revision’s failure, and a throw as nothing at all', async () => {
    const f = fixture({ [S]: row('live', 'hibernated', 2, 1) })
    f.answerWith(async () => ({ ok: false, reason: 'agent is working' }))
    await f.controller.reconcile(S)
    expect(f.acks).toEqual([{ id: S, revision: 2, failure: 'agent is working' }])

    const g = fixture({ [S]: row('live', 'hibernated', 2, 1) })
    g.answerWith(async () => {
      throw new Error('daemon went away')
    })
    expect(await g.controller.reconcile(S)).toEqual({
      kind: 'waiting',
      revision: 2,
      why: 'transient',
    })
    expect(g.acks).toEqual([])
  })

  it('acknowledges nothing when its action found the revision no longer pending (POD-7832)', async () => {
    for (const desired of ['hibernated', 'stopped', 'running'] as const) {
      const f = fixture({ [S]: row(desired === 'running' ? 'hibernated' : 'live', desired, 2, 1) })
      f.answerWith(async () => ({ ok: false, reason: 'a newer wish', moved: true }))
      expect(await f.controller.reconcile(S)).toEqual({ kind: 'idle' })
      expect(f.acks).toEqual([])
    }
  })

  it('reports a thrown resume error on its revision so the user can retry', async () => {
    const f = fixture({ [S]: row('hibernated', 'running', 2, 1) })
    f.answerWith(async () => {
      throw new Error('the issue checkout is unavailable')
    })

    expect(await f.controller.reconcile(S)).toEqual({
      kind: 'acknowledged',
      revision: 2,
      outcome: { ok: false, reason: 'the issue checkout is unavailable' },
    })
    expect(f.acks).toEqual([{ id: S, revision: 2, failure: 'the issue checkout is unavailable' }])
  })

  it('an edit committed during a pass is acted on after it, each revision once', async () => {
    const rows = { [S]: row('live', 'stopped', 2, 1) }
    const f = fixture(rows)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    f.answerWith(async (verb) => {
      if (verb === 'stop') await gate
      return { ok: true }
    })
    const first = f.controller.reconcile(S)
    while (f.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
    // A start lands while the stop is still running.
    const target = rows[S]
    if (!target) throw new Error('fixture row')
    const second = f.controller.reconcile(S)
    target.lifecycle = { ...target.lifecycle, desired: 'running', revision: 3 }
    target.status = 'hibernated'
    release()
    await Promise.all([first, second])

    expect(f.calls).toEqual(['stop:s1:2', 'run:s1:3'])
    // The stop's acknowledgement of revision 2 was a no-op: 3 had landed.
    expect(f.acks.map((a) => a.revision)).toEqual([2, 3])
    expect(target.lifecycle.observedRevision).toBe(3)
  })

  describe('running is one session.run command (POD-7680)', () => {
    const requested = async (): Promise<LifecycleOutcome> => ({ ok: true, requested: true })

    it('asks for a run and waits for its end, without acknowledging', async () => {
      const f = fixture({ [S]: row('hibernated', 'running', 2, 1) })
      f.answerWith(requested)
      expect(await f.controller.reconcile(S)).toEqual({
        kind: 'waiting',
        revision: 2,
        why: 'running',
      })
      expect(f.calls).toEqual(['run:s1:2'])
      expect(f.acks).toEqual([])
    })

    it('asks for the run while the machine is offline: the command waits for it', async () => {
      const f = fixture({ [S]: row('hibernated', 'running', 2, 1) }, { connected: false })
      f.answerWith(requested)
      expect(await f.controller.reconcile(S)).toMatchObject({ kind: 'waiting', why: 'running' })
      expect(f.calls).toEqual(['run:s1:2'])
    })

    it('a starting row is not running yet: it asks, and the service answers with the open run', async () => {
      const f = fixture({ [S]: row('starting', 'running', 2, 1) })
      f.answerWith(requested)
      expect(await f.controller.reconcile(S)).toMatchObject({ kind: 'waiting', why: 'running' })
      expect(f.calls).toEqual(['run:s1:2'])
    })

    it('an open run means wait: nothing is asked again', async () => {
      const f = fixture({ [S]: row('starting', 'running', 2, 1) })
      f.open[S] = 'run-a'
      expect(await f.controller.reconcile(S)).toEqual({
        kind: 'waiting',
        revision: 2,
        why: 'running',
      })
      expect(f.calls).toEqual([])
      expect(f.acks).toEqual([])
    })

    it('a pending revision with no open run asks for a run (an ended run left nothing to settle)', async () => {
      const f = fixture({ [S]: row('hibernated', 'running', 3, 2) })
      f.answerWith(requested)
      await f.controller.reconcile(S)
      expect(f.calls).toEqual(['run:s1:3'])
    })

    it('a refused run is acknowledged with its reason', async () => {
      const f = fixture({ [S]: row('hibernated', 'running', 2, 1) })
      f.answerWith(async () => ({ ok: false, reason: 'no resume ref' }))
      await f.controller.reconcile(S)
      expect(f.acks).toEqual([{ id: S, revision: 2, failure: 'no resume ref' }])
    })

    it('a newer stop or hibernate cancels the open run and acts once it has ended', async () => {
      for (const desired of ['stopped', 'hibernated'] as const) {
        const f = fixture({ [S]: row('starting', desired, 3, 2) })
        f.open[S] = 'run-a'
        expect(await f.controller.reconcile(S)).toEqual({
          kind: 'waiting',
          revision: 3,
          why: 'cancelling',
        })
        expect(f.cancelled).toEqual(['run-a'])
        expect(f.calls).toEqual([])
        // The run ended (its end asks for the next pass): the newer wish is acted on.
        f.open[S] = undefined
        await f.controller.reconcile(S)
        expect(f.calls).toEqual([`${desired === 'stopped' ? 'stop' : 'hibernate'}:s1:3`])
      }
    })

    it('a live session whose run has not reported yet is stopped or parked at once', async () => {
      const f = fixture({ [S]: row('live', 'hibernated', 3, 2) })
      f.open[S] = 'run-a'
      await f.controller.reconcile(S)
      expect(f.cancelled).toEqual([])
      expect(f.calls).toEqual(['hibernate:s1:3'])
    })
  })

  it('a reconnect reconciles every pending session on the machine, once', async () => {
    const f = fixture({
      a: row('live', 'stopped', 2, 1),
      b: row('hibernated', 'running', 4, 3),
      c: row('live', 'running', 1, 1),
    })
    await f.controller.reconcileMachine(M)
    expect([...f.calls].sort()).toEqual(['run:b:4', 'stop:a:2'])
    await f.controller.reconcileMachine(M)
    expect(f.calls).toHaveLength(2)
  })

  it('names the wish’s author to the stop, for its audit trail', async () => {
    const r = row('live', 'stopped', 2, 1)
    const f = fixture({
      [S]: {
        ...r,
        lifecycle: { ...r.lifecycle, byAgent: 'agent' as SessionId, byUser: asUserId('u1') },
      },
      t: { ...r, lifecycle: { ...r.lifecycle, byUser: asUserId('u1') } },
      n: r,
    })
    await f.controller.reconcile(S)
    await f.controller.reconcile('t' as SessionId)
    await f.controller.reconcile('n' as SessionId)
    expect(f.authors).toEqual([
      { actor: 'session:agent', onBehalfOf: 'u1' },
      { actor: 'u1', onBehalfOf: 'u1' },
      undefined,
    ])
  })

  describe('a session stopping itself: the self-stop mark (POD-6422, POD-8158 D)', () => {
    const stopAt = (revision: number): Row => row('live', 'stopped', revision, revision - 1)

    it('leaves the session alone while the wish is written, and its revision after', async () => {
      const rows: Record<string, Row> = { [S]: row('live', 'running', 1, 1) }
      const f = fixture(rows)
      const mark = f.controller.take(S)
      // The wish commits; its nudge's pass runs before the arm learns the revision.
      rows[S] = stopAt(2)
      expect(await f.controller.reconcile(S)).toEqual({
        kind: 'waiting',
        revision: 2,
        why: 'self-stop',
      })
      mark.wrote(2)
      await f.controller.reconcileMachine(M)
      expect(f.calls).toEqual([])
      expect(f.acks).toEqual([])
    })

    it('stops the session once the reply is out, as any stop', async () => {
      const rows: Record<string, Row> = { [S]: stopAt(2) }
      const f = fixture(rows)
      f.controller.take(S).wrote(2)
      await f.controller.reconcile(S)
      expect(f.calls).toEqual([])
      expect(await f.controller.finishSelfStop(S)).toMatchObject({
        kind: 'acknowledged',
        revision: 2,
      })
      expect(f.calls).toEqual(['stop:s1:2'])
      expect(f.acks).toEqual([{ id: S, revision: 2 }])
    })

    it('a newer wish than the marked one is acted on at once', async () => {
      const rows: Record<string, Row> = { [S]: stopAt(2) }
      const f = fixture(rows)
      f.controller.take(S).wrote(2)
      rows[S] = row('live', 'hibernated', 3, 1)
      await f.controller.reconcile(S)
      expect(f.calls).toEqual(['hibernate:s1:3'])
    })

    it('a write that did not happen releases the mark and acts on what is pending', async () => {
      const rows: Record<string, Row> = { [S]: row('live', 'hibernated', 2, 1) }
      const f = fixture(rows)
      const mark = f.controller.take(S)
      await f.controller.reconcile(S)
      expect(f.calls).toEqual([])
      mark.release()
      // Released: a later `wrote` names nothing.
      mark.wrote(2)
      await f.controller.reconcile(S)
      expect(f.calls).toEqual(['hibernate:s1:2'])
    })
  })
})
