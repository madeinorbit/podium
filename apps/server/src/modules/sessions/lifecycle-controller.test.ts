/**
 * The lifecycle controller's level rules (POD-6356), over fake ports: what is
 * pending, when it acts, what it acknowledges, and how passes coalesce. The
 * composed behaviour (sync.submit, the daemon) is `desired-state.test.ts`.
 */

import { asMachineId, type SessionDesired, type SessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { SessionLifecycleRow, SessionStatusPersisted } from '../../store'
import {
  type LifecycleControllerPorts,
  type LifecycleOutcome,
  type LifecycleSnapshot,
  SessionLifecycleController,
  satisfied,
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
  /** The session's newest ended run, by session. */
  const ended: Record<string, { id: string; revision: number | undefined } | undefined> = {}
  const settled: string[] = []
  const cancelled: string[] = []
  /** The `selfStop` each stop was asked with, in order (POD-6422). */
  const selfStops: boolean[] = []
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
    stop: async (id, _force, _principal, selfStop) => {
      selfStops.push(selfStop === true)
      return await act('stop', id)
    },
    hibernate: async (id) => await act('hibernate', id),
    run: async ({ sessionId }) => await act('run', sessionId),
    openRun: async (id) => {
      const command = open[id]
      return command ? { id: command } : undefined
    },
    endedRun: async (id) => ended[id],
    settleRun: async (command) => {
      settled.push(command)
    },
    cancelRun: async (command) => {
      cancelled.push(command)
    },
    acknowledge: async (id, revision, failure) => {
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
    selfStops,
    acks,
    open,
    ended,
    settled,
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

  it('waits, without acting or acknowledging, while the machine has no daemon', async () => {
    const f = fixture({ [S]: row('live', 'stopped', 2, 1) }, { connected: false })
    expect(await f.controller.reconcile(S)).toEqual({
      kind: 'waiting',
      revision: 2,
      why: 'offline',
    })
    expect(f.calls).toEqual([])
    expect(f.acks).toEqual([])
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
    expect(f.controller.outcomeFor(S, 3)).toEqual({ ok: true })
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

    it('a run for this revision that ended unsettled is settled, not asked again', async () => {
      const f = fixture({ [S]: row('hibernated', 'running', 2, 1) })
      f.ended[S] = { id: 'run-a', revision: 2 }
      expect(await f.controller.reconcile(S)).toMatchObject({ kind: 'acknowledged', revision: 2 })
      expect(f.settled).toEqual(['run-a'])
      expect(f.calls).toEqual([])
    })

    it('an ended run of an older revision does not answer a newer one', async () => {
      const f = fixture({ [S]: row('hibernated', 'running', 3, 2) })
      f.ended[S] = { id: 'run-a', revision: 2 }
      f.answerWith(requested)
      await f.controller.reconcile(S)
      expect(f.settled).toEqual([])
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

  describe('a session stopping itself (POD-6422)', () => {
    /** A stop at `revision` written by `byAgent`. */
    const stopBy = (byAgent: SessionId | null, revision = 2): Row => {
      const r = row('live', 'stopped', revision, revision - 1)
      return { ...r, lifecycle: { ...r.lifecycle, byAgent } }
    }

    it('defers the kill on a commit’s pass when the session’s own agent wrote the stop', async () => {
      const f = fixture({ [S]: stopBy(S) })
      await f.controller.reconcile(S)
      expect(f.calls).toEqual(['stop:s1:2'])
      expect(f.selfStops).toEqual([true])
    })

    it('stops and kills as any stop when another agent or a person wrote it', async () => {
      const f = fixture({ [S]: stopBy('other' as SessionId), t: stopBy(null) })
      await f.controller.reconcile(S)
      await f.controller.reconcile('t' as SessionId)
      expect(f.selfStops).toEqual([false, false])
    })

    it('a reconnect’s pass answers nobody, so it kills even the agent’s own stop', async () => {
      const f = fixture({ [S]: stopBy(S) })
      await f.controller.reconcileMachine(M)
      expect(f.calls).toEqual(['stop:s1:2'])
      expect(f.selfStops).toEqual([false])
    })

    it('a reconnect queued behind a commit’s request still answers the commit', async () => {
      const rows = { [S]: row('live', 'hibernated', 2, 1) }
      const f = fixture(rows)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      f.answerWith(async (verb) => {
        if (verb === 'hibernate') await gate
        return { ok: true }
      })
      const first = f.controller.reconcile(S)
      while (f.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
      // The agent's own stop commits while the hibernate runs, and its machine
      // reconnects before the next pass starts.
      const target = rows[S]
      if (!target) throw new Error('fixture row')
      target.lifecycle = { ...target.lifecycle, desired: 'stopped', revision: 3, byAgent: S }
      const commit = f.controller.reconcile(S)
      const reconnect = f.controller.reconcile(S, { reconnect: true })
      release()
      await Promise.all([first, commit, reconnect])
      expect(f.calls).toEqual(['hibernate:s1:2', 'stop:s1:3'])
      expect(f.selfStops).toEqual([true])
    })
  })
})
